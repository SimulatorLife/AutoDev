import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compareStrings, CONTROL_API_WORKSPACES_SCHEMA_ID } from "@simulatorlife/autodev-core";

import { CANONICAL_NAVIGATION } from "../console/src/lib/navigation.ts";

const repositoryRoot = new URL("../", import.meta.url);
const targetStatePath = new URL("docs/autodev-console-target-state.md", repositoryRoot);
const migrationPath = new URL("docs/autodev-console-migration.md", repositoryRoot);

/**
The quote a markdown code span is written with.

The tracker's sentences carry code spans, and the guard reads them as text
rather than as a pattern, so the quote is a character here rather than an
escape inside one.
*/
const QUOTE = "`";

/**
The number of tests a suite file declares.

The tracker records how many of a suite's tests passed, so the count comes
from the suite itself rather than from a number written beside it: a suite
that grows has to be recorded as it grew, and the guard does not go stale.
*/
function suiteSize(relativePath: string): number {
    const source = readFileSync(new URL(relativePath, repositoryRoot), "utf8");
    return source.split("\n").filter((line) => line.startsWith("test(")).length;
}

// Structural helper: every canonical nav resource must be presented in the
// target doc's resource surface. Resources may appear in tree (├── / └──)
// form or as a bolded table heading; both count as canonical presentation.
function canonicalNavSurface(document: string): {
    presented: string[];
    treeEntries: string[];
    groups: { Configure: string[]; Observe: string[]; Operate: string[] };
} {
    // The canonical resource surface lives in its own code fence and groups
    // items under Configure / Observe / Operate. Other ASCII trees (module
    // map, observability plane, control plane, etc.) are not nav surfaces.
    const treeEntries: string[] = [];
    const groups: { Configure: string[]; Observe: string[]; Operate: string[] } = {
        Configure: [],
        Observe: [],
        Operate: []
    };
    const fencePattern = /(?:~~~|```)(?:text)?\n([\s\S]*?)\n(?:~~~|```)/gu;
    for (const fence of document.matchAll(fencePattern)) {
        const block = fence[1] ?? "";
        if (!/\bConfigure\b/.test(block) || !/\bObserve\b/.test(block) || !/\bOperate\b/.test(block)) continue;
        let currentGroup: keyof typeof groups | null = null;
        const groupHeaderRegex = /^[ \t]*(Configure|Observe|Operate)[ \t]*$/;
        const treeEntryRegex = /^[ \t]*[├└]──\s+(\S+?)\s*$/;
        for (const line of block.split("\n")) {
            const headerMatch = groupHeaderRegex.exec(line);
            if (headerMatch && headerMatch[1]) {
                currentGroup = headerMatch[1] as keyof typeof groups;
                continue;
            }
            const m = treeEntryRegex.exec(line);
            if (!currentGroup || !m || !m[1]) {
                continue;
            }

            treeEntries.push(m[1]);
            groups[currentGroup].push(m[1]);
        }
        break;
    }
    const presented: string[] = [];
    for (const item of CANONICAL_NAVIGATION) {
        const escaped = item.replaceAll(/[.*+?^$(){}|[\]\\]/g, String.raw`\$&`);
        const isTreeHit = new RegExp(`^[ \t]*[├└]──\\s+\\**${escaped}\\**\\s*$`, "mu").test(document);
        const isBoldHit = new RegExp(String.raw`\*\*${escaped}\*\*`).test(document);
        if (isTreeHit || isBoldHit) presented.push(item);
    }
    return { presented, treeEntries, groups };
}

// Structural helper: confirms a removed OpenLIT surface is documented as an
// explicit, bolded out-of-scope label (the target doc's "**Label:**"
// convention), not merely named anywhere in passing prose.
function hasBoldOutOfScopeLabel(document: string, phrase: string): boolean {
    const escaped = phrase.replaceAll(/[.*+?^$(){}|[\]\\]/g, String.raw`\$&`);
    return new RegExp(String.raw`\*\*[^*\n]*${escaped}[^*\n]*\*\*`, "u").test(document);
}

test("AutoDev Console target stays reduced, unified, and TypeScript-first", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const { presented, treeEntries, groups } = canonicalNavSurface(target);

    // Every canonical nav resource from console/src/lib/navigation.ts must be presented.
    assert.deepEqual(
        presented.slice().sort(compareStrings),
        [...CANONICAL_NAVIGATION].slice().sort(compareStrings),
        "every CANONICAL_NAVIGATION entry must be presented in the target doc"
    );

    // The resource-surface tree contains every implemented nav resource once.
    // A target resource the Console does not ship yet is allowed only while the
    // migration tracker records its route/navigation gap; no removed product
    // surface can sneak in unrecorded.
    const treeSet = new Set(treeEntries);
    for (const item of CANONICAL_NAVIGATION) {
        assert.ok(treeSet.has(item), `Canonical nav "${item}" must appear in the resource-surface tree`);
    }
    assert.equal(treeSet.size, treeEntries.length, "resource-surface tree must not repeat a resource");
    const migration = readFileSync(migrationPath, "utf8");
    const implemented = new Set<string>(CANONICAL_NAVIGATION);
    for (const item of treeEntries) {
        if (implemented.has(item)) continue;
        assert.ok(
            migration.includes(`The top-level ${item} route and navigation item are not implemented yet`),
            `Target-only resource "${item}" must be recorded as a migration gap`
        );
    }

    // Configure / Observe / Operate must each contain exactly its canonical
    // members from the target doc's tree (mirroring the document; no invented
    // group assignments).
    assert.deepEqual(
        groups.Configure.slice().sort(compareStrings),
        ["Agents", "Hooks", "MCPs", "Overview", "Permissions", "Prompts", "Providers", "Skills", "Tools"],
        "Configure tree keeps canonical resources and the migration-tracked Overview target"
    );
    assert.deepEqual(
        groups.Observe.slice().sort(compareStrings),
        ["Evaluations", "Playtesting", "Usage"],
        "Observe must list exactly its three canonical nav resources"
    );
    assert.deepEqual(
        groups.Operate.slice().sort(compareStrings),
        ["GitHub", "Workspaces"],
        "Operate must list exactly its two canonical nav resources"
    );
    assert.equal(
        groups.Configure.length + groups.Observe.length + groups.Operate.length,
        treeEntries.length,
        "every canonical nav resource must appear under Configure/Observe/Operate"
    );

    // Removed OpenLIT product surfaces must be explicitly listed as out of scope
    // (semantic concept: each removed surface is named as something not shipped).
    for (const removed of [
        "Accounts/users",
        "Organizations/organisations",
        "Environments",
        "Projects",
        "Rule Engine",
        "OpenGround",
        "GPU dashboard/monitoring",
        "OpenLIT agent discovery/instrumentation and Controller daemon",
        "Otter/chat"
    ]) {
        assert.ok(
            hasBoldOutOfScopeLabel(target, removed),
            `Removed OpenLIT surface "${removed}" must be documented with a bolded out-of-scope label`
        );
    }

    // Single-user AutoDev control and observability console (durable product shape).
    assert.match(target, /single-user[^.\n]*AutoDev control and observability console/u);
    assert.match(target, /Use \*\*Workspaces\*\*,\s*not OpenLIT Projects/u);

    // All AutoDev-owned Console code is TypeScript/TSX (no second-language app).
    assert.match(target, /All AutoDev-owned Console application(?:\/)?control code is TypeScript\/TSX/u);

    // No iframe/embed/stitch together of foreign dashboards.
    assert.match(target, /Do not iframe, embed, or visually stitch together/u);

    // OpenLIT Controller / Go Controller daemon is not shipped.
    assert.match(target, /OpenLIT\s+(?:Go )?Controller(?: daemon)? is not shipped/u);

    assert.match(target, /retained OpenLIT server renders URL-filtered telemetry pages at request time/u);

    // RuleSync is the source of truth for losslessly-representable surfaces.
    assert.match(target, /RuleSync tool as the source of truth/u);

    // Skill definitions and eligibility have distinct canonical owners; runtime
    // exposure/use remain telemetry facts and missing sources stay explicit.
    assert.match(
        target,
        /Canonical skill definitions and descriptive metadata come from `\.rulesync\/skills`; role eligibility is joined from the execution contract/u
    );
    assert.match(target, /A missing or invalid RuleSync catalog is not a successful empty catalog/u);

    // Providers is the top-level Configure resource and the one editable
    // surface for provider enablement/routing; models and routing stay inside
    // it rather than becoming further top-level nav items.
    assert.match(
        target,
        /\*\*Providers\*\* is (?:a top-level Configure resource|listed directly after Agents) in the (?:Console|Configure) navigation/u
    );
    assert.match(
        target,
        /\| Per-role priority and model assignment for Orchestrator\/Subagent, per-agent-role models, provider-wide agent limits, provider enable\/disable, model enablement, priority\/fallback groups, dynamic role\/model preferences, routing \|\s*Providers \(Providers and Models tabs\)\s*\|/u
    );
    assert.match(target, /Provider rows are not globally draggable: routing precedence is per-role, edited/u);
    assert.ok(target.includes("Every editable configuration control persists its change immediately; do not require a separate Save button."));
    assert.ok(target.includes("Apply remains appropriate for non-persistent filter groups that are deliberately staged as one URL state"));
    assert.ok(
        target.includes("Do not place a second Apply/Save control beside one selection; submit the complete owning form through its existing route."),
        "direct-apply policy must prohibit a second Apply/Save control beside a single safe selection"
    );
    assert.ok(
        target.includes(
            "Visual hierarchy is explicit per interaction group: within any toolbar, form, row, or dialog that offers more than one action, exactly one renders with the highest-emphasis style; secondary and destructive actions use lower-emphasis or outline styles, and heading levels track page > section > item nesting rather than decorative sizing. A page is not required to carry a primary action merely because it has content."
        ),
        "UI policy must codify visual hierarchy per interaction group (not one primary action per page) and heading levels tracking page/section/item nesting"
    );
    assert.ok(
        target.includes(
            "non-persistent filter groups that are deliberately staged as one URL state, preview/validation steps, or consequential actions that need review or confirmation"
        ),
        "staged-submit policy must enumerate the justified exceptions requiring explicit Apply/Save"
    );
    assert.ok(
        target.includes("do not stage a lone workspace/scope choice"),
        "staged-submit policy must rule out staging a single scope/workspace choice"
    );
    assert.ok(
        target.includes("Immediate mutations stay server-authoritative: do not claim success optimistically."),
        "immediate single-choice applies must be server-confirmed, not optimistic"
    );
    assert.ok(
        target.includes(
            "The refreshed control value is the confirmed state, and an unconfirmed or failed write must produce an accessible, actionable notice."
        ),
        "a failed or unconfirmed immediate write must surface an accessible, actionable notice"
    );
    assert.ok(
        target.includes("Asynchronous actions that remain in place show a visible pending state and announce it accessibly until completion."),
        "UI policy must require visible and announced pending state for async actions that remain in place"
    );
    assert.ok(
        target.includes(
            "Changing or submitting any Console form or control must not cause a full document reload: configuration changes auto-save, filters may use an explicit Apply action where staged URL state is intentional, and GET/POST updates use in-place client navigation while preserving URL state and server-confirmed feedback."
        ),
        "UI policy must require in-place client navigation/update without full document reloads for all form submissions"
    );
    assert.ok(
        target.includes(
            "In-place requests provide visible pending feedback during execution, preserve keyboard focus and visible focus states, and show Runtime-confirmed values or an accessible, actionable failure notice when confirmation fails."
        ),
        "UI policy must require visible pending feedback, keyboard focus preservation, and confirmed or error status for in-place requests"
    );
    assert.doesNotMatch(target, /navigate(?:s)? normally/u, "target state must not allow form submissions or filter changes to navigate normally");
    assert.doesNotMatch(
        target,
        /do not require an in-place pending indicator for the navigation/u,
        "target state must not exempt form navigation from in-place pending indicators"
    );
    assert.ok(
        target.includes("System status is shown adjacent to the control or resource it describes, not centralized on an unrelated page."),
        "UI policy must keep system status adjacent to its owning control/resource rather than requiring an unowned nav-wide badge"
    );
    assert.ok(
        target.includes("Every control keeps a persistent accessible name, keyboard operation, visible focus, and a reason when disabled."),
        "direct-apply controls must keep standard accessible-name/keyboard/focus/disabled-reason guarantees"
    );
    assert.ok(
        target.includes("Auto-submit must work for keyboard selection as well as pointer input; never rely on color, hover text, or position alone."),
        "auto-submit on a direct-apply control must work via keyboard, not just pointer/visual cues"
    );
    assert.ok(
        target.includes(
            "Prefer recognition over recall: operators choose from visible, labeled, searchable lists, dropdowns, and breadcrumbs instead of memorizing resource IDs, slugs, or command syntax, and a form shows the currently effective or previously entered value rather than requiring the operator to recall it from elsewhere."
        ),
        "UI policy must codify recognition over recall: visible searchable choices and prefilled effective values instead of memorized IDs"
    );
    assert.ok(
        target.includes("Keep labels, controls, and their state feedback in one aligned group."),
        "a direct-apply control's label, control, and feedback must stay visually and structurally grouped"
    );
    assert.ok(
        target.includes(
            "At phone widths, controls wrap or scroll within their owning region rather than hiding the action or breaking the relationship between a label and its value."
        ),
        "phone-width layout must keep the control reachable and its label/value relationship intact, never hidden"
    );
    assert.ok(
        target.includes(
            "Core workflows must be operable at both phone and desktop widths. Navigation and primary content may reflow into a single scrollable column, and secondary detail may progressively disclose into drawers or tabs, but all controls needed for core workflows remain reachable without hover- or pointer-only access."
        ),
        "UI policy must state core workflows work at phone and desktop widths, may reflow and progressively disclose secondary detail, keep core controls reachable, and avoid hover-/pointer-only access"
    );
    assert.ok(
        target.includes(
            'Preserve WCAG 2.1 AA contrast (>= 4.5:1 for text, >= 3:1 for large text and UI component boundaries) in the dark-only palette; enforced by the `contrastRatio` assertions in [`tests/autodev-console-target-state.test.ts`](../tests/autodev-console-target-state.test.ts) (test: "Console semantic text and status surfaces meet WCAG AA contrast").'
        ),
        "UI policy must name the WCAG 2.1 AA contrast standard, its numeric thresholds, and the existing contrast test that enforces them"
    );
    assert.match(target, /Every editable configuration control persists its change immediately; do not require a separate Save button\./u);
    assert.match(
        target,
        /Changing or submitting any Console form or control must not cause a full document reload: configuration changes auto-save, filters may use an explicit Apply action where staged URL state is intentional, and GET\/POST updates use in-place client navigation while preserving URL state and server-confirmed feedback\./u,
        "acceptance contract must guard no-document-reload invariant for all Console form submissions"
    );
    // Pin the actual §9 Providers contract, not a later summary that could stay
    // green while the detailed table contradicts it.
    const providersHeading = "### Providers\n";
    const providersStart = target.indexOf(providersHeading);
    const providersEnd = providersStart === -1 ? -1 : target.indexOf("\n### ", providersStart + providersHeading.length);
    const providersSection = providersStart === -1 ? "" : target.slice(providersStart, providersEnd < 0 ? undefined : providersEnd);
    assert.ok(providersSection.length > 0, "the Providers target section exists");
    assert.ok(providersSection.includes("exactly **five primary columns**"), "the canonical Providers table must include all five product columns");
    assert.match(providersSection, /^\| \*\*Active Agents\*\*\s+\|/mu, "Active Agents is part of the canonical Providers table");
    assert.match(
        providersSection,
        /\*\*Every\*\* verdict carries a re-check control inside the badge/u,
        "the re-check control must be on every provider verdict, not only a failing one"
    );
    assert.match(
        providersSection,
        /Model availability records the provider's evidence[\s\S]*outside request, routing, and page-load hot paths[\s\S]*observed list[\s\S]*stale last-known list[\s\S]*unavailable source[\s\S]*A provider-discovered ID is not automatically routeable[\s\S]*cannot be selected until the route supports them[\s\S]*IDs are preserved verbatim, including case/u,
        "provider model discovery must be bounded, provider-owned, and explicit about freshness"
    );
    assert.match(
        providersSection,
        /New role assignments and model-enablement writes require a routeable ID from a current account listing or a documented provider declaration[\s\S]*preserve it unchanged/u,
        "stale discovery may preserve an existing routing choice but cannot authorize a new model"
    );
    assert.match(
        providersSection,
        /`declared` with the documentation as their source[\s\S]*Declared, not discovered[\s\S]*no account observation timestamps[\s\S]*exact ID to the ACP executor using `--model`/u,
        "Copilot declarations preserve their evidence and select the actual ACP model"
    );
    assert.match(
        target,
        /The authenticated, read-only `get-provider-models` Incur operation publishes/u,
        "provider model discovery must have a typed read-only Runtime boundary"
    );
    for (const removedColumn of ["Role Enablement", "Health", "Credential", "Available Models", "Tier Priority"]) {
        assert.doesNotMatch(
            target,
            new RegExp(String.raw`\| ${removedColumn} \|`, "u"),
            `Providers must not restore the removed ${removedColumn} column`
        );
    }

    // Item-scoped controls live with their item: on its list row and in its
    // detail view inside the owning resource, never on a detached page.
    assert.match(target, /^### Contextual controls$/mu);
    assert.match(target, /appear on that item's row or card in its resource list view \*\*and\*\* in that item's detail view/u);
    assert.match(target, /Pages outside the owning resource show the item's state read-only and link to it/u);
    assert.ok(!treeSet.has("Models") && !treeSet.has("Routing"), "Models/Routing must not appear as top-level nav resources");
});

test("documentation keeps one broad target-state authority", () => {
    const removed = [
        "docs/AUTODEV_PLATFORM_MIGRATION.md",
        "docs/ui-control-plane.md",
        "docs/typescript-target-state.md",
        "docs/prompt-catalog-migration.md",
        "docs/observability-target-state.md",
        "docs/metrics-dashboard.md",
        "docs/opencli-hybrid-concept.md"
    ];

    for (const path of removed) {
        assert.equal(existsSync(new URL(path, repositoryRoot)), false, `${path} must stay removed after consolidation`);
    }

    const documentationIndex = readFileSync(new URL("docs/README.md", repositoryRoot), "utf8");
    assert.match(documentationIndex, /one broad target-state authority/i);
    assert.match(documentationIndex, /autodev-console-target-state\.md/);

    for (const path of ["README.md", "docs/local-setup.md", "docs/provider-routing.md", "docs/prompt-ownership.md"]) {
        const content = readFileSync(new URL(path, repositoryRoot), "utf8");
        assert.doesNotMatch(content, /docs\/AUTODEV_PLATFORM_MIGRATION\.md/);
        assert.doesNotMatch(content, /docs\/metrics-dashboard\.md/);
        assert.doesNotMatch(content, /docs\/merge-conflict-handling\.md/);
        assert.doesNotMatch(content, /127\.0\.0\.1:4100\/dashboard/);
    }

    // Rule 6 of docs/README.md -- normative documentation uses repo-relative
    // paths -- holds for the whole doc tree, not for a hand-listed subset of it.
    // Listing the files instead of deriving them let a doc join the tree already
    // breaking the rule, which is exactly how docs/autodev-console-migration.md
    // came to carry one machine's home directory while every guarded file stayed
    // green. Any home directory counts, not one developer's, so a path recorded on
    // a different machine is caught by the same guard.
    const normativeDocumentation = readdirSync(new URL("docs/", repositoryRoot), {
        withFileTypes: true
    })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => `docs/${entry.name}`)
        .concat("README.md")
        .sort(compareStrings);
    assert.ok(normativeDocumentation.length > 5, "the doc tree is what this rule governs, not a fixed list of files");
    for (const path of normativeDocumentation) {
        const content = readFileSync(new URL(path, repositoryRoot), "utf8");
        assert.doesNotMatch(content, /\/(?:Users|home)\/[a-z0-9_.-]+\//i, `${path} must not carry a machine-specific absolute path`);
    }
});

test("canonical target defines the flat four-module monorepo", () => {
    const target = readFileSync(targetStatePath, "utf8");

    for (const module of ["console/", "runtime/", "core/", "data/"]) {
        assert.match(target, new RegExp(String.raw`\b${module.replace("/", String.raw`\/`)}`));
    }

    // Flat pnpm TypeScript monorepo (no apps/packages/modules wrappers).
    assert.match(target, /small, flat pnpm TypeScript monorepo/u);
    assert.match(target, /Do not introduce\s+apps\/,\s+packages\/,\s+or\s+modules\/\s+wrappers/u);

    // Each nav resource is a feature folder, not a package per resource.
    assert.match(target, /do not create a package per (?:left-)?navigation resource/u);
    assert.match(target, /keep navigation resources as feature folders/u);
    assert.match(target, /Do not create (?:agents\/, skills\/, mcps\/, prompts\/, etc\. )?as separate packages/u);

    // Producer telemetry path lives under runtime/src/telemetry/.
    assert.match(target, /runtime\/src\/telemetry\//);

    // core/ stays infrastructure-independent (no AutoDev module deps inward).
    assert.match(target, /core\/\s*remains infrastructure-independent/u);

    // Console must mutate canonical/runtime state only through the Control API.
    assert.match(target, /console\/\s*never bypasses the Control API/u);

    // No separate ui/ workspace until a real second UI consumer exists.
    assert.match(target, /until a real second UI consumer exists/u);
});

test("monorepo layout, console features, and control API match target state exactly", () => {
    const workspaceYaml = readFileSync(new URL("pnpm-workspace.yaml", repositoryRoot), "utf8");
    assert.ok(workspaceYaml.includes("- console"));
    assert.ok(workspaceYaml.includes("- runtime"));
    assert.ok(workspaceYaml.includes("- core"));
    assert.ok(workspaceYaml.includes("- data"));

    for (const module_ of ["console", "runtime", "core", "data"]) {
        assert.ok(existsSync(new URL(`${module_}/package.json`, repositoryRoot)));
        assert.ok(existsSync(new URL(`${module_}/tsconfig.json`, repositoryRoot)));
        assert.ok(existsSync(new URL(`${module_}/src/index.ts`, repositoryRoot)));
    }

    // Every canonical nav resource has a Console feature folder.
    const featureFolders = CANONICAL_NAVIGATION.map((item) => item.toLowerCase());
    for (const feat of featureFolders) {
        assert.ok(existsSync(new URL(`console/src/features/${feat}`, repositoryRoot)), `console/src/features/${feat} must exist`);
    }

    assert.equal(
        existsSync(new URL("console/app/mcps/[name]/page.tsx", repositoryRoot)),
        true,
        "MCP details must have a URL-addressable Console route"
    );
    assert.equal(
        existsSync(new URL("console/src/features/mcps/McpDetailView.ts", repositoryRoot)),
        true,
        "MCP detail rendering belongs to the Console feature"
    );

    // Providers keeps provider and model detail inside its own resource.
    for (const route of [
        "console/app/providers/page.tsx",
        "console/app/providers/[id]/page.tsx",
        "console/app/providers/[id]/models/[model]/page.tsx"
    ]) {
        assert.ok(existsSync(new URL(route, repositoryRoot)), `${route} must be a URL-addressable Providers route`);
    }

    // Ensure removed concepts are not present as features.
    for (const removed of ["accounts", "users", "organizations", "environments", "projects", "rules", "openground", "gpu", "otter"]) {
        assert.equal(
            existsSync(new URL(`console/src/features/${removed}`, repositoryRoot)),
            false,
            `Removed concept ${removed} must not exist in console/src/features`
        );
    }
});

/**
The flags that split a suite into its confined lane and its host lane: tests
named `[host] ...` need host capabilities a confined command cannot have.
*/
const HOST_TEST_SKIP = String.raw`--test-skip-pattern='^\[host\] '`;
const HOST_TEST_ONLY = String.raw`--test-name-pattern='^\[host\] '`;
const ROOT_TEST_SKIP = String.raw`--test-skip-pattern='^(?:\[host\] |\[serial\] )'`;

test("root quality scripts validate all code workspaces", () => {
    const manifest = JSON.parse(readFileSync(new URL("package.json", repositoryRoot), "utf8")) as { scripts: Record<string, string> };

    assert.match(manifest.scripts.test ?? "", /test:root.*--recursive.*--workspace-concurrency=1.*test/u);
    assert.match(manifest.scripts.typecheck ?? "", /typecheck:root.*--recursive.*typecheck/u);
    // Formatting runs through the scoped runner; its unscoped run covers the
    // runner's whole formatting scope, which must name every code workspace.
    assert.equal(manifest.scripts.format, "node scripts/run-scoped-check.ts format");
    const formatScope =
        /const FORMAT_SCOPE[^=]*=\s*\[\s*\.\.\.\[([^\]]*)\]/u.exec(
            readFileSync(new URL("scripts/run-scoped-check.ts", repositoryRoot), "utf8")
        )?.[1] ?? "";
    for (const workspace of ["core", "data", "console", "runtime"]) {
        assert.match(formatScope, new RegExp(`"${workspace}"`, "u"));
        const workspaceManifest = JSON.parse(readFileSync(new URL(`${workspace}/package.json`, repositoryRoot), "utf8")) as {
            scripts: Record<string, string>;
        };
        // The contract is Node's recursive test discovery without shell globs.
        // A workspace may preload a module first -- the Runtime preloads the
        // state-isolation helper, because a test that persisted the routing
        // policy without isolating its state file overwrote the live router's --
        // but it may not narrow the discovery to a glob of files.
        // A workspace with host tests skips them by name, which narrows
        // nothing it discovers: `test:host` runs exactly the skipped ones.
        const hostTests = workspaceManifest.scripts["test:host"];
        const testScript = workspaceManifest.scripts.test ?? "";
        if (hostTests !== undefined) {
            assert.ok(testScript.endsWith(` ${HOST_TEST_SKIP}`), `${workspace} must skip exactly its host tests`);
            assert.equal(
                hostTests.replace(" --test-concurrency=1", ""),
                testScript.replace(HOST_TEST_SKIP, () => HOST_TEST_ONLY),
                `${workspace} test:host must run exactly the tests its suite skips`
            );
            if (workspace === "runtime") {
                assert.ok(hostTests.includes(" --test-concurrency=1 "), "Runtime host tests must run serially");
            }
        }
        const discovery = testScript.replace(` ${HOST_TEST_SKIP}`, "");
        assert.doesNotMatch(discovery, /[*?[\]]/u, `${workspace} must not select its tests with a shell glob`);
        assert.equal(
            discovery
                .replace(/^node\b/u, "")
                .replace(/--import\s+\S+/u, "")
                .trim(),
            "--test",
            `${workspace} must use Node's recursive test discovery without shell globs`
        );
    }
    const rootTestScript = manifest.scripts["test:root"] ?? "";
    assert.ok(rootTestScript.includes(ROOT_TEST_SKIP), "the parallel root suite must skip host and serial tests");
    assert.ok(rootTestScript.includes("pnpm run test:root:serial"), "the root suite must run its serial tests");
    const serialLaneSeparator = rootTestScript.indexOf("; root_suite_exit=");
    const parallelRootScript = serialLaneSeparator === -1 ? rootTestScript : rootTestScript.slice(0, serialLaneSeparator);
    const rootSkipIndex = parallelRootScript.indexOf(ROOT_TEST_SKIP);
    assert.notEqual(rootSkipIndex, -1, "the parallel root suite must use the combined skip pattern");
    const hostCompatibleScript = [
        parallelRootScript.slice(0, rootSkipIndex),
        HOST_TEST_ONLY,
        parallelRootScript.slice(rootSkipIndex + ROOT_TEST_SKIP.length)
    ].join("");
    assert.equal(manifest.scripts["test:root:host"], hostCompatibleScript);
    assert.match(manifest.scripts["test:host"] ?? "", /test:root:host.*--recursive.*--workspace-concurrency=1.*test:host/u);
});

test("canonical migration tracker records the current repository quality-gate evidence", () => {
    // Per the docs contract, current implementation state and acceptance evidence
    // live in autodev-console-migration.md. The target doc owns the policy; the
    // migration tracker owns the recorded evidence.
    const target = readFileSync(targetStatePath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");
    assert.ok(migration.length > 0, "migration tracker must exist and be populated");

    // Quality-gate policy is durable and therefore lives in the target doc.
    assert.match(target, /all four code workspaces share root formatting\/lint\/test\/TypeScript policy/u);

    // Each concrete quality-gate category records its exact current evidence
    // in the migration tracker: the specific pnpm script result, not merely a
    // generic nearby mention of the category name.
    // typecheck
    assert.match(
        migration,
        /`pnpm (?:run )?typecheck` passes for root and all four workspaces/u,
        "typecheck evidence must record the current root and workspace typecheck result"
    );
    // Lint/format status is evidence, not a desired green badge. This checked
    // repository state passes both gates, so the tracker must record that result.
    assert.match(migration, /`pnpm lint:ci` passes with no findings/u, "the tracker must report the current repository-wide lint result");
    assert.match(migration, /`pnpm format:check` passes/u, "the tracker must record the current repository-wide formatting result");
    assert.match(
        migration,
        /`TMPDIR=\/tmp pnpm test:root` reports \d+ tests \/ \d+ passed \/ 0 failed \/ \d+ skipped/u,
        "the tracker must record the root suite result under the isolated-temp collision reproduction"
    );
    // The tracker records how many of a suite's tests passed. That number is
    // the suite's own size, so it is read from the suite: a suite that grows
    // has to be recorded as it grew, and the guard stays true without anyone
    // editing it.
    const launcherSuite = suiteSize("tests/config/mcp-launcher.test.ts");
    assert.ok(
        migration.includes(
            `MCP launcher fixture selects a temp root outside any initialized CocoIndex project and passes ${launcherSuite}/${launcherSuite} under ${QUOTE}TMPDIR=/tmp${QUOTE}`
        ),
        "the tracker must record the MCP launcher fixture result under the isolated-temp collision reproduction"
    );
    const manifestSuite = suiteSize("tests/platform/runtime-manifest.test.ts");
    assert.ok(
        migration.includes(`runtime manifest closure passes ${manifestSuite}/${manifestSuite}`),
        "the tracker must record the runtime manifest closure result"
    );

    // p25 acceptance must record concrete OpenLIT patch-level evidence, not a
    // bare "p25" mention: the patch-application suite result, the patched
    // client typecheck result, and the local live-acceptance probe list.
    assert.match(migration, /p25 patch-application suite passes \d+\/\d+/u, "p25 patch-application suite evidence must be recorded");
    assert.match(migration, /patched p25 client typecheck passes/u, "patched p25 client typecheck evidence must be recorded");
    assert.match(
        migration,
        /local p25 health[\s\S]{0,200}service-token redaction/u,
        "p25 live acceptance probe evidence (health/OTLP/usage/redaction) must be recorded"
    );
    assert.match(
        migration,
        /Patch 26 is active in the current p28c7 image[\s\S]{0,260}authenticated `OpenLITUsageClient\.queryTrace`[\s\S]{0,220}cross-source correlation/u,
        "p26 route deployment must be distinguished from unverified trace/evaluation correlation"
    );

    // Data's ConfigRepository must be documented as owning workspaces.json as
    // the canonical workspace registry (ownership, not a bare co-occurrence).
    assert.match(
        migration,
        /config\/workspaces\.json[\s\S]{0,120}canonical workspace registry[\s\S]{0,120}ConfigRepository/u,
        "workspaces.json must be documented as the canonical registry owned by ConfigRepository"
    );

    // The target doc must not regress into claiming root TypeScript still fails.
    assert.doesNotMatch(target, /root TypeScript project still reports \d+ diagnostics/u);
});

test("Usage Active Sessions is a runtime-scoped selection, not a time range", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");

    const section = /###\s+Active Sessions\b([\s\S]*?)(?=\n##\s|\n###\s)/u.exec(target);
    assert.ok(section, "the Usage Active Sessions requirement must be defined");
    const body = section?.[1] ?? "";

    // The option exists and is scoped to live runtime state rather than to an
    // interval. This is the whole point of the requirement, so it is asserted
    // positively: an option described only as another range would satisfy a
    // weaker "mentions Active Sessions" check and be wrong.
    assert.match(body, /not a temporal window/u);
    assert.match(body, /Control API runtime projection/u);

    // Must not be approximated as a shortened/derived range, and must not be
    // inferred from span recency: absent telemetry is not inactivity.
    assert.match(body, /must not approximate it as a shortened or derived range/u);
    assert.match(body, /absence of telemetry is not evidence that a session is inactive/u);

    // Sharing the control with the time ranges is a presentation decision, so
    // the label must be renamed off "Time range" -- otherwise one control
    // advertises a window it does not always apply.
    assert.match(body, /same control as the time ranges/u);
    assert.match(body, /must not keep reading \*\*Time range\*\*/u);
    assert.match(body, /label the control \*\*Usage scope\*\*/u);

    // Missing evidence must stay explicit and must never become a synthesized
    // zero, while a measured zero stays a valid reading.
    assert.match(body, /must never render a synthesized `0` active sessions/u);
    assert.match(body, /measured zero/u);

    // Reads stay read-only and reuse the single runtime authority rather than
    // creating a second session store.
    assert.match(body, /stays read-only/u);
    assert.match(body, /no second session registry/u);

    // URL-persisted with the rest of the Usage selection, and custom bounds do
    // not silently apply to this scope.
    assert.match(body, /URL-persisted/u);
    assert.match(body, /do not apply to this scope/u);

    // Session identifiers stay out of metric dimensions.
    assert.match(body, /stay out of metric dimensions/u);

    // The migration tracker distinguishes source implementation from live
    // deployment and keeps the historical attribution limit explicit.
    assert.match(migration, /Active Sessions is implemented as a distinct scope over the Runtime read-only/u);
    assert.match(migration, /Runtime v3 source now exposes bounded live identities/u);
    assert.match(migration, /OpenLIT patch 77 deployment and live acceptance are pending/u);
    assert.match(migration, /236 of 251 90-day provider hops have no source-reported workspace/u);
});

test("Usage cost and unavailable evidence remain honest", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");
    const usage = /###\s+Usage dashboard\b([\s\S]*?)(?=\n###\s+Active Sessions)/u.exec(target);
    assert.ok(usage, "the Usage dashboard contract must be present");
    const body = usage?.[1] ?? "";
    assert.match(body, /`autodev-openlit-usage-v7`/u);
    assert.match(body, /bounded recent-attempt list/u);
    assert.match(body, /Core owns the canonical `USAGE_VARIABLE_IDS` tuple/u);
    assert.match(body, /fixed OpenLIT endpoint mirrors this bounded list/u);
    assert.match(body, /Filter-option discovery must be time-bounded/u);
    assert.match(body, /Do not enumerate distinct values across unrelated OpenLIT telemetry services/u);
    assert.match(body, /gen_ai\.usage\.cost/u);
    assert.match(body, /estimate, not a provider bill/u);
    assert.match(body, /empty aggregate is not a measured `\$0`/u);
    assert.match(body, /one shared unavailable state/u);
    assert.match(body, /one process-wide bounded queue shared across overlapping requests/u);
    assert.match(body, /validates a bounded Usage snapshot through the same Data client\/parser/u);
    assert.match(body, /healthy OpenLIT root page is not proof that its Usage API matches the Console contract/u);
    assert.match(body, /Provider-attempt spans carry only validated `autodev\.workspace` and `autodev\.agent\.role` context/u);
    assert.match(target, /from the `autodev\.context_compaction` spans the Runtime publishes/u);
    assert.match(target, /does not query the `autodev\.context\.compactions` metric for these widgets/u);
    assert.match(target, /Provider and Skill filters do not have source-confirmed semantics on this agent-side signal/u);
    // The compaction signal has a producer again, so the retired attribute
    // that only the dead widget filters and the session summary referenced is
    // gone from the contract.
    assert.doesNotMatch(target, /autodev\.request_kind=compaction/u);
    assert.match(migration, /Provider\/Skill selections fail closed for these panels/u);
    assert.match(migration, /provider attempt\/error breakdowns/u);
    assert.match(migration, /source-confirmed context-compaction counts, time series/u);
    assert.match(migration, /skill event breakdowns filtered/u);
    assert.match(migration, /Full trace search\/exploration beyond the bounded recent-attempt list remains/u);
});

test("a page states its subject once and never narrates the search that reached it", () => {
    const target = readFileSync(targetStatePath, "utf8");

    // The general policy, in the UI contract that owns density and page
    // structure.
    assert.match(
        target,
        /\*\*A page states its subject once\.\*\*[\s\S]*?A surface shows the evidence it is about, not a receipt of the search that led to it\./u,
        "the target state must state that a surface shows the evidence it is about, not a receipt of the search that led to it"
    );
    assert.match(
        target,
        /The control that scoped the page keeps the id the page is scoped to; the page states what was found\./u,
        "the policy must say that the search control keeps the scoped id while the page states what was found"
    );

    // Its consequence for the session diagnostics page and its contract.
    const diagnostics = /### Session diagnostics and session-scoped Usage\n([\s\S]*?)(?=\n### )/u.exec(target)?.[1] ?? "";
    assert.ok(diagnostics.length > 0, "the session diagnostics target section exists");
    assert.match(diagnostics, /\*\*A session's page does not narrate the lookup that reached it\.\*\*/u);
    assert.match(diagnostics, /autodev-session-diagnostics-v3/u);

    // And the Console does not render the receipt it removed.
    for (const file of consoleSourceFiles()) {
        const source = readFileSync(file, "utf8");
        assert.doesNotMatch(source, /Matched by/u, `${file} must not narrate how a looked-up id was resolved`);
        assert.doesNotMatch(source, /Resolved from/u, `${file} must not repeat the id the operator typed`);
        assert.doesNotMatch(source, /Matched an observed exact internal session ID/u, `${file} must not narrate how a looked-up id was resolved`);
    }
});

test("the repository-owned resources expose no write path at all", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const controlApi = /## 11\. Control API and authorization\n([\s\S]*?)(?=\n## )/u.exec(target)?.[1] ?? "";
    // The skill, hook, prompt and permission resources are repository-owned, so
    // the Control API reads them and writes nothing.
    assert.match(controlApi, /Hooks, skills, prompts\/commands and permissions reads are authenticated and read-only\./u);
    assert.match(
        controlApi,
        /Keep Skills, Prompts\/Commands, Hooks, and Permissions read-only: do not add write or unsaved-preview operations or same-origin Console proxy\/actions for them\./u
    );
    // And no other route may become an alternate way to make the same change.
    assert.match(controlApi, /No alternate role-assignment or permission-grant mutation path may bypass this policy\./u);
    // The read side still separates an observed empty assignment from one that
    // could not be observed.
    assert.match(controlApi, /Skill assignment reads retain observed empty sets separately from unavailable\/unobserved assignments\./u);
});

test("git change metrics are defined with exact counting and cardinality rules", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");

    const section = /###\s+Git change metrics\b([\s\S]*?)(?=\n##\s|\n###\s)/u.exec(target);
    assert.ok(section, "the git change metrics requirement must be defined");
    const body = section?.[1] ?? "";

    // All six requested signals are named as instruments. Checking each one
    // individually matters: a doc that described the family in prose but
    // omitted, say, files_deleted would satisfy a family-level assertion.
    for (const instrument of [
        "autodev.git.commits",
        "autodev.git.files_changed",
        "autodev.git.files_added",
        "autodev.git.files_deleted",
        "autodev.git.lines_added",
        "autodev.git.lines_removed"
    ]) {
        assert.ok(body.includes(instrument), `${instrument} must be a named instrument`);
    }

    // Counting semantics: once per commit, across producers.
    assert.match(body, /counted once for the commit object actually created/u);
    assert.match(body, /must not be counted twice/u);

    // files_added/files_deleted are subsets of files_changed -- the double-count
    // trap when the three are summed into one total.
    assert.match(body, /subsets?\*\* of files changed/u);
    assert.match(body, /never sum all three and double-count/u);

    // Not inferred from proxies, and attribution only where the source knows it.
    assert.match(body, /do not infer commits, files, or lines/u);
    assert.match(body, /only where the owning Runtime source actually knows/u);

    // Cardinality/privacy: no paths, URLs, branch names, or SHAs as dimensions.
    assert.match(body, /file paths, repository URLs, branch names, and commit metadata never become metric dimensions/u);

    // Partial measurement stays partial; missing stats are unavailable.
    assert.match(body, /reported as partial/u);
    assert.match(body, /unavailable, never zero/u);
    assert.match(body, /make total lines added\/removed unavailable/u);

    // Rates require a shared scope/range.
    assert.match(body, /same scope and time range/u);

    // Observes change output; does not fork Git authority or grant mutation.
    assert.match(body, /does not become a second Git, workspace, or GitHub authority/u);
    assert.match(body, /no Git mutation path/u);

    // The exporter must preserve the cumulative temporality required by the
    // fixed metrics query, and the migration tracker must distinguish source
    // implementation from still-pending live acceptance.
    assert.match(body, /Runtime's OTLP metric exporter explicitly uses CUMULATIVE temporality/u);
    assert.match(migration, /p76 live; source-confirmed commit and diff totals observed; partial line totals fail closed/u);
    assert.match(migration, /The 90-day live Data snapshot reported 91 commits, 91 files changed/u);
    assert.match(migration, /withholds total lines added\/removed while preserving measured file counts/u);
    assert.match(migration, /cumulative temporality/u);
});

test("canonical target and migration tracker track gaps without claiming premature cutover", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");

    // Gap ledger section lives in the migration tracker, which is the
    // authoritative place for observed current state and gaps.
    assert.match(migration, /^##\s+Gap ledger\b/gmu);

    // Each tracked gap area must appear as a row in the migration gap ledger
    // (semantic: row label + a Partial/Unknown/Runnable state marker).
    const gapAreas = ["Flat monorepo", "Workspaces", "Console", "Workspace boundaries", "RuleSync ownership", "Telemetry cutover"];
    for (const area of gapAreas) {
        const rowRegex = new RegExp(String.raw`\|\s*${area.replaceAll(/[.*+?^$(){}|[\]\\]/g, String.raw`\$&`)}\s*\|\s*\*\*[A-Za-z][^*]*\*\*`);
        assert.ok(rowRegex.test(migration), `gap ledger row for "${area}" must exist with a state marker`);
    }

    // Workspaces delegates to Data ConfigRepository (semantic: Data owns the
    // canonical workspace registry).
    assert.match(
        migration,
        /targeted `boundaries\/\*` ESLint rules reported zero violations across 324 Core\/Data\/non-Playtesting Runtime\/Console source files/u
    );
    assert.match(migration, /Playtesting paths and tests were excluded/u);
    assert.match(migration, /workspaces\.json[\s\S]{0,400}ConfigRepository/u);

    // Per-workspace configuration-health and runtime-availability signals were
    // a named gap and are now shipped. The tracker must say which, and say how
    // they are carried, rather than leaving the gap open or claiming it done
    // without a name.
    assert.match(migration, /per-workspace configuration-health[\s\S]{0,200}runtime-availability/u);
    assert.ok(migration.includes(CONTROL_API_WORKSPACES_SCHEMA_ID));
    assert.match(migration, /liveAgents\.byWorkspace/u);
    // The rest of this area's gap must stay visible: the role scope is still
    // unassigned for every workspace, and per-workspace usage is not on the
    // Workspaces surface yet.
    assert.match(migration, /agentRoles[\s\S]{0,200}unconfigured/u);

    // State correctness: missing evidence must remain explicit; never synthesize
    // success. This is durable target-state language, so it lives in the target doc.
    assert.match(target, /Missing evidence must remain explicit/u);
    assert.match(target, /Never synthesize ready, converged, healthy/u);

    // Root src/ tree is absent (semantic: obsolete root implementation is gone).
    const isRootSourceGone =
        /root src\/\s*is gone/u.test(migration) ||
        /obsolete root implementation tree is gone/u.test(migration) ||
        /no legacy root implementation\/facade returns/u.test(target);
    assert.ok(isRootSourceGone, "obsolete root src/ implementation tree must be recorded as gone");

    // Standalone Collector removal recorded (semantic: telemetry cutover
    // explicitly notes Collector removal status).
    assert.match(migration, /Standalone AutoDev Collector (?:is )?removed/u);

    // Ordered remaining work / migration sequence is recorded structurally.
    assert.match(migration, /^##\s+Remaining work by dependency/mu);
    assert.match(migration, /This is the migration order/u);

    // Remaining retained-feature integrations is still tracked.
    assert.match(migration, /retained-feature integrations/u);

    // No premature completion claim: the canonical target must not assert that
    // the M0-M6 (or any numbered) observability migration is fully complete.
    assert.doesNotMatch(target, /original M0-M6 observability migration is complete/u);
    assert.doesNotMatch(migration, /original M0-M6 observability migration is complete/u);
});

test("GitHub local live acceptance is distinct from production acceptance", () => {
    const migration = readFileSync(migrationPath, "utf8");
    assert.match(migration, /\| GitHub\s+\| \*\*Local authenticated Runtime and Console browser acceptance passed; production acceptance open\*\*/u);
    assert.match(
        migration,
        /authenticated Control API GET returned a valid catalog with 17 workflows, `runtimeFactsAvailable=true`, and 30 recent runs/u
    );
    assert.match(migration, /20-second outer deadline[\s\S]{0,160}Runtime's bounded 10-second GitHub Actions reads/u);
    assert.match(migration, /Runtime snapshot cache age now starts when the upstream fetch completes/u);
    assert.match(migration, /Headless Chromium against an isolated staged production build[\s\S]{0,180}HTTP 200 at 390px and 1280px/u);
    assert.match(migration, /managed production reload, remote-release, and production-credential acceptance remain open/u);
});

test("representative staged-production browser evidence stays bounded", () => {
    const migration = readFileSync(migrationPath, "utf8");
    assert.match(
        migration,
        /staged production build covered `\/agents`, `\/agents\/smart`, `\/providers\?tab=models`, `\/providers\/claude`, `\/skills`, and `\/usage` at 390px and 1280px/u
    );
    assert.match(migration, /representative evidence only, not full visual, keyboard, mutation, or all-resource acceptance/u);
    assert.match(
        migration,
        /second pass against the same staged build covered `\/mcps`, `\/hooks`, `\/prompts`, `\/permissions`, `\/tools`, `\/evaluations`, and `\/memory` at both widths/u
    );
    assert.match(migration, /Workspaces was not probed because its page reads Playtesting-owned approvals/u);
});

test("OpenLIT Memory UI is retired while Mem0 integration is postponed", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");
    assert.match(target, /Mem0.*postponed.*custom PostgreSQL\/pgvector memory/su);
    assert.match(migration, /Standalone OpenLIT Memory page\/portal\s*\|\s*\*\*Retired in patch/u);
    assert.match(migration, /deployed OpenLIT manifest has no `\/memory` page but retains `\/api\/memory`/u);
});

test("OpenLIT excludes arbitrary query authoring while retaining fixed query infrastructure", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");
    const removalSection = /### Remove from the AutoDev product\/distribution\n([\s\S]*?)(?=\n### AutoDev branding)/u.exec(target)?.[1] ?? "";

    assert.match(removalSection, /Arbitrary raw SQL\/query-builder UI/u);
    assert.match(
        migration,
        /Arbitrary raw SQL\/query-builder product UI\s*\|\s*\*\*No user-facing editor or preview API remains; internal fixed query paths retained\*\*/u
    );
});

test("OpenLIT cost UI is removed while source-owned pricing computation stays internal", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");
    const removalSection = /### Remove from the AutoDev product\/distribution\n([\s\S]*?)(?=\n### AutoDev branding)/u.exec(target)?.[1] ?? "";

    assert.match(removalSection, /Duplicate Costs\/Pricing UI/u);
    assert.match(removalSection, /Console `\/usage` is the canonical cost-analytics surface/u);
    assert.match(removalSection, /manual per-span repricing/u);
    assert.match(removalSection, /existing cost attribute as read-only evidence/u);
    assert.match(removalSection, /batched AutoPricing implementation only as telemetry infrastructure/u);
    assert.match(migration, /Duplicate Costs\/Pricing UI\s*\|\s*\*\*Removed in patch 56; internal batch pricing path retained\*\*/u);
});

test("OpenLIT generic Settings UI is removed while API-key auth remains internal", () => {
    const target = readFileSync(targetStatePath, "utf8");
    const migration = readFileSync(migrationPath, "utf8");
    const removalSection = /### Remove from the AutoDev product\/distribution\n([\s\S]*?)(?=\n### AutoDev branding)/u.exec(target)?.[1] ?? "";

    assert.match(removalSection, /Redundant Settings pages/u);
    assert.match(migration, /Redundant generic Settings[\s\S]{0,120}Settings UI removed in patch 57/u);
    assert.match(migration, /API-key store and verifier remain for the retained Evaluation, Vault, and SDK-intelligence server APIs/u);
});

test("canonical target records the remaining external-project adaptations", () => {
    const target = readFileSync(targetStatePath, "utf8");

    // All seven reference projects must be mentioned in the component-reuse
    // / reference-projects section (semantic: each appears as a labelled row
    // or bolded name with adaptation context).
    for (const project of ["OpenLIT", "LiteLLM", "LangWatch", "MCPJam Inspector", "Unleash", "Argo CD", "Backstage"]) {
        assert.match(target, new RegExp(project.replaceAll(/[.*+?^$(){}|[\]\\]/g, String.raw`\$&`)));
    }

    // LiteLLM supplies provider/model/routing semantics with priority + fallback
    // (semantic: row mentions these concepts together, even if reordered).
    assert.match(target, /provider\/model\/routing semantics:[^.\n]*priority[^.\n]*fallback/u);

    // MCPJam supplies MCP Tools/Resources/Prompts inspection with diagnostics.
    assert.match(target, /MCP Tools\/Resources\/Prompts[^.\n]*inspection/u);

    // Argo CD supplies desired/live diff + health semantics.
    assert.match(target, /desired\/live diff[^.\n]*health/u);

    // Backstage supplies a lightweight typed feature/route registry idea.
    assert.match(target, /lightweight (?:typed )?feature(?:\/route)? registry/u);
});

// --- Console dark-only semantic design token system ------------------------
//
// docs/autodev-console-target-state.md §3 requires a single dark-only
// semantic token set (background/surfaces/input/hover/selected/borders/
// text/accent/success/warning/error/chart series) with no theme feature:
// no light theme, no theme selector/toggle, no prefers-color-scheme product
// behavior, and no persisted theme preference. These tests verify the
// canonical token source (console/app/globals.css), the absence of raw
// Tailwind palette utilities across the Console's own app/src TypeScript,
// and a WCAG AA contrast guarantee for the token palette itself so a future
// color edit cannot silently reintroduce illegible text.

const globalsCssPath = new URL("console/app/globals.css", repositoryRoot);

function collectTsFiles(directoryUrl: URL): URL[] {
    const directoryPath = fileURLToPath(directoryUrl);
    if (!existsSync(directoryPath)) return [];
    const results: URL[] = [];
    const entries = readdirSync(directoryPath, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        const entryUrl = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directoryUrl);
        if (entry.isDirectory()) {
            results.push(...collectTsFiles(entryUrl));
        } else if (/\.tsx?$/u.test(entry.name)) {
            results.push(entryUrl);
        }
    }
    return results;
}

function consoleSourceFiles(): URL[] {
    return [...collectTsFiles(new URL("console/app/", repositoryRoot)), ...collectTsFiles(new URL("console/src/", repositoryRoot))];
}

// Relative sRGB luminance and WCAG contrast ratio, used to guarantee every
// semantic text token stays readable (>= 4.5:1, the AA threshold for normal
// text) against every realistic Console background token.
function srgbToLinear(channel: number): number {
    const v = channel / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(hexA: string, hexB: string): number {
    const lumA = relativeLuminance(hexA);
    const lumB = relativeLuminance(hexB);
    const lighter = Math.max(lumA, lumB);
    const darker = Math.min(lumA, lumB);
    return (lighter + 0.05) / (darker + 0.05);
}

function compositeHex(foreground: string, background: string, opacity: number): string {
    const foregroundChannels = [1, 3, 5].map((index) => Number.parseInt(foreground.slice(index, index + 2), 16));
    const backgroundChannels = [1, 3, 5].map((index) => Number.parseInt(background.slice(index, index + 2), 16));
    const channels = foregroundChannels.map((channel, index) => Math.round(channel * opacity + (backgroundChannels[index] ?? 0) * (1 - opacity)));
    return "#" + channels.map((channel) => channel.toString(16).padStart(2, "0")).join("");
}

function parseThemeColorTokens(css: string): Record<string, string> {
    const declarations = new Map<string, string>();
    const cleanCss = css.replaceAll(/\/\*[\s\S]*?\*\//gu, "");
    for (const match of cleanCss.matchAll(/--color-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6}|var\(\s*--color-[a-z0-9-]+\s*\))\s*;/gu)) {
        const name = match[1];
        const value = match[2];
        if (name && value) declarations.set(name, value);
    }

    const resolve = (name: string, visiting = new Set<string>()): string | null => {
        if (visiting.has(name)) return null;
        const value = declarations.get(name);
        if (!value) return null;
        if (/^#[0-9a-fA-F]{6}$/u.test(value)) return value;
        const reference = /^var\(\s*--color-([a-z0-9-]+)\s*\)$/u.exec(value)?.[1];
        if (!reference) return null;
        visiting.add(name);
        return resolve(reference, visiting);
    };

    const tokens: Record<string, string> = {};
    for (const name of declarations.keys()) {
        const value = resolve(name);
        if (value) tokens[name] = value;
    }
    return tokens;
}

test("Console globals.css defines the required dark-only semantic token set", () => {
    const css = readFileSync(globalsCssPath, "utf8");

    // Exactly one dark-only theme: no light-theme selector, toggle, persisted
    // preference, or prefers-color-scheme product behavior anywhere in the
    // canonical token source. Checks run against the CSS with comments
    // stripped so explanatory prose describing what is intentionally absent
    // (for example "no light theme") cannot itself trip the assertion.
    const cssWithoutComments = css.replaceAll(/\/\*[\s\S]*?\*\//gu, "");
    assert.match(cssWithoutComments, /color-scheme:\s*dark/u);
    assert.doesNotMatch(cssWithoutComments, /prefers-color-scheme/u);
    assert.doesNotMatch(cssWithoutComments, /\[data-theme|theme-toggle|ThemeProvider/u);

    const tokens = parseThemeColorTokens(css);

    // Required categories from the target doc: background, surfaces, input,
    // hover, selected, borders, text (primary/secondary), accent, success,
    // warning, error, and at least five chart-series tokens.
    for (const required of [
        "background",
        "surface",
        "surface-raised",
        "input",
        "hover",
        "selected",
        "border",
        "border-strong",
        "fg",
        "fg-secondary",
        "fg-muted",
        "fg-inverse",
        "accent",
        "success",
        "warning",
        "error",
        "neutral"
    ]) {
        assert.ok(tokens[required], `globals.css must define --color-${required}`);
    }

    // Semantic roles keep their utility names while sharing canonical colors.
    for (const [alias, canonical] of [
        ["input", "surface-raised"],
        ["fg-inverse", "background"],
        ["neutral", "fg-secondary"]
    ] as const) {
        assert.match(css, new RegExp(String.raw`--color-${alias}:\s*var\(--color-${canonical}\);`, "u"));
        assert.equal(tokens[alias], tokens[canonical], `--color-${alias} must resolve to --color-${canonical}`);
    }

    const chartTokens = Object.keys(tokens).filter((name) => name.startsWith("chart-"));
    assert.ok(chartTokens.length >= 5, "globals.css must define at least five chart-series tokens");
});

// Background/surface hierarchy must read as black/neutral-charcoal (per
// docs/autodev-console-target-state.md §3's dark-only visual system
// requirements), not the purple/blue-tinted dark gray the Console
// previously shipped. Borders are separate contrast tokens and are tested
// against these surfaces below.
const BACKGROUND_SURFACE_TOKENS = ["background", "surface", "surface-raised", "input", "hover", "selected"] as const;

function channelSpread(hex: string): {
    maxDelta: number;
    blueBias: number;
    purpleBias: number;
} {
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    const maxDelta = Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b));
    // A blue tint lifts the blue channel above red/green; a purple tint lifts
    // red and blue together above green. A true neutral charcoal keeps all
    // three channels within a hairline of each other.
    const blueBias = b - Math.max(r, g);
    const purpleBias = Math.min(r, b) - g;
    return { maxDelta, blueBias, purpleBias };
}

test("Console background/surface hierarchy is black/neutral-charcoal, not purple/blue-tinted", () => {
    const css = readFileSync(globalsCssPath, "utf8");
    const tokens = parseThemeColorTokens(css);
    const failures: string[] = [];

    for (const name of BACKGROUND_SURFACE_TOKENS) {
        const hex = tokens[name];
        if (!hex) {
            failures.push(`missing --color-${name}`);
            continue;
        }
        const { maxDelta, blueBias, purpleBias } = channelSpread(hex);
        const luminance = relativeLuminance(hex);
        if (luminance > 0.03) {
            failures.push(
                `--color-${name} (${hex}) is too light for a near-black charcoal surface (relative luminance ${luminance.toFixed(3)}, maximum 0.03)`
            );
        }
        if (maxDelta > 1) {
            failures.push(`--color-${name} (${hex}) has channel spread ${maxDelta}, must be <= 1 for neutral charcoal`);
        }
        if (blueBias > 1) {
            failures.push(`--color-${name} (${hex}) is blue-tinted: blue channel exceeds red/green by ${blueBias}`);
        }
        if (purpleBias > 1) {
            failures.push(`--color-${name} (${hex}) is purple-tinted: red and blue both exceed green by ${purpleBias}`);
        }
    }

    assert.deepEqual(failures, [], "background/surface hierarchy must be black/neutral-charcoal, not purple/blue-tinted:\n" + failures.join("\n"));

    // The shift to neutral charcoal must not desaturate or collapse the
    // semantic accent/success/warning/error/chart roles into each other or
    // into gray: they keep their own distinct hues.
    const semanticRoleTokens = ["accent", "success", "warning", "error", ...Object.keys(tokens).filter((name) => name.startsWith("chart-"))];
    const seenHexValues = new Set<string>();
    for (const name of semanticRoleTokens) {
        const hex = tokens[name];
        assert.ok(hex, `--color-${name} must be defined`);
        assert.ok(!seenHexValues.has(hex), `--color-${name} (${hex}) must remain visually distinct from other semantic accent/status/chart roles`);
        seenHexValues.add(hex);
        const { maxDelta } = channelSpread(hex);
        assert.ok(maxDelta > 1, `--color-${name} (${hex}) must keep a distinct hue, not collapse into neutral charcoal`);
    }
});

const BORDER_CONTRAST_SURFACES = ["background", "surface", "surface-raised", "input", "hover", "selected"] as const;
const NEUTRAL_BORDER_TOKENS = ["border", "border-strong"] as const;
const STATUS_BORDER_TOKENS = ["accent", "success", "warning", "error", "neutral"] as const;

interface RenderedStatusBorder {
    readonly color: (typeof STATUS_BORDER_TOKENS)[number];
    readonly opacity: number;
    readonly source: string;
    readonly className: string;
}

function borderSurfaceContrastFailures(name: string, border: string, opacity: number, tokens: Record<string, string>, source: string): string[] {
    const failures: string[] = [];
    for (const surfaceName of BORDER_CONTRAST_SURFACES) {
        const surface = tokens[surfaceName];
        if (!surface) continue;
        const renderedBorder = compositeHex(border, surface, opacity);
        const ratio = contrastRatio(renderedBorder, surface);
        if (relativeLuminance(renderedBorder) <= relativeLuminance(surface) || ratio < 3) {
            failures.push(`${source}: ${name} on ${surfaceName}: ${ratio.toFixed(2)}:1 (requires a brighter outline at >= 3:1)`);
        }
    }
    return failures;
}

function neutralBorderFailures(tokens: Record<string, string>): string[] {
    const failures: string[] = [];
    for (const name of NEUTRAL_BORDER_TOKENS) {
        const border = tokens[name];
        if (!border) {
            failures.push(`missing --color-${name}`);
            continue;
        }
        if (channelSpread(border).maxDelta > 1) failures.push(`--color-${name} (${border}) must be neutral gray`);
        failures.push(...borderSurfaceContrastFailures(name, border, 1, tokens, name));
    }
    return failures;
}

function attenuatedNeutralBorderClasses(): string[] {
    const forbidden = [
        "border-border/",
        "border-border-strong/",
        "divide-border/",
        "divide-border-strong/",
        "outline-border/",
        "outline-border-strong/"
    ];
    return consoleSourceFiles().flatMap((file) => {
        const source = readFileSync(file, "utf8");
        return forbidden
            .filter((prefix) => source.includes(prefix))
            .map((prefix) => `${fileURLToPath(file)}: ${prefix}… attenuates a neutral outline token below its tested contrast`);
    });
}

function statusBorderClass(className: string, source: string): RenderedStatusBorder | null {
    for (const color of STATUS_BORDER_TOKENS) {
        const prefix = `border-${color}`;
        if (className === prefix) return { color, opacity: 1, source, className };
        if (!className.startsWith(`${prefix}/`)) continue;
        const rawOpacity = className.slice(prefix.length + 1);
        const isDigitsOnly = rawOpacity.length > 0 && [...rawOpacity].every((character) => character >= "0" && character <= "9");
        if (!isDigitsOnly) continue;
        const percent = Number(rawOpacity);
        if (percent >= 0 && percent <= 100) return { color, opacity: percent / 100, source, className };
    }
    return null;
}

function statusBorderClassesFromSource(sourcePath: URL | string): RenderedStatusBorder[] {
    const source = readFileSync(sourcePath, "utf8");
    return source.split(/[^A-Za-z0-9/_-]+/u).flatMap((className) => {
        const border = statusBorderClass(className, fileURLToPath(sourcePath));
        return border === null ? [] : [border];
    });
}

function statusBorderFailures(tokens: Record<string, string>): string[] {
    const borders = consoleSourceFiles().flatMap((file) => statusBorderClassesFromSource(file));
    return borders.flatMap(({ color, opacity, source, className }) => {
        const border = tokens[color];
        return border === undefined
            ? `${source}: missing --color-${color} for ${className}`
            : borderSurfaceContrastFailures(className, border, opacity, tokens, source);
    });
}

// WCAG 2.1 SC 1.4.11 requires 3:1 non-text contrast for visual information
// needed to identify controls and their boundaries. Test effective border
// colors, including status-tinted outlines, instead of specific gray hexes.
test("Console component borders meet 3:1 contrast against every dark surface", () => {
    const tokens = parseThemeColorTokens(readFileSync(globalsCssPath, "utf8"));
    const failures = [...neutralBorderFailures(tokens), ...attenuatedNeutralBorderClasses(), ...statusBorderFailures(tokens)];

    assert.deepEqual(failures, [], "Console component outlines must remain visible against every dark surface:\n" + failures.join("\n"));
});

test("Console favicon stays aligned with the canonical dark theme tokens", () => {
    const tokens = parseThemeColorTokens(readFileSync(globalsCssPath, "utf8"));
    const icon = readFileSync(new URL("console/app/icon.svg", repositoryRoot), "utf8");

    assert.ok(tokens.surface);
    assert.ok(tokens["border-strong"]);
    assert.ok(tokens.accent);
    assert.ok(icon.includes(`fill="${tokens.surface}"`));
    assert.ok(icon.includes(`stroke="${tokens["border-strong"]}"`));
    assert.ok(icon.includes(`stroke="${tokens.accent}"`));
    assert.ok(icon.includes(`fill="${tokens.accent}"`));
});

test("Console app/src source contains no raw Tailwind palette utilities", () => {
    // The directional form counts too: `border-l-amber-500` is the same raw
    // palette entry as `border-amber-500`, and the left-bar form is what an
    // accent bar is written as, so a pattern that only matched the plain form
    // let those through. The two forms are two patterns rather than one with an
    // optional middle, because an optional middle makes the pattern ambiguous
    // about where the prefix ends -- and an ambiguous pattern can be walked
    // exponentially.
    const rawPalettePatterns = [
        /(?:bg|text|border|outline|divide|ring|from|to|via|fill|stroke|placeholder|decoration|caret|accent|shadow)-(?:slate|zinc|gray|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]{2,3}\b/u,
        /(?:bg|text|border|outline|divide|ring|from|to|via|fill|stroke|placeholder|decoration|caret|accent|shadow)-(?:b|e|l|r|s|t|x|y)-(?:slate|zinc|gray|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]{2,3}\b/u
    ];

    for (const file of consoleSourceFiles()) {
        const source = readFileSync(file, "utf8");
        for (const rawPalettePattern of rawPalettePatterns) {
            assert.doesNotMatch(
                source,
                rawPalettePattern,
                `${fileURLToPath(file)} must use semantic design tokens, not a raw Tailwind palette utility`
            );
        }
    }
});

test("Console source uses semantic inverse foregrounds instead of text-white", () => {
    for (const file of consoleSourceFiles()) {
        const source = readFileSync(file, "utf8");
        assert.doesNotMatch(source, /\btext-white\b/u, "Console action labels must use semantic foreground tokens");
    }
});

const CONSOLE_TEXT_BACKGROUND_TOKENS = ["background", "surface", "surface-raised", "input", "selected"] as const;

function textTokenContrastFailures(tokens: Record<string, string>): string[] {
    const nonTextTokens = new Set<string>([...CONSOLE_TEXT_BACKGROUND_TOKENS, "fg-inverse", "hover", "border", "border-strong"]);
    const textTokens = Object.keys(tokens).filter((name) => !nonTextTokens.has(name));
    const failures: string[] = [];

    for (const backgroundName of CONSOLE_TEXT_BACKGROUND_TOKENS) {
        const background = tokens[backgroundName];
        if (!background) continue;
        for (const textName of textTokens) {
            const foreground = tokens[textName];
            if (!foreground) continue;
            const ratio = contrastRatio(foreground, background);
            if (ratio < 4.5) {
                failures.push("text-" + textName + " on bg-" + backgroundName + ": " + ratio.toFixed(2) + ":1 (requires >= 4.5:1)");
            }
        }
    }
    return failures;
}

function maximumStatusSurfaceOpacityByToken(): Map<string, number> {
    const maximumOpacity = new Map<string, number>();
    for (const file of consoleSourceFiles()) {
        const source = readFileSync(file, "utf8");
        for (const match of source.matchAll(/\bbg-(accent|success|warning|error|neutral)\/(\d+)\b/gu)) {
            const status = match[1];
            const rawOpacity = match[2];
            if (!status || !rawOpacity) continue;
            const opacity = Number(rawOpacity) / 100;
            maximumOpacity.set(status, Math.max(maximumOpacity.get(status) ?? 0, opacity));
        }
    }
    return maximumOpacity;
}

function translucentStatusContrastFailures(tokens: Record<string, string>): string[] {
    // A status text color is composited against its tinted surface, not only
    // the untouched page background. Use the highest actual status background
    // opacity in Console source to cover badges, buttons, and callouts.
    const maximumOpacity = maximumStatusSurfaceOpacityByToken();
    const failures: string[] = [];

    for (const [status, opacity] of maximumOpacity) {
        const foreground = tokens[status];
        if (!foreground) continue;
        for (const backgroundName of CONSOLE_TEXT_BACKGROUND_TOKENS) {
            const background = tokens[backgroundName];
            if (!background) continue;
            const tintedBackground = compositeHex(foreground, background, opacity);
            const ratio = contrastRatio(foreground, tintedBackground);
            if (ratio < 4.5) {
                failures.push(
                    "text-" +
                        status +
                        " on bg-" +
                        status +
                        "/" +
                        Math.round(opacity * 100) +
                        " over " +
                        backgroundName +
                        ": " +
                        ratio.toFixed(2) +
                        ":1 (requires >= 4.5:1)"
                );
            }
        }
    }

    return [...failures, ...unavailableCalloutContrastFailures(tokens)];
}

function unavailableCalloutContrastFailures(tokens: Record<string, string>): string[] {
    // ResourceUnavailable intentionally mixes neutral body/hint text into a
    // translucent error callout on the Console canvas (rather than using the
    // error foreground for every paragraph); verify that exact documented pair.
    const error = tokens.error;
    const canvas = tokens.background;
    if (!error || !canvas) return [];

    const unavailableBackground = compositeHex(error, canvas, 0.1);
    const failures: string[] = [];
    for (const textName of ["error", "fg-secondary", "fg-muted"]) {
        const foreground = tokens[textName];
        if (!foreground) continue;
        const ratio = contrastRatio(foreground, unavailableBackground);
        if (ratio < 4.5) {
            failures.push("text-" + textName + " on ResourceUnavailable bg-error/10 over background: " + ratio.toFixed(2) + ":1 (requires >= 4.5:1)");
        }
    }
    return failures;
}

function solidFillButtonContrastFailures(tokens: Record<string, string>): string[] {
    const foreground = tokens["fg-inverse"];
    if (!foreground) return ["missing fg-inverse token"];

    const failures: string[] = [];
    for (const surfaceName of ["accent", "success", "error", "chart-3"]) {
        const surface = tokens[surfaceName];
        if (!surface) {
            failures.push("missing solid-fill token " + surfaceName);
            continue;
        }
        const ratio = contrastRatio(foreground, surface);
        if (ratio < 4.5) {
            failures.push("text-fg-inverse on bg-" + surfaceName + ": " + ratio.toFixed(2) + ":1 (requires >= 4.5:1)");
        }
    }
    return failures;
}

test("Console semantic text and status surfaces meet WCAG AA contrast", () => {
    const css = readFileSync(globalsCssPath, "utf8");
    const tokens = parseThemeColorTokens(css);
    const failures = [...textTokenContrastFailures(tokens), ...translucentStatusContrastFailures(tokens), ...solidFillButtonContrastFailures(tokens)];

    assert.deepEqual(failures, [], "WCAG AA contrast failures in console/app/globals.css:\n" + failures.join("\n"));
});

test("Console form interactions forbid document reload while preserving intentional staged submits", () => {
    const target = readFileSync(targetStatePath, "utf8");

    // Invariant: Changing or submitting any Console form/control must not cause a full document reload.
    assert.ok(
        target.includes("Changing or submitting any Console form or control must not cause a full document reload"),
        "target state must enforce that form/control interaction causes no full document reload"
    );
    assert.ok(
        target.includes(
            "configuration changes auto-save, filters may use an explicit Apply action where staged URL state is intentional, and GET/POST updates use in-place client navigation while preserving URL state and server-confirmed feedback"
        ),
        "GET filters and POST mutations must use in-place client navigation/update preserving URL and server state"
    );

    // Intentional staged-submit exception: safe single-choice auto-applies vs explicit grouped Apply/Save
    assert.ok(
        target.includes("configuration changes auto-save, filters may use an explicit Apply action where staged URL state is intentional"),
        "safe single-choice auto-apply and intentional grouped Apply/Save must be preserved"
    );
    assert.ok(
        target.includes(
            "Apply remains appropriate for non-persistent filter groups that are deliberately staged as one URL state, preview/validation steps, or consequential actions that need review or confirmation."
        ),
        "explicit Apply/Save must be guarded for intentional staged submit scenarios"
    );
    assert.ok(target.includes("do not stage a lone workspace/scope choice"), "single workspace/scope selection must not be staged");

    // Accessible pending feedback and focus behavior during in-place requests
    assert.ok(
        target.includes(
            "In-place requests provide visible pending feedback during execution, preserve keyboard focus and visible focus states, and show Runtime-confirmed values or an accessible, actionable failure notice when confirmation fails."
        ),
        "in-place form submissions must provide visible pending feedback, focus preservation, and confirmed or error status"
    );

    // Outdated normal navigation and pending indicator exemptions must stay absent
    assert.doesNotMatch(target, /navigate(?:s)? normally/u, "form submissions and filter changes must not navigate normally");
    assert.doesNotMatch(
        target,
        /do not require an in-place pending indicator/u,
        "target state must not exempt form submissions from in-place pending indicators"
    );

    // Acceptance contract reflection
    assert.match(
        target,
        /Changing or submitting any Console form or control does not cause a full document reload/u,
        "acceptance contract must guard no-document-reload invariant"
    );
});

// Documentation-structure assertions do not prove the runtime meets ACP, quota,
// Cockatiel, or permission invariants. Those require executable adapter/fault tests.
test("unified target has one source of authority and nonduplicated subsystem contracts", () => {
    const document = readFileSync(targetStatePath, "utf8");
    assert.match(document, /^# AutoDev — Unified Target State$/mu);
    const headings = document.match(/^#{1,3} .+$/gmu) ?? [];
    for (const heading of [
        "## 4. Repository and module architecture",
        "### Role-oriented execution and provider routing",
        "### Resilience mechanics and provider cooldown policy",
        "### Agent execution transport contract: ACP, MCP, and OpenCLI",
        "### Dependency ownership and maintainability",
        "### Latency, local delegation and OpenCLI",
        "### Execution observability and experience",
        "## 6. RuleSync and configuration authority",
        "### Policy ownership and enforcement",
        "## 10. Usage and telemetry contract"
    ]) {
        assert.equal(headings.filter((entry) => entry === heading).length, 1, "Missing or duplicated target-state section: " + heading);
    }
    assert.equal(existsSync(new URL("docs/autodev_hybrid_cli_target_state_v2.md", repositoryRoot)), false);
});

test("resilience and ACP gates have reviewable structural tables", () => {
    const document = readFileSync(targetStatePath, "utf8");
    const policy = document.slice(
        document.indexOf("### Resilience mechanics and provider cooldown policy"),
        document.indexOf("### Agent execution transport contract: ACP, MCP, and OpenCLI")
    );
    assert.match(policy, /\|\s*Kind\s*\|\s*Eligibility and scope\s*\|\s*Last resort\s*\|\s*Persistence/u);
    for (const kind of ["transient", "hard", "probe", "config"]) {
        // A backtick is a literal character in a pattern; escaping it is only
        // valid outside unicode mode, where `\`` is an invalid escape.
        assert.match(policy, new RegExp(`^\\|\\s*\`${kind}\`\\s*\\|`, "mu"));
    }
    const acpRows = document
        .slice(
            document.indexOf("### Agent execution transport contract: ACP, MCP, and OpenCLI"),
            document.indexOf("### Dependency ownership and maintainability")
        )
        .split("\n");
    for (const criterion of [
        "Tool/child continuity",
        "Sessions and recovery",
        "Provider correctness",
        "Observability and memory",
        "Engineering decision"
    ]) {
        assert.ok(
            acpRows.some((row) => row.startsWith("| " + criterion + " ")),
            "Missing ACP gate: " + criterion
        );
    }
});

test("actual workspace package dependencies remain declared and acyclic", () => {
    type Manifest = {
        name: string;
        main?: string;
        exports?: unknown;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
    };
    const yaml = readFileSync(new URL("pnpm-workspace.yaml", repositoryRoot), "utf8");
    const manifests = new Map<string, Manifest>();
    const baseline = ["core", "data", "runtime", "console"];
    const registered = yaml
        .split("\n")
        .map((line) => /^\s*-\s*([a-z][a-z0-9-]*)\s*$/u.exec(line)?.[1])
        .filter((folder): folder is string => folder !== undefined);
    for (const folder of baseline) {
        assert.ok(registered.includes(folder), "Missing baseline workspace: " + folder);
    }
    for (const folder of registered) {
        const manifest = JSON.parse(readFileSync(new URL(folder + "/package.json", repositoryRoot), "utf8")) as Manifest;
        assert.ok(manifest.name.startsWith("@simulatorlife/autodev-"));
        assert.ok(manifest.exports !== undefined || typeof manifest.main === "string");
        manifests.set(manifest.name, manifest);
    }
    const dependencies = new Map<string, string[]>();
    for (const [name, manifest] of manifests) {
        const owned: string[] = [];
        const manifestDependencies = { ...manifest.dependencies, ...manifest.devDependencies };
        for (const [dependency, version] of Object.entries(manifestDependencies)) {
            if (!dependency.startsWith("@simulatorlife/autodev-")) continue;
            assert.ok(version.startsWith("workspace:"), "Expected a workspace protocol for " + dependency);
            assert.ok(manifests.has(dependency), "Missing required workspace " + dependency);
            owned.push(dependency);
        }
        dependencies.set(name, owned);
    }
    const active = new Set<string>();
    const visited = new Set<string>();
    const check = (name: string): void => {
        if (visited.has(name)) return;
        assert.ok(!active.has(name), "Workspace dependency cycle at " + name);
        active.add(name);
        const childDependencies = dependencies.get(name) ?? [];
        for (const dependency of childDependencies) check(dependency);
        active.delete(name);
        visited.add(name);
    };
    for (const name of manifests.keys()) check(name);
    assert.deepEqual(dependencies.get("@simulatorlife/autodev-core"), []);
});

test("canonical MCP target requires one gateway for every provider", () => {
    const document = readFileSync(targetStatePath, "utf8");
    const section = document.slice(document.indexOf("### Mandatory shared MCP gateway"), document.indexOf("### File interaction surface"));
    assert.match(section, /all AutoDev-managed MCP access goes through one provider-agnostic Supergateway service/u);
    assert.match(section, /No direct-provider MCP connections or fallback/u);
    assert.match(section, /Only the gateway starts\/manages local MCP backends/u);
    assert.match(section, /Disabling or losing the tunnel must not disable local MCP access/u);
    assert.match(section, /Server-side authorization and confinement/u);
    assert.match(section, /Session and workspace isolation/u);
    assert.match(section, /provider matrix and isolation gates are observed/u);
});

test("canonical delegation target uses only XACPX MCP across providers", () => {
    const document = readFileSync(targetStatePath, "utf8");
    const section = document.slice(
        document.indexOf("### Cross-provider agent delegation contract"),
        document.indexOf("### Resilience mechanics and provider cooldown policy")
    );
    assert.match(section, /canonical `xacpx` MCP server/u);
    assert.match(section, /exclusively through Supergateway/u);
    assert.match(section, /no parallel delegation mechanism or fallback/u);
    assert.match(section, /no permanent host-native delegation fallback/u);
    assert.doesNotMatch(document, /Shell and delegation \(`multi_agent_v1__\*`\) retain/u);
    assert.doesNotMatch(document, /Keep host-native delegation until/u);
});

test("canonical target does not restore pre-ACP provider hopping or removed memory", () => {
    const document = readFileSync(targetStatePath, "utf8");
    assert.match(document, /Mid-session provider hopping is retired/u);
    assert.match(document, /never a mid-session hop/u);
    assert.doesNotMatch(document, /the provider an agent runs on is not fixed/u);
    assert.doesNotMatch(document, /Existing PostgreSQL\/pgvector memory is transitional/u);
    assert.doesNotMatch(document, /memory-target-state\.md owns/u);
    const setup = readFileSync(new URL("docs/local-setup.md", repositoryRoot), "utf8");
    assert.doesNotMatch(setup, /There is no spawn MCP server/u);
    assert.match(setup, /The `xacpx` MCP is declared here/u);
});

test("canonical target treats ChatGPT as a first-class role-governed participant", () => {
    const document = readFileSync(targetStatePath, "utf8");
    const entrypoints = document.slice(
        document.indexOf("### Unified user-chat and CLI execution entrypoints"),
        document.indexOf("### Role-oriented execution and provider routing")
    );
    assert.match(entrypoints, /first-class, provider-agnostic agent participants/u);
    assert.match(entrypoints, /never treated as a permanently restricted read-only external MCP consumer/u);
    assert.match(entrypoints, /never\*\* a separate read-only capability model/u);
    assert.match(entrypoints, /workspace-confined filesystem mutations/u);
    assert.match(entrypoints, /canonical `xacpx` MCP interface/u);
    assert.doesNotMatch(document, /External grants remain separately reviewed and may be narrower than local roles/u);
    const tunnelDocument = readFileSync(new URL("docs/chatgpt-secure-mcp-tunnel.md", repositoryRoot), "utf8");
    assert.doesNotMatch(tunnelDocument, /restricted to stateless, read-only tools/u);
    assert.match(tunnelDocument, /Role-driven MCP access policy/u);
});

test("active documentation does not prescribe retired execution paths", () => {
    const todo = readFileSync(new URL("docs/TODO.md", repositoryRoot), "utf8");
    const active = todo
        .split("\n")
        .filter((entry) => /^- \[[ ~]\]/u.test(entry))
        .join("\n");
    assert.doesNotMatch(active, /Preserve direct CLI\/Responses/u);
    assert.doesNotMatch(active, /Mirror the shim/u);
    const playtesting = readFileSync(new URL("docs/playtesting-target-state.md", repositoryRoot), "utf8");
    assert.doesNotMatch(playtesting, /Playtesting \| Memory/u);
});
