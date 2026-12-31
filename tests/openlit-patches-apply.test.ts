/**
Patch-set integrity test.

Verifies the ordered AutoDev patch series applies cleanly to a fresh clone of
the pinned upstream OpenLIT revision (openlit-2.1.0, commit
9938c66638666ca5d3bcb850350faa82e510924b).

The full ordered series is applied to pinned OpenLIT, including patches 15-21,
then checked for expected additions and removals. Upstream drift requires
regenerating the patch series.
*/

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { OPENLIT_QUERY_TIMEOUT_MS } from "@simulatorlife/autodev-data/usage";

import { temporaryDirectory } from "../runtime/tests/support/temporary-directory.ts";
import { auditClientDependencies } from "./openlit-client-dependencies.ts";
import { assertOpenlitPatchSeries } from "./openlit-patch-series.ts";
import { clientSourceModules, deadPathLiterals, pagesOutsideMiddleware } from "./openlit-path-literal-scan.ts";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

const PINNED_COMMIT = "9938c66638666ca5d3bcb850350faa82e510924b";
const PINNED_TAG = "openlit-2.1.0";
const PINNED_IMAGE_TAG = "2.1.0";
const PINNED_IMAGE_DIGEST = "sha256:94552ccd09379b5e2fec3c51c4fec1b41d88d6b56b0a5ccc895c116673884fa8";

const PATCHES_DIR = join(repositoryRoot, "patches/openlit");

function run(command: string, arguments_: string[], cwd: string, environment?: NodeJS.ProcessEnv) {
    const processResult = spawnSync(command, arguments_, {
        cwd,
        ...(environment && { env: environment }),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
    });
    return {
        status: processResult.status ?? -1,
        stdout: processResult.stdout,
        stderr: processResult.stderr
    };
}

function patchRangeCount(range: string): number | null {
    const parts = range.split(",");
    if (parts.length > 2 || !parts[0]) return null;
    const start = Number(parts[0]);
    const count = parts.length === 2 ? Number(parts[1]) : 1;
    return Number.isSafeInteger(start) && Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function patchHunkCounts(header: string): { oldCount: number; newCount: number } | null {
    if (!header.startsWith("@@ -")) return null;
    const separator = header.indexOf(" +", 4);
    const end = header.indexOf(" @@", separator + 2);
    if (separator === -1 || end === -1) return null;
    const oldCount = patchRangeCount(header.slice(4, separator));
    const newCount = patchRangeCount(header.slice(separator + 2, end));
    return oldCount === null || newCount === null ? null : { oldCount, newCount };
}

function patchHunkBodyCounts(lines: readonly string[], startIndex: number): { oldCount: number; newCount: number } {
    let oldCount = 0;
    let newCount = 0;
    for (let index = startIndex; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        if (line.startsWith("@@ ") || line.startsWith("diff --git ")) break;
        if (line.startsWith(String.raw`\ No newline`)) continue;
        if (line.startsWith(" ")) {
            oldCount += 1;
            newCount += 1;
        } else if (line.startsWith("-")) {
            oldCount += 1;
        } else if (line.startsWith("+")) {
            newCount += 1;
        } else {
            break;
        }
    }
    return { oldCount, newCount };
}

function assertPatchHunkCounts(patchPath: string): void {
    const lines = readFileSync(patchPath, "utf8").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
        const counts = patchHunkCounts(lines[index] ?? "");
        if (!counts) continue;
        const actualCounts = patchHunkBodyCounts(lines, index + 1);
        assert.equal(actualCounts.oldCount, counts.oldCount, `${patchPath}:${index + 1} old-line hunk count`);
        assert.equal(actualCounts.newCount, counts.newCount, `${patchPath}:${index + 1} new-line hunk count`);
    }
}

function freshClone(t: TestContext): string {
    const cloneDirectory = temporaryDirectory(t, "autodev-openlit-patch-check-");
    const clone = run("git", ["clone", "--filter=blob:none", "--quiet", "https://github.com/openlit/openlit.git", cloneDirectory], process.cwd());
    if (clone.status !== 0) {
        throw new Error(`git clone failed: ${clone.stderr}`);
    }
    const checkout = run("git", ["checkout", "--quiet", PINNED_COMMIT], cloneDirectory);
    if (checkout.status !== 0) {
        throw new Error(`git checkout ${PINNED_COMMIT} failed: ${checkout.stderr}`);
    }
    const rev = run("git", ["rev-parse", "HEAD"], cloneDirectory);
    if (rev.stdout.trim() !== PINNED_COMMIT) {
        throw new Error(`pinned commit mismatch: HEAD is ${rev.stdout.trim()}, expected ${PINNED_COMMIT}`);
    }
    return cloneDirectory;
}

/**
Assert that every listed path is gone from the fork.

Each retired OpenLIT product repeated this loop with its own path list and
its own wording, and the repetition is what pushed the removal assertions
past the complexity ceiling. One loop, so a retired product is one call.
*/
function assertPathsRemoved(directory: string, paths: readonly string[], reason: string): void {
    for (const removed of paths) {
        assert.equal(existsSync(join(directory, removed)), false, `${removed} must not survive the ${reason}`);
    }
}

/**
Assert that every listed path survives in the fork.

A removal is only half a subtraction: the read paths the remaining product
depends on have to still be there, and they were checked with the same
loop written out again.
*/
function assertPathsSurvive(directory: string, paths: readonly string[], reason: string): void {
    for (const path of paths) {
        assert.ok(existsSync(join(directory, path)), `${path} ${reason}`);
    }
}

/**
The OpenLIT board-authoring and Vault administration products are gone;
their surviving read paths are not. Kept out of the apply test body so the
per-patch removals stay readable and the callback stays under the
complexity ceiling.
*/
function assertRemovedOpenlitAdminSurfaces(directory: string) {
    // The board-authoring product is gone: there is no board,
    // folder, widget or board-widget module, and no ClickHouse table
    // behind them. The AutoDev Usage board survives as a read-only seed
    // that runWidgetQuery reads directly.
    assertPathsRemoved(
        directory,
        [
            "src/client/src/lib/platform/manage-dashboard/board.ts",
            "src/client/src/lib/platform/manage-dashboard/board-format.ts",
            "src/client/src/lib/platform/manage-dashboard/folder.ts",
            "src/client/src/lib/platform/manage-dashboard/heirarchy.ts",
            "src/client/src/lib/platform/manage-dashboard/derived-value.ts",
            "src/client/src/lib/platform/manage-dashboard/table-details.ts",
            "src/client/src/helpers/server/widget.ts",
            "src/client/src/clickhouse/migrations/create-custom-dashboards-migration.ts",
            "src/client/src/clickhouse/migrations/add-board-variables-column-migration.ts",
            "src/client/src/clickhouse/seed/dashboards.ts",
            "src/client/src/clickhouse/seed-data/openlit-dashboard-LLM-dashboard-layout.json",
            "src/client/src/clickhouse/seed-data/openlit-dashboard-Vector-DB-layout.json",
            "src/client/src/clickhouse/seed-data/openlit-dashboard-coding-agents-layout.json"
        ],
        "board-authoring removal"
    );

    // The surviving reader takes the seeded definition, not a stored id:
    // nothing writes widget rows any more, so an id lookup would fail
    // every panel at run time.
    const widgetRunner = readFileSync(join(directory, "src/client/src/lib/platform/manage-dashboard/widget.ts"), "utf8");
    assert.doesNotMatch(widgetRunner, /getWidgetById|createWidget|updateWidget|deleteWidget/u, "runWidgetQuery must not depend on a widget catalog");
    // The Usage endpoint is the surviving caller of that reader, so it has to
    // hand the runner the seeded definition rather than an id lookup.
    const usageRoute = readFileSync(join(directory, "src/client/src/app/api/autodev/usage/route.ts"), "utf8");
    assert.match(usageRoute, /runWidgetQuery\(seedWidget, \{/u, "the Usage endpoint must hand the runner the seeded widget definition");
    assert.match(usageRoute, /schema: "autodev-openlit-usage-v7"/u, "the patch series exposes the fixed v7 Usage response");
    assert.match(usageRoute, /USAGE_VARIABLE_SOURCES/u);
    assert.match(usageRoute, /key: "service\.name"/u);
    assert.match(usageRoute, /scope: "resource"/u);
    assert.match(usageRoute, /autodev-chatgpt-mcp/u);
    assert.doesNotMatch(
        usageRoute,
        /autodev-openlit-usage-v3|metricTimeSeries|queryConnectorTraces|SELECT\s|readContextCompactionWidgets|COMPACTION_TRACE_LIMIT/u,
        "compaction widgets use the fixed structured trace query path, not a legacy version, raw SQL, or a parallel span aggregator"
    );
    const usageLayout = JSON.parse(
        readFileSync(join(directory, "src/client/src/clickhouse/seed-data/openlit-dashboard-AutoDev-Usage-layout.json"), "utf8")
    ) as {
        widgets: Record<string, { properties?: { xAxis?: unknown; yAxis?: unknown } }>;
    };
    for (const [widget, id, axis] of [
        ["context-compactions-over-time", "47c52af8-0c4a-4e85-8a9e-a8f85745b112", "label"],
        ["context-compactions-by-workspace", "47c52af8-0c4a-4e85-8a9e-a8f85745b113", "g0"],
        ["context-compactions-by-model", "47c52af8-0c4a-4e85-8a9e-a8f85745b114", "g0"],
        ["context-compactions-by-agent", "47c52af8-0c4a-4e85-8a9e-a8f85745b115", "g0"]
    ] as const) {
        assert.ok(usageRoute.includes(`"${widget}": "${id}"`), `patch 54 must return the fixed ${widget} trace widget`);
        assert.equal(usageLayout.widgets[id]?.properties?.xAxis, axis, `patch 54 must freeze ${widget} to its source-confirmed ${axis} axis`);
    }
    assert.match(usageRoute, /readGitUsageWidgets\(selection, timeRange, runUsageQuery\)/u);
    assert.match(usageRoute, /readGitCommitTimeSeriesWidget\(selection, timeRange, runUsageQuery\)/u);
    assert.match(usageRoute, /readAgentLaunchUsageWidgets\(\s*selection,\s*timeRange,\s*runUsageQuery/u);
    assert.match(usageRoute, /widgets: \[\.\.\.widgets, \.\.\.gitWidgets, \.\.\.launchWidgets, gitCommitTimeSeriesWidget\]/u);
    const agentLaunchReader = readFileSync(join(directory, "src/client/src/lib/autodev/usage-agent-launches.ts"), "utf8");
    assert.match(agentLaunchReader, /autodev\.agent\.launches/u);
    assert.match(agentLaunchReader, /metricCounterDeltas/u);
    assert.match(
        agentLaunchReader,
        /query\(\(\) =>\s*adapter\.metricCounterDeltas/u,
        "patch 84 must schedule agent-launch queries through the Usage queue"
    );
    const gitMetricReader = readFileSync(join(directory, "src/client/src/lib/autodev/usage-git-metrics.ts"), "utf8");
    assert.match(gitMetricReader, /signal: "metrics"/u);
    assert.match(gitMetricReader, /metricCounterDeltas/u);
    assert.match(
        gitMetricReader,
        /query\(\(\) => adapter\.metricCounterDeltas/u,
        "patch 76 must schedule the Git metrics query through the same Usage queue"
    );
    assert.doesNotMatch(
        gitMetricReader,
        /SELECT\s|otel_metrics_sum/u,
        "Usage must use the typed metrics adapter rather than a route-owned raw query"
    );
    assert.match(gitMetricReader, /autodev\.git\.attribution/u);
    assert.match(gitMetricReader, /commit_identity/u);
    const counterDeltaQuery = readFileSync(join(directory, "src/client/src/lib/platform/connectors/datasource/clickhouse/counter-deltas.ts"), "utf8");
    assert.match(counterDeltaQuery, /AggregationTemporality = 2/u);
    assert.match(counterDeltaQuery, /IsMonotonic = 1/u);
    assert.match(counterDeltaQuery, /argMax\(Value, TimeUnix\)/u);
    assert.match(counterDeltaQuery, /baseline_latest/u);
    assert.doesNotMatch(counterDeltaQuery, /avg\s*\(/iu, "Git counters must be window deltas, not averages of cumulative readings");
    assert.match(usageRoute, /const querySucceeded = !err && Array\.isArray\(data\)/u);
    assert.match(usageRoute, /rows\.length >= resultLimit/u);
    const widgetQuerySource = usageRoute.slice(
        usageRoute.indexOf("const widgetQueries = Promise.all("),
        usageRoute.indexOf("const traceListPromise =")
    );
    assert.doesNotMatch(
        widgetQuerySource,
        /listSpans\(/u,
        "compaction widgets must use OpenLIT's fixed structured queries; listSpans remains limited to the separate recent-attempt list"
    );
    assert.match(usageRoute, /async function readRecentAttempts\(/u);
    assert.match(
        usageRoute,
        /import \{ runUsageQuery \} from "@\/lib\/autodev\/usage-query-scheduler"/u,
        "patch 76 must use one process-wide Usage query scheduler"
    );
    assert.match(usageRoute, /runUsageQuery\(\(\) => runWidgetQuery/u);
    assert.match(usageRoute, /runUsageQuery\(\(\) =>\s*fetchVariableAllowedValues/u);
    assert.match(usageRoute, /runUsageQuery\(\(\) => adapter\.listSpans/u);
    assert.match(usageRoute, /readGitUsageWidgets\(selection, timeRange, runUsageQuery\)/u);
    const usageScheduler = readFileSync(join(directory, "src/client/src/lib/autodev/usage-query-scheduler.ts"), "utf8");
    assert.match(usageScheduler, /USAGE_QUERY_CONCURRENCY = 8/u);
    assert.match(usageScheduler, /queue\.shift\(\)/u);
    const usageSchedulerTests = readFileSync(join(directory, "src/client/src/__tests__/lib/autodev/usage-query-scheduler.test.ts"), "utf8");
    assert.match(usageSchedulerTests, /overlapping Usage batches/u);
    assert.match(usageSchedulerTests, /toBeLessThanOrEqual\(USAGE_QUERY_CONCURRENCY\)/u);
    assert.match(usageSchedulerTests, /starts\)\.toEqual\(Array\.from/u);
    const usageSessionRoute = readFileSync(join(directory, "src/client/src/app/api/autodev/usage/session/route.ts"), "utf8");
    assert.match(usageSessionRoute, /SESSION_USAGE_SCHEMA = "autodev-openlit-session-usage-v8"/u);
    assert.match(usageSessionRoute, /fn: "min", field: "Timestamp", as: "first_called_at"/u);
    assert.match(usageSessionRoute, /fn: "elapsed", as: "elapsed_ms"/u);
    assert.match(usageSessionRoute, /ACP_ACTIVITY_FIELDS, "running_ms"\]/u);
    // Patch 88: a session's gateway tool calls and recorded skill reads are
    // session-wide breakdowns, independent of the producer the page reads.
    assert.match(usageSessionRoute, /groupBy: \["span:autodev\.mcp\.server", "span:gen_ai\.tool\.name", "StatusCode"\]/u);
    // Patch 95: only aggregates that survive folding the outcomes together.
    assert.match(usageSessionRoute, /fn: "sum", field: "duration", as: "total_seconds"/u);
    assert.match(usageSessionRoute, /fn: "max", field: "duration", as: "slowest_seconds"/u);
    assert.match(usageSessionRoute, /groupBy: \["span:autodev\.skill\.name", "span:autodev\.skill\.event"\]/u);
    assert.match(usageSessionRoute, /toolCalls,\s*toolElapsedMs,\s*skillReads,/u);
    assert.match(usageSessionRoute, /runUsageQuery\(\(\) =>\s*adapter\.listSpans/u);
    assert.match(usageSessionRoute, /runUsageQuery\(\(\) =>\s*adapter\.aggregateSpans/u);
    assert.match(
        usageSessionRoute,
        /const filters: NormalizedFilter\[\] = \[/u,
        "the shared session filters must be typed before passing them to listSpans and aggregateSpans"
    );
    assert.match(usageSessionRoute, /key: "autodev\.session\.id"[\s\S]*?value: sessionId/u);
    assert.match(usageSessionRoute, /limit: limit \+ 1/u);
    assert.match(usageSessionRoute, /MAX_SESSION_SPAN_LIMIT = 200/u);
    assert.match(usageSessionRoute, /DEFAULT_SESSION_SPAN_LIMIT = 50/u);
    assert.match(usageSessionRoute, /MAX_SESSION_SPAN_OFFSET = 100_000/u);
    assert.match(usageSessionRoute, /sort: \[\{ field: "Timestamp", direction: sortDirection \}\]/u);
    assert.match(usageSessionRoute, /offset \+ pageRows\.length < total/u);
    assert.match(usageSessionRoute, /rawRows\.length > limit/u);
    assert.match(usageSessionRoute, /hasMore/u);
    assert.match(usageSessionRoute, /estimatedCostUsd/u);
    assert.match(usageSessionRoute, /fn: "count", as: "total"/u);
    assert.doesNotMatch(
        usageSessionRoute,
        /SELECT\s|sessionId\s*[:,]\s*sessionId|spanAttributes\s*:/u,
        "the session lookup must not use raw SQL, echo the session ID, or return raw span attributes"
    );
    for (const attribute of [
        "gen_ai.usage.input_tokens",
        "gen_ai.usage.output_tokens",
        "gen_ai.usage.cache_read.input_tokens",
        "gen_ai.usage.cost",
        "gen_ai.conversation.id",
        "autodev.compaction.provider"
    ]) {
        assert.ok(usageSessionRoute.includes(attribute), `patch 77 must whitelist ${attribute} in the session span summary`);
    }
    // The retired request-kind attribute has no producer: the compaction
    // signal the Runtime publishes is its own span now, and the summary
    // carries the provider that ran it.
    assert.ok(!usageSessionRoute.includes("autodev.request_kind"), "the session span summary must not carry the retired request-kind attribute");
    const usageSessionTests = readFileSync(join(directory, "src/client/src/__tests__/app/api/autodev/usage/session/route.test.ts"), "utf8");
    assert.match(usageSessionTests, /autodev-openlit-session-usage-v8/u);
    assert.match(usageSessionTests, /autodev\.session\.id/u);
    assert.match(usageSessionTests, /private prompt content/u);
    assert.match(usageSessionTests, /status: "unavailable"/u);
    assert.match(usageSessionTests, /hasMore/u);
    assert.match(usageSessionTests, /estimatedCostUsd/u);
    assert.match(usageSessionTests, /body\.total/u);
    assert.match(usageSessionTests, /offset: 200/u);
    assert.match(usageSessionTests, /sortDirection: "asc"/u);
    assert.match(usageSessionTests, /expect\(body\.hasMore\)\.toBe\(false\)/u);
    const middlewareAuth = readFileSync(join(directory, "src/client/src/middleware/check-auth.ts"), "utf8");
    assert.match(
        middlewareAuth,
        /pathname === "\/api\/autodev\/usage\/session"/u,
        "the fixed session route must reach its own dedicated Usage bearer check"
    );
    const usageApiSource = readFileSync(join(directory, "src/client/src/lib/autodev/usage-api.ts"), "utf8");
    const usageVariableIds = usageApiSource.slice(usageApiSource.indexOf("USAGE_VARIABLE_IDS"), usageApiSource.indexOf("] as const"));
    assert.doesNotMatch(usageVariableIds, /"session"/u, "session IDs must not become Usage filter dimensions");
    const usageRouteTests = readFileSync(join(directory, "src/client/src/__tests__/app/api/autodev/usage/route.test.ts"), "utf8");
    assert.match(usageRouteTests, /autodev-openlit-usage-v7/u);
    assert.match(usageRouteTests, /git-commits-over-time/u);
    assert.doesNotMatch(usageRouteTests, /autodev-openlit-usage-v3/u, "the upstream API tests must not preserve a v3 compatibility expectation");
    assert.match(usageRouteTests, /expect\(response\.status\)\.toBe\(200\)/u);
    assert.match(usageRouteTests, /const lookups = mockFetchVariableAllowedValues\.mock\.calls/u);
    assert.match(usageRouteTests, /scope: "span"/u);
    assert.match(usageRouteTests, /autodev-chatgpt-mcp/u);
    const variableLookup = readFileSync(join(directory, "src/client/src/lib/platform/dashboard-variables/distinct-values.ts"), "utf8");
    assert.match(variableLookup, /filters: req\.filters/u, "bounded filter lookup must carry service scope into the source adapter");

    // Dropped tables must be dropped on existing installs, not left behind.
    const dropAuthoring = readFileSync(join(directory, "src/client/src/clickhouse/migrations/drop-dashboard-authoring-migration.ts"), "utf8");
    for (const table of ["openlit_board", "openlit_folder", "openlit_widget", "openlit_board_widget"]) {
        assert.match(dropAuthoring, new RegExp(`DROP TABLE IF EXISTS ${table}`), `${table} must be dropped from existing installs`);
    }

    const boardMigrations = readFileSync(join(directory, "src/client/src/clickhouse/migrations/index.ts"), "utf8");
    assert.doesNotMatch(
        boardMigrations,
        /CreateCustomDashboardsMigration|AddBoardVariablesColumnMigration/u,
        "no migration may create the removed board-authoring tables"
    );
    assert.match(
        boardMigrations,
        /await DropDashboardAuthoringMigration\(databaseConfigId\);/u,
        "the drop migration must run with the other product-removal drops"
    );

    // The Prompt Hub's tables are the product's storage, and the fork's own
    // convention is that a removed product's tables are dropped on existing
    // installs. A subtraction that deletes the pages and the API but leaves
    // the tables behind leaves a store with no owner: something that believes
    // it is looking at prompts can still read rows out of it.
    const dropPrompt = readFileSync(join(directory, "src/client/src/clickhouse/migrations/drop-prompt-migration.ts"), "utf8");
    for (const table of ["openlit_prompts", "openlit_prompt_versions", "openlit_prompt_version_downloads"]) {
        assert.match(dropPrompt, new RegExp(`DROP TABLE IF EXISTS ${table}`), `${table} must be dropped from existing installs`);
    }
    assert.match(
        boardMigrations,
        /await DropPromptMigration\(databaseConfigId\);/u,
        "the prompt drop migration must run with the other product-removal drops"
    );
    assert.doesNotMatch(boardMigrations, /CreatePromptMigration/u, "no migration may create the removed Prompt Hub tables");

    // The Agents Hub's tables are the product's storage, and its API was the
    // only thing that ever read them: the fork had no Agents Hub page, nothing
    // called /api/agents, and the fork's own materializer cron was never
    // registered. The tables are dropped for the same reason the prompt tables
    // are: storage with no owner is still a place something can read rows from.
    const dropAgents = readFileSync(join(directory, "src/client/src/clickhouse/migrations/drop-agents-migration.ts"), "utf8");
    for (const table of ["openlit_agents_summary", "openlit_agent_versions"]) {
        assert.match(dropAgents, new RegExp(`DROP TABLE IF EXISTS ${table}`), `${table} must be dropped from existing installs`);
    }
    assert.match(
        boardMigrations,
        /await DropAgentsMigration\(databaseConfigId\);/u,
        "the agents drop migration must run with the other product-removal drops"
    );
    assert.doesNotMatch(
        boardMigrations,
        /CreateAgentsSummaryMigration|CreateAgentVersionsMigration/u,
        "no migration may create the removed Agents Hub tables"
    );
    assertPathsRemoved(
        directory,
        [
            "src/client/src/app/api/agents/route.ts",
            "src/client/src/app/api/agents/materialize/route.ts",
            "src/client/src/lib/platform/agents/snapshot.ts",
            "src/client/src/lib/platform/agents/materialize.ts",
            "src/client/src/lib/platform/agents/table-details.ts",
            "src/client/src/types/agents.ts",
            "src/client/scripts/agents/materialize.js"
        ],
        "OpenLIT Agents Hub subtraction"
    );

    // The coding-agents surface is retained and must keep working: the fork's
    // observability pages read it, and it reads otel_traces, not the tables the
    // Agents Hub owned.
    assertPathsSurvive(
        directory,
        [
            "src/client/src/app/api/coding-agents/sessions/route.ts",
            "src/client/src/app/api/coding-agents/users/route.ts",
            "src/client/src/lib/platform/coding-agents/source.ts"
        ],
        "the retained coding-agents surface"
    );

    // The OpenAPI spec ships in the image (it is served from `public/`), so a
    // path it lists is a route the product claims to have. Every path below
    // answers 404 in the deployed image: the prompt routes went with the Prompt
    // Hub, the chat routes with the fork's Chat product, and the rule-engine
    // and controller routes with earlier subtractions. A spec that advertises a
    // 404 is a second answer to "what routes does this product serve", and it
    // is the wrong one.
    const openapi = readFileSync(join(directory, "src/client/public/openapi.yaml"), "utf8");
    for (const route of [
        "/api/prompt",
        "/api/prompt/get",
        "/api/prompt/get-compiled",
        "/api/prompt/improve",
        "/api/rule-engine/evaluate",
        "/api/controller/poll",
        "/api/chat/improvement/{spanId}",
        "/api/chat/config",
        "/api/chat/conversation",
        "/api/chat/conversation/{id}",
        "/api/chat/message",
        "/api/chat/message/execute",
        "/api/chat/message/save-widget",
        "/api/chat/usage"
    ]) {
        assert.doesNotMatch(
            openapi,
            new RegExp(`^ {2}${route.replaceAll(/[{}/]/gu, String.raw`\$&`)}:`, "mu"),
            `the shipped OpenAPI spec must not advertise ${route}, which the product does not serve`
        );
    }
    assert.match(openapi, /^ {2}\/api\/telemetry\/trace:/mu, "the spec must still advertise the routes the product serves");

    // The Vault administration product is gone; its read paths are not.
    assertPathsRemoved(
        directory,
        [
            "src/client/src/app/(playground)/vault/page.tsx",
            "src/client/src/components/(playground)/vault/form.tsx",
            "src/client/src/components/(playground)/vault/header.tsx",
            "src/client/src/app/api/vault/route.ts",
            "src/client/src/app/api/vault/get/route.ts",
            "src/client/src/app/api/vault/[id]/route.ts"
        ],
        "Vault administration removal"
    );
    assert.equal(
        existsSync(join(directory, "src/client/src/app/api/vault/get-secrets/route.ts")),
        true,
        "the SDK read endpoint backs both bundled OpenLIT SDKs and must survive"
    );

    const vaultModule = readFileSync(join(directory, "src/client/src/lib/platform/vault/index.ts"), "utf8");
    assert.doesNotMatch(vaultModule, /export async function deleteSecret/u, "nothing may delete a secret once the admin API is gone");
    for (const reader of ["getSecrets", "getSecretsFromDatabaseId", "getSecretById", "upsertSecret"]) {
        assert.match(vaultModule, new RegExp(String.raw`export async function ${reader}\b`), `${reader} is load-bearing and must be kept`);
    }

    const vaultSidebar = readFileSync(join(directory, "src/client/src/constants/sidebar.tsx"), "utf8");
    assert.doesNotMatch(vaultSidebar, /"\/vault"/u, "no sidebar entry may link to a page that no longer exists");

    const vaultRoutes = readFileSync(join(directory, "src/client/src/constants/route.ts"), "utf8");
    assert.doesNotMatch(vaultRoutes, /"\/api\/vault",|"\/api\/vault\/",/u, "the Vault write routes must leave the demo-account restriction lists");
    assert.match(vaultRoutes, /"\/api\/vault\/get-secrets"/u, "the SDK read endpoint must stay reachable without a session token");

    const vaultMiddleware = readFileSync(join(directory, "src/client/src/middleware.ts"), "utf8");
    assert.doesNotMatch(vaultMiddleware, /"\/vault/u, "the removed page must leave the middleware matcher list");

    // Removing the list API removes the evaluation screen's ability to pick or
    // create a judge credential. It must say so rather than render an empty
    // picker, and it must keep round-tripping a credential that already exists.
    const evaluationConfig = readFileSync(join(directory, "src/client/src/components/(playground)/evaluations/evaluation-configuration.tsx"), "utf8");
    assert.doesNotMatch(evaluationConfig, /\/api\/vault\/get/u, "the evaluation screen must not call the deleted Vault list route");
    assert.match(evaluationConfig, /vaultId,/u, "an already-configured judge credential must still round-trip on save");
    // `dashboards_total` counted a table nothing writes; reporting it would
    // have sent a frozen number to PostHog forever.
    const snapshot = readFileSync(join(directory, "src/client/src/lib/platform/telemetry-snapshot/index.ts"), "utf8");
    assert.doesNotMatch(snapshot, /dashboards_total/u, "the telemetry snapshot must not count the removed board table");

    // The typed source binding and its SQL-safety rule survive: only the
    // board editor went away.
    const distinctValues = readFileSync(join(directory, "src/client/src/lib/platform/dashboard-variables/distinct-values.ts"), "utf8");
    assert.match(distinctValues, /planAndDistinctValues|adapter\.distinctValues/u, "distinct-values binding must use the typed adapter method");
    assert.doesNotMatch(
        distinctValues,
        /\$\{req\.key\}|\$\{.*\.key\}.*SELECT/u,
        "distinct-values binding must never compose SQL with user-controlled keys"
    );

    // The fork's agents workspace duplicated the AutoDev Console's Agents
    // surface and is gone; the data plane it fed is not.
    assertPathsRemoved(
        directory,
        [
            "src/client/src/app/(playground)/agents/page.tsx",
            "src/client/src/app/(playground)/agents/[agentKey]/page.tsx",
            "src/client/src/components/(playground)/agents/agent-scope-provider.tsx",
            "src/client/src/components/(playground)/coding-agents/coding-agent-detail.tsx"
        ],
        "duplicate-agents-shell removal"
    );
    assert.equal(
        existsSync(join(directory, "src/client/src/components/(playground)/observability/agent-scope-provider.tsx")),
        true,
        "the agent scope provider moved to its only surviving consumer"
    );
    assert.equal(
        existsSync(join(directory, "src/client/src/app/api/agents/materialize/route.ts")),
        false,
        "the materialize cron goes with the Agents Hub: it refreshed tables nothing reads"
    );

    const agentsMiddleware = readFileSync(join(directory, "src/client/src/middleware.ts"), "utf8");
    assert.doesNotMatch(agentsMiddleware, /"\/agents/u, "the removed agents page must leave the middleware matcher list");

    const scopeConsumer = readFileSync(join(directory, "src/client/src/components/(playground)/observability/signal-list.tsx"), "utf8");
    assert.match(scopeConsumer, /observability\/agent-scope-provider/u, "signal-list must import the provider from its owning namespace");

    // Documentation chrome and account-scoped preferences are gone; the
    // surfaces AutoDev still owns stay.
    assertPathsRemoved(
        directory,
        [
            "src/client/src/app/(playground)/openapi-spec/page.tsx",
            "src/client/src/app/(playground)/settings/profile/page.tsx",
            "src/client/src/components/(playground)/api-keys/api-reference.tsx",
            "src/client/src/components/(playground)/coding-agents/coding-sessions-tab.tsx",
            "src/client/src/components/(playground)/coding-agents/coding-users-tab.tsx"
        ],
        "docs/account-surface removal"
    );

    const apiKeyNav = readFileSync(join(directory, "src/client/src/constants/sidebar.tsx"), "utf8");
    assert.doesNotMatch(apiKeyNav, /"\/openapi-spec"|"\/settings\/profile"/u, "the sidebar must not link to surfaces that no longer exist");

    // Sharing a database config with another user is not a product concept:
    // there is a single operator. The share dialog, its API, the invited-user
    // storage and the per-user edit/delete/share grants all go with it.
    assertPathsRemoved(
        directory,
        [
            "src/client/src/components/(playground)/database-config/share-dialog.tsx",
            "src/client/src/components/(playground)/database-config/database-config-tabs.tsx",
            "src/client/src/app/api/db-config/share/route.ts",
            "src/client/src/app/(playground)/settings/database-config/page.tsx"
        ],
        "database-config sharing removal"
    );

    // The header's "add a datasource" control is the only way to create a
    // config from anywhere in the shell, so it must land on the real form
    // rather than on the page this patch deletes.
    const datasourceSwitch = readFileSync(join(directory, "src/client/src/components/(playground)/sidebar/database-config-switch.tsx"), "utf8");
    assert.doesNotMatch(datasourceSwitch, /\/settings\/database-config/u, "the header must not link to the deleted settings page");
    assert.match(datasourceSwitch, /href="\/connectors\?type=clickhouse"/u, "adding a datasource must deep-link to the ClickHouse connector form");
    const connectorsPage = readFileSync(join(directory, "src/client/src/components/(playground)/connectors/connectors-page.tsx"), "utf8");
    assert.match(connectorsPage, /useSearchParams\(\)/u, "the connectors page must read ?type= so the header link can open a form");

    // The storage went with the product: no invited-user table, and no grant
    // columns on the user<->config link.
    const prismaSchema = readFileSync(join(directory, "src/client/prisma/schema.prisma"), "utf8");
    assert.doesNotMatch(prismaSchema, /DatabaseConfigInvitedUser/u, "the invited-user queue must not survive in the schema");
    assert.doesNotMatch(prismaSchema, /\bcanShare\b|\bcanEdit\b|\bcanDelete\b/u, "per-user edit/delete/share grants must not survive in the schema");
    const sharingMigration = join(directory, "src/client/prisma/migrations/20260820100000_drop_database_config_sharing/migration.sql");
    assert.equal(existsSync(sharingMigration), true, "existing installs need a migration that drops the sharing storage");
    const sharingSql = readFileSync(sharingMigration, "utf8");
    assert.match(sharingSql, /DROP TABLE IF EXISTS "DatabaseConfigInvitedUser"/u);
    for (const column of ["canShare", "canEdit", "canDelete"]) {
        assert.match(sharingSql, new RegExp(`DROP COLUMN "${column}"`), `${column} must be dropped from existing installs`);
    }

    // The organisation RBAC layer was three stubs that took a permission and
    // returned null. A gate that authorizes nothing must not be left reading
    // like one.
    assert.equal(
        existsSync(join(directory, "src/client/src/lib/rbac/current.ts")),
        false,
        "the no-op organisation permission module must not survive"
    );
    for (const route of [
        "src/client/src/app/api/db-config/route.ts",
        "src/client/src/app/api/providers/route.ts",
        "src/client/src/app/api/api-key/route.ts"
    ]) {
        const source = readFileSync(join(directory, route), "utf8");
        assert.doesNotMatch(source, /OrganisationPermission/u, `${route} must not call a permission gate that cannot refuse`);
    }

    // The prompt route was the fourth member of that list, and it left by a
    // different door: the whole Prompt Hub product was subtracted, so there is
    // no route left to gate. A read of a deleted file would have failed the
    // suite for the wrong reason, and the prompt API is the one AutoDev's
    // console does not use.
    assertPathsRemoved(directory, ["src/client/src/app/api/prompt/route.ts"], "OpenLIT Prompt Hub subtraction");

    // Ownership replaces grants: the caller's own link is the check now, and it
    // must refuse a config that is not the caller's.
    const databaseConfigModule = readFileSync(join(directory, "src/client/src/lib/db-config.ts"), "utf8");
    assert.doesNotMatch(
        databaseConfigModule,
        /shareDBConfig|moveSharedDBConfigToDBUser|checkPermissionForDbAction/u,
        "the sharing and grant-gate functions must be gone from the db-config owner"
    );
    assert.match(databaseConfigModule, /async function requireOwnedDBConfig\(/u, "mutating a config must be gated on ownership");

    // AutoDev is single-operator: there is no login, so a route that resolves
    // identity from a NextAuth session can never pass. The provider/model
    // routes did exactly that while their sibling `/api/providers` used the
    // canonical single-user accessor, and the Manage models tab answered 401.
    //
    // Patch 61 answered the larger problem: those routes were a second
    // authority over the provider and model catalog, and nothing called them.
    // They are gone, so the assertion is that they stay gone rather than that
    // they resolve identity the canonical way.
    assertPathsRemoved(
        directory,
        [
            "src/client/src/app/api/providers/models/route.ts",
            "src/client/src/app/api/providers/models/import/route.ts",
            "src/client/src/app/api/providers/models/export/route.ts",
            "src/client/src/app/api/providers/models/cleanup/route.ts",
            "src/client/src/app/api/providers/models/debug/route.ts"
        ],
        "provider and model administration removal"
    );
    assert.doesNotMatch(
        readFileSync(join(directory, "src/client/src/app/api/providers/route.ts"), "utf8"),
        /GET \/api\/providers\/providers/u,
        "the doc comment naming the wrong path is what misled both callers"
    );
    const evaluationConfig_ = readFileSync(
        join(directory, "src/client/src/components/(playground)/evaluations/evaluation-configuration.tsx"),
        "utf8"
    );
    assert.doesNotMatch(
        evaluationConfig_,
        /"\/api\/providers\/providers"/u,
        "the evaluation configuration must not request a nonexistent provider route"
    );

    // Console Usage is the canonical cost overview. OpenLIT's internal batch
    // annotation engine remains, but its separate Cost/Pricing UI is gone.
    assertPathsRemoved(
        directory,
        [
            "src/client/src/app/(playground)/costs/page.tsx",
            "src/client/src/app/(playground)/pricing/page.tsx",
            "src/client/src/app/(playground)/dashboard/costs/index.tsx",
            "src/client/src/app/(playground)/dashboard/costs/auto-pricing-runs.tsx",
            "src/client/src/app/(playground)/dashboard/costs/cost-per-time.tsx",
            "src/client/src/app/(playground)/dashboard/costs/number-stats.tsx",
            "src/client/src/app/(playground)/dashboard/costs/optimization-charts.tsx",
            "src/client/src/app/(playground)/dashboard/costs/usage-charts.tsx",
            "src/client/src/components/(playground)/costs/costs-analytics.tsx",
            "src/client/src/components/(playground)/costs/costs-auto-pricing-banner.tsx",
            "src/client/src/components/(playground)/costs/costs-configuration.tsx",
            "src/client/src/components/(playground)/costs/manage-models-section.tsx",
            "src/client/src/components/(playground)/models/model-editor-panel.tsx",
            "src/client/src/components/(playground)/models/model-list-sidebar.tsx",
            "src/client/src/components/(playground)/models/provider-editor-dialog.tsx",
            "src/client/src/components/(playground)/models/sdk-usage-dialog.tsx",
            "src/client/src/app/api/pricing/[spanId]/route.ts",
            "src/client/src/app/api/pricing/config/route.ts",
            "src/client/src/app/api/pricing/cron-analytics/route.ts",
            "src/client/src/app/api/pricing/export/[dbConfigId]/route.ts",
            "src/client/src/app/api/pricing/guidance/route.ts",
            "src/client/src/lib/platform/pricing/cron-analytics.ts",
            "src/client/src/lib/platform/pricing/export.ts",
            "src/client/src/lib/platform/pricing/guidance.ts"
        ],
        "duplicate Costs/Pricing UI removal"
    );
    // The Console is the only Memory operator UI. Keep generic connector APIs,
    // but retire the page-specific same-origin proxies.
    assertPathsRemoved(
        directory,
        ["src/client/src/app/(playground)/memory/page.tsx", "src/client/src/components/(playground)/memory/memory-page.tsx"],
        "standalone Memory page removal"
    );
    assertPathsRemoved(
        directory,
        [
            "src/client/src/app/api/memory/[id]/actions/route.ts",
            "src/client/src/__tests__/app/api/memory/[id]/actions/route.test.ts",
            "src/client/src/app/api/memory/cohorts/route.ts",
            "src/client/src/__tests__/app/api/memory/cohorts/route.test.ts",
            "src/client/src/app/api/memory/experiences/[id]/outcomes/route.ts",
            "src/client/src/__tests__/app/api/memory/experiences/[id]/outcomes/route.test.ts",
            "src/client/src/app/api/memory/experiences/[id]/session-outcome/route.ts",
            "src/client/src/__tests__/app/api/memory/experiences/[id]/session-outcome/route.test.ts",
            "src/client/src/app/api/memory/session-cohorts/route.ts",
            "src/client/src/__tests__/app/api/memory/session-cohorts/route.test.ts",
            "src/client/src/app/api/memory/experiences/[id]/use-assessments/route.ts",
            "src/client/src/__tests__/app/api/memory/experiences/[id]/use-assessments/route.test.ts",
            "src/client/src/app/api/memory/use-cohorts/route.ts",
            "src/client/src/__tests__/app/api/memory/use-cohorts/route.test.ts"
        ],
        "retired OpenLIT Memory proxy routes"
    );
    assert.equal(
        existsSync(join(directory, "src/client/src/components/(playground)/memory")),
        false,
        "OpenLIT Memory UI-only components must be removed after Console parity"
    );
    const openlitMemorySidebar = readFileSync(join(directory, "src/client/src/constants/sidebar.tsx"), "utf8");
    assert.doesNotMatch(openlitMemorySidebar, /link:\s*"\/memory"/u, "the OpenLIT shell must not link to its retired Memory page");
    const openlitMemoryMiddleware = readFileSync(join(directory, "src/client/src/middleware.ts"), "utf8");
    assert.doesNotMatch(openlitMemoryMiddleware, /"\/memory"/u, "the retired Memory page must not remain in middleware matchers");
    const openlitMemoryBreadcrumbs = readFileSync(join(directory, "src/client/src/utils/breadcrumbs.ts"), "utf8");
    assert.doesNotMatch(openlitMemoryBreadcrumbs, /regex:\s*\/\^\\\/memory/u, "the retired Memory page must not retain route metadata");
    const retainedMemoryApi = readFileSync(join(directory, "src/client/src/app/api/memory/route.ts"), "utf8");
    assert.match(retainedMemoryApi, /queryProjectMemories/u, "OpenLIT's backend Memory connector API remains available");

    // Settings is not a canonical Console resource. Remove its pages, redirects,
    // shell and API-key management UI. Keep the key-store operations as direct
    // REST provisioning and server-side auth for retained integration APIs.
    assertPathsRemoved(
        directory,
        [
            "src/client/src/app/(playground)/settings/page.tsx",
            "src/client/src/app/(playground)/settings/layout.tsx",
            "src/client/src/app/(playground)/settings/api-keys/page.tsx",
            "src/client/src/app/(playground)/settings/evaluation/page.tsx",
            "src/client/src/app/(playground)/evaluations/settings/page.tsx",
            "src/client/src/components/(playground)/api-keys/manage.tsx",
            "src/client/src/components/(playground)/api-keys/generate.tsx",
            "src/client/src/constants/settings.ts",
            "src/client/src/types/api-key.ts"
        ],
        "redundant Settings surface removal"
    );
    const openlitSettingsSidebar = readFileSync(join(directory, "src/client/src/constants/sidebar.tsx"), "utf8");
    assert.doesNotMatch(
        openlitSettingsSidebar,
        /title:\s*"Settings"|link:\s*"\/settings/u,
        "the OpenLIT shell must not expose generic Settings navigation"
    );
    const openlitSettingsMiddleware = readFileSync(join(directory, "src/client/src/middleware.ts"), "utf8");
    assert.doesNotMatch(openlitSettingsMiddleware, /"\/settings(?:\/|")/u, "removed Settings routes must not remain in the middleware surface");
    const openlitSettingsBreadcrumbs = readFileSync(join(directory, "src/client/src/utils/breadcrumbs.ts"), "utf8");
    assert.doesNotMatch(
        openlitSettingsBreadcrumbs,
        /regex:\s*\/\^\\\/settings|regex:\s*\/\^\\\/evaluations\\\/settings/u,
        "removed Settings aliases must not retain route/breadcrumb configuration"
    );
    assertPathsSurvive(
        directory,
        ["src/client/src/app/api/api-key/route.ts", "src/client/src/app/api/api-key/[id]/route.ts"],
        "remains the REST API-key provisioning surface"
    );
    assertPathsSurvive(
        directory,
        [
            "src/client/src/lib/platform/api-keys/index.ts",
            "src/client/src/lib/platform/evaluation/offline-auth.ts",
            "src/client/src/lib/platform/vault/index.ts",
            "src/client/src/helpers/server/sdk-intelligence.ts"
        ],
        "remains a server-side API-key authentication consumer"
    );
    assertPathsSurvive(directory, ["src/client/src/app/api/pricing/auto/route.ts"], "must remain for internal scheduled price annotation");
    // There is no user-facing raw SQL/query-builder product: board authoring is
    // removed, the generic preview API is gone, and the remaining widget runner
    // is called only with the server-owned Usage seed.
    const clientSource = join(directory, "src/client");
    const userFacingUiModules = clientSourceModules(clientSource).filter(
        (path) => path.startsWith("app/(playground)/") || path.startsWith("components/(playground)/")
    );
    const arbitraryQueryUi = userFacingUiModules.filter((path) =>
        /raw\s+sql|sql\s+(?:editor|query|statement)|(?:query|widget)\s+builder|custom\s+query/iu.test(
            readFileSync(join(clientSource, "src", path), "utf8")
        )
    );
    assert.deepEqual(arbitraryQueryUi, [], "user-facing OpenLIT pages/components must not expose raw SQL or query-builder authoring");
    assert.equal(
        existsSync(join(directory, "src/client/src/app/api/manage-dashboard")),
        false,
        "the arbitrary dashboard widget/query preview API must remain removed"
    );
    const fixedUsageRoute = readFileSync(join(directory, "src/client/src/app/api/autodev/usage/route.ts"), "utf8");
    assert.match(
        fixedUsageRoute,
        /runWidgetQuery\(seedWidget,/u,
        "the only retained widget execution surface must use a server-owned seeded definition"
    );

    for (const dashboardPath of [
        "src/client/src/app/(playground)/dashboard/llm/number-stats.tsx",
        "src/client/src/app/(playground)/dashboard/llm/data-charts.tsx",
        "src/client/src/app/(playground)/dashboard/evaluations/number-stats.tsx"
    ]) {
        assert.doesNotMatch(
            readFileSync(join(directory, dashboardPath), "utf8"),
            /(?:total_usage_cost|average_usage_cost|total_cost|Cost by Environment|Cost by application|api\/telemetry\/llm\/cost)/u,
            `${dashboardPath} must not duplicate cost analytics outside Console Usage`
        );
    }
    const openlitSidebar = readFileSync(join(directory, "src/client/src/constants/sidebar.tsx"), "utf8");
    assert.doesNotMatch(openlitSidebar, /link:\s*"\/costs"/u);
    const openlitMiddleware = readFileSync(join(directory, "src/client/src/middleware.ts"), "utf8");
    assert.doesNotMatch(openlitMiddleware, /"\/costs"|"\/pricing"/u);
    const costTraceDetail = readFileSync(join(directory, "src/client/src/components/(playground)/observability/trace-detail-page.tsx"), "utf8");
    assert.doesNotMatch(
        costTraceDetail,
        /api\/pricing|Recalculate Cost/u,
        "historical trace detail must not retain the OpenLIT price-mutation action"
    );

    // A framework error page is a document, not a message. Passing the body
    // through put a literal "<!DOCTYPE html>..." into every error toast.
    const apiUtilities = readFileSync(join(directory, "src/client/src/utils/api.ts"), "utf8");
    assert.match(apiUtilities, /\/\^\\s\*<\/\.test\(raw\)/u, "an HTML error body must not become the error message");

    // Neither the removed alias nor its former Costs destination belongs in
    // the OpenLIT shell after Usage becomes the canonical cost surface.
    assert.equal(
        existsSync(join(directory, "src/client/src/app/(playground)/manage-models/page.tsx")),
        false,
        "the vestigial /manage-models alias must be deleted"
    );
    const breadcrumbs = readFileSync(join(directory, "src/client/src/utils/breadcrumbs.ts"), "utf8");
    assert.doesNotMatch(breadcrumbs, /manage-models|\/costs|\/pricing/u, "breadcrumbs must not preserve removed Costs/Pricing routes");
    assert.doesNotMatch(
        readFileSync(join(directory, "src/client/src/middleware.ts"), "utf8"),
        /"\/manage-models"|"\/costs"|"\/pricing"/u,
        "the matcher must not retain deleted Costs/Pricing pages"
    );

    // The Rule Engine's last UI trace linked to /rule-engine/<id>, a route patch
    // 30 deleted, and was fed a `ruleContext` field nothing produces since. The
    // panel around it is genuine evaluation metadata, so the trace went, not the
    // panel.
    const requestEvaluations = readFileSync(join(directory, "src/client/src/components/(playground)/request/components/evaluations.tsx"), "utf8");
    assert.doesNotMatch(
        requestEvaluations,
        /rule-engine|RuleEngineInfo|ruleContext/u,
        "no link, component or prop may reference the removed Rule Engine"
    );
    assert.match(requestEvaluations, /EVALUATION_RUN_DETAILS/u, "the heading must name a run rather than the product that no longer exists");
    // ...and the panel must keep what is still real.
    for (const [what, pattern] of [
        ["the engine model", /meta\?\.model/u],
        ["manual/auto provenance", /meta\?\.source/u],
        ["context links, which point at a live route", /href=\{`\/context\/\$\{cid\}`\}/u]
    ] as const) {
        assert.match(requestEvaluations, pattern, `${what} must survive the removal of the rule trace`);
    }
    const messages = readFileSync(join(directory, "src/client/src/constants/messages/en.ts"), "utf8");
    assert.doesNotMatch(
        messages,
        /EVALUATION_RULE_ENGINE_DETAILS|EVALUATION_RULES_APPLIED/u,
        "the orphaned Rule Engine strings must not survive in the message catalog"
    );

    // Patch 37 deleted the agents page and left its sidebar entry, so primary
    // navigation sent every operator to a 404. The link audit is what found it,
    // after three others of the same shape got through by hand.
    const sidebarSource = readFileSync(join(directory, "src/client/src/constants/sidebar.tsx"), "utf8");
    assert.doesNotMatch(sidebarSource, /link:\s*["'`]?\/agents/u, "the sidebar must not link to a page patch 37 removed");
    assert.doesNotMatch(sidebarSource, /<Bot\b/u, "the Agents entry's icon import must go with it");
    const activeApp = readFileSync(join(directory, "src/client/src/utils/active-app.ts"), "utf8");
    assert.doesNotMatch(activeApp, /\/coding-agents|href: "\/agents"/u, "the header app resolver must not map a deleted route onto a deleted href");

    // Patch 43: the tenancy removal (32) left three request paths and one
    // allowlist entry pointing at routes it deleted. Each one either 404'd on
    // every mount or, worse, turned the failure into an empty list.
    const dataSources = readFileSync(join(directory, "src/client/src/components/(playground)/telemetry-source/data-sources-page.tsx"), "utf8");
    assert.doesNotMatch(dataSources, /\/organisation\/project\//u, "the datasource page must not branch a link onto the deleted project route");
    // Matched as a call, not a bare substring: the comment explaining the
    // removal names the route it removed.
    assert.doesNotMatch(
        dataSources,
        /fetch\(\s*["'`]\/api\/project\/environment/u,
        "the datasource dialog must not fetch the environment list patch 32 deleted"
    );
    assert.doesNotMatch(dataSources, /SignalRoutingSection/u, "the never-rendered signal routing section must go with its callers");
    const databaseConfigPage = readFileSync(
        join(directory, "src/client/src/components/(playground)/database-config/database-config-page.tsx"),
        "utf8"
    );
    assert.doesNotMatch(
        databaseConfigPage,
        /fetch\(\s*["'`]\/api\/project\/environment/u,
        "the database-config page must not fetch the environment list patch 32 deleted"
    );
    assert.match(
        readFileSync(join(directory, "src/client/src/constants/route.ts"), "utf8"),
        /DELETE:\s*\["\/api\/db-config", "\/api\/api-key"\]/u,
        "the demo-account DELETE restriction must not name /api/prompt-hub, which has no route"
    );

    // Patch 44: the removed products' route configs outlived the products, and
    // the logs signal linked to a detail page nobody ever created.
    assert.ok(
        existsSync(join(directory, "src/client/src/app/(playground)/telemetry/logs/[id]/page.tsx")),
        "the logs signal pushes getDetailHref() on row select and from the sheet's full-screen button; /telemetry/logs/<id> 404'd"
    );
    assert.doesNotMatch(
        readFileSync(join(directory, "src/client/src/utils/breadcrumbs.ts"), "utf8"),
        /\/dashboards|\/d\\\/|\\\/agents|\\\/coding-agents|\/settings\/profile|\/evaluations\/manual|\/home\$/u,
        "breadcrumb configs for pages that no longer exist must not outlive them"
    );
    assert.doesNotMatch(
        readFileSync(join(directory, "src/client/src/utils/active-app.ts"), "utf8"),
        /\/dashboards|\/onboarding/u,
        "the header app resolver must not special-case removed products"
    );
    assert.doesNotMatch(
        readFileSync(join(directory, "src/client/src/constants/route.ts"), "utf8"),
        /ONBOARDING_WHITELIST/u,
        "the onboarding whitelist gated nothing: check-auth computed it and never read the result"
    );
    assert.equal(
        existsSync(join(directory, "src/client/src/app/api/user/complete-onboarding/route.ts")),
        false,
        "the onboarding endpoint had no caller left"
    );
    assert.doesNotMatch(
        readFileSync(join(directory, "src/client/src/middleware/check-auth.ts"), "utf8"),
        /isOnboardingWhitelisted/u,
        "a computed-and-discarded onboarding branch is dead weight in the auth chain"
    );
    assert.doesNotMatch(
        readFileSync(join(directory, "src/client/src/middleware.ts"), "utf8"),
        /"\/memory"/u,
        "the retired standalone Memory page must not remain in config.matcher"
    );
    assert.doesNotMatch(
        readFileSync(join(directory, "src/client/src/components/(playground)/clickhouse-connectivity-wrapper.tsx"), "utf8"),
        /ALLOWED_CONNECTIVITY_ALERT/u,
        "the connectivity banner's page allowlist outlived the pages it named and hid the alert on the pages it described"
    );
    // The banner text claims ClickHouse-backed evaluations and platform features
    // are unavailable; the page that reports it has to be able to say so.
    const logDetail = readFileSync(join(directory, "src/client/src/components/(playground)/observability/log-detail-page.tsx"), "utf8");
    assert.match(
        logDetail,
        /const \{ data, fireRequest, isFetched, error \} = useFetchWrapper\(\)/u,
        "a failed request never reaches `data`; useFetchWrapper puts the message in `error`"
    );
    assert.match(logDetail, /const fetchError = error \?\? \(data as any\)\?\.err/u, "reading only data.err renders a blank page on a 503/500");
    assert.match(logDetail, /No log entry with this id/u, "a readable request that returns no record is not the same as an unreadable one");
    // The trace detail page had the same two defects: no `error` read, and a
    // title that settled on the raw span id over a permanently loading body.
    const traceDetail = readFileSync(join(directory, "src/client/src/components/(playground)/observability/trace-detail-page.tsx"), "utf8");
    assert.match(
        traceDetail,
        /const \{ data, fireRequest, isLoading, error, isFetched \} = useFetchWrapper\(\)/u,
        "the trace detail page cannot tell an unreadable span from a loading one without the hook's error and isFetched"
    );
    assert.match(
        traceDetail,
        /const fetchError = error \?\? \(data as any\)\?\.err/u,
        "a 500 on the span route never reaches `data`, so reading only data.err hides it"
    );
    assert.doesNotMatch(traceDetail, /: selectedSpanId;?\s*$/mu, "the title must not settle on the raw span id when the read failed");
    assert.match(
        traceDetail,
        /No trace with this id in the selected source and time range/u,
        "a readable request that returns no span is not the same as an unreadable one"
    );
    // The metric detail page never read `error` at all, so a failed read left
    // `points` empty and the summary reported "Loaded Points 0".
    const metricDetail = readFileSync(join(directory, "src/client/src/components/(playground)/observability/metric-detail-page.tsx"), "utf8");
    assert.match(
        metricDetail,
        /const \{ data, fireRequest, isFetched, error \} = useFetchWrapper\(\)/u,
        "the metric detail page cannot distinguish an unreadable metric from one with no points without the hook's error and isFetched"
    );
    assert.match(
        metricDetail,
        /No points for this metric in the selected source and time range/u,
        "an empty result and an unreadable one must say different things"
    );
    // `cost` is the only `type: "round"` mapping, and both of its consumers read
    // the value as-is, so the formatting belongs at the mapping.
    const traceMapping = readFileSync(join(directory, "src/client/src/helpers/client/trace.ts"), "utf8");
    const roundCase = /type === "round"\) \{([^}]*)\}/u.exec(traceMapping)?.[1] ?? "";
    assert.match(roundCase, /return String\(round\(/u, "round() must not be followed by a fixed precision that re-adds the trailing zeros");
    for (const site of [
        "src/client/src/components/(playground)/observability/trace-detail-page.tsx",
        "src/client/src/components/(playground)/observability/span-hierarchy-explorer.tsx"
    ]) {
        assert.doesNotMatch(
            readFileSync(join(directory, site), "utf8"),
            /\$\{[^}]*\.toFixed\(10\)\}/u,
            `${site} renders a currency with ten decimals while the rest of the client uses four`
        );
    }
    // StatCard carries nine callers, so the landing page's synthesized zeros and
    // its permanent Loading state were one component's fault, not nine.
    const statCard = readFileSync(join(directory, "src/client/src/components/(playground)/stat-card.tsx"), "utf8");
    assert.match(
        statCard,
        /const \{ data, isFetched, isLoading, error, fireRequest \} = useFetchWrapper\(\)/u,
        "a stat tile that never reads the hook's error cannot tell a failed read from a zero count"
    );
    const compactStatCard = statCard.replaceAll(/\s+/gu, " ");
    assert.doesNotMatch(
        compactStatCard,
        /pingStatus === "success"\) fetchData\(\)/u,
        "gating the read on a successful ping leaves the tile loading forever when the ping fails or never settles"
    );
    assert.match(
        statCard,
        /unreadable =\s*pingStatus === "failure" \|\| !!error \|\| \(isFetched && !data\)/u,
        "an unreadable count must be its own state, distinct from loading and from zero"
    );
    assert.match(statCard, />\s*Unavailable\s*</u, "the unreadable state must say so on the tile");
    assert.doesNotMatch(
        statCard,
        /doesPreviousDataKeyExist \? "" : "opacity-0"/u,
        "a hidden trend is still in the accessibility tree, so it must not be rendered at all"
    );
    // The ping is a pre-flight, not a precondition for the data. Twenty
    // components gated a fetch on `pingStatus === "success"`; with no connector
    // configured `/api/clickhouse` can hang, so the ping stays pending, the read
    // is never attempted, and the surface waits forever.
    for (const site of [
        "src/client/src/components/(playground)/stat-card.tsx",
        "src/client/src/components/(playground)/pie-chart-card.tsx",
        "src/client/src/components/(playground)/evaluations/evaluation-analytics.tsx"
    ]) {
        const source = readFileSync(join(directory, site), "utf8");
        assert.doesNotMatch(source, /pingStatus === "success"/u, `${site} must not gate its read on a ping that can never settle`);
        assert.match(source, /const unreadable =/u, `${site} must distinguish a failed read from an empty one`);
    }
    // `logs/` in the fork's .gitignore silently hid the new route directory.
    assert.match(
        readFileSync(join(directory, ".gitignore"), "utf8"),
        /!src\/client\/src\/app\/\*\*\/logs\//u,
        "the logs detail route directory must be un-ignored like its API siblings"
    );

    // The general link rules, run against the tree this patch set produced. A
    // path literal that outlived the product it pointed at is how the tenancy,
    // dashboard and agents residue survived review three times over.
    const deadLiterals = deadPathLiterals(join(directory, "src/client"));
    assert.deepEqual(deadLiterals, [], `these path literals resolve to no route in the applied tree:\n${deadLiterals.join("\n")}`);
    const ungated = pagesOutsideMiddleware(join(directory, "src/client"));
    assert.deepEqual(ungated, [], `these pages are outside src/middleware.ts config.matcher:\n${ungated.join("\n")}`);

    // ── The ping gate ─────────────────────────────────────────────────────────
    // `pingStatus === "success"` is a precondition on a pre-flight. With no
    // connector configured `/api/clickhouse` never settles, so every read gated
    // on it was never attempted and its surface waited forever.
    //
    // The scope is derived from the client tree, not transcribed: a literal list
    // would be green for the files it names and blind to any module added later,
    // which is how this gate survived across four patches.
    const clientSource_ = join(directory, "src/client/src");
    const modules = clientSourceModules(join(directory, "src/client"));
    assert.ok(modules.length > 200, `clientSourceModules must return the whole client tree, not a handful of files (got ${modules.length})`);

    const AFFORDANCE_GATES = new Set([
        // These decide whether to OFFER a write action. Hiding "New prompt" while
        // the connector is unreachable is correct; hiding the evidence that nothing
        // can be read is not.
        "components/(playground)/context/header.tsx"
    ]);
    const gatedReads = modules.filter((relativePath) => {
        const body = readFileSync(join(clientSource_, relativePath), "utf8");
        return body.includes('pingStatus === "success"') && !AFFORDANCE_GATES.has(relativePath.replaceAll("\\", "/"));
    });
    assert.deepEqual(gatedReads, [], `these modules gate a read on a ping that can never settle:\n${gatedReads.join("\n")}`);

    // Ungating is only half the change. A read that fails settles as zero rows,
    // so each surface that renders a count or an empty state must carry a third
    // state that says "unreadable" — distinct from loading and from zero.
    for (const site of [
        "components/(playground)/stat-card.tsx",
        "components/(playground)/pie-chart-card.tsx",
        "components/(playground)/request/grouped-table.tsx",
        "components/(playground)/observability/signal-records.tsx",
        "components/(playground)/observability/agent-loop-bar.tsx",
        "components/(playground)/observability/generation-health-bar.tsx",
        "components/(playground)/evaluations/evaluation-analytics.tsx",
        "app/(playground)/dashboard/evaluations/metrics-per-time.tsx",
        "app/(playground)/dashboard/llm/requests-per-time.tsx",
        "app/(playground)/dashboard/llm/token-charts.tsx",
        "app/(playground)/dashboard/vector/operations.tsx"
    ]) {
        const source = readFileSync(join(clientSource_, site), "utf8");
        // The surface must BRANCH on the state, not merely name it. A bare
        // identifier matches a renamed or unused declaration too, which is how a
        // guard ends up passing on code that reports an unreadable read as empty.
        assert.match(source, /unreadable\s*\?/u, `${site} computes an 'unreadable' state but never renders one`);
        assert.match(source, /\berror\b/u, `${site} computes an unreadable state without reading the hook's error`);
    }

    // The list and its own error banner are rendered by different components, so
    // "unavailable" and "nothing matched these filters" both rendered — the page
    // contradicted itself. The empty arm must defer to the failed read.
    const signalRecords = readFileSync(join(clientSource_, "components/(playground)/observability/signal-records.tsx"), "utf8");
    assert.match(signalRecords, /unreadable \? "Unavailable"/u, "an empty record list from a failed read must not claim no records matched");
    assert.match(
        readFileSync(join(clientSource_, "components/(playground)/observability/signal-list.tsx"), "utf8"),
        /unreadable=\{[^}]*\b(listError|error)\b/u,
        "signal-list must tell its record list when the read failed, not pass a constant"
    );

    // Every honest state needs the shared component to be able to say it, or each
    // surface grows its own second empty-state component.
    assert.match(
        readFileSync(join(clientSource_, "components/(playground)/intermediate-state.tsx"), "utf8"),
        /props\.children \?\? "No data to display"/u,
        'the nodata arm must accept an override, as the loading arm already does, or "No data" is the only word it can say'
    );

    // ── Chart time axes ────────────────────────────────────────────────────────
    // The telemetry reads return `request_time` as the full stored value
    // ("2026-10-05 20:18:07.020"). Drawn verbatim, six ticks collide into
    // "20:18:07.0202026-10-05 23:18:07.020" across a card's width. One shared
    // formatter owns the tick text so four charts cannot drift apart.
    const axisHelper = join(clientSource_, "helpers/client/chart-axis.ts");
    assert.ok(existsSync(axisHelper), "the chart tick formatter must exist; four time-series axes depend on it");
    assert.match(readFileSync(axisHelper, "utf8"), /export function formatTimeTick/u, "the shared tick formatter is the owner of the axis tick text");
    for (const site of [
        "app/(playground)/dashboard/llm/requests-per-time.tsx",
        "app/(playground)/dashboard/llm/token-charts.tsx",
        "app/(playground)/dashboard/evaluations/metrics-per-time.tsx"
    ]) {
        const source = readFileSync(join(clientSource_, site), "utf8");
        const compactSource = source.replaceAll(/\s+/gu, " ");
        const axes = compactSource.match(/<XAxis\s+dataKey="request_time"/gu) ?? [];
        assert.ok(axes.length > 0, `${site} is expected to draw a request_time axis; if it no longer does, this assertion is guarding nothing`);
        const formatted = source.match(/tickFormatter=\{formatTimeTick\}/gu) ?? [];
        assert.equal(
            formatted.length,
            axes.length,
            `${site} draws ${axes.length} request_time axis/axes but formats ${formatted.length} of them, so at least one still prints the raw stored timestamp`
        );
    }
}

/**
The fork's dead client modules are gone, and so are the dependency and the
unresolvable import that came with them.

`60-remove-dead-client-modules.patch` deletes six modules that nothing
imports any more, drops the Radix alert-dialog package the deleted dialog
owned, and removes a `tiny-cookie` import that no source file used and that
the manifest never declared. That import could not resolve: `tiny-cookie`
survived in the lockfile only as a stale entry, and the fork's own suite
installs from that lockfile, so nothing inside the fork could see the
break.

The dependency contract is checked against the patched tree rather than
against the patch's own diff, so a later patch that introduces an import
the lockfile does not install fails here as well.
*/
/**
The fork's ClickHouse client has to state its own request timeout.

The library's default was 30 seconds, and it was the reason the widest
Usage range reported no metrics: the queries at the back of the fan-out
were still running when the default ceiling fired, and the client closed
the socket on them. A ceiling the service inherits silently is a ceiling
nobody chose, and the Console's own client is written against the number
the service states -- so the two have to be the same number.
*/
function assertClickHouseRequestTimeoutStated(directory: string): void {
    const client = readFileSync(join(directory, "src/client/src/lib/platform/clickhouse/clickhouse-client.ts"), "utf8");
    assert.match(
        client,
        /request_timeout:\s*CLICKHOUSE_REQUEST_TIMEOUT_MS/u,
        "the ClickHouse client must state its own request timeout instead of inheriting the library default"
    );
    assert.match(
        client,
        new RegExp(`const CLICKHOUSE_REQUEST_TIMEOUT_MS = ${OPENLIT_QUERY_TIMEOUT_MS.toLocaleString("en-US").replaceAll(",", "_")};`, "u"),
        "the service's stated ceiling must be the number the Console's client is written against"
    );
    assert.match(
        client,
        /send_progress_in_http_headers:\s*1/u,
        "a ceiling above a minute needs the progress headers, or the connection is dropped while the query still works"
    );
}

function assertDockerfileBuildCacheOptimized(directory: string): void {
    const dockerfile = readFileSync(join(directory, "src/Dockerfile"), "utf8");
    const packageCopyIndex = dockerfile.indexOf("COPY ./client/package.json ./client/package-lock.json ./");
    const npmCiIndex = dockerfile.indexOf("npm ci ");
    const clientCopyIndex = dockerfile.indexOf("COPY ./client/ .");
    assert.ok(packageCopyIndex !== -1, "Dockerfile must copy lockfile manifests separately");
    assert.ok(npmCiIndex > packageCopyIndex, "Dockerfile must run npm ci after manifest copy");
    assert.ok(clientCopyIndex > npmCiIndex, "Dockerfile must install lockfile dependencies before copying client source");
    assert.match(dockerfile, /--mount=type=cache,[^\\\n]*target=\/root\/\.npm/u);
    assert.match(dockerfile, /--mount=type=cache,[^\\\n]*target=\/root\/\.cache\/prisma/u);
    assert.match(dockerfile, /--mount=type=cache,[^\\\n]*target=\/app\/client\/\.next\/cache/u);
    assert.doesNotMatch(dockerfile, /\b(?:rust|cargo|build-base)\b/u);
    const otelCopyIndex = dockerfile.indexOf("COPY --from=otel-downloader /tmp/otelcol-contrib /app/otel/otelcol-contrib");
    const builderCopyIndex = dockerfile.indexOf("COPY --from=builder");
    assert.ok(otelCopyIndex !== -1 && builderCopyIndex !== -1);
    assert.ok(otelCopyIndex < builderCopyIndex, "otelcol-contrib must be copied before volatile builder outputs");
    assert.equal(dockerfile.match(/apt-get update/gu)?.length ?? 0, 1, "final stage must run apt-get update only once");

    const dockerignore = readFileSync(join(directory, "src/.dockerignore"), "utf8");
    assert.match(dockerignore, /^client\/\*\*\/__tests__$/mu);
}

function assertDeadClientModulesRemoved(directory: string): void {
    assertPathsRemoved(
        directory,
        [
            "src/client/src/components/common/code-block.tsx",
            "src/client/src/components/ui/alert.tsx",
            "src/client/src/components/ui/alert-dialog.tsx",
            "src/client/src/lib/autodev/index.ts",
            "src/client/src/types/fleet-hub.ts",
            "src/client/src/utils/hooks/use-database-setup.ts"
        ],
        "dead client module removal"
    );

    const client = join(directory, "src/client");
    const manifest = JSON.parse(readFileSync(join(client, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    assert.equal(
        manifest.dependencies?.["@radix-ui/react-alert-dialog"],
        undefined,
        "the deleted alert dialog owned @radix-ui/react-alert-dialog; the dependency must go with it"
    );

    const lock = JSON.parse(readFileSync(join(client, "package-lock.json"), "utf8")) as { packages?: Record<string, unknown> };
    assert.equal(
        Object.hasOwn(lock.packages ?? {}, "node_modules/@radix-ui/react-alert-dialog"),
        false,
        "@radix-ui/react-alert-dialog must be absent from the lockfile's installed tree"
    );

    const hooksTest = readFileSync(join(client, "src/__tests__/utils/hooks/hooks.test.ts"), "utf8");
    assert.doesNotMatch(
        hooksTest,
        /from ["']tiny-cookie["']/u,
        "the hooks test must not import tiny-cookie; no source file uses cookies and the manifest never declared the package"
    );

    // The fork's own guard for these removals has to travel with the patch.
    assert.ok(
        existsSync(join(client, "src/__tests__/platform/dead-client-modules.test.ts")),
        "the fork must carry the test that keeps the dead client modules removed"
    );

    const audit = auditClientDependencies(client);
    assert.deepEqual(audit.unresolved, [], "every package the patched client imports must be installed by its lockfile");
    assert.deepEqual(audit.uninstalled, [], "every package the patched client declares must be installed by its lockfile");
}

/**
The fork's provider and model administration is gone, and the read that
survives is the one the evaluations page actually uses.

`61-remove-provider-model-administration.patch` deletes the write half of
the provider route and the whole `/api/providers/models` tree. Both wrote
straight into the provider metadata and per-provider model tables that
AutoDev's Control API owns, and neither had a page, a caller or an SDK --
a provider created that way would have existed in OpenLIT and nowhere
else. The read stays because the evaluations configuration page lists
providers and their models to pick a judge from, and the migrations still
seed both tables, so the picker still has a catalog.
*/
function assertProviderModelAdministrationRemoved(directory: string): void {
    assertPathsRemoved(
        directory,
        ["src/client/src/lib/platform/providers/models-service.ts", "src/client/src/__tests__/lib/platform/providers/models-service.test.ts"],
        "provider and model administration removal"
    );

    const providerRoute = readFileSync(join(directory, "src/client/src/app/api/providers/route.ts"), "utf8");
    assert.match(providerRoute, /export const GET = GETHandler;/u, "the provider route must keep the read the evaluations page depends on");
    assert.doesNotMatch(
        providerRoute,
        /export const (?:POST|PUT|DELETE)\b/u,
        "the provider route must not keep a second write authority over the provider catalog"
    );
    assert.doesNotMatch(
        providerRoute,
        /async function (?:POST|PUT|DELETE)Handler\b/u,
        "the provider route must not keep the write handlers behind the exports"
    );

    // The fork's own guard for the removal has to travel with the patch.
    assert.ok(
        existsSync(join(directory, "src/client/src/__tests__/platform/provider-model-administration.test.ts")),
        "the fork must carry the test that keeps provider and model administration removed"
    );
}

test("path literal matching preserves route and API suffix rules", () => {
    const client = mkdtempSync(join(tmpdir(), "autodev-openlit-path-scan-"));
    try {
        const app = join(client, "src", "app");
        mkdirSync(join(app, "literal"), { recursive: true });
        mkdirSync(join(app, "api", "items"), { recursive: true });
        writeFileSync(join(app, "literal", "page.tsx"), "");
        writeFileSync(join(app, "api", "items", "route.ts"), "");
        writeFileSync(
            join(client, "src", "links.ts"),
            [
                "const links = [",
                '  "/literal",',
                '  "/literal?tab=records#summary",',
                '  "/literal#summary?tab=records",',
                "  `/literal/${slug}`,",
                '  "/api/items",',
                '  "/api/items?limit=1",',
                // Pin the API matcher's current rule: a fragment remains in the path.
                '  "/api/items#fragment",',
                "  `/api/items/${slug}`",
                "];"
            ].join("\n")
        );

        assert.deepEqual(deadPathLiterals(client), ["links.ts -> /api/items#fragment"]);
    } finally {
        rmSync(client, { recursive: true, force: true });
    }
});

test("[host] openlit patch set applies cleanly to pinned commit", { timeout: 180_000 }, (t) => {
    const directory = freshClone(t);

    // Check and apply each patch against the tree produced by all predecessors.
    // Later patches intentionally modify files created by earlier patches.
    const ls = run("ls", ["-1", PATCHES_DIR], repositoryRoot);
    assert.equal(ls.status, 0, `patches dir not readable: ${ls.stderr}`);
    const patches = ls.stdout
        .trim()
        .split("\n")
        .filter((f) => f.endsWith(".patch"));
    // One owner for the series: the exact-order rule, the names, and the
    // per-patch loop this replaced all live in tests/openlit-patch-series.ts.
    // They used to be a 25-name list here and the real 39-name list further
    // down this same file, and the short copy silently stopped order-checking
    // everything after patch 25.
    assertOpenlitPatchSeries(patches);

    for (const patch of patches) {
        assertPatchHunkCounts(join(PATCHES_DIR, patch));
        const check = run("git", ["apply", "--check", join(PATCHES_DIR, patch)], directory);
        assert.equal(check.status, 0, `git apply --check failed for ${patch}: ${check.stderr}`);
        const apply = run("git", ["apply", join(PATCHES_DIR, patch)], directory);
        assert.equal(apply.status, 0, `git apply failed for ${patch}: ${apply.stderr}`);
    }

    // Verify the expected files exist after patching and public types are
    // exported from the dashboard-variable module's supported entrypoint.
    const variableTypes = readFileSync(join(directory, "src/client/src/lib/platform/dashboard-variables/types.ts"), "utf8");
    assert.match(
        variableTypes,
        /export type \{[\s\S]*?AttributeScope,[\s\S]*?Signal[\s\S]*?\} from "@\/lib\/platform\/connectors\/datasource\/types"/
    );
    const expected = [
        // 01-generic-dashboard-variables leaves query/parameter utilities for
        // the fixed AutoDev Usage route; patches 33-34 remove generic authoring.
        "src/client/src/lib/platform/dashboard-variables/translate.ts",
        "src/client/src/lib/platform/dashboard-variables/types.ts",
        "src/client/src/lib/platform/dashboard-variables/index.ts",
        "src/client/src/lib/platform/dashboard-variables/distinct-values.ts",
        "src/client/src/lib/platform/connectors/datasource/clickhouse/parameterized-query.ts",
        "src/client/src/lib/platform/connectors/datasource/clickhouse/direct-read.ts",
        "src/client/src/lib/platform/connectors/datasource/clickhouse/counter-deltas.ts",
        "src/client/src/lib/platform/connectors/datasource/clickhouse/adapter.ts",
        "src/client/src/lib/platform/connectors/datasource/types.ts",
        "src/client/src/__tests__/lib/platform/dashboard-variables/translate.test.ts",
        "src/client/src/__tests__/lib/platform/dashboard-variables/distinct-values.test.ts",
        "src/client/src/__tests__/lib/platform/datasource/parameterized-trace-query.test.ts",
        "src/client/src/__tests__/lib/platform/datasource/clickhouse-direct-read.test.ts",
        "src/client/src/__tests__/lib/platform/datasource/clickhouse-counter-deltas.test.ts",
        // 02-autodev-pages
        "src/client/src/lib/autodev/control-api.ts",
        // 60-remove-dead-client-modules deletes the `lib/autodev/index.ts`
        // barrel: it only re-exported `./control-api`, and nothing imported it.
        "src/client/src/__tests__/lib/autodev/control-api.test.ts",
        // 04-autodev-usage-dashboard
        "src/client/src/clickhouse/seed-data/openlit-dashboard-AutoDev-Usage-layout.json",
        "src/client/src/__tests__/clickhouse/seed/autodev-usage-dashboard.test.ts",
        // 07-autodev-usage-api
        "src/client/src/lib/autodev/usage-api.ts",
        "src/client/src/lib/autodev/usage-git-metrics.ts",
        "src/client/src/lib/autodev/usage-agent-launches.ts",
        "src/client/src/app/api/autodev/usage/route.ts",
        "src/client/src/__tests__/lib/autodev/usage-api.test.ts",
        "src/client/src/__tests__/lib/autodev/usage-git-metrics.test.ts",
        "src/client/src/__tests__/lib/autodev/usage-agent-launches.test.ts",
        "src/client/src/__tests__/app/api/autodev/usage/route.test.ts",
        // 08-autodev-memory-connector
        "src/client/src/lib/platform/connectors/memory/autodev/adapter.ts",
        "src/client/src/__tests__/lib/platform/connectors/memory-autodev-adapter.test.ts"
    ];
    const removedAutoDevelopmentProductFiles = [
        "src/client/src/app/(playground)/autodev/layout.tsx",
        "src/client/src/app/(playground)/autodev/page.tsx",
        "src/client/src/app/(playground)/autodev/providers/page.tsx",
        "src/client/src/app/(playground)/autodev/mcps/page.tsx",
        "src/client/src/app/(playground)/autodev/skills/page.tsx",
        "src/client/src/app/(playground)/autodev/runtime/page.tsx",
        "src/client/src/app/(playground)/autodev/api/providers/route.ts",
        "src/client/src/app/(playground)/autodev/api/mcps/route.ts",
        "src/client/src/app/(playground)/autodev/api/skills/route.ts",
        "src/client/src/app/(playground)/autodev/api/runtime/route.ts",
        "src/client/src/app/(playground)/autodev/api/providers/[provider]/roles/[role]/route.ts"
    ];
    for (const relativePath of removedAutoDevelopmentProductFiles) {
        assert.equal(existsSync(join(directory, relativePath)), false, `patch 28 removes the temporary OpenLIT AutoDev surface: ${relativePath}`);
    }

    const removedDashboardAuthoringFiles = [
        "src/client/src/app/api/manage-dashboard/variables/distinct-values/route.ts",
        "src/client/src/lib/platform/manage-dashboard/derived-value.ts",
        "src/client/src/__tests__/lib/platform/manage-dashboard/derived-value.test.ts",
        "src/client/src/components/(playground)/manage-dashboard/board-creator/components/variables/selector.tsx",
        "src/client/src/components/(playground)/manage-dashboard/board-creator/components/variables/editor.tsx",
        "src/client/src/components/(playground)/manage-dashboard/board-creator/components/variables/widget-opt-in-editor.tsx",
        "src/client/src/components/(playground)/manage-dashboard/board-creator/components/variables/use-dashboard-variables.ts",
        "src/client/src/components/(playground)/manage-dashboard/board-creator/components/variables/index.ts",
        "src/client/src/clickhouse/migrations/add-board-variables-column-migration.ts"
    ];
    for (const relativePath of removedDashboardAuthoringFiles) {
        assert.equal(existsSync(join(directory, relativePath)), false, `patches 33-34 remove generic dashboard authoring: ${relativePath}`);
    }
    for (const relativePath of expected) {
        const full = join(directory, relativePath);
        assert.ok(statSync(full).isFile(), `expected file after patch: ${relativePath}`);
    }
    const autoDevelopmentMemoryAdapter = readFileSync(join(directory, "src/client/src/lib/platform/connectors/memory/autodev/adapter.ts"), "utf8");
    assert.match(autoDevelopmentMemoryAdapter, /forwardToControlApi/u);
    assert.match(autoDevelopmentMemoryAdapter, /add: false[\s\S]*update: false[\s\S]*delete: false/u);
    assert.match(autoDevelopmentMemoryAdapter, /workspaceId/u);
    assert.match(autoDevelopmentMemoryAdapter, /actionsFor\(memory/u);
    assert.match(autoDevelopmentMemoryAdapter, /id: "invalidate"/u);
    assert.match(autoDevelopmentMemoryAdapter, /id: "verify"/u);
    assert.match(autoDevelopmentMemoryAdapter, /id: "revise"/u);
    assert.match(autoDevelopmentMemoryAdapter, /id: "supersede"/u);
    assert.match(autoDevelopmentMemoryAdapter, /id: "promote-skill"/u);
    assert.match(autoDevelopmentMemoryAdapter, /\/why\?/u);
    assert.match(autoDevelopmentMemoryAdapter, /presentExperience\(experience\)/u);
    assert.doesNotMatch(autoDevelopmentMemoryAdapter, /from ["']pg["']|postgres-memory-repository/u);
    // 23-autodev-memory-visible-connector adds the read-only AutoDev
    // Memory connector to the CE UI's visible-connector allowlist so it can
    // be created through the canonical Add Connector UI.
    const visibleConnectorTypes = readFileSync(join(directory, "src/client/src/lib/platform/connectors/visible-types.ts"), "utf8");
    assert.match(visibleConnectorTypes, /"autodev"/u, "23-autodev-memory-visible-connector must add autodev to VISIBLE_CONNECTOR_TYPES");

    const cronLogAdapter = readFileSync(join(directory, "src/client/src/lib/platform/cron-log/index.ts"), "utf8");
    const cronLogTests = readFileSync(join(directory, "src/client/src/__tests__/lib/platform/cron-log/cron-log.test.ts"), "utf8");
    assert.match(cronLogAdapter, /if \(err \|\| !Array\.isArray\(data\)\)/u);
    assert.match(cronLogAdapter, /lastRun\?\.startedAt \?\? null/u);
    assert.match(cronLogTests, /returns null when there is no successful run yet/u);

    const dashboardVariableLookup = readFileSync(join(directory, "src/client/src/lib/platform/dashboard-variables/distinct-values.ts"), "utf8");
    const usageRoute = readFileSync(join(directory, "src/client/src/app/api/autodev/usage/route.ts"), "utf8");
    const usageRouteTest = readFileSync(join(directory, "src/client/src/__tests__/app/api/autodev/usage/route.test.ts"), "utf8");
    assert.match(dashboardVariableLookup, /aiSelector\?: boolean/u);
    assert.match(usageRoute, /limit: 256,\s*aiSelector: false/u);
    assert.match(usageRouteTest, /fetches filter values across AutoDev logical and MCP spans/u);

    const memoryConnectorReadme = readFileSync(join(directory, "src/client/src/lib/platform/connectors/memory/README.md"), "utf8");
    assert.match(memoryConnectorReadme, /status-gated verify, revise, invalidate, supersede/u);
    assert.match(memoryConnectorReadme, /governed `why` route/u);
    const memoryBootstrap = readFileSync(join(directory, "src/client/src/lib/platform/connectors/memory/bootstrap.ts"), "utf8");
    assert.match(memoryBootstrap, /autoDevMemoryAdapterFactory/u);
    const usageDashboard = JSON.parse(
        readFileSync(join(directory, "src/client/src/clickhouse/seed-data/openlit-dashboard-AutoDev-Usage-layout.json"), "utf8")
    ) as {
        title: string;
        variables: Array<{ id: string }>;
        widgets: Record<
            string,
            {
                title: string;
                properties: Record<string, unknown>;
                config: {
                    query?: string;
                    structuredQuery?: { query?: { filters?: unknown[] } };
                };
            }
        >;
    };
    assert.equal(usageDashboard.title, "Usage");
    assert.deepEqual(
        usageDashboard.variables.map(({ id }) => id),
        ["workspace", "provider", "model", "agent", "skill"]
    );
    const requestedModelVariable = usageDashboard.variables.find(({ id }) => id === "model") as { label?: string; key?: string } | undefined;
    assert.deepEqual(requestedModelVariable, {
        id: "model",
        label: "Requested model",
        signal: "traces",
        scope: "span",
        key: "autodev.requested_model",
        multi: true,
        supportsAll: true,
        defaultValues: []
    });
    // Every widget must use a structured query scoped to a single
    // AutoDev-owned service.name. The router widgets scope to
    // autodev-router; the G10 source-owned MCP server widget scopes to
    // autodev-chatgpt-mcp, the shared MCP gateway that owns the
    // tools/call observation. No widget may use a different owner
    // and no widget may use raw SQL.
    const ALLOWED_USAGE_SERVICE_NAMES = new Set(["autodev-router", "autodev-chatgpt-mcp"]);
    assert.ok(
        Object.values(usageDashboard.widgets).every(
            ({ config }) =>
                config.structuredQuery &&
                !config.query &&
                config.structuredQuery.query?.filters?.some(
                    (filter) =>
                        filter !== null &&
                        typeof filter === "object" &&
                        "key" in filter &&
                        filter.key === "service.name" &&
                        "value" in filter &&
                        ALLOWED_USAGE_SERVICE_NAMES.has(String(filter.value))
                )
        ),
        "the Usage seed must use typed queries scoped to a single AutoDev-owned service.name (router or chatgpt-mcp), never raw SQL"
    );
    // The G10 widgets must opt into the existing workspace and
    // agent/role variables at Span scope via a widget-level override:
    // the shared gateway serves every role from one process, so the
    // verified role and workspace are facts about the call's span.
    const g10Titles = [
        "MCP tool calls",
        "P95 tool-call duration",
        "MCP tool-call errors",
        "MCP tool calls by tool name",
        "MCP tool calls by server",
        "MCP tool calls by server and tool",
        "MCP tool errors by server and tool"
    ];
    const g10Widgets = g10Titles
        .map((title) => Object.values(usageDashboard.widgets).find((candidate) => candidate.title === title))
        .filter((widget): widget is NonNullable<typeof widget> => widget !== undefined);
    assert.equal(g10Widgets.length, g10Titles.length, "Usage seed must include the G10 source-owned MCP tool-call widgets");
    for (const widget of g10Widgets) {
        assert.deepEqual(widget.properties.optInVariables, ["workspace", "agent"]);
        assert.deepEqual(widget.properties.variableScopeOverrides, {
            workspace: "span",
            agent: "span"
        });
        // Every G10 widget must filter on the shared gateway's resource
        // service.name AND on the MCP method name span attribute so the
        // source-owned observation is uniquely identified by the
        // combination.
        const filters = widget.config.structuredQuery?.query?.filters ?? [];
        const serviceNameFilter = filters.find(
            (filter) =>
                filter !== null &&
                typeof filter === "object" &&
                "key" in filter &&
                (filter as { key: unknown }).key === "service.name" &&
                "scope" in filter &&
                (filter as { scope: unknown }).scope === "resource"
        );
        assert.deepEqual(serviceNameFilter, {
            target: "attribute",
            scope: "resource",
            key: "service.name",
            op: "eq",
            value: "autodev-chatgpt-mcp"
        });
        const mcpMethodFilter = filters.find(
            (filter) => filter !== null && typeof filter === "object" && "key" in filter && (filter as { key: unknown }).key === "mcp.method.name"
        );
        assert.deepEqual(mcpMethodFilter, {
            target: "attribute",
            scope: "span",
            key: "mcp.method.name",
            op: "eq",
            value: "tools/call"
        });
    }
    // The G10 scope overrides must not silently widen the generic
    // variable engine: only the workspace and agent variables are
    // remapped to resource scope, and only on the G10 widgets.
    const routerWidgets = Object.values(usageDashboard.widgets).filter((widget) => !g10Titles.includes(widget.title));
    for (const widget of routerWidgets) {
        assert.equal(
            (widget.properties as { variableScopeOverrides?: unknown }).variableScopeOverrides,
            undefined,
            `router-scoped Usage widget ${widget.title} must not declare variableScopeOverrides`
        );
    }
    const cacheRate = Object.values(usageDashboard.widgets).find(({ title }) => title === "Cache-read rate");
    assert.deepEqual(cacheRate?.properties.ratio, {
        numerator: "0.cache_read_tokens",
        denominator: "0.input_tokens",
        multiplier: 100
    });

    // Verify the structured filter path is touched and the raw-SQL /
    // mustache placeholder path is NOT.
    const widget = readFileSync(join(directory, "src/client/src/lib/platform/manage-dashboard/widget.ts"), "utf8");
    assert.match(widget, /applyDashboardVariables/, "patch must thread dashboard variables through the structured query path");
    assert.match(widget, /renderFilterSections|renderFilterPlaceholders/, "raw SQL / mustache placeholder semantics must remain available");
    assert.doesNotMatch(widget, /dashboardVariables\.specs\[\d+\]\.key\s*\+/u, "patch must not concatenate attribute keys into SQL strings");
    const clickHouseAdapter = readFileSync(join(directory, "src/client/src/lib/platform/connectors/datasource/clickhouse/adapter.ts"), "utf8");
    assert.match(
        clickHouseAdapter,
        /dashboardVariableSignals:\s*\["traces"\]/u,
        "the ClickHouse adapter must advertise only safely parameterized variable signals"
    );
    const parameterizedTraceQuery = readFileSync(
        join(directory, "src/client/src/lib/platform/connectors/datasource/clickhouse/parameterized-query.ts"),
        "utf8"
    );
    assert.match(
        parameterizedTraceQuery,
        /this\.queryParams\[name\]\s*=\s*value/u,
        "ClickHouse trace query values must be sent through query_params"
    );
    assert.match(
        parameterizedTraceQuery,
        /`\$\{column\}\[\$\{this\.bind\(key,\s*"String"\)\}\]`/u,
        "dynamic OTel attribute keys must also be parameterized"
    );
    const clickHouseCommon = readFileSync(join(directory, "src/client/src/lib/platform/common.ts"), "utf8");
    assert.match(
        clickHouseCommon,
        /\.\.\.\(query_params\s*\?\s*\{\s*query_params\s*\}\s*:\s*\{\}\)/u,
        "the native ClickHouse client must receive typed query_params separately"
    );

    const usageEndpoint = readFileSync(join(directory, "src/client/src/app/api/autodev/usage/route.ts"), "utf8");
    assert.match(usageEndpoint, /runWidgetQuery/u);
    assert.match(usageEndpoint, /fetchVariableAllowedValues/u);
    assert.match(usageEndpoint, /AUTODEV_OPENLIT_USAGE_TOKEN/u);
    assert.doesNotMatch(usageEndpoint, /userQuery\s*:/u);
    const usageMiddleware = readFileSync(join(directory, "src/client/src/middleware/check-auth.ts"), "utf8");
    assert.match(usageMiddleware, /pathname === "\/api\/autodev\/usage"/u);

    const collectorConfig = readFileSync(join(directory, "assets/otel-collector-config.yaml"), "utf8");
    assert.match(collectorConfig, /bearertokenauth:/u);
    assert.match(collectorConfig, /authenticator: bearertokenauth/gu);
    assert.match(collectorConfig, /token: \$\{env:OPENLIT_OTLP_API_KEY\}/u);
    assert.match(collectorConfig, /extensions: \[bearertokenauth\]/u);
    assert.equal(
        readFileSync(join(repositoryRoot, "config/openlit/assets/otel-collector-config.yaml"), "utf8"),
        collectorConfig,
        "the mounted Collector config must exactly match the auth-patched pinned source"
    );

    for (const asset of ["clickhouse-init.sh", "clickhouse-config.xml", "clickhouse-users.xml"]) {
        assert.equal(
            readFileSync(join(repositoryRoot, "config/openlit/assets", asset), "utf8"),
            readFileSync(join(directory, "assets", asset), "utf8"),
            `${asset} must remain byte-for-byte aligned with the pinned OpenLIT source`
        );
    }
    const clickhouseInit = readFileSync(join(repositoryRoot, "config/openlit/assets/clickhouse-init.sh"), "utf8");
    assert.match(clickhouseInit, /CREATE DATABASE IF NOT EXISTS \$\{CLICKHOUSE_DATABASE\}/u);
    assert.match(clickhouseInit, /CREATE TABLE IF NOT EXISTS otel_traces/u);
    assert.match(clickhouseInit, /toIntervalHour\(730\)/u);
    assert.doesNotMatch(
        clickhouseInit,
        /openlit_controller_|Creating OpenLIT Controller tables/u,
        "the bootstrap must not persist removed Controller resources"
    );

    assertRemovedOpenlitAdminSurfaces(directory);
    const seedLibrary = readFileSync(join(directory, "src/client/prisma/seed-lib.js"), "utf8");
    const databaseConfigUserUpsertStart = seedLibrary.indexOf("await prisma.databaseConfigUser.upsert(");
    assert.notEqual(databaseConfigUserUpsertStart, -1);
    const databaseConfigUserUpsertEnd = seedLibrary.indexOf("\n\t});", databaseConfigUserUpsertStart);
    assert.notEqual(databaseConfigUserUpsertEnd, -1);
    assert.doesNotMatch(
        seedLibrary.slice(databaseConfigUserUpsertStart, databaseConfigUserUpsertEnd),
        /can(?:Edit|Delete|Share):/u,
        "patch 39 removes deleted permission columns from the seed upsert"
    );
    const sidebar = readFileSync(join(directory, "src/client/src/constants/sidebar.tsx"), "utf8");
    assert.doesNotMatch(sidebar, /link:\s*["']\/autodev(?:["']|\/)/u, "the final OpenLIT sidebar must not link to the retired AutoDev shell");

    // Verify the proxy honours the canonical contract:
    // - Authorization: Bearer <token>
    // - X-AutoDev-Actor: <verified session user id>
    // - NO X-AutoDev-Role, NO X-AutoDev-Actor-Email
    const proxy = readFileSync(join(directory, "src/client/src/lib/autodev/control-api.ts"), "utf8");
    assert.match(proxy, /Authorization:\s*`Bearer/u);
    assert.match(proxy, /X-AutoDev-Actor/u);
    assert.match(proxy, /AUTODEV_CONTROL_API_DISABLED/u, "proxy must document the kill-switch env var");
    // Strip comments so the assertion only sees executable code.
    const codeOnly = proxy.replaceAll(/\/\*[\s\S]*?\*\//gu, "").replaceAll(/^\s*\/\/.*$/gmu, "");
    assert.doesNotMatch(codeOnly, /X-AutoDev-Role/u, "proxy code must not forward a role header (only docs are allowed to mention it)");
    assert.doesNotMatch(codeOnly, /X-AutoDev-Actor-Email/u, "proxy code must not forward the unverified email claim");
    assert.doesNotMatch(codeOnly, /"X-AutoDev-(?:Role|Actor-Email)"/u, "proxy code must not set any role/email header");
    // Exact-Origin enforcement for state-changing methods: the stock
    // middleware CSRF helper keys on `pathname.startsWith("/api/")` and
    // never fires for `/autodev/api/*`, so the proxy performs its
    // own check.
    assert.match(proxy, /verifyOriginForMutation|Origin/u, "proxy must enforce Origin for state-changing methods");

    // The AutoDev page and same-origin control proxy were transitional. The
    // final UI uses the root Console and OpenLIT retains only fixed Usage reads.
    const middleware = readFileSync(join(directory, "src/client/src/middleware.ts"), "utf8");
    assert.doesNotMatch(middleware, /"\/autodev(?:\/|"|$)/u, "the final middleware must not retain the retired /autodev UI matcher");

    // The final product has no interactive auth forms; patch 33 updates the
    // old /home redirect to the surviving OpenLIT dashboard route.
    const loginPage = readFileSync(join(directory, "src/client/src/app/(auth)/login/page.tsx"), "utf8");
    assert.match(loginPage, /redirect\(["']\/dashboard["']\)/u);
    assert.doesNotMatch(loginPage, /AuthForm/u);

    const registerPage = readFileSync(join(directory, "src/client/src/app/(auth)/register/page.tsx"), "utf8");
    assert.match(registerPage, /redirect\(["']\/dashboard["']\)/u);
    assert.doesNotMatch(registerPage, /AuthForm/u);

    const userActions = readFileSync(join(directory, "src/client/src/components/(playground)/sidebar/user-actions.tsx"), "utf8");
    assert.match(userActions, /return null/u);
    assert.doesNotMatch(userActions, /signOut/u);

    const checkAuth = readFileSync(join(directory, "src/client/src/middleware/check-auth.ts"), "utf8");
    assert.doesNotMatch(checkAuth, /redirect\([^)]*\/login/u, "check-auth middleware must not redirect to /login");

    const sessionTs = readFileSync(join(directory, "src/client/src/lib/session.ts"), "utf8");
    assert.match(sessionTs, /prisma\.user\.findFirst/, "session.ts must fall back to local user when unauthenticated");

    // Verify patch 06 rebrands all user-facing "OpenLIT" strings to "AutoDev":
    const layout = readFileSync(join(directory, "src/client/src/app/layout.tsx"), "utf8");
    assert.match(layout, /AutoDev/u, "layout.tsx metadata must use 'AutoDev' branding");
    assert.doesNotMatch(layout, /OpenLIT/u, "layout.tsx must not contain user-facing 'OpenLIT'");
    assert.match(
        layout,
        /export const dynamic = "force-dynamic"/u,
        "URL-driven OpenLIT telemetry pages must render per request, not during image prerendering"
    );

    const sidebarBrand = readFileSync(join(directory, "src/client/src/components/(playground)/sidebar-brand.tsx"), "utf8");
    assert.match(sidebarBrand, /AutoDev/u, "sidebar-brand.tsx must use 'AutoDev' branding");

    const sidebarIndex = readFileSync(join(directory, "src/client/src/components/(playground)/sidebar/index.tsx"), "utf8");
    assert.match(sidebarIndex, /Search AutoDev/u, "sidebar search placeholder must use 'AutoDev'");

    assert.equal(
        existsSync(join(directory, "src/client/src/components/(playground)/version-Info.tsx")),
        false,
        "patch 36 removes the dead version-info surface instead of retaining a branded shell"
    );

    const messagesEn = readFileSync(join(directory, "src/client/src/constants/messages/en.ts"), "utf8");
    assert.doesNotMatch(messagesEn, /(?<!\w)OpenLIT(?!\w)/u, "en.ts message constants must not contain user-facing 'OpenLIT'");

    // Verify patch 15 completely removes the GPU product and dashboard:
    const removedGpuPaths = [
        "src/client/src/app/(playground)/dashboard/gpu/gpu-metric.tsx",
        "src/client/src/app/(playground)/dashboard/gpu/index.tsx",
        "src/client/src/app/(playground)/dashboard/gpu/number-stats.tsx",
        "src/client/src/clickhouse/seed-data/openlit-dashboard-GPU-dashboard-layout.json",
        "src/client/src/__tests__/lib/platform/gpu/external.test.ts",
        "src/client/src/__tests__/lib/platform/gpu/gpu.test.ts",
        "src/client/src/__tests__/lib/platform/gpu/temperature-fanspeed.test.ts",
        "src/client/src/lib/platform/gpu/external.ts",
        "src/client/src/lib/platform/gpu/fanspeed.ts",
        "src/client/src/lib/platform/gpu/memory.ts",
        "src/client/src/lib/platform/gpu/power.ts",
        "src/client/src/lib/platform/gpu/temperature.ts",
        "src/client/src/lib/platform/gpu/utilization.ts"
    ];
    for (const relativePath of removedGpuPaths) {
        const full = join(directory, relativePath);
        assert.equal(existsSync(full), false, `15-remove-gpu-product must remove: ${relativePath}`);
    }
    const dashboardType = readFileSync(join(directory, "src/client/src/app/(playground)/dashboard/dashboard-type.tsx"), "utf8");
    assert.doesNotMatch(dashboardType, /GPUDashboard/u, "dashboard-type.tsx must not import or render GPUDashboard");
    assert.doesNotMatch(dashboardType, /gpu:\s*["']GPU["']/u, "dashboard-type.tsx must not contain GPU tab label");
    const pageTypes = readFileSync(join(directory, "src/client/src/types/store/page.ts"), "utf8");
    assert.doesNotMatch(pageTypes, /gpu:\s*["']gpu["']/u, "types/store/page.ts must not define GPU dashboard type");
    const commonPlatform = readFileSync(join(directory, "src/client/src/lib/platform/common.ts"), "utf8");
    assert.doesNotMatch(commonPlatform, /OTEL_GPUS_TABLE_NAME/u, "common.ts must not define OTEL_GPUS_TABLE_NAME");

    // Patch 16's adapter capability remains independently available to
    // connector consumers after patch 80 retires the page-only proxy route.
    assert.match(messagesEn, /MEMORY_SESSION_COHORTS_TITLE/u);
    assert.match(messagesEn, /MEMORY_SESSION_COHORTS_NOTE/u);
    assert.match(autoDevelopmentMemoryAdapter, /readSessionOutcomeCohorts/u);
    assert.match(autoDevelopmentMemoryAdapter, /autodev-memory-session-outcome-cohorts-v1/u);
    assert.match(autoDevelopmentMemoryAdapter, /conflictingOutcomeSessionCount/u);

    // Patch 22 extends the same CE AutoDev Control API adapter with
    // curator-authored injection-use assessment reads/writes and a bounded,
    // count-only use cohort query. It does not add percentages or any rate
    // or causal metric.
    assert.match(autoDevelopmentMemoryAdapter, /readInjectionUseAssessments\(/u);
    assert.match(autoDevelopmentMemoryAdapter, /reportInjectionUse\(/u);
    assert.match(autoDevelopmentMemoryAdapter, /readInjectionUseCohorts\(/u);
    assert.match(autoDevelopmentMemoryAdapter, /USE_COHORT_ASSIGNED_MODES[\s\S]*?"disabled"/u);
    assert.match(autoDevelopmentMemoryAdapter, /USE_COHORT_ELIGIBLE_MODES/u);
    assert.match(autoDevelopmentMemoryAdapter, /injection\.id/u);
    assert.match(autoDevelopmentMemoryAdapter, /injectionResult !== "injected"[\s\S]*?memoryIds/u);
    assert.doesNotMatch(
        autoDevelopmentMemoryAdapter,
        /correlationToken\s*:\s*(?:injection|joined|value)|reporterId\s*:/u,
        "patch 22 must not project opaque correlation tokens or reporter identity to the UI"
    );
    // Verify patch 17 removes OpenLIT session gating in favor of Control API:
    assert.match(proxy, /CONTROL_API_ACTOR_ENV\s*=\s*"AUTODEV_CONTROL_API_ACTOR"/u, "proxy must define AUTODEV_CONTROL_API_ACTOR env key");
    assert.match(proxy, /LOCAL_CONTROL_API_ACTOR\s*=\s*"autodev-local"/u, "proxy must default to autodev-local actor");
    assert.doesNotMatch(proxy, /fetchActorFromSession/u, "proxy must not derive actor from OpenLIT session");
    assert.doesNotMatch(proxy, /_setActorResolverForTesting/u, "proxy must remove testing session resolver hook");
    // Verify patch 18 removes OpenLIT controller discovery if present:
    if (patches.some((p) => p.startsWith("18-"))) {
        const removedControllerDiscoveryPaths = [
            "src/client/src/app/(playground)/agents/controller-table.tsx",
            "src/client/src/app/(playground)/agents/no-controller.tsx",
            "src/client/src/app/(playground)/fleet-hub/page.tsx",
            "src/client/src/app/api/controller",
            "src/client/src/app/api/fleet-hub",
            "src/client/src/lib/platform/controller",
            "src/client/src/lib/platform/fleet-hub",
            "src/client/src/store/agents-instrumentation.ts",
            "src/client/src/selectors/agents-instrumentation.ts",
            "src/client/src/types/controller.ts",
            "src/client/src/types/store/agents-instrumentation.ts",
            "src/client/src/clickhouse/migrations/create-controller-migration.ts",
            "src/client/src/clickhouse/migrations/generalize-controller-desired-states-migration.ts",
            "src/opamp-server/main.go",
            "src/opamp-server/setup-supervisor.sh"
        ];
        for (const relativePath of removedControllerDiscoveryPaths) {
            assert.equal(existsSync(join(directory, relativePath)), false, `18-remove-openlit-controller-discovery must remove: ${relativePath}`);
        }

        const receiverConfig = readFileSync(join(directory, "assets/otel-collector-config.yaml"), "utf8");
        assert.match(receiverConfig, /bearertokenauth/u);
        assert.match(receiverConfig, /endpoint: 0\.0\.0\.0:4317/u);
        assert.match(receiverConfig, /endpoint: 0\.0\.0\.0:4318/u);
    }

    if (patches.some((p) => p.startsWith("19-"))) {
        const dockerfile = readFileSync(join(directory, "src/Dockerfile"), "utf8");
        assert.doesNotMatch(
            dockerfile,
            /go-builder|opamp-server|opampsupervisor|OPAMP_SUPERVISOR_VERSION|\/app\/opamp/u,
            "patch 19 must remove the OpAMP build/runtime image contents"
        );
        assert.match(
            dockerfile,
            /COPY --from=otel-downloader \/tmp\/otelcol-contrib \/app\/otel\/otelcol-contrib/u,
            "patch 19 must keep only OpenLIT's bundled OTLP receiver"
        );
        const entrypoint = readFileSync(join(directory, "src/client/scripts/entrypoint.sh"), "utf8");
        assert.match(entrypoint, /wait -n "\$NODE_PID" "\$OTEL_COLLECTOR_PID"/u);
        assert.match(entrypoint, /trap .*SIGTERM/u);
        assert.doesNotMatch(entrypoint, /exec node/u);
        assert.doesNotMatch(
            entrypoint,
            /telemetry\\.useOtelForInternalMetrics/u,
            "patch 19 must not pass a feature gate unsupported by the pinned receiver"
        );
        const compose = readFileSync(join(directory, "docker-compose.yml"), "utf8");
        assert.doesNotMatch(
            compose,
            /^ {2}(?:otel-collector|otelcol|autodev-collector):/mu,
            "patch 19 must not introduce a separate Collector service"
        );
    }

    if (patches.some((p) => p.startsWith("20-"))) {
        const messages = readFileSync(join(directory, "src/client/src/constants/messages/en.ts"), "utf8");
        assert.doesNotMatch(
            messages,
            /^export const AGENTS_(?:SOURCE_CONTROLLER|SOURCE_BOTH|COLUMN_CONTROLLER|STATUS_INSTRUMENTED|LLM_OBSERVABILITY_DESCRIPTION|AGENT_USE_NOTE|AGENT_TOGGLE_CONTROLLER_UPGRADE|CONTROLLER_DEFAULT_TITLE|STAT_INSTRUMENTED|CONFIG_SAVED)\b/mu,
            "patch 20 must remove stale Controller constants from en.ts"
        );
        assert.equal(existsSync(join(directory, "src/client/src/constants/messages/hi.ts")), false, "patch 27 removes the unused Hindi locale");
    }

    // 60-remove-dead-client-modules deletes the modules nothing imports any
    // more and takes the dependency and the unresolvable import with them.
    assertDeadClientModulesRemoved(directory);

    // 61-remove-provider-model-administration deletes the fork's write half
    // of the provider catalog, which was a second authority over rows the
    // Control API owns.
    assertProviderModelAdministrationRemoved(directory);

    // 73-openlit-clickhouse-request-timeout states the ClickHouse client's
    // own ceiling, so the widest Usage range stops being abandoned under
    // load and the Console's client is written against a known number.
    assertClickHouseRequestTimeoutStated(directory);

    if (patches.some((p) => p.startsWith("82-"))) {
        assertDockerfileBuildCacheOptimized(directory);
    }
});

test("apply-patches refuses a non-empty work directory without deleting it", () => {
    const workDirectory = mkdtempSync(join(tmpdir(), "autodev-openlit-preserve-workdir-"));
    const sentinel = join(workDirectory, "user-data.txt");
    try {
        writeFileSync(sentinel, "preserve this data\n");
        const result = run("bash", [join(repositoryRoot, "scripts/openlit/apply-patches.sh")], repositoryRoot, {
            ...process.env,
            REPO_ROOT: repositoryRoot,
            AUTODEV_OPENLIT_WORK_DIR: workDirectory
        });
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /refusing to reset or clean non-empty work directory/u);
        assert.equal(readFileSync(sentinel, "utf8"), "preserve this data\n");
    } finally {
        rmSync(workDirectory, { recursive: true, force: true });
    }
});

test("[host] apply-patches.sh applies the full patch series to a fresh empty work directory", { timeout: 180_000 }, () => {
    const workDirectory = mkdtempSync(join(tmpdir(), "autodev-openlit-apply-script-"));
    try {
        const result = run("bash", [join(repositoryRoot, "scripts/openlit/apply-patches.sh")], repositoryRoot, {
            ...process.env,
            REPO_ROOT: repositoryRoot,
            AUTODEV_OPENLIT_WORK_DIR: workDirectory
        });
        assert.equal(result.status, 0, `apply-patches.sh failed: stdout=${result.stdout} stderr=${result.stderr}`);
        const rev = run("git", ["rev-parse", "HEAD"], workDirectory);
        assert.equal(rev.stdout.trim(), PINNED_COMMIT);

        // Every patch in the series must have actually landed: each
        // patch's new files must be present in the real worktree the
        // script produced, proving the ordered check+apply loop (not a
        // check-all-then-apply-all loop) ran against the accumulating
        // tree.
        const ls = run("ls", ["-1", PATCHES_DIR], repositoryRoot);
        assert.equal(ls.status, 0, `patches dir not readable: ${ls.stderr}`);
        const patches = ls.stdout
            .trim()
            .split("\n")
            .filter((f) => f.endsWith(".patch"));
        assertOpenlitPatchSeries(patches);

        // 06-autodev-branding depends on files created by 01-05; its
        // presence after a clean script run proves later patches applied
        // against the accumulated tree rather than the untouched base.
        const layout = readFileSync(join(workDirectory, "src/client/src/app/layout.tsx"), "utf8");
        assert.match(layout, /AutoDev/u);
        assert.doesNotMatch(layout, /OpenLIT/u);

        // Patch 80 retires the page-only proxy routes after their earlier
        // patches have applied; generic Memory APIs remain asserted separately.
        assert.equal(existsSync(join(workDirectory, "src/client/src/app/api/memory/route.ts")), true);
        for (const relativePath of [
            "src/client/src/app/api/memory/[id]/actions/route.ts",
            "src/client/src/app/api/memory/cohorts/route.ts",
            "src/client/src/app/api/memory/experiences/[id]/outcomes/route.ts",
            "src/client/src/app/api/memory/experiences/[id]/session-outcome/route.ts",
            "src/client/src/app/api/memory/session-cohorts/route.ts",
            "src/client/src/app/api/memory/experiences/[id]/use-assessments/route.ts",
            "src/client/src/app/api/memory/use-cohorts/route.ts"
        ]) {
            assert.equal(existsSync(join(workDirectory, relativePath)), false, `${relativePath} is retired`);
        }

        // 15-remove-gpu-product removes the GPU dashboard and metrics
        assert.equal(
            existsSync(join(workDirectory, "src/client/src/app/(playground)/dashboard/gpu/index.tsx")),
            false,
            "15-remove-gpu-product must remove GPU dashboard files"
        );

        // 17-remove-openlit-memory-session-authorization removes OpenLIT session gating
        const appliedControlApi = readFileSync(join(workDirectory, "src/client/src/lib/autodev/control-api.ts"), "utf8");
        assert.match(
            appliedControlApi,
            /AUTODEV_CONTROL_API_ACTOR/u,
            "17-remove-openlit-memory-session-authorization must configure server-only actor"
        );
        assert.doesNotMatch(
            appliedControlApi,
            /fetchActorFromSession/u,
            "17-remove-openlit-memory-session-authorization must remove fetchActorFromSession"
        );
        // 18-remove-openlit-controller-discovery removes controller discovery when present
        if (patches.some((p) => p.startsWith("18-"))) {
            assert.equal(
                existsSync(join(workDirectory, "src/client/src/app/(playground)/agents/controller-table.tsx")),
                false,
                "18-remove-openlit-controller-discovery must remove controller-table"
            );
        }
        if (patches.some((p) => p.startsWith("19-"))) {
            const dockerfile = readFileSync(join(workDirectory, "src/Dockerfile"), "utf8");
            assert.doesNotMatch(dockerfile, /go-builder|opamp-server|opampsupervisor|OPAMP_SUPERVISOR_VERSION|\/app\/opamp/u);
            assert.match(dockerfile, /COPY --from=otel-downloader \/tmp\/otelcol-contrib \/app\/otel\/otelcol-contrib/u);
            const entrypoint = readFileSync(join(workDirectory, "src/client/scripts/entrypoint.sh"), "utf8");
            assert.match(entrypoint, /wait -n "\$NODE_PID" "\$OTEL_COLLECTOR_PID"/u);
            assert.doesNotMatch(entrypoint, /exec node/u);
            assert.doesNotMatch(entrypoint, /telemetry\\.useOtelForInternalMetrics/u);
        }
        if (patches.some((p) => p.startsWith("20-"))) {
            const messages = readFileSync(join(workDirectory, "src/client/src/constants/messages/en.ts"), "utf8");
            assert.doesNotMatch(
                messages,
                /^export const AGENTS_(?:SOURCE_CONTROLLER|SOURCE_BOTH|COLUMN_CONTROLLER|STATUS_INSTRUMENTED|LLM_OBSERVABILITY_DESCRIPTION|AGENT_USE_NOTE|AGENT_TOGGLE_CONTROLLER_UPGRADE|CONTROLLER_DEFAULT_TITLE|STAT_INSTRUMENTED|CONFIG_SAVED)\b/mu
            );
        }
        if (patches.some((p) => p.startsWith("27-"))) {
            assert.equal(
                existsSync(join(workDirectory, "src/client/src/constants/messages/hi.ts")),
                false,
                "patch 27 removes the unused Hindi locale with the retired product chrome"
            );
        }

        if (patches.some((p) => p.startsWith("21-"))) {
            const clickhouseInit = readFileSync(join(workDirectory, "assets/clickhouse-init.sh"), "utf8");
            assert.doesNotMatch(
                clickhouseInit,
                /openlit_controller_|Creating OpenLIT Controller tables/u,
                "patch 21 must remove Controller table creation from fresh ClickHouse initialization"
            );
        }

        // Patch 80 removes only the UI proxy routes; connector adapter methods
        // remain available and are covered by the adapter's own tests.
        const appliedUseAdapter = readFileSync(join(workDirectory, "src/client/src/lib/platform/connectors/memory/autodev/adapter.ts"), "utf8");
        assert.match(appliedUseAdapter, /readInjectionUseAssessments\(/u);
        assert.match(appliedUseAdapter, /reportInjectionUse\(/u);
        assert.match(appliedUseAdapter, /readInjectionUseCohorts\(/u);
        assert.doesNotMatch(appliedUseAdapter, /correlationToken\s*:\s*(?:injection|joined|value)|reporterId\s*:/u);
        // 23-autodev-memory-visible-connector adds the read-only AutoDev
        // Memory connector to the CE UI's visible-connector allowlist so it
        // can be created through the canonical Add Connector UI.
        const appliedVisibleConnectorTypes = readFileSync(join(workDirectory, "src/client/src/lib/platform/connectors/visible-types.ts"), "utf8");
        assert.match(appliedVisibleConnectorTypes, /"autodev"/u, "23-autodev-memory-visible-connector must add autodev to VISIBLE_CONNECTOR_TYPES");

        if (patches.some((p) => p.startsWith("82-"))) {
            assertDockerfileBuildCacheOptimized(workDirectory);
        }

        const status = run("git", ["status", "--short"], workDirectory);
        assert.doesNotMatch(
            status.stdout,
            /^(?:UU|AA|DD|U[ADU]|[ADU]U) /mu,
            "worktree must contain no unmerged/conflicted paths after a successful run"
        );
        const rejFiles = run("find", [".", "-name", "*.rej"], workDirectory);
        assert.equal(rejFiles.stdout.trim(), "", "a successful apply-patches.sh run must leave no .rej reject files");
    } finally {
        rmSync(workDirectory, { recursive: true, force: true });
    }
});

test("OpenLIT patches do not add a producer-facing Collector sidecar", () => {
    // OpenLIT retains its own authenticated OTLP receiver inside the UI
    // container. Producers must not be redirected through a new compose
    // service or a Collector hostname; bundling the receiver is expected.
    const ls = run("ls", ["-1"], PATCHES_DIR);
    assert.equal(ls.status, 0, ls.stderr);
    const patches = ls.stdout
        .trim()
        .split("\n")
        .filter((file) => file.endsWith(".patch"));

    for (const patch of patches) {
        const content = readFileSync(join(PATCHES_DIR, patch), "utf8");
        assert.doesNotMatch(
            content,
            /^\+[ \t]*(?:otel-collector|otelcol|autodev-collector):/mu,
            `patch ${patch} must not add a producer-facing Collector service`
        );
        assert.doesNotMatch(
            content,
            /^\+.*(?:OTEL_EXPORTER_OTLP_ENDPOINT\s*=.*(?:otelcol|otel-collector)|endpoint:\s*https?:\/\/(?:otelcol|otel-collector)(?:[:/]|$))/mu,
            `patch ${patch} must not point producers at a Collector pass-through`
        );
    }
});

test("[host] 27-remove-otter-chat-docs-onboarding-chrome removes Otter/chat/docs/onboarding surfaces", (t) => {
    // Resolve the patch out of the directory rather than hand-typing its path.
    // The name used to be written without the `.patch` suffix, so `existsSync`
    // probed a path that never existed and this test failed on its first
    // assertion every run. That failure is what hid the rest: the hunk-count
    // check, the scan for reintroduced chat imports, `git apply --check`, and the
    // banned-surface assertions below all sat unreachable after it, leaving this
    // large product-removal patch effectively unverified. Deriving the name the
    // way the sibling tests do means a rename now fails loudly with a message
    // that names what is actually on disk.
    const ls = run("ls", ["-1"], PATCHES_DIR);
    assert.equal(ls.status, 0, ls.stderr);
    const patch = ls.stdout
        .trim()
        .split("\n")
        .filter((file) => file.endsWith(".patch"))
        .find((file) => file.startsWith("27-"));
    assert.ok(patch, "patches/openlit must contain the 27-remove-otter-chat-docs-onboarding-chrome patch");
    const patchPath = join(PATCHES_DIR, patch);
    const content = readFileSync(patchPath, "utf8");
    assertPatchHunkCounts(patchPath);
    for (const banned of [
        /components\/(playground)\/chat/,
        /lib\/platform\/chat/,
        /lib\/chat/,
        /store\/chat/,
        /selectors\/chat/,
        /types\/store\/chat/
    ]) {
        assert.doesNotMatch(
            content,
            new RegExp(String.raw`^\+\s*.*from\s*["']@` + banned.source),
            "patch 27 must not reintroduce a chat import: " + banned.source
        );
    }
    const directory = freshClone(t);
    try {
        // Patch 27 is an ordered migration step, not an upstream-only patch. Its
        // hunks intentionally build on the AutoDev/OpenLIT changes from 01-26.
        const predecessors = ls.stdout
            .trim()
            .split("\n")
            .filter((file) => file.endsWith(".patch") && file < patch);
        for (const predecessor of predecessors) {
            const apply = run("git", ["apply", join(PATCHES_DIR, predecessor)], directory);
            assert.equal(apply.status, 0, `predecessor ${predecessor} failed before patch 27: ${apply.stderr}`);
        }
        const check = run("git", ["apply", "--check", patchPath], directory);
        assert.equal(check.status, 0, "git apply --check failed: " + check.stderr);
        const apply = run("git", ["apply", patchPath], directory);
        assert.equal(apply.status, 0, "git apply failed: " + apply.stderr);
        const client = join(directory, "src/client");
        const bannedFiles = [
            "src/app/(playground)/chat/page.tsx",
            "src/app/(playground)/chat/settings/page.tsx",
            "src/app/(playground)/chat/usage/page.tsx",
            "src/app/(playground)/getting-started/page.tsx",
            "src/app/(playground)/onboarding/page.tsx",
            "src/app/api/chat",
            "src/components/(playground)/chat",
            "src/components/(playground)/memory/ask-otter.tsx",
            "src/components/(playground)/sidebar/otter-sidebar.tsx",
            "src/components/svg/otter.tsx",
            "src/components/rbac/otter-page-access.tsx",
            "src/components/(playground)/getting-started",
            "src/components/(playground)/prompt-hub/prompt-otter-inline-assistant.tsx",
            "src/components/(playground)/request/components/trace-improvement-view.tsx",
            "src/components/(playground)/request/components/trace-ai-analysis-panel.tsx",
            "src/lib/platform/chat",
            "src/lib/platform/connectors/memory/ask.ts",
            "src/lib/platform/governance/otter-findings.ts",
            "src/lib/platform/kubernetes/index.ts",
            "src/lib/chat"
        ];
        for (const relativePath of bannedFiles) {
            assert.equal(existsSync(join(client, relativePath)), false, "27-remove-otter-chat-docs-onboarding-chrome must remove " + relativePath);
        }
        const documentationSearch = run("grep", ["-rln", "docs.openlit.io", join(client, "src")], directory);
        const documentationOffenders = [];
        for (const line of documentationSearch.stdout.split("")) {
            if (!line) continue;
            const relativePath = line.slice(directory.length + 1);
            if (
                relativePath.includes("__tests__") ||
                relativePath.endsWith("openground/sdk-usage-dialog.tsx") ||
                relativePath.endsWith("agents/no-coding-agents.tsx")
            )
                continue;
            documentationOffenders.push(relativePath);
        }
        assert.deepEqual(
            documentationOffenders,
            [],
            "27-remove-otter-chat-docs-onboarding-chrome must leave no docs.openlit.io references in the patched client (excluded: openground SDK usage and OpenLIT CLI install snippet)"
        );
        const otterGrep = run(
            "grep",
            ["-rln", "--include=*.ts", "--include=*.tsx", "-e", "ask-otter-panel", "-e", "OtterSidebar", join(client, "src")],
            directory
        );
        const otterOffenders = [];
        for (const line of otterGrep.stdout.split("")) {
            if (!line) continue;
            const relativePath = line.slice(directory.length + 1);
            if (relativePath.includes("__tests__")) continue;
            otterOffenders.push(relativePath);
        }
        assert.deepEqual(
            otterOffenders,
            [],
            "27-remove-otter-chat-docs-onboarding-chrome must leave no Otter/chat surface references in the patched client"
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
test("openlit pin metadata matches the published digest and image tag", () => {
    const environment = readFileSync(join(repositoryRoot, "config/openlit/openlit.env"), "utf8");
    assert.ok(environment.includes(PINNED_IMAGE_DIGEST), `openlit.env must pin image digest ${PINNED_IMAGE_DIGEST}`);
    assert.ok(
        environment.includes(PINNED_IMAGE_TAG),
        `openlit.env must include image tag ${PINNED_IMAGE_TAG} (NOT the source release tag ${PINNED_TAG})`
    );
    assert.doesNotMatch(environment, /^OTLP_REQUIRE_API_KEY=/mu, "OpenLIT 2.1.0 does not consume an OTLP_REQUIRE_API_KEY setting");
    assert.doesNotMatch(
        environment,
        /^(?:OPENLIT_DB_PASSWORD|AUTODEV_CONTROL_API_TOKEN|OPENLIT_OTLP_API_KEY)=/mu,
        "tracked openlit.env must never contain generated secrets"
    );
    assert.doesNotMatch(
        environment,
        /^OPENLIT_DB_PASSWORD=(?:openlit|replace-me)/mu,
        "openlit.env must not commit a runnable weak default for OPENLIT_DB_PASSWORD"
    );
    assert.doesNotMatch(
        environment,
        /^AUTODEV_CONTROL_API_TOKEN=(?:openlit|replace-me)/mu,
        "openlit.env must not commit a runnable weak default for AUTODEV_CONTROL_API_TOKEN"
    );
    assert.match(environment, /OPENLIT_IMAGE=autodev-openlit:[^\s]+-patched/u, "openlit.env must default OPENLIT_IMAGE to the local patched image");

    const compose = readFileSync(join(repositoryRoot, "config/openlit/docker-compose.yml"), "utf8");
    assert.ok(!compose.includes("otelcol"), "docker-compose must not add a sidecar otelcol collector");
    assert.match(compose, /autodev-openlit:[^\s]+-patched/u, "docker-compose must default to the patched image");
    assert.match(compose, /\$\{OPENLIT_DB_PASSWORD:\?[^}]+\}/u, "docker-compose must require OPENLIT_DB_PASSWORD (no weak fallback)");
    assert.match(compose, /\$\{AUTODEV_CONTROL_API_TOKEN:\?[^}]+\}/u, "docker-compose must require AUTODEV_CONTROL_API_TOKEN (no weak fallback)");
    assert.match(compose, /\$\{OPENLIT_OTLP_API_KEY:\?[^}]+\}/u, "docker-compose must require the receiver token from the secret file");
    assert.match(compose, /\$\{AUTODEV_OPENLIT_USAGE_TOKEN:\?[^}]+\}/u, "docker-compose must require the dedicated Usage service token");
    assert.match(compose, /127\.0\.0\.1:4318:4318/u);
    assert.match(compose, /127\.0\.0\.1:4317:4317/u);
    assert.match(compose, /\.\/assets\/clickhouse-init\.sh/u);
    assert.match(compose, /\.\/assets\/clickhouse-config\.xml/u);
    assert.match(
        compose,
        /\.\/assets\/otel-collector-config\.yaml:\/etc\/otel\/otel-collector-config\.yaml:ro/u,
        "the embedded Collector must load the auth-patched pinned config"
    );
    for (const mount of [
        "./assets/clickhouse-init.sh:/docker-entrypoint-initdb.d/init.sh:ro",
        "./assets/clickhouse-config.xml:/etc/clickhouse-server/config.d/custom-config.xml:ro",
        "./assets/otel-collector-config.yaml:/etc/otel/otel-collector-config.yaml:ro"
    ]) {
        assert.equal(compose.split(mount).length - 1, 1, `Compose must mount ${mount} exactly once`);
    }
    assert.match(
        compose,
        /SQLITE_DATABASE_URL:\s*file:\/app\/client\/data\/data\.db/u,
        "the client Prisma database must be configured on its persistent volume"
    );

    const pinScript = readFileSync(join(repositoryRoot, "scripts/openlit/pin-image.sh"), "utf8");
    assert.ok(pinScript.includes(`ghcr.io/openlit/openlit:${PINNED_IMAGE_TAG}`));
    assert.ok(pinScript.includes(PINNED_IMAGE_DIGEST));
    // The default fallback MUST NOT use the source release tag.
    assert.ok(
        !pinScript.includes(`ghcr.io/openlit/openlit:${PINNED_TAG}`),
        "pin-image.sh default tag must be the image tag (2.1.0), not the source release tag (openlit-2.1.0)"
    );

    const buildScript = readFileSync(join(repositoryRoot, "scripts/openlit/build-local.sh"), "utf8");
    assert.match(buildScript, /PATCH_SET_HASH|patch_set_hash/u, "build-local.sh must tag the image by upstream_commit + patch_set_hash");
    assert.match(buildScript, /LOCK_FILE|AUTODEV_OPENLIT_LOCK_FILE/u, "build-local.sh must record the built image id/digest in a lock file");

    assert.match(buildScript, /docker build/u, "build-local.sh must run `docker build` and exit non-zero on failure");
    assert.match(
        buildScript,
        /docker info --format '\{\{\.OSType\}\}\/\{\{\.Architecture\}\}'/u,
        "build-local.sh must derive the native platform from the active Docker daemon"
    );
    assert.match(
        buildScript,
        /--platform "linux\/\$TARGET_ARCH"[\s\\]+--build-arg "TARGETARCH=\$TARGET_ARCH"/u,
        "the target architecture must be explicit for both the image and embedded OTLP binaries"
    );
    const applyPatchCalls = buildScript
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(
            (line) => line === '"$REPO_ROOT/scripts/openlit/apply-patches.sh"' || line === 'if ! "$REPO_ROOT/scripts/openlit/apply-patches.sh"; then'
        );
    assert.equal(applyPatchCalls.length, 1, "build-local.sh is the single owner of patch application");

    const upScript = readFileSync(join(repositoryRoot, "scripts/openlit/up.sh"), "utf8");
    assert.match(upScript, /mktemp -d|AUTODEV_OPENLIT_WORK_DIR/u, "up.sh must use a fresh temporary clone/work directory");
    assert.doesNotMatch(
        upScript,
        /^\s*"\$REPO_ROOT\/scripts\/openlit\/apply-patches\.sh"/mu,
        "up.sh must not apply the patches a second time into the build worktree"
    );
    assert.match(upScript, /docker image inspect/u);
    assert.match(upScript, /LOCKED_IMAGE_ID/u);
    assert.match(upScript, /bootstrap-secrets|replace-me|\bopenlit\b/u, "up.sh must reject weak DB / control secrets before compose ever starts");
    assert.match(upScript, /CODEX_HOME.*openlit-secrets\.env/su, "up.sh must store generated secrets outside the repository");
    assert.match(upScript, /bootstrap-otlp-key/u, "up.sh must materialize the OTLP producer key");
    assert.ok(
        upScript.indexOf("bootstrap-secrets.sh") < upScript.indexOf("up -d"),
        "secrets and receiver auth must be configured before containers start"
    );
    assert.match(upScript, /CREATED_DIRS|trap cleanup/u, "up.sh must only clean up directories it created (no existing .tmp data)");

    const otlpKeyScript = readFileSync(join(repositoryRoot, "scripts/openlit/bootstrap-otlp-key.sh"), "utf8");
    assert.match(otlpKeyScript, /0600/, "bootstrap-otlp-key.sh must write the OTLP key with mode 0600");
    assert.match(otlpKeyScript, /CODEX_HOME/, "bootstrap-otlp-key.sh must write the OTLP key outside the repo (CODEX_HOME or equivalent)");
    assert.match(otlpKeyScript, /Authorization=Bearer%%20/u);
    assert.doesNotMatch(otlpKeyScript, /curl .*api\/v1\/auth/u, "the receiver token must not depend on a nonexistent OpenLIT key-mint API");

    const bootstrapSecrets = readFileSync(join(repositoryRoot, "scripts/openlit/bootstrap-secrets.sh"), "utf8");
    assert.match(
        bootstrapSecrets,
        /OPENLIT_DB_PASSWORD|AUTODEV_CONTROL_API_TOKEN|OPENLIT_OTLP_API_KEY|AUTODEV_OPENLIT_USAGE_TOKEN|AUTODEV_PLAYTEST_CONTROL_API_TOKEN/u,
        "bootstrap-secrets.sh must generate all required secrets"
    );
    assert.match(bootstrapSecrets, /--secret-file/u);
    assert.match(bootstrapSecrets, /chmod 0600/u);

    assert.match(bootstrapSecrets, /openssl|python3/, "bootstrap-secrets.sh must use openssl or python3 to generate strong secrets");
});

test("secret bootstrap writes mode-0600 files outside the repository without printing token values", () => {
    const directory = mkdtempSync(join(tmpdir(), "autodev-openlit-secret-test-"));
    try {
        const secretFile = join(directory, "openlit-secrets.env");
        const keyFile = join(directory, "openlit-otlp-api-key");
        writeFileSync(
            secretFile,
            "OPENLIT_DB_PASSWORD=replace-me-stale-secret\nAUTODEV_CONTROL_API_TOKEN=change-me-stale-service-secret\nAUTODEV_PLAYTEST_CONTROL_API_TOKEN=stale-playtest-secret\n",
            { mode: 0o600 }
        );
        const bootstrap = run("bash", [join(repositoryRoot, "scripts/openlit/bootstrap-secrets.sh"), "--secret-file", secretFile], repositoryRoot);
        assert.equal(bootstrap.status, 0, bootstrap.stderr);
        const keyBootstrap = run(
            "bash",
            [join(repositoryRoot, "scripts/openlit/bootstrap-otlp-key.sh"), "--secret-file", secretFile, "--key-file", keyFile],
            repositoryRoot
        );
        assert.equal(keyBootstrap.status, 0, keyBootstrap.stderr);
        const values = new Map(
            readFileSync(secretFile, "utf8")
                .split("\n")
                .filter((line) => /^[A-Z0-9_]+=/.test(line))
                .map((line) => {
                    const separator = line.indexOf("=");
                    return [line.slice(0, separator), line.slice(separator + 1)];
                })
        );
        const receiverToken = values.get("OPENLIT_OTLP_API_KEY");
        assert.match(values.get("OPENLIT_DB_PASSWORD") ?? "", /^[0-9a-f]{64}$/u);
        assert.match(values.get("AUTODEV_CONTROL_API_TOKEN") ?? "", /^[0-9a-f]{64}$/u);
        const playtestToken = values.get("AUTODEV_PLAYTEST_CONTROL_API_TOKEN");
        assert.match(playtestToken ?? "", /^[0-9a-f]{64}$/u);
        assert.match(receiverToken ?? "", /^[0-9a-f]{64}$/u);
        const stableSecrets = readFileSync(secretFile, "utf8");
        const rerun = run("bash", [join(repositoryRoot, "scripts/openlit/bootstrap-secrets.sh"), "--secret-file", secretFile], repositoryRoot);
        assert.equal(rerun.status, 0, rerun.stderr);
        assert.equal(readFileSync(secretFile, "utf8"), stableSecrets);
        assert.ok(receiverToken);
        assert.ok(playtestToken);
        assert.equal(readFileSync(keyFile, "utf8").trim(), receiverToken);
        assert.equal(
            (bootstrap.stdout + keyBootstrap.stdout).includes(playtestToken),
            false,
            "bootstrap output must never include the Playtest runner token"
        );
        assert.equal(statSync(secretFile).mode & 0o777, 0o600);
        assert.equal(statSync(keyFile).mode & 0o777, 0o600);
        assert.equal(
            (bootstrap.stdout + keyBootstrap.stdout).includes(receiverToken),
            false,
            "bootstrap output must never include the raw receiver token"
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
