import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
    type AgentDefinition,
    APPROVAL_POLICIES,
    type ChatgptTunnelStatus,
    compareStrings,
    CONTROL_API_AGENT_DETAIL_OPERATION_NAME,
    CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME,
    CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT,
    CONTROL_API_TOOLS_OPERATION_NAME,
    type ControlApiAgentDetailResponse,
    type ControlApiMcpAppliedResponse,
    type ControlApiMcpRuntimeResponse,
    type ControlApiModelsResponse,
    type ControlApiPromptDetailResponse,
    type ControlApiProviderRecord,
    type ControlApiProvidersResponse,
    type ControlApiRuntimeResponse,
    type ControlApiSkillsResponse,
    type GithubWorkflowDefinition,
    isHistoricalUsageSelection,
    LOCAL_CONTROL_API_ACTOR,
    type McpServerResource,
    PROVIDER_ROLES,
    type SkillEligibility,
    type ToolCatalogItem,
    USAGE_API_SCHEMA,
    type UsageGitChangeMetrics,
    type UsageMetricsData
} from "@simulatorlife/autodev-core";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants.js";
import { NextRequest } from "next/server.js";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { temporaryDirectory } from "../../runtime/tests/support/temporary-directory.ts";
import * as chatgptTunnelRoute from "../app/api/chatgpt-tunnel/route.ts";
import * as mcpServerRoute from "../app/api/mcps/[name]/route.ts";
import * as modelRoute from "../app/api/models/[provider]/[model]/route.ts";
import * as providerCheckRoute from "../app/api/providers/[provider]/check/route.ts";
import * as providerHostRoute from "../app/api/providers/[provider]/host/route.ts";
import * as providerLimitsRoute from "../app/api/providers/[provider]/limits/route.ts";
import * as providerRoleRoute from "../app/api/providers/[provider]/roles/[role]/route.ts";
import * as providerRoute from "../app/api/providers/[provider]/route.ts";
import EvaluationsPage from "../app/evaluations/page.ts";
import { FilterNotice } from "../src/components/filters/FilterNotice.ts";
import { type FilterSpec, resolveFilter } from "../src/components/filters/resolve-filter.ts";
import {
    AutoSubmitSelectField,
    type AutoSubmitSelectFieldProperties as AutoSubmitSelectFieldProperties
} from "../src/components/forms/AutoSubmitSelectField.ts";
import { HierarchicalSelect } from "../src/components/forms/HierarchicalSelect.ts";
import { SUBMIT_ON_CHANGE_SCRIPT } from "../src/components/forms/submit-on-change.ts";
import { navIcon } from "../src/components/icons/Icon.ts";
import { AppShell } from "../src/components/layout/AppShell.ts";
import { PAGE_SECTION_STACK_CLASS } from "../src/components/layout/PageBody.ts";
import {
    expandedOnlyClass,
    releaseUrl,
    releaseVersion,
    shouldCloseSidebarOnEscape,
    shouldCloseSidebarOnNavigation
} from "../src/components/navigation/AppNav.ts";
import { type FormNavigationRouter, type FormNavigationStatus, registerFormNavigation } from "../src/components/navigation/form-navigation.ts";
import { Pagination } from "../src/components/navigation/Pagination.ts";
import { ControlFailureNotice } from "../src/components/status/ControlFailureNotice.ts";
import { ResourceUnavailable } from "../src/components/status/ResourceUnavailable.ts";
import {
    MONO_ID_CLASS,
    MONO_META_CLASS,
    MONO_VALUE_CLASS,
    MUTED_BODY_CLASS,
    MUTED_META_CLASS,
    MUTED_TEXT_CLASS,
    SECTION_LABEL_CLASS
} from "../src/components/ui/text-classes.ts";
import {
    EVALUATION_RESULT_PARAM,
    EVALUATION_SPAN_PARAM,
    EVALUATIONS_PAGE_PARAM,
    type EvaluationsFilters,
    evaluationsTabHref,
    filterEvaluations,
    filterOptionsFor,
    hasActiveFilters,
    parseEvaluationsFilters,
    resolveEvaluationsPage,
    resolveEvaluationsTab,
    unreadWindow
} from "../src/features/evaluations/evaluations-url.ts";
import { ChatgptTunnelPanel } from "../src/features/mcps/ChatgptTunnelPanel.ts";
import type { ProviderModelDiscoveryState } from "../src/features/providers/provider-model-discovery.ts";
import { ProviderStatusBadge } from "../src/features/providers/provider-status.ts";
import { providerUsageView } from "../src/features/providers/provider-usage/view.ts";
import { ProviderRoleControls } from "../src/features/providers/ProviderRoleControls.ts";
import { toolUsageEvidence } from "../src/features/tools/tool-usage.ts";
import { toolUsageView } from "../src/features/tools/tool-usage-view.ts";
import {
    AgentDetailView,
    AgentsView,
    AppNav,
    BarChart,
    Breadcrumbs,
    CALLOUT_WARNING_CLASS,
    Chip,
    chipList,
    ClosePanelLink,
    CODE_BLOCK_CLASS,
    CODE_BLOCK_HEIGHT_CLASS,
    CODE_EDITOR_CLASS,
    CODE_SNIPPET_CLASS,
    CodeBlock,
    CodeEditor,
    ConvergenceBadge,
    DataTable,
    type DataTableProperties,
    DETAIL_DRAWER_CLASS,
    DETAIL_DRAWER_HEADER_CLASS,
    DETAIL_DRAWER_SUBTITLE_CLASS,
    DETAIL_DRAWER_TITLE_ROW_CLASS,
    DetailDrawer,
    DetailGrid,
    EMPTY_BOX_CLASS,
    EMPTY_INLINE_CLASS,
    EmptyState,
    ENTITY_TITLE_CLASS,
    EvaluationsView,
    type EvaluationTraceLookup,
    FilterBar,
    FilterSearchField,
    formatCount,
    formatLatencyMs,
    formatTokenCount,
    GithubView,
    HookEventDetailView,
    HooksView,
    isProvidersReturnPath,
    MCP_DETAIL_TABS,
    McpDetailView,
    McpsView,
    ModelDetailView,
    NOT_OBSERVED_LABEL,
    PathText,
    PermissionsView,
    PromptDetailView,
    PromptsView,
    ProviderDetailView,
    ProvidersView,
    resolveActiveTabId,
    resolveProviderStatus,
    SECTION_HEADING_CLASS,
    SkillsView,
    StatCard,
    StatGrid,
    StatusBadge,
    tabHref,
    TabNav,
    TAG_SHAPE,
    ToolDetailView,
    ToolsView,
    UsageView,
    withControlFailure,
    WorkspacesView
} from "../src/index.ts";
import { CONSOLE_BUILD_DIST_DIR, CONSOLE_DEV_DIST_DIR, consoleDistributionDirectory } from "../src/lib/build-output.ts";
import { CONTROL_REFUSAL_REASONS, readControlRefusal } from "../src/lib/control-failure.ts";
import { CANONICAL_NAV_GROUPS, CANONICAL_NAVIGATION, type CanonicalNavSection } from "../src/lib/navigation.ts";
import { canonicalNavPath, canonicalSectionFromPath, singleQueryValue } from "../src/lib/routes.ts";
import {
    CONTROL_API_PATHS,
    fetchAgentDetail,
    fetchAgents,
    fetchChatgptTunnel,
    fetchControlApiBinary,
    fetchEvaluations,
    fetchGithubWorkflows,
    fetchHooks,
    fetchHooksApplied,
    fetchMcpApplied,
    fetchMcpRuntime,
    fetchMcps,
    fetchModels,
    fetchPermissions,
    fetchPromptDetail,
    fetchPrompts,
    fetchPromptVersion,
    fetchPromptVersions,
    fetchProviders,
    fetchRuntime,
    fetchSkills,
    fetchTools,
    fetchWorkspaces,
    readControlApiConfig,
    updateProviderRouting
} from "../src/lib/server/control-api.ts";
import { activeSessionsFromRuntime } from "../src/lib/server/usage-active-sessions.ts";
import { usageViewStateFromSearchParameters } from "../src/lib/server/usage-page-state.ts";
import {
    agentFromControlApi,
    hooksFromControlApi,
    permissionsFromControlApi,
    promptDocumentFromControlApi,
    promptsFromControlApi,
    skillEligibilityFromControlApi,
    skillsFromControlApi,
    unresolvedSkillAssignmentsFromControlApi
} from "../src/lib/server/views.ts";

function incurOperationResponse(data: unknown): Response {
    return Response.json({ ok: true, data });
}

function controlApiMockResponse(input: RequestInfo | URL, data: unknown): Response {
    return fetchInputUrl(input).includes(`${CONTROL_API_PATHS.operations}/`) ? incurOperationResponse(data) : Response.json(data);
}

/**
Find one rendered anchor by destination without depending on prop order.
*/
function anchorMarkupForHref(markup: string, href: string): string {
    const escapedHref = href.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    for (const match of markup.matchAll(/<a\b[^>]*>/gu)) {
        if (match.index === undefined) continue;
        const actualHref = /\bhref="([^"]*)"/u.exec(match[0])?.[1];
        if (actualHref !== escapedHref) continue;
        const close = markup.indexOf("</a>", match.index);
        return close === -1 ? match[0] : markup.slice(match.index, close + 4);
    }
    return "";
}

const unavailablePromptHistory = {
    status: "unavailable",
    message: "Git history unavailable in this test."
} as const;

const MEMORY_PAGE_ENV_KEYS = [
    "HOME",
    "CODEX_HOME",
    "AUTODEV_CONTROL_API_TOKEN",
    "AUTODEV_CONTROL_API_BASE_URL",
    "AUTODEV_OPENLIT_SECRET_FILE"
] as const;
const MCP_DECLARATION_REVISION = "a".repeat(64);
const EVALUATIONS_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`;
const USAGE_OPERATION_PATH = `${CONTROL_API_PATHS.operations}/get-usage`;

function saveConsolePageEnvironment(): Record<string, string | undefined> {
    return Object.fromEntries(MEMORY_PAGE_ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreConsolePageEnvironment(saved: Record<string, string | undefined>): void {
    for (const key of MEMORY_PAGE_ENV_KEYS) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

const CONFIGURED_AGENT: AgentDefinition = {
    id: "orchestrator",
    role: "orchestrator",
    kind: "orchestrator",
    readOnly: false,
    configured: true,
    valid: null,
    status: "configured",
    convergence: "not-observed",
    enablement: {
        kind: "observed",
        enabled: true,
        mutable: true,
        revision: "agent-revision-1"
    },
    primaryModel: "autodev/orchestrator",
    models: ["autodev/orchestrator"],
    providers: ["codex"],
    tools: [
        { name: "orchestration", type: "skill" },
        { name: "playwright", type: "mcp", server: "playwright" }
    ],
    toolNames: ["orchestration", "playwright"]
};

const UNOBSERVED_GIT_CHANGES = {
    status: "not-observed",
    notApplicableReason: null,
    unsupportedFilters: [],
    partial: null,
    breakdownsPartial: false,
    commits: null,
    filesChanged: null,
    filesAdded: null,
    filesDeleted: null,
    linesAdded: null,
    linesRemoved: null,
    partialCommits: null,
    commitsOverTime: null,
    commitsOverTimePartial: false,
    commitsByWorkspace: null,
    commitsByProvider: null,
    commitsByAgent: null
} satisfies UsageGitChangeMetrics;

const UNOBSERVED_AGENT_LAUNCH_SUMMARY = {
    attempted: null,
    admitted: null,
    rejected: null,
    started: null,
    failedBeforeStart: null,
    resolved: null,
    unresolvedInRange: null,
    pending: null,
    launchSuccessRatePercent: null,
    succeeded: null,
    failed: null,
    cancelled: null,
    rejectionReasons: null
};

const UNOBSERVED_AGENT_LAUNCHES = {
    status: "not-observed" as const,
    notApplicableReason: null,
    unsupportedFilters: [],
    preSelectionApplicable: true,
    preSelectionUnsupportedFilters: [],
    breakdownsPartial: false,
    root: UNOBSERVED_AGENT_LAUNCH_SUMMARY,
    child: UNOBSERVED_AGENT_LAUNCH_SUMMARY,
    failedBeforeStartByProvider: null,
    attemptsByRole: null
};

/**
The Runtime's MCP observation read, answered: the Runtime was asked and has
seen no MCP server.

This is a finding, not a gap, and the page renders it differently from an
unreadable read (`runtime: null`). Most MCP renders want it: a server the
Runtime has never reached is the interesting case, and it is the one that
has to read `Not observed` rather than blank.
*/
const NO_MCP_OBSERVATIONS: ControlApiMcpRuntimeResponse = {
    schema: "autodev-control-mcp-runtime-v4",
    source: "runtime.telemetry",
    publishedAt: null,
    inFlight: null,
    nativeTasks: null,
    nativeTaskScopes: null,
    observedServers: 0,
    health: { ready: 0, error: 0, stale: 0, configured: 0, observed: 0 },
    servers: []
};

/**
Desired-vs-actual evidence for an agent. The detail response guard treats this
as a precondition of the page, so every `AgentDetailView` call supplies it.
It is unobserved on purpose: an agent the Runtime has not reconciled against
is the interesting case, and it is the one that has to read `Not observed`
rather than blank.
*/
const AGENT_RECONCILIATION: ControlApiAgentDetailResponse["reconciliation"] = {
    status: {
        convergence: "not-observed",
        desiredGeneration: null,
        observedGeneration: null,
        lastApplyAt: null,
        lastObservationAt: null,
        lastError: null,
        explanation: "The Runtime has not observed this agent's applied state."
    },
    history: []
};

function setGlobalFetch(fetchImplementation: typeof fetch): void {
    Object.defineProperty(globalThis, "fetch", { value: fetchImplementation });
}

function fetchInputUrl(input: RequestInfo | URL): string {
    return input instanceof Request ? input.url : String(input);
}

function isUsageOperationRequest(input: RequestInfo | URL, query: Readonly<Record<string, string>>): boolean {
    const url = new URL(fetchInputUrl(input));
    return url.pathname === USAGE_OPERATION_PATH && Object.entries(query).every(([key, value]) => url.searchParams.get(key) === value);
}

function evaluationOperationResponse(data: unknown): Response {
    return Response.json({ ok: true, data });
}

function selectionFor(...parameters: Parameters<typeof usageViewStateFromSearchParameters>) {
    return usageViewStateFromSearchParameters(...parameters).selection;
}

interface TestFormElement {
    readonly tagName?: string;
    readonly type?: string;
    readonly name?: string;
    readonly value?: string;
    readonly disabled?: boolean | undefined;
    readonly checked?: boolean;
}

interface TestForm {
    readonly action?: string;
    readonly method?: string;
    readonly elements?: Iterable<TestFormElement>;
}

interface TestSubmissionEvent {
    readonly defaultPrevented?: boolean;
    readonly preventDefault: () => void;
    readonly target: unknown;
    readonly submitter?: unknown;
}

interface RegisteredSubmissionOptions {
    readonly currentUrl?: string;
    readonly router: FormNavigationRouter;
    readonly fetch?: typeof fetch;
    readonly onStatusChange?: (status: FormNavigationStatus, message: string) => void;
}

async function submitThroughRegisteredOwner(
    submission: TestSubmissionEvent,
    options: RegisteredSubmissionOptions
): Promise<{ readonly defaultPrevented: boolean; readonly status: FormNavigationStatus | undefined }> {
    const target = new EventTarget();
    const event = new Event("submit", { cancelable: true });
    Object.defineProperty(event, "target", { value: submission.target });
    if (submission.submitter !== undefined) Object.defineProperty(event, "submitter", { value: submission.submitter });
    const preventDefault = event.preventDefault.bind(event);
    Object.defineProperty(event, "preventDefault", {
        value: () => {
            preventDefault();
            submission.preventDefault();
        }
    });

    let status: FormNavigationStatus | undefined;
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    const cleanup = registerFormNavigation({
        ...options,
        target,
        onStatusChange: (nextStatus, message) => {
            status = nextStatus;
            options.onStatusChange?.(nextStatus, message);
            if (nextStatus === "completed" || nextStatus === "error") settle();
        }
    });
    target.dispatchEvent(event);
    const method = (submission.target as TestForm).method?.toUpperCase();
    if (method === "POST" && event.defaultPrevented) await settled;
    cleanup();
    return { defaultPrevented: event.defaultPrevented, status };
}

test("every canonical navigation resource has its own icon, and no icon is orphaned", () => {
    // The sidebar is the Console's primary wayfinding, and an icon is how an
    // operator recognises a resource before reading its label. A missing one is
    // invisible in a diff and to every other test: the link still renders, the
    // text still reads, and the gap only shows as one blunter row than its
    // neighbours.
    //
    // This matters more than a normal exhaustiveness check because the two lists
    // involved used to be written out separately -- a type union and a `Set`
    // literal of the same fourteen names -- so adding a resource to one left
    // the other stale, and which one you had edited decided whether it typechecked.
    const missing = CANONICAL_NAVIGATION.filter((section) => navIcon(section) === null);
    assert.deepEqual(missing, [], `These navigation resources render with no icon: ${missing.join(", ")}`);

    // The other direction matters too: an icon declared as a nav icon that no
    // section uses is a section that was renamed or removed while its glyph
    // stayed behind, and it is exactly what would let a future section borrow a
    // dead resource's icon by accident.
    assert.deepEqual(CANONICAL_NAVIGATION.map(navIcon), [...CANONICAL_NAVIGATION], "every canonical navigation resource maps to its own icon");

    // And the set must not borrow another resource's glyph. `navIcon` returns
    // `null` rather than a fallback precisely so an unknown section cannot
    // inherit some other section's icon.
    assert.equal(navIcon("NotAResource"), null);
});

test("the icon set holds no glyph that nothing renders", () => {
    // The source owns a closed declaration, so the test reads its names without
    // making that implementation detail part of the component module API.
    // A name is rendered either through navigation or by an `Icon` prop, so
    // both forms count as usage. The scan covers `app/` as well as `src/`
    // because routes render icons too, and skips `Icon.ts` itself so its
    // declarations do not mark themselves as used.
    const consoleRoot = join(import.meta.dirname, "..");
    const iconSource = readFileSync(join(consoleRoot, "src", "components", "icons", "Icon.ts"), "utf8");
    const declaration = /const ICON_PATHS = \{([\s\S]*?)\n\} as const/u.exec(iconSource)?.[1];
    assert.ok(declaration, "the icon source declares its closed path set");
    const iconNames = Array.from(declaration.matchAll(/^\s{4}([A-Za-z]\w*):\s*\[/gmu), (match) => match[1]!);
    const usage = new Set<string>(CANONICAL_NAVIGATION.map((section) => navIcon(section)).filter((name) => name !== null));
    for (const directory of ["src", "app"]) {
        const relativeFiles = readdirSync(join(consoleRoot, directory), { recursive: true });
        for (const relative of relativeFiles) {
            const file = join(consoleRoot, directory, relative.toString());
            if (!/\.tsx?$/u.test(file) || !statSync(file).isFile() || file.endsWith(join("icons", "Icon.ts"))) continue;
            const source = readFileSync(file, "utf8");
            // Match the property (including ternary expressions like
            // `name: option === "list" ? "list" : "grid"`), not arbitrary occurrences
            // of the word in prose or routes.
            for (const match of source.matchAll(/\b(?:name|icon)[:=]\s*([^,}\n]+)/gu)) {
                const expression = match[1] ?? "";
                for (const literal of expression.matchAll(/["'`]([\w]+)["'`]/gu)) {
                    const name = literal[1];
                    if (name !== undefined) usage.add(name);
                }
            }
        }
    }

    const dead = iconNames.filter((name) => !usage.has(name));
    assert.deepEqual(dead, [], `These icons are declared but never rendered: ${dead.join(", ")}`);
    assert.ok(iconNames.length > 0, "the icon set is not empty");
});

function hasEmoji(text: string): boolean {
    for (const char of text) {
        const code = char.codePointAt(0);
        if (code === undefined) continue;
        if (
            code === 0x26_a0 ||
            code === 0x26_a1 ||
            code === 0x27_28 ||
            (code >= 0x1_f3_00 && code <= 0x1_fa_d6) ||
            (code >= 0x1_f6_00 && code <= 0x1_f6_4f) ||
            (code >= 0x1_f6_80 && code <= 0x1_f6_ff)
        ) {
            return true;
        }
    }
    return false;
}

const MISSING_EVIDENCE_LITERALS = ['"Unknown"', '"N/A"', '"—"'] as const;
const MISSING_EVIDENCE_DECLARATIONS = [join("status", "StatusBadge.ts")];

function sourceLinesOutsideBlockComments(source: string): { readonly line: string; readonly number: number }[] {
    let isInBlockComment = false;
    const codeLines: { line: string; number: number }[] = [];
    for (const [index, line] of source.split("\n").entries()) {
        const trimmed = line.trim();
        if (isInBlockComment) {
            if (trimmed.includes("*/")) isInBlockComment = false;
            continue;
        }
        if (trimmed.startsWith("/*")) {
            if (!trimmed.includes("*/")) isInBlockComment = true;
            continue;
        }
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
        codeLines.push({ line, number: index + 1 });
    }
    return codeLines;
}

function missingEvidenceOffenders(source: string, relative: string): string[] {
    return sourceLinesOutsideBlockComments(source).flatMap(({ line, number }) =>
        MISSING_EVIDENCE_LITERALS.filter((literal) => line.includes(literal)).map(() => `${relative}:${number} ${line.trim()}`)
    );
}

function missingEvidenceOffendersInDirectory(consoleRoot: string, directory: string): string[] {
    const relativeFiles = readdirSync(join(consoleRoot, directory), { recursive: true });
    const offenders: string[] = [];
    for (const relative of relativeFiles) {
        const file = join(consoleRoot, directory, relative.toString());
        const isDeclaration = MISSING_EVIDENCE_DECLARATIONS.some((skip) => file.endsWith(skip));
        if (isDeclaration || !file.endsWith(".ts") || !statSync(file).isFile()) continue;
        offenders.push(...missingEvidenceOffenders(readFileSync(file, "utf8"), relative.toString()));
    }
    return offenders;
}

function emojiOffendersInDirectory(consoleRoot: string, directory: string): string[] {
    const relativeFiles = readdirSync(join(consoleRoot, directory), { recursive: true });
    const offenders: string[] = [];
    for (const relative of relativeFiles) {
        const file = join(consoleRoot, directory, relative.toString());
        if (!/\.tsx?$/u.test(file) || !statSync(file).isFile()) continue;
        const lines = readFileSync(file, "utf8").split("\n");
        for (const [index, line] of lines.entries()) {
            if (hasEmoji(line)) {
                offenders.push(`${directory}/${relative}:${index + 1}: ${line.trim()}`);
            }
        }
    }
    return offenders;
}

test("the Console UI contains no emojis", () => {
    // Backlog contract: the Console UI must never contain raw emojis.
    // Visual presentation is owned by the shared inline SVG icon set (`Icon.ts`),
    // keeping weights consistent with the typography and themes without pictograms.
    const consoleRoot = join(import.meta.dirname, "..");
    const offenders = ["src", "app"].flatMap((directory) => emojiOffendersInDirectory(consoleRoot, directory));
    assert.deepEqual(offenders, [], `The Console UI must not contain any emojis; use Icon component instead:\n${offenders.join("\n")}`);
});

test("missing evidence is reported in one word, from one constant", () => {
    // `NOT_OBSERVED_LABEL` exists so the one word that must never drift cannot.
    // It did not: eight sites spelled the same state as "Unknown" and one as
    // "N/A", and 18 more hard-coded the right word as a bare literal, which
    // leaves the constant decorative -- changing it would have moved the 24
    // constant sites and left the literals behind.
    //
    // The visible symptom was one page contradicting itself. `/mcps` renders two
    // stat cards about the same missing runtime probe: "Active Shims" read
    // "Not observed" and the card beside it, "Health", read "Unknown". An
    // operator cannot tell from that whether the Console disagrees with itself or
    // the probe answered two different questions, and a badge whose `status` is
    // `not-observed` while its `label` is "Unknown" splits the same fact in two.
    //
    // Scoped to the three literals that had drifted, because a broader rule is
    // where this class of guard dies: "a string that means missing" cannot be
    // distinguished from data by reading the source. `StatusBadge.ts` is skipped
    // because it declares the constant and documents the failure in prose.
    //
    // `memory-status.ts` is skipped for the same reason: it is the Memory
    // vocabulary declaration, where `unknown` is a value Core reports as an
    // outcome (`ExperienceOutcome` carries it beside success/partial/failure) and
    // not a stand-in for missing evidence. A view is not allowed to invent the
    // word; the table that declares the vocabulary has to contain it, or the
    // honest fix is to change what the Runtime reports rather than to reword it.
    const consoleRoot = join(import.meta.dirname, "..");
    const offenders = ["src", "app"].flatMap((directory) => missingEvidenceOffendersInDirectory(consoleRoot, directory));
    assert.deepEqual(offenders, [], `Report missing evidence as NOT_OBSERVED_LABEL, not as a literal: ${offenders.join(" | ")}`);

    // And the constant is what the pages actually render, so the guard above
    // cannot pass against a word that nothing ships.
    //
    // The MCP page's missing evidence is the observation read the Runtime could
    // not answer. A read it answered with nothing is a finding, not a gap, and
    // the page reports that instead of borrowing the missing-evidence word.
    const unobserved = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [],
            runtime: null,
            sourceValidity: true,
            validationIssues: []
        })
    );
    assert.ok(unobserved.includes(NOT_OBSERVED_LABEL), `the mcps page must render the canonical word, got: ${unobserved}`);
    assert.ok(!unobserved.includes("Unknown"), `the mcps page must not drift to another word, got: ${unobserved}`);
});

/**
The word a badge renders, read out of its markup.

The badge is a dot beside a word, and the word is the part that carries the
meaning, so the assertion is about the word rather than about the badge's
markup as a whole.
*/
function badgeLabel(markup: string): string {
    const match = /class="min-w-0 wrap-anywhere">([^<]*)<\/span>/u.exec(markup);
    assert.ok(match, `the badge must render a label, got: ${markup}`);
    return (match[1] ?? "").trim();
}

test("a status the Console has no word for is still named", () => {
    // The badge read the status out of a table keyed by the states the Console
    // knows. A status outside that table had no entry, so the word was
    // `undefined` and the badge rendered a shape with no meaning at all: the
    // Agents table's STATUS column drew a bare grey pill, with no label, no
    // title and no accessible name to fall back on either.
    //
    // Nothing in the type system said so. The status arrived as a string off the
    // wire, the Console's own model declared it as one of five states, and the
    // compiler was satisfied -- while the page was blank. That is why the
    // vocabulary is open here and why the badge has to speak the state it does
    // not know: a service that has grown a state is still evidence of it.
    const unknown = renderToStaticMarkup(React.createElement(StatusBadge, { status: "idle" }));
    assert.equal(badgeLabel(unknown), "Idle");
    assert.match(unknown, /data-status="idle"/u);
    // The Console has no verdict on a state it was not taught, so it borrows no
    // tone for one: a badge painted success would be a claim it cannot make.
    assert.match(unknown, /text-neutral/u);
    assert.doesNotMatch(unknown, /text-success/u);
    assert.doesNotMatch(unknown, /text-error/u);

    // A state that names nothing at all is the Console's own word for evidence
    // it does not have.
    const empty = renderToStaticMarkup(React.createElement(StatusBadge, { status: "" }));
    assert.equal(badgeLabel(empty), NOT_OBSERVED_LABEL);

    // And a state the Console does know keeps its own word and its own tone.
    const known = renderToStaticMarkup(React.createElement(StatusBadge, { status: "ready" }));
    assert.equal(badgeLabel(known), "Ready");
    assert.match(known, /text-success/u);
});

/**
The `/tools` source filter, which is the shape every bounded filter takes.
*/
const SPEC: FilterSpec = {
    name: "source",
    allowed: ["all", "native", "mcp", "plugin"],
    fallback: "all"
};

test("an unrecognised URL filter is named, never resolved into a default", async () => {
    // Every list page read its filters out of the query string, and every one of
    // those values is arbitrary text. Each page answered an unrecognised value the
    // same way: substitute the default, then draw that default as the reader's own
    // choice. Measured in a browser, `?source=bogus` on `/tools` answered with the
    // whole 41-entry catalog and the "all" chip rendered as selected;
    // `?kind=bogus` on `/memory` drew a select reading "All Kinds" while the
    // request carried `kind=bogus` to the Runtime; `?tab=bogus` drew "Durable
    // Records" as the current tab. Three surfaces, one behaviour: the page asserts
    // a filter state it never observed.
    //
    // So a coercion is not a resolution. A bounded filter is silent, applied, or
    // *named as not applied*, and `resolveFilter` is the only thing that decides
    // which -- which is why the coupling assertion below matters more than any one
    // of these cases.

    // Silent: nothing to report, and the page's default applies.
    assert.deepEqual(resolveFilter(undefined, SPEC), {
        value: "all",
        unapplied: null
    });
    assert.deepEqual(resolveFilter(" ".repeat(3), SPEC), {
        value: "all",
        unapplied: null
    });
    // Accepted, including the fallback spelled out -- `?source=all` asks for "all",
    // it does not ask for an unknown source.
    assert.deepEqual(resolveFilter("mcp", SPEC), {
        value: "mcp",
        unapplied: null
    });
    assert.deepEqual(resolveFilter("all", SPEC), {
        value: "all",
        unapplied: null
    });
    // Unrecognised: the fallback is applied *and* the request is named, so the
    // page can say what it ignored instead of implying it was never asked.
    assert.deepEqual(resolveFilter("bogus", SPEC), {
        value: "all",
        unapplied: { name: "source", value: "bogus" }
    });
    // A pasted query string cannot reflow the page, and the echo stays escaped by
    // React rather than being sanitised into something it never was.
    const long = resolveFilter("z".repeat(200), SPEC);
    assert.equal(long.unapplied?.value.length, 40);
    assert.ok(long.unapplied?.value.endsWith("…"));

    // The notice is not decorative: one and several read differently, it claims no
    // outcome, and an empty list renders nothing at all.
    const one = renderToStaticMarkup(
        React.createElement(FilterNotice, {
            filters: [{ name: "source", value: "bogus" }]
        })
    );
    assert.match(one, /1 filter in this URL was not applied\./);
    assert.match(one, /source=&quot;bogus&quot;/);
    const two = renderToStaticMarkup(
        React.createElement(FilterNotice, {
            filters: [
                { name: "kind", value: "bogus" },
                { name: "status", value: "nope" }
            ]
        })
    );
    assert.match(two, /2 filters in this URL were not applied\./);
    assert.equal(renderToStaticMarkup(React.createElement(FilterNotice, { filters: [] })), "");

    // The invariant that stops a page repeating the defect: a bounded filter the
    // page could not honour has to reach the DOM. Asserted on rendered output
    // rather than on imports, because `app/memory/page.ts` resolves the filters
    // and hands the list to `MemoryView`, which is what renders it -- a source
    // scan reading "does this file mention FilterNotice" fails that legitimate
    // split, and an unused import would satisfy it anyway.
    const toolRows = (source: string): string =>
        renderToStaticMarkup(
            React.createElement(ToolsView, {
                tools: [],
                coverage: { schema: "x", source: "y" } as never,
                validity: "valid",
                executionContractObserved: true,
                usageLink: "/usage",
                filters: { source, role: "" }
            })
        );
    assert.match(
        toolRows("bogus"),
        /1 filter in this URL was not applied\./,
        '/tools must name a source it does not accept instead of drawing the "all" chip as if the reader had chosen it'
    );
    assert.doesNotMatch(toolRows("mcp"), /was not applied/);
    assert.doesNotMatch(toolRows(""), /was not applied/);
});

test("the shell lets a keyboard user reach the page body without walking the nav", () => {
    // The sidebar is a persistent fourteen-link nav that precedes `<main>`, so
    // the same fourteen tab stops sat in front of every page. Measured in headless
    // Chromium across eight routes: fourteen before `<main>` on all of them, and on
    // the sparser pages most of the page -- `/mcps` has 22 focusable elements in
    // total and 8 inside `<main>`, `/tools/find_symbols` 23 and 9, `/memory` 29 and 15.
    //
    // Four things have to hold together, and each is a separate way for a skip
    // link to be useless: it must come first in the tab order rather than after the
    // nav; its target must actually receive focus, which `main` cannot do without
    // `tabIndex={-1}` -- the browser scrolls to a fragment target either way, and
    // then the next Tab resumes from the nav, the fourteen stops this exists to
    // avoid; it must be hidden until focused, since a permanently visible control is
    // a different defect; and it must reveal with a focus ring, or it is invisible
    // to the keyboard user it is for.
    const markup = renderToStaticMarkup(React.createElement(AppShell, { activeSection: "Tools" }));

    const href = /<a href="#([^"]+)"[^>]*data-skip-link/.exec(markup)?.[1];
    assert.ok(href !== undefined, `AppShell must render a skip link: ${markup}`);
    assert.ok(markup.includes(`<main id="${href}"`), `the skip link must target the main region it names (${href})`);
    assert.match(markup, /<main id="main-content" tabindex="-1"/, "the skip link's target must be focusable, or focus returns to the nav");

    // First in the tab order: before the nav, not after it.
    assert.ok(markup.indexOf("data-skip-link") < markup.indexOf("<nav"), "the skip link must precede the nav so it is the first tab stop");

    // Hidden until focused, then revealed, and revealed with a visible ring.
    const link = markup.slice(markup.indexOf('<a href="#'), markup.indexOf(">", markup.indexOf('<a href="#')));
    assert.ok(link.includes("sr-only"), `must be visually hidden: ${link}`);
    assert.ok(link.includes("focus:not-sr-only"), `must reveal itself on focus: ${link}`);

    // The ring is not a class on the link: it comes from the one shared
    // `:where(a, button, …):focus-visible` rule in `globals.css`, so the thing
    // worth asserting is that the skip link is an anchor (which that rule matches)
    // and that the rule still covers anchors. Asserting a `focus:ring-*` utility
    // here would be asserting a mechanism this product does not use.
    assert.match(link, /^<a href="#/, `must be an anchor: ${link}`);
    const globals = readFileSync(join(import.meta.dirname, "..", "app", "globals.css"), "utf8");
    // `[^{]*` rather than `\s*` between `:focus-visible` and the brace, because
    // the rule's selector list continues with the form controls' `:focus-within`
    // clause. The assertion is that anchors are covered, not that the rule has
    // exactly one selector, so it has to read past the comma. Tightening it back to
    // `\s*` would not fail on a Console missing the indicator -- it fails on a
    // Console that has it, which is the wrong direction to fail in.
    assert.match(
        globals,
        /:where\([^)]*\ba\b[^)]*\):focus-visible[^{]*\{[^}]*outline:/,
        "the shared focus-visible rule must still cover anchors, or the revealed skip link has no focus ring"
    );
});

test("a heading that shares a row with a sibling sits in a row that can wrap", () => {
    // A flex row that spaces its children apart has a minimum intrinsic width set
    // by whichever child refuses to shrink, and no amount of wrapping *inside* the
    // other child reduces it. On `/mcps` the section heading "Model Context
    // Protocol Servers" shared a non-wrapping row with a `whitespace-nowrap`
    // StatusBadge, and at 390px the heading collapsed into a 129px, three-line
    // column beside the badge: measured, not inferred. `/prompts` had the same
    // shape on "Edit Canonical Markdown Source", and `AppShell`'s header had it
    // one level up.
    //
    // The rule is that the *row* wraps, not that the heading is made flexible --
    // a heading squeezed beside a sibling reads as a rendering fault, and there is
    // no title to recover it from the way a truncated value has one.
    const roots = ["app", "src"].map((root) => join(import.meta.dirname, "..", root));
    const offenders: string[] = [];

    for (const root of roots) {
        const rootEntries = readdirSync(root, { recursive: true });
        for (const relative of rootEntries) {
            const file = join(root, relative.toString());
            if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
            const source = readFileSync(file, "utf8");
            for (const m of source.matchAll(/"([^"]*\bflex\b[^"]*)"/gu)) {
                if (!isHeadingRowWithoutWrap(source, m)) continue;
                offenders.push(`${relative.toString()}:${source.slice(0, m.index).split("\n").length}  "${m[1]}"`);
            }
        }
    }
    // A rule, not a measurement: it matches nothing today and is expected to
    // match nothing. What it must not do is miss a regression, so it is
    // mutation-tested rather than asserting a count.
    assert.deepEqual(
        offenders,
        [],
        `These rows space a heading against a sibling but cannot wrap, so the ` +
            `heading absorbs the squeeze instead. Add flex-wrap to the row:\n${offenders.join("\n")}`
    );
});

/**
Whether a `flex` class string is a row that spaces its children apart, holds
a heading, and cannot wrap.

The heading is part of the test rather than the rule because a row of two
equal chips has nothing to starve.
*/
function isHeadingRowWithoutWrap(source: string, match: RegExpMatchArray): boolean {
    const classList = match[1] ?? "";
    if (!/\bjustify-(?:between|end)\b/u.test(classList) || !/\bitems-center\b/u.test(classList) || /\bflex-(?:wrap|col|reverse)\b/u.test(classList))
        return false;
    const after = source.slice(match.index ?? 0, (match.index ?? 0) + 900);
    return /createElement\(\s*"h[1-6]"/u.test(after);
}

test("a disabled control states why it is disabled", () => {
    // The target state requires an unobserved or immutable control to stay in
    // place, disabled, "with the reason available". Measured across all 20 routes,
    // four controls were disabled and all four said nothing: the `/usage`
    // dimension filters. Their visible label already read "Not observed", so each
    // site looked finished -- the reason has to be a separate thing to be visible
    // as a separate thing.
    //
    // Two channels, because there are two audiences: `title` for a pointer and an
    // `aria-describedby` pointing at visually hidden text for a screen reader.
    // `aria-label` is not usable here -- it would replace the visible
    // "Workspace:" label rather than add to it.
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: undefined,
            filterOptions: {
                workspace: null,
                provider: null,
                model: null,
                agent: null,
                skill: null
            },
            selection: { range: "24H", values: {} }
        })
    );
    // `disabled` must be followed by whitespace, `=`, `>` or `/`: the control's
    // class list carries `disabled:cursor-not-allowed`, and a bare
    // `[^>]*\sdisabled` matches that Tailwind variant on a control that is very
    // much enabled.
    const disabled = Array.from(markup.matchAll(/<select\b[^>]*\sdisabled(?=[\s=/>])[^>]*>/gu), (match) => match[0]);
    assert.ok(disabled.length >= 4, `expected the four unobserved dimension filters, got ${disabled.length} in: ${markup}`);
    for (const tag of disabled) {
        assert.match(tag, /title="[^"]{10,}"/, `a disabled select must carry its reason on a title, got: ${tag}`);
        const id = /aria-describedby="([^"]+)"/.exec(tag)?.[1];
        assert.ok(id !== undefined && markup.includes(`id="${id}"`), `a disabled select must reference a description that exists, got: ${tag}`);
    }
    // And the description is real text, not an empty element the reference points
    // at -- which would satisfy the attribute check while saying nothing.
    assert.match(markup, /<span id="select-workspace-unobserved-reason" class="sr-only">[^<]{20,}<\/span>/u);

    // A live control must not claim to be disabled, so the description is not
    // rendered for it at all.
    const observed = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: undefined,
            filterOptions: {
                workspace: ["AutoDev"],
                provider: ["antigravity-gemini"],
                model: ["gemini-3.8-flash-high"],
                agent: ["orchestrator"],
                skill: ["debug"]
            },
            selection: { range: "24H", values: {} }
        })
    );
    assert.doesNotMatch(observed, /-reason"\s+class="sr-only"/);
    assert.doesNotMatch(observed, /aria-describedby="select-workspace-reason"/);
});

test("the Tools summary row counts one collection once, not twice", () => {
    // The row held two authorities for the same question. "Composite catalog"
    // read the envelope's `totalTools`; "Native / MCP / Plugin entries" counted
    // the entries that actually arrived. A payload with two tools under a
    // `totalTools` of 1 rendered a composite of 1 above 0 + 2 + 0, and the same
    // split put "1" in the sidebar badge next to "Showing 2 of 2 tool entries".
    //
    // One collection, one count: every card in the row is counted from the same
    // entries, so the four can never contradict each other.
    const markup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "complete",
            validity: "valid",
            executionContractObserved: true,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: [
                {
                    // The catalog keys entries on source, server and name separately and
                    // carries the name bare, so a fixture that pre-joined
                    // `mcp__<server>__<name>` into the name made the cell render
                    // `mcp__github__mcp__github__create_issue`.
                    name: "create_issue",
                    source: "mcp",
                    sourceAuthority: "rulesync-mcp",
                    server: "github",
                    exposedRoles: ["orchestrator"],
                    availability: "configured"
                },
                {
                    name: "unconfigured",
                    source: "mcp",
                    sourceAuthority: "rulesync-mcp",
                    server: "future",
                    exposedRoles: [],
                    availability: "not-observed"
                },
                {
                    name: "apply_patch",
                    source: "native",
                    sourceAuthority: "codex-native",
                    exposedRoles: ["orchestrator"],
                    availability: "configured"
                }
            ]
        })
    );

    // Composite must be the sum of the three source counts: 1 + 2 = 3.
    assert.match(markup, /Composite catalog<\/dt>[\s\S]*?>3</, "the composite total must equal the sum of the source counts");
    assert.match(markup, /MCP entries<\/dt>[\s\S]*?>2</);
    assert.match(markup, /Native entries<\/dt>[\s\S]*?>1</);
    assert.match(markup, /Plugin entries<\/dt>[\s\S]*?>0</);

    // An empty catalog is an observed zero, not an absence.
    const empty = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "complete",
            validity: "valid",
            executionContractObserved: true,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: []
        })
    );
    assert.match(empty, /Composite catalog<\/dt>[\s\S]*?>0</);
});

test("the Tools cell does not repeat the server name its own Source column states", () => {
    // The catalog carries `source`, `server` and `name` separately and the cell
    // printed the joined `mcp__<server>__<name>` form beside a Source column
    // already reading `mcp (<server>)`. About half the column's characters went
    // on a fact the neighbour stated, which left the longest name wider than its
    // box and cut it inside the one part of the cell that distinguishes one row
    // from another.
    const markup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "complete",
            validity: "valid",
            executionContractObserved: true,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: [
                {
                    name: "find_callers",
                    source: "mcp",
                    sourceAuthority: "rulesync-mcp",
                    server: "code-graph",
                    exposedRoles: ["orchestrator"],
                    availability: "configured"
                }
            ]
        })
    );

    // The visible text is the tool's own name...
    assert.match(markup, />find_callers</, "the cell shows the tool name, not the joined wire name");
    // ...the server is still stated, once, by the Source cell: the pill says
    // what kind of source it is and the server's own name is the link that
    // opens that server's page...
    assert.match(markup, /data-source="mcp"/, "the Source cell states the source kind");
    assert.match(markup, /href="\/mcps\/code-graph"/, "the server name opens the server's own page");
    assert.match(markup, />code-graph</, "the server name is stated by the Source cell");
    // ...and nothing lost the qualified identifier: it is the row's title and
    // its address.
    assert.match(markup, /title="mcp__code-graph__find_callers"/);
    assert.match(markup, /href="\/tools\/mcp__code-graph__find_callers"/);

    // A native tool has no server, so there is no prefix to elide and the cell
    // is unchanged.
    const native = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "complete",
            validity: "valid",
            executionContractObserved: true,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: [
                {
                    name: "apply_patch",
                    source: "native",
                    sourceAuthority: "codex-native",
                    exposedRoles: ["orchestrator"],
                    availability: "configured"
                }
            ]
        })
    );
    assert.match(native, />apply_patch</);
    assert.equal(native.includes("mcp__"), false);
});

test("an unobserved stat reads as an absence, not as a large measurement", () => {
    // Rendering "Not observed" in the value slot at `text-2xl` bold broke two
    // things at once. It is two words where a number is three or four glyphs, so
    // it wrapped inside a 200px card and dropped the value below its siblings'
    // baseline; and the callers that pass both a value and a subtitle said the
    // same thing twice, so the row read "Not observed" over "Not observed".
    const repeated = renderToStaticMarkup(
        React.createElement(StatCard, {
            title: "Cohort sessions",
            value: NOT_OBSERVED_LABEL,
            subtitle: NOT_OBSERVED_LABEL
        })
    );
    assert.equal(repeated.split('data-not-observed="true"').length - 1, 1, "the unobserved placeholder must not be printed twice");
    assert.match(repeated, /data-stat-unobserved="true"/);
    assert.doesNotMatch(repeated, /text-2xl/, "an absent measurement must not wear a measurement's type scale");

    // A subtitle that says something the label does not is real information and
    // stays.
    const explained = renderToStaticMarkup(
        React.createElement(StatCard, {
            title: "Ready agents",
            value: NOT_OBSERVED_LABEL,
            subtitle: "No runtime health probe"
        })
    );
    assert.match(explained, /No runtime health probe/);

    // A subtitle may contain an interactive display control, such as a
    // timestamp, without flattening it into a string before rendering.
    const recentActivitySubtitle = React.createElement("span", null, "Since ", React.createElement("time", null, "recently"));
    const composed = renderToStaticMarkup(
        React.createElement(StatCard, {
            title: "Recent activity",
            value: "1",
            subtitle: recentActivitySubtitle
        })
    );
    assert.match(composed, /Since <time>recently<\/time>/);

    // A measured zero is a measurement. It keeps the value scale, and it keeps
    // its own subtitle -- the whole point of the "never synthesize" rule is that
    // zero and unobserved stay two different things.
    const zero = renderToStaticMarkup(
        React.createElement(StatCard, {
            title: "Durable records",
            value: 0,
            subtitle: "0 in scope"
        })
    );
    assert.match(zero, /text-2xl/);
    assert.match(zero, /0 in scope/);
    assert.doesNotMatch(zero, /data-stat-unobserved/);

    // A value built from two measurements is the case `value === LABEL` misses:
    // `/usage` composes input and output tokens, and with neither reported the
    // card said "Not observed / Not observed" at the value scale -- the row's one
    // confident measurement, beside three correctly quiet ones.
    const compositeUnobserved = renderToStaticMarkup(
        React.createElement(StatCard, {
            title: "Input / Output Tokens",
            value: `${NOT_OBSERVED_LABEL} / ${NOT_OBSERVED_LABEL}`,
            subtitle: "Physical attempt totals"
        })
    );
    assert.match(compositeUnobserved, /data-stat-unobserved="true"/);
    assert.doesNotMatch(compositeUnobserved, /text-2xl/, "a value whose every part is unobserved must not wear a measurement's scale");

    // Half-observed is still observed: one part is a measured 0, so the card
    // carries a real number and keeps the value scale. Understating that would be
    // the same error in the other direction.
    const compositeHalf = renderToStaticMarkup(
        React.createElement(StatCard, {
            title: "Input / Output Tokens",
            value: `${NOT_OBSERVED_LABEL} / 0`
        })
    );
    assert.match(compositeHalf, /text-2xl/);
    assert.doesNotMatch(compositeHalf, /data-stat-unobserved/);
});

test("AppNav renders Configure/Observe/Operate groups with canonical membership, order, and URL links", () => {
    const markup = renderToStaticMarkup(
        React.createElement(AppNav, {
            activeSection: "Agents",
            counts: { Agents: 8, MCPs: 5 }
        })
    );

    // The three canonical groups must each appear with the expected heading
    // and an aria-labelledby binding for accessibility.
    for (const groupId of ["Configure", "Observe", "Operate"] as const) {
        const headingId = `autodev-nav-group-${groupId.toLowerCase()}`;
        assert.ok(markup.includes(`id="${headingId}"`), `AppNav must render the heading for ${groupId}`);
        assert.ok(markup.includes(`aria-labelledby="${headingId}"`), `AppNav must bind the ${groupId} section to its heading`);
        assert.ok(markup.includes(`data-nav-group="${groupId}"`), `AppNav must expose data-nav-group="${groupId}"`);
        const visibleLabel = new RegExp(`>${groupId}<`);
        assert.ok(visibleLabel.test(markup), `AppNav must render the visible label "${groupId}"`);
    }

    // Each group must list its sections in canonical order, and groups must
    // appear Configure → Observe → Operate.
    const expectedOrder: readonly (typeof CANONICAL_NAV_GROUPS)[number][] = [...CANONICAL_NAV_GROUPS];
    const groupIndexes = expectedOrder.map((group) => markup.indexOf(`data-nav-group="${group.id}"`));
    for (const [index, index_] of groupIndexes.entries()) {
        assert.ok(index_ !== -1, `Group ${expectedOrder[index]?.id} must render`);
        if (index > 0) {
            assert.ok((index_ ?? -1) > (groupIndexes[index - 1] ?? -1), `Group order must be Configure → Observe → Operate`);
        }
    }

    let lastIndex = -1;
    for (const group of CANONICAL_NAV_GROUPS) {
        const groupStart = markup.indexOf(`data-nav-group="${group.id}"`);
        let groupEnd = markup.length;
        for (const other of CANONICAL_NAV_GROUPS) {
            if (other.id === group.id) continue;
            const candidate = markup.indexOf(`data-nav-group="${other.id}"`);
            if (candidate !== -1 && candidate > groupStart && candidate < groupEnd) {
                groupEnd = candidate;
            }
        }
        for (const section of group.sections) {
            const index = markup.indexOf(`data-nav-item="${section.toLowerCase()}"`);
            assert.ok(index !== -1, `${section} must be present in AppNav`);
            assert.ok(index > lastIndex, `${section} must appear in canonical order`);
            assert.ok(index >= groupStart && index < groupEnd, `${section} must be rendered inside the ${group.id} group`);
            lastIndex = index;
        }
    }

    // AppNav must render the canonical sections through real <a href="/...">
    // links rather than buttons that mutate local section state.
    for (const section of CANONICAL_NAVIGATION) {
        const href = `href="/${section.toLowerCase()}"`;
        assert.ok(markup.includes(href), `AppNav must expose a URL link for ${section} (${href})`);
    }
    const toggleTag = markup.match(/<button\b[^>]*data-button="sidebar-toggle"[^>]*>/u)?.[0];
    assert.ok(toggleTag, "AppNav must render the sidebar collapse control");
    assert.match(toggleTag, /type="button"/u);
    assert.match(toggleTag, /aria-label="Collapse sidebar"/u);
    assert.match(toggleTag, /aria-controls="autodev-console-navigation"/u);
    assert.match(toggleTag, /aria-expanded="true"/u);
    assert.match(toggleTag, /rounded-full/u);
    assert.match(toggleTag, /h-6 w-6/u);
    assert.equal((markup.match(/<button\b/gu) ?? []).length, 2);
    assert.match(markup, /data-command-palette-trigger="true"/u);
    assert.equal(markup.includes("Projects"), false);
    assert.equal(markup.includes("Organizations"), false);
    assert.equal(markup.includes("Environments"), false);
    assert.equal(markup.includes("Rule Engine"), false);
    assert.equal(markup.includes("OpenGround"), false);
});

test("compact navigation dismissal policy handles primary clicks and Escape", () => {
    const primaryClick = {
        altKey: false,
        button: 0,
        ctrlKey: false,
        defaultPrevented: false,
        metaKey: false,
        shiftKey: false
    };

    assert.equal(shouldCloseSidebarOnNavigation(primaryClick, true), true);
    assert.equal(shouldCloseSidebarOnNavigation(primaryClick, false), false);
    for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"] as const) {
        assert.equal(
            shouldCloseSidebarOnNavigation({ ...primaryClick, [modifier]: true }, true),
            false,
            `${modifier} keeps the current navigation state`
        );
    }
    assert.equal(shouldCloseSidebarOnNavigation({ ...primaryClick, button: 1 }, true), false, "middle-click does not collapse the current sidebar");
    assert.equal(shouldCloseSidebarOnEscape("Escape", true), true);
    assert.equal(shouldCloseSidebarOnEscape("Escape", false), false);
    assert.equal(shouldCloseSidebarOnEscape("Enter", true), false);
});

/**
The Console's keyboard-focus contract is a single global rule rather than a
per-component class: `:where(a, button, ...):focus-visible` draws an accent
outline at zero specificity, so a component may omit the utility without
losing the indicator. Tests assert the rule exists instead of demanding every
anchor re-declare it.

The rule carries a second selector clause for the form controls, and both are
required. `:focus-visible` alone leaves the calendar picker inside a
`type="date"` input with no indicator at all, because Chromium delegates focus
to the control's internal fields and reports the host as not focus-visible at
that stop -- so a check that only looks for `:focus-visible` passes on a Console
where a keyboard user loses the indicator mid-field.

The gap between `:focus-visible` and `{` is matched by `[^{]*` rather than
`\s*` because the two clauses are comma-separated in one block. Without it this
helper goes red on a rule that is correct.
*/
function isGlobalFocusRingDeclared(): boolean {
    const css = readFileSync(join(import.meta.dirname, "..", "app", "globals.css"), "utf8");
    return (
        /:where\([^)]*\ba\b[^)]*\):focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--color-accent\)/u.test(css) &&
        /:where\([^)]*\binput\b[^)]*\):focus-within[^{]*\{[^}]*outline:\s*2px solid var\(--color-accent\)/u.test(css)
    );
}

test("a date field keeps its focus ring on every stop inside the control", () => {
    // The Console's only delegating focus controls are the UTC date bounds on this
    // resource and on `/usage`. Chromium splits a `type="date"` input into four
    // keyboard stops -- month, day, year, calendar picker -- that all report the
    // same `document.activeElement`, and at the picker the host stops matching
    // `:focus-visible`. Measured in Chromium on this Console: `outline` computed to
    // `none` there, the canonical ring vanished, and the only thing left focused
    // was the control itself. WCAG 2.4.7 is about a visible indicator on the
    // focused thing, and there was none.
    //
    // Asserted as the shape of the rule rather than the pixels, because a stylesheet
    // is what ships: the `:focus-within` clause on the form controls is the fix, and
    // the browser's segment behaviour cannot be reproduced in `node --test`.
    const css = readFileSync(join(import.meta.dirname, "..", "app", "globals.css"), "utf8");
    assert.ok(isGlobalFocusRingDeclared(), "the canonical ring must cover both :focus-visible and the form controls' :focus-within");

    // And the clause must stay narrow. `:focus-within` on a *container* draws the
    // ring around the container: the run drawer carries `tabindex="-1"` and holds
    // its own close link and trace link, so widening this to `a`, `button`, `summary`
    // or `[tabindex]` would put a ring around the whole panel whenever either link
    // was focused. The other direction is the same fact -- the selectors that can
    // hold focusable light-DOM descendants are exactly the ones that must not gain
    // this clause, so a mutation that moves `input` into them has to fail.
    const delegationClause = css.match(/:where\(([^)]*\binput\b[^)]*)\):focus-within/u);
    assert.ok(delegationClause, "the form controls must carry the :focus-within clause: " + css.slice(0, 200));
    const selectors = new Set((delegationClause[1] ?? "").split(",").map((part) => part.trim()));
    for (const forbidden of ["a", "button", "summary", "[tabindex]"]) {
        assert.equal(selectors.has(forbidden), false, `${forbidden} can hold focusable descendants, so :focus-within would ring the container`);
    }
    for (const required of ["input", "select", "textarea"]) {
        assert.equal(selectors.has(required), true, `${required} delegates focus into its own control and must keep the ring`);
    }

    // The page under test must actually own a delegating control, or the rule above
    // is guarding nothing on this resource.
    const markup = renderEvaluations({
        evaluations: Array.from({ length: 3 }, (_, index) => ({
            id: `run-${index}`,
            agentRole: "implementer",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T12:00:00Z"
        })),
        filters: evaluationsFilters()
    });
    assert.match(markup, /type="date"/u, "the run-time bounds are date inputs");
});

test("AppNav brand link has visible keyboard focus and no unsupported status pulse", () => {
    const markup = renderToStaticMarkup(
        React.createElement(AppNav, {
            activeSection: "Agents"
        })
    );

    const brandStart = markup.indexOf('data-nav-brand="autodev"');
    assert.ok(brandStart !== -1, "AppNav must render the brand link");
    const brandTagStart = markup.lastIndexOf("<a", brandStart);
    const brandTagEnd = markup.indexOf(">", brandStart);
    const brandTag = markup.slice(brandTagStart, brandTagEnd + 1);
    assert.match(brandTag, /aria-label="AutoDev Console"/u);

    // The brand link must not silently remove the keyboard focus indicator
    // without providing a replacement; a visible focus-visible style must be
    // present instead.
    assert.equal(brandTag.includes("focus:outline-none"), false, "AppNav brand link must not remove focus outline without a visible replacement");
    assert.ok(isGlobalFocusRingDeclared(), "the shared :focus-visible outline rule must exist for keyboard focus");
    // A component may still opt into its own visible ring; if it does, that ring
    // must be visible rather than `outline-none`.
    if (brandTag.includes("focus-visible:outline")) {
        assert.doesNotMatch(brandTag, /focus-visible:outline-none/u);
    }

    // The brand must not render a pulsing/health-status indicator beside it;
    // there is no runtime health evidence backing such a dot.
    const brandEnd = markup.indexOf("</a>", brandStart);
    const brandMarkup = markup.slice(brandTagStart, brandEnd);
    assert.doesNotMatch(
        brandMarkup,
        /\b(?:animate-pulse|bg-emerald-500)\b/u,
        "AppNav brand must not render an unsupported pulsing health-status dot"
    );
});

test("Breadcrumbs renders a server-renderable landmark with native ancestor links and aria-current on the current page", () => {
    const markup = renderToStaticMarkup(
        React.createElement(Breadcrumbs, {
            items: [{ label: "MCPs", href: "/mcps" }, { label: "playwright" }]
        })
    );

    // Landmarks: a single <nav aria-label="Breadcrumb"> with an ordered list.
    assert.match(markup, /<nav aria-label="Breadcrumb"/);
    const navStart = markup.indexOf('<nav aria-label="Breadcrumb"');
    const navEnd = markup.indexOf("</nav>", navStart);
    assert.ok(navStart !== -1 && navEnd !== -1);
    const navMarkup = markup.slice(navStart, navEnd + "</nav>".length);
    assert.match(navMarkup, /<ol/);
    assert.match(navMarkup, /<\/ol>/);

    // Ancestor item: a real URL-addressable anchor using client-side routing.
    assert.match(anchorMarkupForHref(navMarkup, "/mcps"), />MCPs<\/a>/);
    // Ancestor link must expose a visible keyboard focus state, either through the
    // shared rule or an explicit one it carries itself.
    assert.ok(isGlobalFocusRingDeclared(), "the shared :focus-visible outline rule must exist for keyboard focus");
    const ancestorTag = /^<a\b[^>]*>/u.exec(anchorMarkupForHref(navMarkup, "/mcps"))?.[0] ?? "";
    assert.doesNotMatch(ancestorTag, /focus-visible:outline-none/u);

    // Current-page item: a non-link <span aria-current="page"> with the
    // final item's label, and no href attribute.
    assert.match(navMarkup, /<span[^>]*aria-current="page"[^>]*>playwright<\/span>/);
    assert.equal(navMarkup.includes("playwright</a>"), false);

    // The trail is ordered: ancestor appears before the current-page item,
    // separated by a hidden "/" separator span.
    const ancestorIndex = navMarkup.indexOf('href="/mcps"');
    const currentIndex = navMarkup.indexOf('aria-current="page"');
    assert.ok(ancestorIndex !== -1 && currentIndex !== -1);
    assert.ok(ancestorIndex < currentIndex, "Breadcrumbs must place the ancestor before the current page");
    assert.match(navMarkup, /aria-hidden="true"[^>]*>\/</);

    // No synthetic Home entry is added and no placeholder href="#" is ever
    // emitted by the component, even for ancestor items.
    assert.equal(navMarkup.includes("Home"), false);
    assert.equal(navMarkup.includes('href="#"'), false);
});

test('Breadcrumbs renders ancestor items without an href as non-link elements and never emits href="#"', () => {
    const markup = renderToStaticMarkup(
        React.createElement(Breadcrumbs, {
            items: [{ label: "Workspace hub" }, { label: "MCPs", href: "/mcps" }, { label: "Unlinked group", href: "" }, { label: "playwright" }]
        })
    );

    const navStart = markup.indexOf('<nav aria-label="Breadcrumb"');
    const navEnd = markup.indexOf("</nav>", navStart);
    assert.ok(navStart !== -1 && navEnd !== -1);
    const navMarkup = markup.slice(navStart, navEnd + "</nav>".length);

    // The href-less ancestor renders as a plain span (no anchor wrapping it,
    // no aria-current, no placeholder href). Containment rather than a shape
    // regex: the span also carries `title` for the truncated full label, and an
    // optional group nested inside another quantifier is a pattern lint is right
    // to refuse.
    assert.ok(
        navMarkup.includes('class="min-w-0 wrap-anywhere rounded-sm text-fg" title="Workspace hub">Workspace hub</span>'),
        `href-less ancestor should be a wrapping plain span, got: ${navMarkup}`
    );
    assert.equal(navMarkup.includes("Workspace hub</a>"), false);
    assert.doesNotMatch(navMarkup, /<span[^>]*Workspace hub[^>]*aria-current/);
    assert.ok(navMarkup.includes('title="Unlinked group">Unlinked group</span>'), `empty-href ancestor should be a plain span, got: ${navMarkup}`);
    assert.equal(navMarkup.includes("Unlinked group</a>"), false);
    assert.equal(navMarkup.includes('href=""'), false);

    // The middle ancestor still renders as a native <a href> link.
    assert.match(anchorMarkupForHref(navMarkup, "/mcps"), />MCPs<\/a>/);

    // Only the final item carries aria-current="page".
    const currentMatches = navMarkup.match(/aria-current="page"/g) ?? [];
    assert.equal(currentMatches.length, 1);
    assert.match(navMarkup, /<span[^>]*aria-current="page"[^>]*>playwright<\/span>/);

    // Never emit a placeholder href="#" anywhere in the breadcrumb landmark.
    assert.equal(navMarkup.includes('href="#"'), false);
});

test("Breadcrumbs exposes a custom aria-label override for the landmark", () => {
    const markup = renderToStaticMarkup(
        React.createElement(Breadcrumbs, {
            ariaLabel: "MCP detail navigation",
            items: [{ label: "MCPs", href: "/mcps" }, { label: "playwright" }]
        })
    );
    assert.match(markup, /<nav aria-label="MCP detail navigation"/);
});

test("Breadcrumbs renders a single ancestor link with current-page aria state when only one parent is supplied", () => {
    const markup = renderToStaticMarkup(
        React.createElement(Breadcrumbs, {
            items: [{ label: "Prompts", href: "/prompts" }, { label: "dry" }]
        })
    );
    assert.match(anchorMarkupForHref(markup, "/prompts"), />Prompts<\/a>/);
    assert.match(markup, /<span[^>]*aria-current="page"[^>]*>dry<\/span>/);
    // In the page header the current item, not its section, is the page's one heading.
    const headed = renderToStaticMarkup(
        React.createElement(Breadcrumbs, {
            items: [{ label: "Prompts", href: "/prompts" }, { label: "dry" }],
            pageHeading: true
        })
    );
    assert.equal(headed.match(/<h1/gu)?.length, 1);
    assert.match(headed, /<h1[^>]*tabindex="-1"[^>]*><span[^>]*aria-current="page"[^>]*>dry<\/span><\/h1>/u);
    // Only one separator between the two items.
    const separatorMatches = markup.match(/aria-hidden="true"/g) ?? [];
    assert.equal(separatorMatches.length, 1);
});

test("the drawer header stacks at a phone width instead of folding its close control", () => {
    // The dismiss control and the run id were sharing one flex row across about
    // 250px at 390px, and neither of them is the right thing to fold.
    //
    // Measured, at 390px with a run id of 24 characters and a "Close evaluation
    // detail" label: as they were, the label's flex item shrank to its min-content
    // width of 88px and folded across four lines, making the control 68px tall
    // (nearly three times its 24px target) and the header 155px. Forbidding the
    // fold alone fixed the control but squeezed the id to 85px, which made the
    // header 227px. Stacking them keeps both whole: the control is 167x28 on one
    // line at every width, the id gets the drawer's full 252px, and the header is
    // 159px -- as tall as its contents rather than as tall as the fight was.
    //
    // Two mechanisms, both asserted here because either alone leaves a defect.
    assert.ok(DETAIL_DRAWER_HEADER_CLASS.includes("flex-col"), "the drawer header stacks by default: got " + DETAIL_DRAWER_HEADER_CLASS);
    assert.ok(DETAIL_DRAWER_HEADER_CLASS.includes("sm:flex-row"), "and returns to one row from sm up: got " + DETAIL_DRAWER_HEADER_CLASS);

    const drawer = renderToStaticMarkup(
        React.createElement(DetailDrawer, {
            title: "eval-implement-0004-b0-3",
            closeHref: "/evaluations",
            closeLabel: "Close evaluation detail"
        })
    );
    // The control is an atomic label, the same rule StatusBadge follows for its
    // word: it does not fold, so the title absorbs the space instead.
    const closeLink = anchorMarkupForHref(drawer, "/evaluations");
    const closeLinkClass = /\bclass="([^"]*)"/u.exec(closeLink)?.[1];
    assert.ok(closeLinkClass, "the drawer renders its close link, got " + drawer);
    assert.ok(closeLinkClass.includes("whitespace-nowrap"), "the dismiss control does not fold its label: got " + closeLinkClass);
    assert.match(drawer, />Close evaluation detail<\/a>/);
});

test("the shrink chain holds: a long unbreakable identifier cannot widen its container", () => {
    // Every Console identifier the operator reads is a canonical name, not
    // prose: an agent role, a skill, an MCP server, a model id. Those can be one
    // token with nowhere legal to break, so on a phone-width panel they are the
    // one input guaranteed to overflow if the layout is wrong.
    //
    // The mechanism is easy to get wrong and invisible in review. A flex item's
    // automatic minimum size is its *min-content* width, and `break-words` does
    // not lower it -- `overflow-wrap: break-word` only breaks a token after the
    // box has already been narrowed below it, and narrowing requires `min-w-0`.
    // So `min-w-0` is required at every level between the container and the text,
    // and the assertion below names each of those levels: remove one and the
    // whole chain stops shrinking, no matter how many others remain.
    const UNBREAKABLE = "a".repeat(90);

    // The drawer header: header row, identity column, title row, then the title.
    const drawer = renderToStaticMarkup(
        React.createElement(DetailDrawer, {
            title: UNBREAKABLE,
            subtitle: "solver",
            closeHref: "/agents"
        })
    );
    for (const [what, className] of [
        ["drawer header row", DETAIL_DRAWER_HEADER_CLASS],
        ["drawer title row", DETAIL_DRAWER_TITLE_ROW_CLASS],
        ["entity title", ENTITY_TITLE_CLASS]
    ] as const) {
        assert.ok(className.includes("min-w-0"), `${what} must carry min-w-0 to shrink inside the panel, got: ${className}`);
    }
    // Both shared class constants have to reach the rendered header, or the
    // guard above would pass on a constant nothing uses.
    assert.ok(drawer.includes(DETAIL_DRAWER_HEADER_CLASS), `drawer must render the shared header class, got: ${drawer}`);
    assert.ok(drawer.includes(ENTITY_TITLE_CLASS), `drawer title must render the shared entity title class, got: ${drawer}`);

    // The chip list: the chip's `max-w-full` resolves against its `li`, so the
    // `li` needs a cap of its own. Without it the `li` sizes to content, the
    // chip is handed a container that was never narrower than itself, and
    // `truncate` silently does nothing.
    const chips = renderToStaticMarkup(chipList({ items: [UNBREAKABLE], emptyLabel: "None" }));
    assert.match(
        chips,
        /<li class="flex min-w-0 max-w-full items-center">/,
        `chip list item must be capped so the chip has a width to truncate to, got: ${chips}`
    );

    // The breadcrumb trail: same rule, and `title` keeps the full label
    // reachable once the visible one is ellipsized.
    const trail = renderToStaticMarkup(
        React.createElement(Breadcrumbs, {
            items: [{ label: UNBREAKABLE, href: "/agents" }]
        })
    );
    assert.match(trail, /class="min-w-0 max-w-full text-xs"/, `breadcrumb nav must be bounded by its container, got: ${trail}`);
    assert.ok(trail.includes(`title="${UNBREAKABLE}"`), `an ellipsized breadcrumb must keep the full label reachable, got: ${trail}`);
});

test("a chip wraps long identifiers instead of hiding their text", () => {
    // Long identifiers must remain visible without relying on hover.
    const name = "s".repeat(70);

    const chips = renderToStaticMarkup(chipList({ items: [name], emptyLabel: "" }));
    assert.match(chips, /wrap-anywhere/, `chip must wrap a long identifier`);
    assert.doesNotMatch(chips, /\btruncate\b/u);
    assert.ok(chips.includes(`title="${name}"`), `a chip must retain its full text, got: ${chips}`);

    // A link chip titles itself too, but must not replace its own accessible
    // name with a redundant `aria-label` when the caller gave none.
    const link = renderToStaticMarkup(React.createElement(Chip, { href: "/skills/x" }, name));
    assert.ok(link.includes(`title="${name}"`), `a chip link must keep the full text reachable, got: ${link}`);
    assert.doesNotMatch(link, /aria-label/, `a link whose text is already the label must not have its name replaced`);

    // Non-string content has no single text to offer, and a wrong `title` is
    // worse than none.
    const structured = renderToStaticMarkup(React.createElement(Chip, null, React.createElement("span", null, "a")));
    assert.doesNotMatch(structured, /title=/);
});

test("a path wraps between its segments and never inside one", () => {
    // Measured at 1440 against the live RuleSync catalog, `/prompts`'s Canonical
    // Source was cut on 70 of 70 rows: the constant `.rulesync/commands/` prefix
    // consumed 18 of the 38 characters while the part that differs between rows
    // was the part that disappeared. Truncation was the wrong tool, and so was
    // `break-words` — a path has no spaces, so it is one token to the line breaker
    // and gets split at an arbitrary character, which the contract forbids for
    // discrete content.
    const markup = renderToStaticMarkup(
        React.createElement(PathText, {
            path: ".rulesync/commands/advance-autodev.md"
        })
    );

    // Every separator is a legal break opportunity. React renders the void
    // element as `<wbr/>`, so the pattern has to accept the self-closing form --
    // matching `/<wbr>/` finds zero and reports a working component as broken.
    assert.equal((markup.match(/<wbr\s*\/?>/gu) ?? []).length, 2);
    // ...and the text is still exactly the path, with nothing added or removed.
    assert.ok(markup.includes(".rulesync/commands/advance-autodev.md"));
    // Strip the markup and compare what the reader actually gets. This is the
    // assertion that matters: the component's first version pushed each array
    // index alongside its string, and React rendered those numbers as text, so
    // the column read `.rulesync0/1commands1/2advance-autodev.md2` — a corrupt
    // identifier on the one column whose whole job is to be exact.
    assert.equal(markup.replaceAll(/<[^>]*>/gu, ""), ".rulesync/commands/advance-autodev.md");
    // A truncating cell is only as good as what it can give back; the path is the
    // hover text, so the full value is always recoverable.
    assert.ok(markup.includes('title=".rulesync/commands/advance-autodev.md"'));

    // A rooted path breaks after its leading separator, which is a segment
    // boundary like any other, and keeps its text exactly.
    const rooted = renderToStaticMarkup(React.createElement(PathText, { path: "/composition-over-inheritance" }));
    assert.equal((rooted.match(/<wbr\s*\/?>/gu) ?? []).length, 1);
    assert.equal(rooted.replaceAll(/<[^>]*>/gu, ""), "/composition-over-inheritance");
    // A value with no separator at all has no legal break point, so it must not
    // acquire one.
    const bare = renderToStaticMarkup(React.createElement(PathText, { path: "composition-over-inheritance" }));
    assert.equal((bare.match(/<wbr\s*\/?>/gu) ?? []).length, 0);
    assert.equal(bare.replaceAll(/<[^>]*>/gu, ""), "composition-over-inheritance");

    // Asserted on rendered markup rather than by scanning source: a column can
    // declare `align: "path"` and still render a truncating span, and a source
    // grep would call that a pass.
    const workspaces = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [
                {
                    id: "SimulatorLife/Colourful-Life",
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null,
                    configuration: { status: "configured" },
                    runtime: { status: "not-observed" }
                }
            ],
            approvals: new Map(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            observedProjectCatalog: { readOnly: true, status: "available", projects: [] }
        })
    );
    assert.ok(workspaces.includes("SimulatorLife/<wbr/>Colourful-Life"), `workspaces should break after the separator, got: ${workspaces}`);
    // And the cell must not still be a truncating one.
    assert.ok(!/title="SimulatorLife\/Colourful-Life"[^>]*class="[^"]*\btruncate\b/u.test(workspaces), "the repository cell should not truncate");
});

test("StatusBadge renders valid variants", () => {
    // The word is asserted, not just the variant. `data-status` was the only thing
    // this checked, which is why two spellings of `not-observed` were both live:
    // the badge derived its label from the variant key, so `not-observed` came out
    // hyphenated wherever a caller did not happen to pass `NOT_OBSERVED_LABEL`.
    const WORDS: Record<string, string> = {
        configured: "Configured",
        valid: "Valid",
        invalid: "Invalid",
        ready: "Ready",
        unavailable: "Unavailable",
        converged: "Converged",
        pending: "Pending",
        error: "Error",
        "not-observed": NOT_OBSERVED_LABEL
    };
    for (const status of ["configured", "valid", "invalid", "ready", "unavailable", "converged", "pending", "error", "not-observed"] as const) {
        const markup = renderToStaticMarkup(React.createElement(StatusBadge, { status }));
        assert.ok(markup.includes(`data-status="${status}"`));
        assert.ok(markup.includes(`>${WORDS[status]}<`), `${status} should read "${WORDS[status]}", got: ${markup}`);
    }
});

test("a status word is never spelled from its own variant key", () => {
    // `charAt(0).toUpperCase() + slice(1)` is a default that looks safe and is
    // not: it passes through whatever punctuation the key happens to use. The one
    // hyphenated variant therefore rendered "Not-observed", which is a different
    // word from the product's "Not observed" and appeared on `/agents` beside
    // badges reading the canonical spelling.
    const markup = renderToStaticMarkup(React.createElement(StatusBadge, { status: "not-observed" }));
    assert.ok(!markup.includes("Not-observed"));
    assert.ok(markup.includes(NOT_OBSERVED_LABEL));

    // A caller's explicit label still wins; the table is a default, not a lock.
    const overridden = renderToStaticMarkup(React.createElement(StatusBadge, { status: "ready", label: "Assigned" }));
    assert.ok(overridden.includes(">Assigned<"));
});

test("ConvergenceBadge names a verdict in the shared vocabulary", () => {
    // It used to hand the raw wire key to the badge as its label, so a converged
    // resource read "converged" in lowercase on `/providers/[id]/models/[model]`
    // while every other badge on the Console read "Converged".
    for (const [convergence, word] of [
        ["converged", "Converged"],
        ["pending", "Pending"],
        ["error", "Error"],
        ["not-observed", NOT_OBSERVED_LABEL]
    ] as const) {
        const markup = renderToStaticMarkup(
            React.createElement(ConvergenceBadge, {
                convergence,
                explanation: "Observed by the Runtime.",
                desiredGeneration: null,
                observedGeneration: null,
                lastError: null
            })
        );
        assert.ok(markup.includes(`>${word}<`), `${convergence} should read "${word}", got: ${markup}`);
    }
});

test("StatusBadge gives back a status word it has to cut", () => {
    // The badge is an `inline-flex` box, and `text-overflow` does not apply to a
    // flex container -- so a `truncate` written on the badge is inert and the word
    // is cut with no ellipsis and nothing on hover. Measured in headless Chromium
    // at 1280, `/skills` drew "Configured" with its right border and last glyph
    // gone on all fourteen rows, `/agents` and `/prompts` cut theirs by 9px and
    // 11px, and `/providers` cut a 284px environment variable name inside a 143px
    // cell. Three of those four carried no title at all.
    //
    // It was not fixed at the call sites' `weight`, and the comments on two of
    // those columns recorded a previous attempt at exactly that: a weight is a
    // share of a table whose width is whatever the container gives it, while the
    // badge's pixel width is fixed, so one number cannot serve every viewport.
    // The columns were widened against the table's 864px floor as well; this is
    // what makes the residual recoverable.
    const cut = renderToStaticMarkup(
        React.createElement(StatusBadge, {
            status: "configured",
            label: "Role prompt"
        })
    );
    assert.ok(cut.includes('title="Role prompt"'), `a badge that can be cut must give its label back on hover, got: ${cut}`);
    assert.match(cut, /<span class="min-w-0 wrap-anywhere">Role prompt<\/span>/, `the label must wrap rather than truncate, got: ${cut}`);

    // An explicit title is an explanation longer than the word and still wins.
    const explained = renderToStaticMarkup(
        React.createElement(StatusBadge, {
            status: "invalid",
            label: "Missing CODEX_ROUTER_COPILOT_API_KEY",
            title: "Set CODEX_ROUTER_COPILOT_API_KEY in the environment"
        })
    );
    assert.ok(
        explained.includes('title="Set CODEX_ROUTER_COPILOT_API_KEY in the environment"'),
        `a caller's own explanation must not be replaced by the bare label, got: ${explained}`
    );

    // The label still is the label: the status word is not consumed by the title.
    assert.match(explained, />Missing CODEX_ROUTER_COPILOT_API_KEY</);
});

test("AgentsView keeps readiness and convergence unknown without observations", () => {
    const markup = renderToStaticMarkup(
        React.createElement(AgentsView, {
            agents: [CONFIGURED_AGENT, { ...CONFIGURED_AGENT, id: "worker", role: "worker", kind: "leaf" }],
            executionContractObserved: true
        })
    );

    assert.equal(markup.includes("Runtime healthy"), false);
    assert.equal(markup.includes("Desired vs actual in sync"), false);
    assert.match(markup, /data-status="not-observed"/);
    assert.equal(markup.includes(">Not observed<"), true);
    assert.match(markup, /href="\/agents\/orchestrator"/);
    assert.match(markup, /aria-label="Open agent orchestrator"/);
    assert.match(markup, /title="orchestrator"/);
    assert.equal(markup.includes("(orchestrator)"), false);
    assert.match(markup, /aria-label="Open agent worker \(leaf\)"/);
    assert.match(markup, /title="worker \(leaf\)"/);
    assert.match(markup, />\(leaf\)</);
});

test("AgentsView links each assigned skill and MCP chip to its canonical resource", () => {
    const markup = renderToStaticMarkup(
        React.createElement(AgentsView, {
            agents: [CONFIGURED_AGENT],
            executionContractObserved: true
        })
    );

    assert.match(markup, /href="\/skills\/orchestration"[^>]*>orchestration<\/a>/u);
    assert.match(markup, /href="\/mcps\/playwright"[^>]*>playwright<\/a>/u);
});

test("Agent detail separates configuration from unobserved runtime state", () => {
    // Rendered with 70-character unbreakable skill and MCP identifiers rather
    // than the tidy fixture. A detail page whose real inputs are canonical
    // names -- not prose -- has to survive the name being longer than the panel,
    // and this is the one view where that combination is guaranteed: the title,
    // the breadcrumb trail and both name lists all render from the same agent.
    //
    // Spread the fixture rather than re-listing it: hand-rolling a second
    // `AgentDefinition` drifts from the type the moment a field is added, and
    // the drift surfaces as an undefined read deep in a child component rather
    // than as a type error here.
    const longName = (type: "skill" | "mcp", name: string) => (type === "skill" ? { type, name } : { type, name, server: name });
    const longSkillName = "s".repeat(70);
    const longMcpName = "m".repeat(70);
    const unattributedMcpName = "mcp__unknown__tool";
    const markup = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            reconciliation: AGENT_RECONCILIATION,
            agent: {
                ...CONFIGURED_AGENT,
                tools: [longName("skill", longSkillName), longName("mcp", longMcpName), { type: "mcp", name: unattributedMcpName }]
            }
        })
    );

    assert.match(markup, /data-feature="agent-detail"/);
    assert.match(markup, /orchestrator/);
    assert.match(markup, /data-status="not-observed"/);
    assert.equal(markup.includes("Runtime healthy"), false);
    assert.equal(markup.includes("Converged"), false);

    // The name lists are the shared chip list, so the hand-typed copy that
    // carried its own geometry -- and with it neither `truncate` nor a cap the
    // chip could truncate against -- must not come back.
    assert.match(markup, /data-chips="agent-names"/);
    assert.ok(markup.includes(`href="/skills/${encodeURIComponent(longSkillName)}"`));
    assert.ok(markup.includes(`href="/mcps/${encodeURIComponent(longMcpName)}"`));
    assert.ok(markup.includes(unattributedMcpName));
    assert.equal(markup.includes(`href="/mcps/${encodeURIComponent(unattributedMcpName)}"`), false);
    assert.doesNotMatch(markup, /rounded border border-border-strong bg-surface-raised px-2 py-1 font-mono/);
});

test("Agent detail renders the reconciliation its own response requires of it", () => {
    // `isControlApiAgentDetailResponse` makes `reconciliation` a precondition of
    // the page: without a well-formed bundle the whole page fails closed rather
    // than rendering half an agent. The view mapper then dropped it, so the page
    // fetched the evidence, validated it, and rendered none of it -- the only
    // trace of a desired-vs-actual contract was the agent's own `convergence`
    // field, which is a different fact. `/prompts/[id]` renders the same panel
    // from the same bundle, so two detail pages for two mutable resources
    // answered the same question differently.
    const unobserved = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent: CONFIGURED_AGENT,
            reconciliation: AGENT_RECONCILIATION
        })
    );
    assert.match(unobserved, /data-section="agent-reconciliation"/, "the page must render the reconciliation it requires");
    assert.match(unobserved, /data-feature="reconciliation"/);
    assert.match(unobserved, /aria-label="Reconciliation state"/);
    // Absent evidence is an absence, not an empty value that reads as "none".
    assert.match(unobserved, /The Runtime has not observed this agent&#x27;s applied state/);
    assert.match(
        unobserved,
        /data-field="desired-generation"><span[^>]*data-not-observed="true"/,
        "an unobserved generation must read as not observed"
    );
    assert.equal(/data-field="last-error"><\/dd>/.test(unobserved), false, "an absent last error must not render as an empty value");

    // Observed evidence reaches the page too: a status that is only ever
    // "not observed" is a panel that renders but does not report.
    const converged = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent: CONFIGURED_AGENT,
            reconciliation: {
                status: {
                    convergence: "converged",
                    desiredGeneration: "gen-7",
                    observedGeneration: "gen-7",
                    lastApplyAt: "2026-10-07T00:00:00Z",
                    lastObservationAt: "2026-10-07T00:00:05Z",
                    lastError: null,
                    explanation: "The applied configuration matches the desired state."
                },
                history: [
                    {
                        action: "apply",
                        resource: "agent/orchestrator",
                        timestamp: "2026-10-07T00:00:00Z",
                        actor: "henrykirk",
                        outcome: "ok",
                        reason: null,
                        changes: {
                            desiredGeneration: "gen-7",
                            observedGeneration: "gen-7",
                            restartRequired: false
                        }
                    }
                ]
            }
        })
    );
    assert.match(converged, /data-field="desired-generation">gen-7</);
    assert.match(converged, /data-field="observed-generation">gen-7</);
    assert.match(converged, /data-field="last-apply"><time dateTime="2026-10-07T00:00:00Z">2026-10-07 00:00:00 UTC<\/time>/);
    assert.match(converged, /data-history-outcome="ok"/, "the bounded operation history must reach the page");
    assert.match(converged, /The applied configuration matches the desired state/);
});

test("Agent detail body leaves the breadcrumb to the shared header", () => {
    const markup = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent: CONFIGURED_AGENT,
            reconciliation: AGENT_RECONCILIATION
        })
    );

    assert.doesNotMatch(markup, /<nav aria-label="Breadcrumb"/);
});

test("Prompt list links to source detail instead of synthesizing a preview", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PromptsView, {
            commands: [
                {
                    name: "dry",
                    path: ".rulesync/commands/dry.md",
                    description: "Dry-run command"
                }
            ],
            validationIssues: [],
            commandSourceValidity: true,
            rolePromptsObserved: true
        })
    );

    assert.match(markup, /href="\/prompts\/dry"/);
    assert.equal(markup.includes("Prompt Preview"), false);
    assert.equal(markup.includes("Lossless round-trip"), false);
});

test("PromptsView distinguishes an unavailable command source from a valid empty source", () => {
    const commands = [
        {
            name: "orchestrator",
            path: ".rulesync/subagents/orchestrator.md",
            kind: "role" as const
        }
    ];
    const invalid = renderToStaticMarkup(
        React.createElement(PromptsView, {
            commands,
            validationIssues: [],
            commandSourceValidity: false,
            rolePromptsObserved: true
        })
    );
    assert.match(invalid, /data-prompt-command-source="false"/);
    assert.match(invalid, /RuleSync `.rulesync\/commands\/` is invalid/);
    assert.match(invalid, /Agent Role Prompts/);
    assert.doesNotMatch(invalid, /RuleSync Commands[\s\S]*?>0</);

    const missing = renderToStaticMarkup(
        React.createElement(PromptsView, {
            commands: [],
            validationIssues: [],
            commandSourceValidity: null,
            rolePromptsObserved: true
        })
    );
    assert.match(missing, /data-prompt-command-source="not-observed"/);
    assert.match(missing, /RuleSync `.rulesync\/commands\/` was not observed/);
    assert.match(missing, /Not observed/);
});

/**
Shared "nothing observed yet" reconciliation fixture for detail renders.
*/
const unobservedPromptReconciliation: ControlApiPromptDetailResponse["reconciliation"] = {
    status: {
        convergence: "not-observed",
        desiredGeneration: null,
        observedGeneration: null,
        lastApplyAt: null,
        lastObservationAt: null,
        lastError: null,
        explanation: "No applied generation has been observed."
    },
    history: []
};

test("Prompt detail surfaces the Runtime-derived reconciliation for the resource", () => {
    const prompt = promptDocumentFromControlApi({
        schema: "autodev-control-prompt-detail-v4",
        name: "dry",
        type: "command",
        source: ".rulesync/commands/dry.md",
        content: "# /dry\n\nUse a dry run.",
        preview: "## Rendered Prompt\n\n**Use a dry run.**",
        revision: "c".repeat(64),
        diff: {
            summary: "Canonical RuleSync command.",
            identifier: "c".repeat(64)
        },
        reconciliation: {
            status: {
                convergence: "pending",
                desiredGeneration: "gen-2",
                observedGeneration: null,
                lastApplyAt: "2026-02-03T04:05:06Z",
                lastObservationAt: null,
                lastError: null,
                explanation: "Applied generation gen-2 is not observed yet."
            },
            history: [
                {
                    action: "patch_prompt_command",
                    resource: "/control/operations/get-prompt-detail?name=dry",
                    timestamp: "2026-02-03T04:05:06Z",
                    actor: "autodev-local",
                    outcome: "ok",
                    reason: null,
                    changes: {
                        desiredGeneration: "gen-2",
                        observedGeneration: null,
                        restartRequired: false
                    }
                }
            ]
        }
    });
    const markup = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            prompt,
            reconciliation: {
                status: {
                    convergence: "pending",
                    desiredGeneration: "gen-2",
                    observedGeneration: null,
                    lastApplyAt: "2026-02-03T04:05:06Z",
                    lastObservationAt: null,
                    lastError: null,
                    explanation: "Applied generation gen-2 is not observed yet."
                },
                history: [
                    {
                        action: "patch_prompt_command",
                        resource: "/control/operations/get-prompt-detail?name=dry",
                        timestamp: "2026-02-03T04:05:06Z",
                        actor: "autodev-local",
                        outcome: "ok",
                        reason: null,
                        changes: {
                            desiredGeneration: "gen-2",
                            observedGeneration: null,
                            restartRequired: false
                        }
                    }
                ]
            },
            history: unavailablePromptHistory
        })
    );
    assert.match(markup, /data-section="prompt-reconciliation"/);
    assert.match(markup, /data-feature="reconciliation"/);
    // The verdict, the generations behind it, and the operation that produced
    // them all come from Runtime evidence, not from the page's own state.
    assert.match(markup, /data-status="pending"/);
    assert.match(markup, /Applied generation gen-2 is not observed yet\./);
    assert.match(markup, /data-field="desired-generation"[^>]*>gen-2</);
    // An unobserved generation must never render as an empty value.
    assert.match(markup, /data-field="observed-generation"[^>]*><span[^>]*data-not-observed="true"/);

    // The labelled facts must give the value the room, not split the row evenly.
    // At `1fr 1fr` the label "Desired generation" occupied half a wide panel to
    // render in about a third of it, and the 64-character generation hash --
    // the one value on this panel worth comparing -- wrapped onto two lines.
    assert.match(markup, /sm:grid-cols-\[max-content_1fr\]/);
    assert.doesNotMatch(
        markup,
        /class="grid grid-cols-1 gap-1 text-xs text-fg-muted sm:grid-cols-2"/,
        "a label/value list must not split its row evenly"
    );
    assert.match(markup, /patch_prompt_command/);
    assert.match(markup, /data-history-outcome="ok"/);
});

test("Prompt detail reports an empty operation history instead of implying one", () => {
    const prompt = promptDocumentFromControlApi({
        schema: "autodev-control-prompt-detail-v4",
        name: "dry",
        type: "command",
        source: ".rulesync/commands/dry.md",
        content: "# /dry",
        preview: "",
        revision: "d".repeat(64),
        diff: {
            summary: "Canonical RuleSync command.",
            identifier: "d".repeat(64)
        },
        reconciliation: unobservedPromptReconciliation
    });
    const markup = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            prompt,
            reconciliation: unobservedPromptReconciliation,
            history: unavailablePromptHistory
        })
    );
    assert.match(markup, /data-status="not-observed"/);
    assert.match(markup, /No recorded operations for this resource\./);
});

test("Prompt version history pages as a window onto the committed history", () => {
    // The history is one ordered list, so an operator who needs an older
    // revision walks back a page at a time instead of being told to go and read
    // Git. The page it names is in the URL, so the walk is addressable and a
    // reload shows the operator the list they chose a revision from.
    const prompt = promptDocumentFromControlApi({
        schema: "autodev-control-prompt-detail-v4",
        name: "dry",
        type: "command",
        source: ".rulesync/commands/dry.md",
        content: "# /dry\n\nUse a dry run.",
        preview: "## Rendered Prompt\n\n**Use a dry run.**",
        revision: "a".repeat(64),
        diff: {
            summary: "Canonical RuleSync command.",
            identifier: "a".repeat(64)
        },
        reconciliation: unobservedPromptReconciliation
    });
    const versionHash = "c".repeat(40);
    const oldestHash = "d".repeat(40);

    const newestPage = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt,
            history: {
                status: "available",
                versions: [{ versionHash, updatedAt: "2026-01-02T03:04:05Z" }],
                hasMore: true,
                offset: 0,
                limit: 20
            }
        })
    );
    assert.match(newestPage, /data-pagination="prompt-history"/);
    assert.match(newestPage, /Versions 1–1, newest first/);
    assert.match(newestPage, /<a\b(?=[^>]*href="\/prompts\/dry\?historyOffset=20#prompt-history-heading")[^>]*>Older versions<\/a>/u);
    // The newest page has nothing before it.
    assert.match(newestPage, /<span aria-disabled="true"[^>]*>Newer versions<\/span>/u);

    const olderPage = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt,
            history: {
                status: "available",
                versions: [{ versionHash: oldestHash, updatedAt: "2026-01-02T03:04:05Z" }],
                hasMore: false,
                offset: 20,
                limit: 20
            }
        })
    );
    assert.match(olderPage, /Versions 21–21, newest first/);
    assert.match(olderPage, /<a\b(?=[^>]*href="\/prompts\/dry#prompt-history-heading")[^>]*>Newer versions<\/a>/u);
    // The last page has nothing after it.
    assert.match(olderPage, /<span aria-disabled="true"[^>]*>Older versions<\/span>/u);
    // A revision is opened together with the page it was found on.
    assert.match(olderPage, /historyOffset=20/);

    const lastPage = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt,
            history: {
                status: "available",
                versions: [{ versionHash: oldestHash, updatedAt: "2026-01-02T03:04:05Z" }],
                hasMore: false,
                offset: 20,
                limit: 20
            }
        })
    );
    // One page before the last one is the newest page, which the URL names
    // without an offset rather than with an offset of zero.
    assert.match(lastPage, /href="\/prompts\/dry\?revision=/);

    const onlyPage = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt,
            history: {
                status: "available",
                versions: [{ versionHash, updatedAt: "2026-01-02T03:04:05Z" }],
                hasMore: false,
                offset: 0,
                limit: 20
            }
        })
    );
    // One page of history needs no pager at all.
    assert.doesNotMatch(onlyPage, /data-pagination=/);
});

test("Prompt detail renders canonical text and reports an actually empty source", () => {
    const source = "# /dry\n\nUse a dry run.";
    const prompt = promptDocumentFromControlApi({
        schema: "autodev-control-prompt-detail-v4",
        name: "dry",
        type: "command",
        source: ".rulesync/commands/dry.md",
        content: source,
        preview: "## Rendered Prompt\n\n**Use a dry run.**",
        revision: "a".repeat(64),
        diff: {
            summary: "Canonical RuleSync command.",
            identifier: "a".repeat(64)
        },
        reconciliation: {
            status: {
                convergence: "not-observed",
                desiredGeneration: null,
                observedGeneration: null,
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: "Not observed."
            },
            history: []
        }
    });
    const markup = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt,
            history: unavailablePromptHistory
        })
    );
    assert.match(markup, /Use a dry run\./);
    // The prompt body is content inside this page, so its own Markdown headings
    // are demoted past the Console's body sections. A `##` in the prompt must not
    // surface as a page-level heading above them.
    assert.match(markup, /<h5 class="mb-2 mt-4 text-lg font-semibold text-fg">Rendered Prompt<\/h5>/);
    assert.doesNotMatch(markup, /<h[123][^>]*>Rendered Prompt<\/h[123]>/);
    assert.match(markup, /<strong>Use a dry run\.<\/strong>/);
    assert.match(markup, /\.rulesync\/commands\/dry\.md/);
    assert.match(markup, /data-prompt-source="read-only"/);
    assert.match(markup, /data-source-view="rendered"/);
    assert.doesNotMatch(markup, /<textarea|action="\/api\/prompts\/dry"|Save &amp; Apply/);
    assert.match(markup, /data-prompt-history="unavailable"/);
    assert.match(markup, /Git history unavailable in this test\./);

    const hostilePreview = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt: {
                ...prompt,
                preview: "<script>alert(1)</script>\n\n[unsafe](javascript:alert(1))"
            },
            history: unavailablePromptHistory
        })
    );
    assert.doesNotMatch(hostilePreview, /<script>/iu);
    assert.doesNotMatch(hostilePreview, /href="javascript:/iu);

    const versionHash = "b".repeat(40);
    const comparisonMarkup = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt,
            history: {
                status: "available",
                versions: [{ versionHash, updatedAt: "2026-01-02T03:04:05Z" }],
                hasMore: false,
                offset: 0,
                limit: 20
            },
            selectedVersion: {
                schema: "autodev-control-prompt-version-v1",
                name: "dry",
                versionHash,
                updatedAt: "2026-01-02T03:04:05Z",
                content: source,
                diff: "-Use a dry run.\n+Use the current source.\n"
            }
        })
    );
    assert.match(comparisonMarkup, new RegExp(`revision=${versionHash}`));
    assert.match(comparisonMarkup, /data-prompt-version-comparison=/);
    assert.match(comparisonMarkup, /data-prompt-diff="observed"/);
    assert.match(comparisonMarkup, /Use the current source\./);
    assert.match(comparisonMarkup, /View committed source/);

    const roleMarkup = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt: {
                name: "orchestrator",
                kind: "role",
                path: ".rulesync/subagents/orchestrator.md",
                content: "# Role prompt",
                preview: "# Role prompt",
                revision: "d".repeat(64)
            },
            history: unavailablePromptHistory
        })
    );
    assert.match(roleMarkup, /data-prompt-source="read-only"/);
    assert.equal(roleMarkup.includes("/api/prompts/orchestrator"), false);

    const emptyMarkup = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt: { ...prompt, content: "", preview: "" },
            history: unavailablePromptHistory
        })
    );
    assert.match(emptyMarkup, /The canonical Markdown body is empty\./);
    assert.equal(emptyMarkup.includes("# /dry"), false);
});

test("PromptsView and PromptDetailView render prompt types, linkage, and Git authority metadata", () => {
    const listMarkup = renderToStaticMarkup(
        React.createElement(PromptsView, {
            commands: [
                {
                    name: "dry",
                    path: ".rulesync/commands/dry.md",
                    kind: "command",
                    description: "Dry-run command"
                },
                {
                    name: "orchestrator",
                    path: ".rulesync/subagents/orchestrator.md",
                    kind: "role",
                    description: "Agent role prompt for orchestrator"
                }
            ],
            validationIssues: [],
            commandSourceValidity: true,
            rolePromptsObserved: true
        })
    );
    assert.match(listMarkup, /RuleSync Commands/);
    assert.match(listMarkup, /Agent Role Prompts/);
    assert.match(listMarkup, /Role prompt/);
    assert.match(listMarkup, /href="\/agents\/orchestrator"/);
    assert.match(listMarkup, /href="\/evaluations\?prompt=orchestrator"/);

    const detailMarkup = renderToStaticMarkup(
        React.createElement(PromptDetailView, {
            reconciliation: unobservedPromptReconciliation,
            prompt: {
                name: "orchestrator",
                kind: "role",
                path: ".rulesync/subagents/orchestrator.md",
                content: "# Orchestrator System Prompt\nYou are an orchestrator.",
                preview: "# Orchestrator System Prompt\nYou are an orchestrator.",
                revision: "c".repeat(64)
            },
            history: unavailablePromptHistory
        })
    );
    assert.match(detailMarkup, /data-section="prompt-linkage"/);
    assert.match(detailMarkup, /Agent role prompt/);
    // The exact path and revision each appear once, with a copy control.
    assert.equal(detailMarkup.split(".rulesync/subagents/orchestrator.md").length - 1, 1);
    assert.equal(detailMarkup.split("c".repeat(64)).length - 1, 1);
    assert.match(detailMarkup, /aria-label="Copy exact path"/);
    assert.match(detailMarkup, /aria-label="Copy exact revision"/);
    assert.match(detailMarkup, /href="\/agents\/orchestrator"/);
    assert.match(detailMarkup, /href="\/evaluations\?prompt=orchestrator"/);
    assert.match(detailMarkup, /href="\/usage\?agent=orchestrator"/);
    assert.match(detailMarkup, /2 lines/);

    assert.doesNotMatch(detailMarkup, /<nav aria-label="Breadcrumb"/);
    assert.equal(detailMarkup.includes("← Prompts"), false);
});

test("DataTable renders table with columns and data", () => {
    interface TestRow {
        readonly id: string;
        readonly name: string;
    }
    const data: readonly TestRow[] = [
        { id: "1", name: "Alpha" },
        { id: "2", name: "Beta" }
    ];
    const markup = renderToStaticMarkup(
        React.createElement<DataTableProperties<TestRow>>(DataTable, {
            data,
            columns: [
                { id: "id", header: "ID", cell: ({ row: { original: r } }) => r.id },
                {
                    id: "name",
                    header: "Name",
                    cell: ({ row: { original: r } }) => r.name,
                    meta: {
                        align: "tokens"
                    }
                }
            ],
            keyExtractor: (r: TestRow) => r.id,
            emptyMessage: "No rows."
        })
    );
    assert.ok(markup.includes("Alpha"));
    assert.ok(markup.includes("Beta"));
    assert.ok(markup.includes("<table"));
    assert.match(markup, /<td[^>]*class="[^"]*whitespace-normal break-words[^"]*"[^>]*>1<\/td>/);
    // A `tokens` column wraps between items, and claims a larger share of the
    // width than a plain label so the browser cannot collapse it to one chip per
    // line. It breaks a token only when the token cannot fit on a line at all:
    // these columns hold identifiers and paths, which have no spaces, and
    // `break-normal` did not truncate them either -- it let them paint out of the
    // cell and across the next column.
    assert.match(markup, /class="[^"]*whitespace-normal break-words[^"]*"/);
    // Column widths are relative shares resolved to percentages, so a table
    // fills its container and a too-wide column set shrinks proportionally
    // instead of forcing a horizontal scroll.
    assert.ok(Array.from(markup.matchAll(/style="width:([0-9.]+)%"/g)).length > 0, "every column must resolve to a percentage of the table width");
    // Fixed layout is what makes those percentages authoritative: without it a
    // long cell would grow its column past the declared share.
    assert.match(markup, /<table class="[^"]*table-fixed[^"]*"/);
});

test("DataTable distributes column width by weight, not by absolute length", () => {
    interface TestRow {
        readonly id: string;
    }
    const markup = renderToStaticMarkup(
        React.createElement<DataTableProperties<TestRow>>(DataTable, {
            data: [{ id: "1" }],
            columns: [
                {
                    id: "wide",
                    header: "Wide",
                    cell: ({ row: { original: r } }) => r.id,
                    meta: {
                        weight: 300
                    }
                },
                {
                    id: "narrow",
                    header: "Narrow",
                    cell: ({ row: { original: r } }) => r.id,
                    meta: {
                        weight: 100
                    }
                }
            ],
            keyExtractor: (r: TestRow) => r.id,
            emptyMessage: "No rows."
        })
    );
    // Header and body cells must agree, so a column cannot change width when the
    // table switches between a header-only and a populated render.
    const headerWidths = Array.from(markup.matchAll(/<th [^>]*style="width:([0-9.]+)%"/g), (match) => Number(match[1]));
    const cellWidths = Array.from(markup.matchAll(/<td [^>]*style="width:([0-9.]+)%"/g), (match) => Number(match[1]));
    assert.equal(headerWidths.length, 2);
    assert.deepEqual(cellWidths, headerWidths);
    assert.equal(headerWidths[0], 75);
    assert.equal(headerWidths[1], 25);
    // The sums must total 100% so the table never overflows its container.
    assert.equal(
        headerWidths.reduce((sum, value) => sum + value, 0),
        100
    );
});

test("DataTable wraps column headers instead of truncating them", () => {
    interface TestRow {
        readonly id: string;
    }
    const markup = renderToStaticMarkup(
        React.createElement<DataTableProperties<TestRow>>(DataTable, {
            data: [{ id: "1" }],
            columns: [
                {
                    id: "convergence",
                    header: "Convergence",
                    cell: ({ row: { original: r } }) => r.id
                }
            ],
            keyExtractor: (r: TestRow) => r.id,
            emptyMessage: "No rows."
        })
    );
    // Relative widths shrink proportionally on a narrower viewport, so a header
    // that runs out of room wraps. Truncating it would render "CONVERGEN…" and
    // hide which column it labels -- the one header outcome the spec rules out.
    //
    // `break-words` is `overflow-wrap: break-word`, which is the spec's pair of
    // rules in one class: wrap at word boundaries, and break a single word that
    // cannot fit its column anyway rather than hide it. This replaced
    // `break-normal`, which was chosen on the grounds that a split label
    // ("CONVERGENC E") reads as a rendering fault -- but the target state names
    // the split as the preferred outcome to the alternative, so the two disagreed
    // and the spec wins. No header on any route currently needs to break (measured
    // at 1440/1024/768/390), so this decides a future column rather than today's.
    // The label is read by its own attribute rather than by its position in the
    // cell: the header groups the label with the help affordance beside it, so
    // the label is not the cell's only child any more.
    assert.match(markup, /<th [^>]*class="[^"]*break-words[^"]*"[^>]*>[\s\S]*?<span[^>]*data-column-label="[^"]*"[^>]*>Convergence<\/span>/);
    assert.doesNotMatch(markup, /<th [^>]*class="[^"]*truncate[^"]*"/);
    // `break-all` would also satisfy "breaks rather than hides", but it splits a
    // multi-word header mid-word too, which the same rule forbids.
    assert.doesNotMatch(markup, /<th [^>]*class="[^"]*break-all[^"]*"/);
});

/**
Renders the Evaluations view with the props every caller would otherwise have
to restate.

The view now takes its filter state and the values each filter axis can
narrow on as props rather than inventing them. Supplying an empty selection
here is not a shortcut: it is the state the resource is in when no filter is
set, and a test that means to exercise a filter has to say so explicitly.
*/
function renderEvaluations(
    properties: Partial<React.ComponentProps<typeof EvaluationsView>> & Pick<React.ComponentProps<typeof EvaluationsView>, "evaluations">
): string {
    return renderToStaticMarkup(
        React.createElement(EvaluationsView, {
            filters: {
                outcome: "all",
                role: "",
                model: "",
                prompt: "",
                from: "",
                until: ""
            },
            filterOptions: { roles: [], models: [], prompts: [] },
            ...properties
        })
    );
}

/**
A filter state for a test, overriding only what it names.

Module level because several tests here need one and three others declare
their own local `filters` with the same shape. Those are left alone: one of
them takes `(from, until)` rather than an overrides object, so folding them
in would be a change to tests this work does not own.
*/
function evaluationsFilters(over: Partial<EvaluationsFilters> = {}): EvaluationsFilters {
    return {
        outcome: "all",
        role: "",
        model: "",
        prompt: "",
        from: "",
        until: "",
        ...over
    };
}

test("one instant is rendered one way, including in the drawer", () => {
    // The Console has a single definition of how it renders an instant --
    // `components/ui/InstantDisplay.ts` -- and the history and trace tables both go
    // through it. The drawer's subtitle did not, and it is the third rendering
    // of the same value on the same screen: opening a run showed
    // `2026-10-05 12:20:05 UTC` in the row and `2026-10-05T12:20:05.000Z` in the
    // subtitle above the detail it came from. Two formats, one moment, a
    // question mark about which one is the fact.
    // The raw token also broke mid-date at 390px -- `2026-10-` / `05T12:20:05.000Z`
    // -- and carried no `dateTime`, so the one place showing the run's time was
    // the one place a machine could not read it.
    const row = {
        id: "eval-instant-1",
        agentRole: "orchestrator",
        promptName: "dry",
        model: "gpt-5.6-terra",
        metrics: [{ name: "quality", value: 1, pass: true }],
        passed: true,
        timestamp: "2026-10-05T12:20:05.000Z"
    };
    const markup = renderEvaluations({ evaluations: [row], selection: row.id });

    // The same readable instant the table prints.
    assert.match(markup, /<time dateTime="2026-10-05T12:20:05\.000Z"[^>]*>2026-10-05 12:20:05 UTC</);

    // And the subtitle is one of those, not a raw wire value beside it.
    const drawer = markup.slice(markup.indexOf('data-feature="evaluation-detail"'));
    assert.ok(drawer.length > 0, "the run's detail is rendered");
    assert.match(
        drawer,
        /<time dateTime="2026-10-05T12:20:05\.000Z"[^>]*>2026-10-05 12:20:05 UTC<\/time>/,
        "the subtitle renders the instant the way the table does"
    );
    assert.equal(drawer.includes(">2026-10-05T12:20:05.000Z<"), false, "and the raw wire value is not printed beside it");

    // The source's own offset survives, and a value that is not an ISO instant is
    // shown whole rather than cut into parts.
    const offsetRow = { ...row, timestamp: "2026-10-05T11:48:00+02:00" };
    const offsetMarkup = renderEvaluations({
        evaluations: [offsetRow],
        selection: offsetRow.id
    });
    assert.match(offsetMarkup, /11:48:00\+02:00/);
    assert.equal(offsetMarkup.includes("11:48:00Z"), false);

    const spaceRow = { ...row, timestamp: "2026-10-05 09:47:58" };
    const spaceMarkup = renderEvaluations({
        evaluations: [spaceRow],
        selection: spaceRow.id
    });
    assert.match(
        spaceMarkup,
        /text-fg-muted font-mono"[^>]*><time dateTime="2026-10-05 09:47:58"[^>]*>2026-10-05 09:47:58</,
        "a space-separated value is shown whole, not sliced"
    );

    // A value that is not a date at all is the other half of "shown whole". The
    // evaluator checks only that `timestamp` is a string, so a writer that failed
    // reaches the view intact -- and stamping it into `time[datetime]` claimed it
    // was a date. It is still shown, because the operator needs to see what the
    // store holds, and it is still not a time, because it is not one.
    const brokenRow = {
        ...row,
        timestamp: "not a timestamp the source ever wrote"
    };
    const brokenMarkup = renderEvaluations({
        evaluations: [brokenRow],
        selection: brokenRow.id
    });
    const brokenDrawer = brokenMarkup.slice(brokenMarkup.indexOf('data-feature="evaluation-detail"'));
    assert.ok(brokenDrawer.length > 0, "the run is still opened");
    assert.match(brokenDrawer, /<time>not a timestamp the source ever wrote<\/time>/, "an unreadable run time is shown as the text it is");
    assert.doesNotMatch(brokenDrawer, /<time[^>]*dateTime=/u, "and it is not stamped as an instant a machine can read back");

    // Both halves of the same cell, because the row and the subtitle have to agree
    // about which of the two a value is -- that is the claim this test opened on.
    assert.equal(
        brokenMarkup.includes("<time>not a timestamp the source ever wrote</time>"),
        true,
        "the history row also renders the unreadable value whole"
    );
});

test("an opened run leads the page, so opening it shows something at any width", () => {
    // The drawer used to render between the stat cards and the run history, which
    // put the filter bar, the tab nav and five stat cards above it. At 390px those
    // cards stack one per row, and the detail began 1,161px down a 900px viewport:
    // opening a run produced a page indistinguishable from the one before it, with
    // not one pixel of the opened run on screen. Measured in Chromium at 1280, 768
    // and 390, cold load and after clicking a row -- the navigation returns the
    // viewport to the top either way.
    //
    // The drawer's whole reason for being a disclosure reached by a plain link is
    // that the selected run stays addressable and shareable. That promise is only
    // kept if opening the URL shows the run, so the selection has to lead.
    //
    // This asserts document order, which is what the promise rests on, rather than
    // a pixel offset: the offset follows from the order plus the page's own
    // vertical rhythm, and pinning the number would break on any spacing change
    // while the defect -- a detail below the fold -- would stay covered.
    const row = {
        id: "eval-order-1",
        agentRole: "orchestrator",
        promptName: "dry",
        model: "gpt-5.6-terra",
        metrics: [{ name: "quality", value: 1, pass: true }],
        passed: true,
        timestamp: "2026-10-05T12:00:00.000Z"
    };
    const opened = renderEvaluations({
        evaluations: [row],
        selection: row.id,
        totalCount: 1
    });
    const drawer = opened.indexOf('data-feature="evaluation-detail"');
    const filterBar = opened.indexOf('aria-label="Evaluation filters"');
    const statCards = opened.indexOf('data-stat-grid="5"');

    assert.ok(drawer !== -1, "the run's detail is rendered");
    assert.ok(drawer < filterBar, "the opened run comes before the filters, not after five stat cards");
    assert.ok(drawer < statCards, "and before the stat cards");

    // Unopened, nothing is prepended: the page still starts with its filters.
    const unopened = renderEvaluations({ evaluations: [row] });
    assert.equal(unopened.includes('data-feature="evaluation-detail"'), false);
    assert.ok(unopened.indexOf('aria-label="Evaluation filters"') < unopened.indexOf('data-stat-grid="5"'));

    // A run the URL named but the view cannot show leads the page for the same
    // reason: the operator who arrived at that URL needs the explanation first,
    // not after a screenful of cards.
    const missing = renderEvaluations({
        evaluations: [row],
        selection: "no-such-run"
    });
    assert.ok(
        missing.indexOf('data-detail-state="not-found"') < missing.indexOf('aria-label="Evaluation filters"'),
        "a run the page cannot show is explained above the fold too"
    );
});

test("no column is narrower than its own header", () => {
    // A column header is a label. The target state is explicit that "a column's
    // weight must be large enough for its own header: a header that renders as an
    // ellipsis is a layout defect, not acceptable truncation", and that a
    // single-word header which cannot fit "breaks rather than hiding which column
    // it labels".
    //
    // Two columns were measured breaking that rule and neither was caught here:
    // `/mcps` Transport and Overrides rendered as `TRANSPORTOVERRIDES` with no
    // gap, because the Transport weight had been cut to 95 while its header needs
    // 114. Their comments claimed the column fitted its header, which is how a
    // hand-tuned width becomes fiction.
    //
    // The minimums are measured, not computed, and that is the whole design of
    // this guard. The obvious alternative — estimate the header from its character
    // count — is wrong in both directions at once: uppercase 12px with
    // `tracking-wider` is 8.6px per character for `METRICS` and 9.1px for
    // `TRANSPORT`, and the figure that produced the original defect (8.1) was low
    // enough to certify a column that did not fit. Font metrics are not available
    // here, so the browser measures once and the numbers are asserted from then
    // on. Changing a weight without re-measuring fails this.
    //
    // Coverage is asserted rather than assumed: a header rendered by these views
    // but absent from the table below is a failure, not a skip. That is what keeps
    // the guard from going quietly vacuous as columns are added.
    // Measured in Chromium at each table's own floor, 2026-10. Keyed by the
    // header as authored: `uppercase` is a stylesheet concern and the markup
    // carries the source casing.
    const MEASURED_MINIMUM_PX: Record<string, number> = {
        Edit: 63,
        "Run Time": 97,
        Type: 67,
        Tool: 69,
        MCPs: 71,
        "Skill Name": 71,
        // Measured in Chromium against the Console's own compiled Tailwind output
        // and the header typography the table renders it with: the `Requests`
        // label measures 70.76px there, recorded rounded up. Measured the same
        // way as the two entries below that are pure header-text widths.
        Requests: 72,
        State: 74,
        "Role Scope": 77,
        // Measured in Chromium against the Console's own compiled Tailwind output
        // and the header typography the table renders it with: the `Scope` label
        // measures 77px there (45px of text and the header's own 16px of padding
        // each side), recorded as measured.
        Scope: 77,
        Trace: 77,
        "Role / Agent": 78,
        Model: 79,
        Skills: 79,
        "Server Name": 84,
        Status: 84,
        "Active Agents": 88,
        Health: 85,
        Target: 85,
        Source: 87,
        Models: 88,
        "Base Branch": 89,
        "Default State": 91,
        "Trigger Events": 91,
        "Eligible Roles": 92,
        "GitHub Actions State": 92,
        Metrics: 92,
        Related: 92,
        "Primary Model": 93,
        "Exposed Roles": 95,
        "Tier priority": 96,
        Outcome: 100,
        Provider: 100,
        "Command / Prompt": 104,
        "Cron Schedule": 104,
        RuleSync: 104,
        Overrides: 108,
        Providers: 109,
        Workflow: 111,
        // The help control beside the label is part of the width: 135.06px together.
        "Installed In": 136,
        // Measured in Chromium against the Console's own header typography: the
        // label is one word, so the width a column has to hold is that word's own
        // width plus the header cell's padding.
        Configuration: 144,
        Transport: 114,
        Credential: 117,
        Workspace: 117,
        "Configured roles": 120,
        Connection: 122,
        Enablement: 122,
        "Role enablement": 122,
        Description: 123,
        Availability: 124,
        Convergence: 133,
        "Playtesting Approval": 199,
        // Measured in Chromium against the Providers table rendered with the longest
        // names the product shows ("gemini-3.8-flash-high"), as the width of each
        // header's own text. These are header widths, which is what this guard asks:
        // the Roles and Agent Limits columns are far wider than their headers
        // because their content is four dense rows of controls, and a column that is
        // merely wider than its header is the requirement -- content that cannot
        // fit is a different failure, caught by the browser sweep rather than here.
        Roles: 44,
        "Agent Limits": 95
    };

    // Rendered header text -> column pixels at the table's own floor.
    //
    // Each table declares its own floor -- the sum of its column weights -- and
    // a column's share of that floor is its own weight. Reading every table
    // against the *first* table's floor made one table's rebalancing change
    // another table's verdict: adding a column to the Workspaces table shrank
    // its percentage shares, and the shared floor then reported a column as
    // narrower than its header when that table's own floor gave it the full
    // weight it declared. The criterion is unchanged -- a column must be at
    // least as wide as its own header at its own table's floor -- and this now
    // measures the thing the criterion names.
    function columnWidthsAtFloor(markup: string): readonly [string, number][] {
        const out: [string, number][] = [];
        for (const table of markup.split(/<table\b/gu).slice(1)) {
            const minWidth = /style="[^"]*min-width:\s*(\d+)px/u.exec(table);
            if (!minWidth) continue;
            const floor = Number(minWidth[1]);
            for (const th of table.matchAll(/<th [^>]*style="[^"]*width:\s*([\d.]+)%[^"]*"[^>]*>([\s\S]*?)<\/th>/g)) {
                // Read the label element rather than the whole header: a column may
                // carry a help affordance beside its label, and that affordance is not
                // part of the label a width has to fit.
                const inner = th[2] ?? "";
                const labelled = /<span[^>]*data-column-label="[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(inner);
                const header = (labelled?.[1] ?? inner).replaceAll(/<[^>]*>/g, "").trim();
                out.push([header, (Number(th[1]) / 100) * floor]);
            }
        }
        return out;
    }

    // One row per view, on purpose: every one of these renders an empty state
    // rather than a table when it has no rows, so an empty fixture would leave
    // this guard matching nothing and passing for the wrong reason. This is every
    // list surface that declares columns — `/hooks` is absent because it renders
    // no table at all, and `/permissions` because it fails closed.
    const markup = [
        renderToStaticMarkup(
            React.createElement(AgentsView, {
                agents: [CONFIGURED_AGENT],
                executionContractObserved: true
            })
        ),
        renderToStaticMarkup(
            React.createElement(SkillsView, {
                executionContractObserved: true,
                skills: [
                    {
                        name: "orchestration",
                        description: "Coordination",
                        path: ".rulesync/skills/orchestration",
                        scope: "user",
                        scopeLocation: "/home/operator/.agents/skills/orchestration",
                        workspace: null
                    }
                ],
                eligibility: [{ skill: "orchestration", roles: ["orchestrator"], roleAssignment: "explicit" }],
                unresolvedAssignments: [],
                sourceValidity: true,
                validationIssues: [],
                assignmentRoles: ["orchestrator", "worker"],
                executionContractRevision: "c".repeat(64),
                telemetry: { observed: false, bySkill: new Map() }
            })
        ),
        renderToStaticMarkup(
            React.createElement(PromptsView, {
                commands: [
                    {
                        name: "dry",
                        path: ".rulesync/commands/dry.md",
                        description: "Dry-run command"
                    }
                ],
                validationIssues: [],
                commandSourceValidity: true,
                rolePromptsObserved: true
            })
        ),
        renderToStaticMarkup(
            React.createElement(ProvidersView, {
                modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
                providers: PROVIDERS_FIXTURE,
                models: { status: "available", data: MODELS_FIXTURE }
            })
        ),
        renderToStaticMarkup(
            React.createElement(ToolsView, {
                tools: [
                    {
                        name: "find_symbols",
                        source: "rulesync",
                        exposedRoles: ["orchestrator"],
                        description: "Find code"
                    }
                ] as never,
                coverage: { schema: "x", source: "y" } as never,
                validity: "valid",
                executionContractObserved: true,
                usageLink: "/usage",
                filters: { source: "", role: "" }
            })
        ),
        renderToStaticMarkup(
            React.createElement(GithubView, {
                workflows: [
                    {
                        id: "_scheduler.yml",
                        name: "scheduler",
                        path: ".github/workflows/_scheduler.yml",
                        events: ["schedule"],
                        schedules: ["*/15 * * * *"]
                    }
                ]
            })
        ),
        renderToStaticMarkup(
            React.createElement(WorkspacesView, {
                workspaces: [
                    {
                        id: "SimulatorLife/AutoDev",
                        baseBranch: "main",
                        enabled: true,
                        agentRoles: null,
                        configuration: { status: "configured" },
                        runtime: { status: "not-observed" }
                    }
                ],
                approvals: new Map(),
                revision: "a".repeat(64),
                catalogStatus: "valid",
                observedProjectCatalog: { readOnly: true, status: "available", projects: [] }
            })
        ),
        renderToStaticMarkup(
            React.createElement(McpsView, {
                servers: [
                    {
                        name: "context7",
                        enabled: true,
                        transport: "http",
                        targetOverrides: [{ target: "codexcli", enabled: false }],
                        declared: true,
                        roles: ["docs-researcher"]
                    }
                ],
                runtime: NO_MCP_OBSERVATIONS,
                sourceValidity: true,
                validationIssues: []
            })
        ),
        renderEvaluations({
            evaluations: [
                {
                    id: "eval-1",
                    agentRole: "orchestrator",
                    model: "autodev/orchestrator",
                    passed: null,
                    timestamp: "2026-10-01T00:00:00.000Z",
                    metrics: [{ name: "latency", value: 12, pass: null }]
                }
            ]
        })
    ].join("");

    const offenders: string[] = [];
    const seen: string[] = [];
    for (const [header, px] of columnWidthsAtFloor(markup)) {
        seen.push(header);
        const minimum = MEASURED_MINIMUM_PX[header];
        if (minimum === undefined) {
            offenders.push(`${header}: no measured minimum recorded — measure it in the browser and add it here`);
            continue;
        }
        if (px + 0.5 < minimum) {
            offenders.push(`${header}: ${px.toFixed(1)}px at the floor, measured minimum ${minimum}px`);
        }
    }

    assert.ok(seen.length >= 47, `the guard must cover every column it is about, got ${seen.length}: ${seen.join(" | ")}`);
    assert.deepEqual(offenders, [], `These columns are narrower than their own header at the table floor:\n${offenders.join("\n")}`);
});

test("DataTable clamps prose cells on an inner box, not the table cell", () => {
    interface TestRow {
        readonly id: string;
        readonly description: string;
    }
    const markup = renderToStaticMarkup(
        React.createElement<DataTableProperties<TestRow>>(DataTable, {
            data: [{ id: "1", description: "A long description." }],
            columns: [
                { id: "id", header: "ID", cell: ({ row: { original: r } }) => r.id },
                {
                    id: "description",
                    header: "Description",
                    cell: ({ row: { original: r } }) => r.description,
                    meta: {
                        align: "prose",
                        clampLines: 2
                    }
                }
            ],
            keyExtractor: (r: TestRow) => r.id,
            emptyMessage: "No rows."
        })
    );
    // `-webkit-line-clamp` needs a box display, so the clamp belongs on a wrapper
    // inside the cell; clamping the `<td>` itself breaks its table-cell layout.
    assert.match(markup, /<td[^>]*class="[^"]*whitespace-normal break-words[^"]*"[^>]*><div class="line-clamp-2[^"]*">/);
    // And the wrapper leaves the focus ring its room. A clamp is an
    // `overflow: hidden` box, and it would clip the ring of a control inside it
    // -- the ring is painted four pixels outside the control. The padding is the
    // room; the negative margin is what keeps the cell's own layout where it
    // was.
    assert.match(markup, /<div class="line-clamp-2 p-1\.5 -m-1\.5">/u);
});

test("DataTable keeps a truncated cell's full value reachable, whatever it is built from", () => {
    // Wrapping is the default; explicit truncation still preserves the value.
    const value = "workspace/SimulatorLife/AutoDev/scope/that/never/ends";
    const cell = (align?: "truncate" | "tokens" | "prose", text: string = value) =>
        React.createElement<DataTableProperties<{ v: string }>>(DataTable, {
            data: [{ v: text }],
            columns: [
                {
                    id: "c",
                    header: "Scope",
                    cell: ({ row: { original: r } }) => r.v,
                    meta: align === undefined ? {} : { align }
                }
            ],
            keyExtractor: (r: { v: string }) => r.v,
            emptyMessage: "No rows."
        });

    const defaultCell = renderToStaticMarkup(cell());
    assert.match(defaultCell, /<td[^>]*class="[^"]*whitespace-normal break-words[^"]*"/u);
    assert.doesNotMatch(defaultCell, /<td[^>]*class="[^"]*\btruncate\b/u);
    const truncated = renderToStaticMarkup(cell("truncate"));
    assert.match(
        truncated,
        /<td[^>]*class="[^"]*truncate[^"]*"[^>]*title="[^"]*"[^>]*>/,
        `a truncating cell must title itself with the whole value, got: ${truncated}`
    );
    assert.ok(truncated.includes(`title="${value}"`));

    // A `tokens` or `prose` cell wraps rather than truncates, so a title would
    // be claiming something false about a value that is fully visible.
    for (const align of ["tokens", "prose"] as const) {
        const wrapping = renderToStaticMarkup(cell(align));
        assert.doesNotMatch(wrapping, /<td[^>]*title=/, `a wrapping (${align}) cell must not claim to be truncated, got: ${wrapping}`);
    }

    // An empty cell gets no title: `title=""` is a tooltip with nothing in it.
    const empty = renderToStaticMarkup(cell("truncate", ""));
    assert.doesNotMatch(empty, /<td[^>]*title=/);

    // An element cell gets the same treatment, because the recovery is the
    // cell's, not the element's. This assertion used to require the *absence* of
    // a title here, on the reasoning that "a chip titles itself and a link holds
    // the value in its destination". Swept against the live router, that
    // reasoning was wrong for most of the cells it covered: a column of plain
    // spans (GitHub cron schedule), a column of chip `<div>`s (GitHub trigger
    // events) and a column of styled links (/tools EDIT) each had no title
    // anywhere and no href carrying what was hidden, so the ellipsis was the only
    // copy of the value. The title is derived from the node's own children, so it
    // repeats exactly what the cell shows rather than describing it.
    const elementCell = renderToStaticMarkup(
        React.createElement<DataTableProperties<{ v: string }>>(DataTable, {
            data: [{ v: value }],
            columns: [
                {
                    id: "c",
                    header: "Scope",
                    cell: ({ row: { original: r } }) => React.createElement("span", { className: "truncate", title: r.v }, r.v),
                    meta: { align: "truncate" }
                }
            ],
            keyExtractor: (r: { v: string }) => r.v,
            emptyMessage: "No rows."
        })
    );
    assert.match(elementCell, /<td[^>]*title="/, `a truncating cell must title itself whatever its content is built from, got: ${elementCell}`);
    assert.ok(elementCell.includes(`title="${value}"`));

    // The three shapes that were actually cut in the browser, so the rule is
    // proved against the markup that motivated it rather than against one shape.
    for (const build of [
        (r: { v: string }) => React.createElement("span", { className: "text-xs" }, r.v),
        (r: { v: string }) =>
            React.createElement(
                "div",
                { className: "flex flex-wrap gap-1" },
                React.createElement("span", { key: "a" }, r.v),
                React.createElement("span", { key: "b" }, "workflow_dispatch")
            ),
        (r: { v: string }) => React.createElement("a", { href: "/mcps/code-graph", className: "font-mono" }, r.v),
        // A component whose visible text arrives as a `label` prop rather than as
        // children, which is how `StatusBadge` is written. Reading children alone
        // found nothing here, so the cell got no title -- the same hole the rule
        // exists to close, one level deeper. This is the shape the /mcps "Not
        // observed" pills take.
        (r: { v: string }) => React.createElement(StatusBadge, { status: "not-observed", label: r.v })
    ]) {
        const cut = renderToStaticMarkup(
            React.createElement<DataTableProperties<{ v: string }>>(DataTable, {
                data: [{ v: value }],
                columns: [
                    {
                        id: "c",
                        header: "Scope",
                        cell: ({ row: { original: r } }) => build(r),
                        meta: { align: "truncate" }
                    }
                ],
                keyExtractor: (r: { v: string }) => r.v,
                emptyMessage: "No rows."
            })
        );
        // The title carries every part of the cell, not just the first: a chip row
        // has more than one value to lose, and a title naming only the first would
        // still drop the second.
        const title = /<td[^>]*title="([^"]*)"/.exec(cut)?.[1];
        assert.ok(title !== undefined && title.includes(value), `every truncating cell shape must keep its value, got: ${cut}`);
    }
});

test("StatCard renders value and title", () => {
    const markup = renderToStaticMarkup(
        React.createElement(StatCard, {
            title: "Requests",
            value: 1234,
            subtitle: "Last 24h"
        })
    );
    assert.ok(markup.includes("Requests"));
    assert.ok(markup.includes("1234"));
    assert.ok(markup.includes("Last 24h"));
});

test("stat rows stretch cards without stretching labelled-fact rows", () => {
    const statGrid = renderToStaticMarkup(React.createElement(StatGrid, { columns: 3 }));
    const detailGrid = renderToStaticMarkup(React.createElement(DetailGrid, { columns: 3 }));

    assert.match(statGrid, /items-stretch/u);
    assert.match(detailGrid, /items-start/u);
});

test("provider readiness never turns configuration without a success into Ready", () => {
    const provider = (health: unknown) =>
        ({
            disabled: false,
            route: {
                pattern: "^codex$",
                baseUrl: "https://example.test",
                healthUrl: null
            },
            credential: { envKey: null, configured: true },
            health
        }) as unknown as Parameters<typeof resolveProviderStatus>[0];

    assert.equal(resolveProviderStatus(provider(null)).label, "Not observed");
    assert.equal(
        resolveProviderStatus(
            provider({
                cooldown: null,
                failureStreak: 0,
                probeFailureStreak: 0,
                lastCheck: null,
                inFlightRequests: 0,
                activeAgents: 0,
                attempts: 0,
                successes: 0,
                failures: 0,
                lastSuccessAt: null,
                lastFailure: null
            })
        ).label,
        "Not observed"
    );
    assert.equal(
        resolveProviderStatus(
            provider({
                cooldown: null,
                failureStreak: 0,
                probeFailureStreak: 0,
                lastCheck: null,
                inFlightRequests: 0,
                activeAgents: 0,
                attempts: 1,
                successes: 1,
                failures: 0,
                lastSuccessAt: "2026-10-19T12:00:00.000Z",
                lastFailure: null
            })
        ).label,
        "Ready"
    );
});

test("quota exhaustion changes Ready without overriding provider configuration or live-health blockers", () => {
    const healthyProvider = {
        id: "claude",
        disabled: false,
        route: {
            pattern: "^claude$",
            baseUrl: "https://example.test",
            healthUrl: null
        },
        credential: { envKey: null, configured: true },
        health: {
            cooldown: null,
            failureStreak: 0,
            probeFailureStreak: 0,
            lastCheck: null,
            inFlightRequests: 0,
            activeAgents: 0,
            attempts: 1,
            successes: 1,
            failures: 0,
            lastSuccessAt: "2026-11-14T12:00:00.000Z",
            lastFailure: null
        }
    } as unknown as Parameters<typeof resolveProviderStatus>[0];
    const quotaExhaustion = {
        scope: "all_models",
        limitingWindowId: "five_hour"
    };

    const exhausted = resolveProviderStatus(healthyProvider, quotaExhaustion);
    assert.equal(exhausted.label, "Quota report exhausted");
    assert.equal(exhausted.tone, "not-observed");

    assert.equal(resolveProviderStatus({ ...healthyProvider, disabled: true }, quotaExhaustion).label, "Disabled");
    assert.equal(resolveProviderStatus({ ...healthyProvider, route: null }, quotaExhaustion).label, "Missing CODEX_ROUTE");
    const coolingProvider = {
        ...healthyProvider,
        health: {
            ...healthyProvider.health,
            cooldown: {
                kind: "hard",
                failureClass: "quota_exhausted",
                until: "2026-11-14T13:00:00.000Z",
                resetsAt: "2026-11-14T13:00:00.000Z",
                lastResortEligible: false
            }
        }
    } as unknown as Parameters<typeof resolveProviderStatus>[0];
    const cooldown = resolveProviderStatus(coolingProvider, quotaExhaustion);
    assert.equal(cooldown.label, "Quota cooldown");
    assert.equal(cooldown.verdict, "cooling-down");
    assert.match(cooldown.title ?? "", /holding this route until 2026-11-14T13:00:00.000Z/u);
});

test("a signed-out web-chat provider asks for a sign-in instead of reading Ready", () => {
    // The opencli sites serve through the operator's own signed-in browser. A
    // site signed out there -- or a Google account without the Gemini app --
    // kept reading Ready on its earlier successes while every listing and turn
    // failed, so nothing told the operator the one thing that fixes it.
    const provider = (health: unknown) =>
        ({
            disabled: false,
            route: {
                pattern: "^opencli-gemini-[a-z0-9][a-z0-9.-]*$",
                baseUrl: "http://127.0.0.1:4004/v1",
                healthUrl: "http://127.0.0.1:4004/health/liveliness"
            },
            credential: { envKey: null, configured: true },
            health
        }) as unknown as Parameters<typeof resolveProviderStatus>[0];
    const base = {
        cooldown: null,
        failureStreak: 0,
        probeFailureStreak: 0,
        lastCheck: null,
        inFlightRequests: 0,
        activeAgents: 0,
        attempts: 3,
        successes: 3,
        failures: 0,
        lastSuccessAt: "2026-11-12T12:00:00.000Z",
        lastFailure: null
    };

    const listed = resolveProviderStatus(
        provider({
            ...base,
            lastFailure: {
                at: "2026-11-12T13:00:00.000Z",
                failureClass: "sign_in_required",
                status: 401
            }
        })
    );
    assert.equal(listed.label, "Sign-in required");
    assert.equal(listed.tone, "invalid");
    assert.match(listed.title ?? "", /^Action needed/u);

    const checked = resolveProviderStatus(
        provider({
            ...base,
            lastCheck: {
                at: "2026-11-12T13:00:00.000Z",
                ok: false,
                failureClass: "sign_in_required",
                detail: "The Gemini app is not available to the signed-in Google account."
            }
        })
    );
    assert.equal(checked.label, "Sign-in required");
    assert.equal(checked.title, "Action needed: The Gemini app is not available to the signed-in Google account.");

    // Signed in again and serving: the sign-in is history.
    assert.equal(
        resolveProviderStatus(
            provider({
                ...base,
                lastSuccessAt: "2026-11-12T14:00:00.000Z",
                lastFailure: {
                    at: "2026-11-12T13:00:00.000Z",
                    failureClass: "sign_in_required",
                    status: 401
                }
            })
        ).label,
        "Ready"
    );

    // A failed check reports its own failureClass and detail rather than an
    // older expired transient request failure.
    const failedCheck = resolveProviderStatus(
        provider({
            ...base,
            lastSuccessAt: "2026-11-24T00:25:01.158Z",
            lastFailure: {
                at: "2026-11-24T01:41:20.571Z",
                failureClass: "timeout",
                status: 200
            },
            lastCheck: {
                at: "2026-12-01T22:22:08.215Z",
                ok: false,
                failureClass: "probe_unavailable",
                detail: "ACP executor agy is not installed or not executable."
            }
        })
    );
    assert.equal(failedCheck.verdict, "unavailable");
    assert.equal(failedCheck.label, "Unavailable (probe_unavailable)");
    assert.equal(failedCheck.title, "ACP executor agy is not installed or not executable.");
});

test("every provider verdict carries a re-check control that spins while it runs", () => {
    const unavailable = {
        id: "opencli-chatgpt",
        disabled: false,
        route: {
            pattern: "^opencli-chatgpt-[a-z0-9][a-z0-9.-]*$",
            baseUrl: "http://127.0.0.1:4004/v1",
            healthUrl: "http://127.0.0.1:4004/health/liveliness"
        },
        credential: { envKey: null, configured: true },
        health: {
            cooldown: null,
            failureStreak: 1,
            probeFailureStreak: 0,
            lastCheck: null,
            inFlightRequests: 0,
            activeAgents: 0,
            attempts: 1,
            successes: 0,
            failures: 1,
            lastSuccessAt: null,
            lastFailure: {
                at: "2026-11-07T12:00:00.000Z",
                failureClass: "upstream_5xx",
                status: 502
            }
        }
    } as unknown as Parameters<typeof ProviderStatusBadge>[0]["provider"];
    const markup = renderToStaticMarkup(
        React.createElement(ProviderStatusBadge, {
            provider: unavailable,
            returnTo: "/providers"
        })
    );
    // The form wraps the badge; its busy state is what the icons follow.
    assert.match(markup, /<form class="group /u);
    // The explanation is reachable without hovering.
    assert.match(markup, /<summary[^>]*aria-label="Why opencli-chatgpt is not ready">Why<\/summary>/u);
    assert.match(markup, /<p[^>]*>The latest provider health evidence is a failure\.<\/p><\/details>/u);
    assert.match(markup, /action="\/api\/providers\/opencli-chatgpt\/check" method="POST"/u);
    assert.match(markup, /name="returnTo" value="\/providers"/u);
    assert.match(markup, /aria-label="Re-check provider opencli-chatgpt"/u);
    // The refresh symbol hides and the spinning circle shows while busy.
    assert.match(markup, /class="shrink-0 group-aria-busy:hidden"/u);
    assert.match(markup, /class="shrink-0 hidden animate-spin group-aria-busy:block"/u);
    // The control sits inside the badge, after the verdict.
    assert.match(markup, /Unavailable \(upstream_5xx\)<\/span><button/u);

    // The control is on every verdict, not only on the failing ones.
    //
    // Routing re-probes a provider when a request is about to use it, so a
    // verdict nobody has re-checked is only as current as the moment it was
    // observed -- and it can be stale in either direction. An operator who wants
    // to know whether a provider is serving now should not have to wait for it
    // to fail first, and a provider that has recovered reads `Ready` only after
    // somebody looked at it again.
    const ready = {
        ...unavailable,
        health: {
            ...unavailable.health,
            lastFailure: null,
            lastSuccessAt: "2026-11-07T12:00:00.000Z"
        }
    } as typeof unavailable;
    const notObserved = {
        ...unavailable,
        health: {
            ...unavailable.health,
            failures: 0,
            lastFailure: null,
            lastSuccessAt: null
        }
    } as typeof unavailable;
    const coolingDown = {
        ...unavailable,
        health: {
            ...unavailable.health,
            cooldown: {
                kind: "probe",
                failureClass: "probe_unavailable",
                until: "2026-11-07T12:05:00.000Z",
                resetsAt: null,
                lastResortEligible: false
            }
        }
    } as typeof unavailable;
    const disabled = { ...unavailable, disabled: true } as typeof unavailable;
    const missingRoute = { ...unavailable, route: null } as typeof unavailable;
    const missingCredential = {
        ...unavailable,
        credential: { envKey: "LITELLM_API_KEY", configured: false }
    } as typeof unavailable;

    const providersByVerdict = Object.entries({
        Ready: ready,
        "Not observed": notObserved,
        "Cooling down": coolingDown,
        Disabled: disabled,
        "Missing CODEX_ROUTE": missingRoute,
        "Missing LITELLM_API_KEY": missingCredential
    });
    for (const [verdict, provider] of providersByVerdict) {
        const verdictMarkup = renderToStaticMarkup(
            React.createElement(ProviderStatusBadge, {
                provider,
                returnTo: "/providers"
            })
        );
        assert.match(verdictMarkup, /data-provider-check-form="opencli-chatgpt"/u, `the ${verdict} verdict carries no re-check form`);
        assert.match(verdictMarkup, /aria-label="Re-check provider opencli-chatgpt"/u, `the ${verdict} verdict carries no re-check control`);
        assert.equal(verdictMarkup.includes("data-provider-status-reason"), verdict !== "Ready", `${verdict} reason`);
        assert.equal(verdictMarkup.includes('Until <time dateTime="2026-11-07T12:05:00.000Z"'), verdict === "Cooling down", `${verdict} hold`);
    }
});

test("a stat card pairs its label with its value as a definition list", () => {
    // A card is a labelled fact, which this codebase already says is a
    // definition list: DetailGrid is "the <dl> behind a row of label/value pairs"
    // and FieldBox groups each term with its description. The card was
    // `div > span > span` -- the shape FieldBox's own comment calls "neither a
    // definition list nor announced as one" -- so five cards on one page read as
    // a flat run of fifteen fragments with nothing pairing "Passed" with 34.
    const markup = renderToStaticMarkup(
        React.createElement(StatCard, {
            title: "Passed",
            value: 34,
            subtitle: "of 86 with explicit verdicts"
        })
    );

    assert.match(markup, /^<dl /u, "the card is a definition list");
    assert.match(markup, /<dt[^>]*>Passed<\/dt>/u, "the label is the term");
    assert.match(markup, /<dd[^>]*>[\s\S]*?>34</u, "the value is the description");

    // The pairing has to hold in one grouping element. A <dl> allows dt, dd, and
    // divs wrapping them, and a div is what pairs them -- so splitting the title
    // row from the value row, as the old layout did, would leave a term and its
    // description in two different groups, each announcing alone.
    assert.match(markup, /<div[^>]*><div[^>]*><dt[^>]*>Passed<\/dt>[\s\S]*?<\/div><dd/u, "the term and its description sit in the same group");
});

test("server Control API client uses only its configured token and fixed local actor", async () => {
    const token = "server-only-control-token";
    const requests: Array<{ readonly url: string; readonly headers: Headers }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        requests.push({
            url: request.url,
            headers: request.headers
        });
        return incurOperationResponse({
            schema: "autodev-control-providers-v5",
            quotaAxi: null,
            orchestratorTier: "orchestrator",
            tiers: [],
            providers: []
        });
    };

    const result = await fetchProviders({ baseUrl: "http://127.0.0.1:4101", serviceToken: token }, { fetchImpl });

    const request = requests[0];
    assert.ok(request);
    assert.equal(request.url, "http://127.0.0.1:4101/control/operations/get-providers");
    assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
    assert.equal(request.headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
    const toolsResult = await fetchTools(
        { baseUrl: "http://127.0.0.1:4101", serviceToken: token },
        {
            fetchImpl: async (input, init) => {
                const capturedRequest = new Request(input, init);
                requests.push({ url: capturedRequest.url, headers: capturedRequest.headers });
                return Response.json({
                    ok: true,
                    data: {
                        schema: "autodev-control-tools-v2",
                        source: "execution-contract",
                        readOnly: true,
                        coverage: "partial",
                        validity: "valid",
                        executionContractObserved: true,
                        totalTools: 0,
                        tools: []
                    }
                });
            }
        }
    );

    assert.equal(requests[1]?.url, `http://127.0.0.1:4101${CONTROL_API_PATHS.operations}/${CONTROL_API_TOOLS_OPERATION_NAME}`);
    assert.equal(requests[1]?.headers.get("authorization"), `Bearer ${token}`);
    assert.equal(requests[1]?.headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
    assert.equal(JSON.stringify(result).includes(token), false);
    assert.equal(JSON.stringify(toolsResult).includes(token), false);
    assert.equal(readControlApiConfig({} as NodeJS.ProcessEnv), null);
});

test("Control API detail fetchers encode identifiers and preserve not-found status", async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return Response.json(
            {
                code: "autodev_control_api_unknown_resource",
                message: "Unknown resource.",
                status: 404
            },
            { status: 404 }
        );
    };
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "server-only"
    };

    const agent = await fetchAgentDetail("role-name", config, { fetchImpl });
    const prompt = await fetchPromptDetail("name with spaces", config, {
        fetchImpl
    });

    assert.equal(urls[0], `http://127.0.0.1:4101/control/operations/${CONTROL_API_AGENT_DETAIL_OPERATION_NAME}?role=role-name`);
    assert.equal(urls[1], "http://127.0.0.1:4101/control/operations/get-prompt-detail?name=name%20with%20spaces");
    assert.equal(agent.kind, "http-error");
    assert.equal(agent.status, 404);
    assert.equal(prompt.kind, "http-error");
    assert.equal(prompt.status, 404);

    const stalePrompt = await fetchPromptDetail("dry", config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-prompt-detail-v2",
                name: "dry",
                type: "command",
                source: ".rulesync/commands/dry.md",
                content: "# Dry",
                revision: "a".repeat(64)
            })
    });
    assert.equal(stalePrompt.kind, "invalid-response");
    if (stalePrompt.kind !== "invalid-response") {
        return;
    }

    assert.equal(stalePrompt.code, "autodev_control_api_invalid_prompt_detail_response");
    assert.match(stalePrompt.message, /v4 reconciliation contract/);
});

test("a prompt detail that could not be read keeps the Runtime's reason", async () => {
    // The Runtime answers 503 when a prompt's source could not be read, and the
    // Console must carry that reason to the page: a 404 would say the prompt
    // does not exist, and the page would tell the operator to look for a renamed
    // prompt instead of a file that cannot be parsed.
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "server-only"
    };
    const result = await fetchPromptDetail("audit", config, {
        fetchImpl: async () =>
            Response.json(
                {
                    error: {
                        code: "autodev_control_api_prompt_command_source_not_read",
                        message: 'The canonical command "audit" could not be read: "audit.md" must have valid YAML frontmatter.',
                        type: "unavailable"
                    }
                },
                { status: 503 }
            )
    });

    assert.equal(result.kind, "http-error");
    assert.equal(result.status, 503);
    assert.equal(result.code, "autodev_control_api_prompt_command_source_not_read");
    assert.match(result.message, /must have valid YAML frontmatter/u);
});

test("Prompt version fetchers validate recent history and selected revision identity", async () => {
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "server-only"
    };
    const versionHash = "a".repeat(40);
    const urls: string[] = [];
    const payloads: unknown[] = [
        {
            schema: "autodev-control-prompt-versions-v2",
            name: "audit",
            status: "available",
            versions: [{ versionHash, updatedAt: "2026-01-02T03:04:05Z" }],
            hasMore: false,
            offset: 0,
            limit: 20
        },
        {
            schema: "autodev-control-prompt-version-v1",
            name: "audit",
            versionHash,
            updatedAt: "2026-01-02T03:04:05Z",
            content: "# Audit",
            diff: ""
        }
    ];
    const fetchImpl: typeof fetch = async (input) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return incurOperationResponse(payloads.shift());
    };

    const versions = await fetchPromptVersions("audit", config, { fetchImpl });
    const version = await fetchPromptVersion("audit", versionHash, config, {
        fetchImpl
    });
    assert.equal(versions.kind, "ok");
    assert.equal(version.kind, "ok");
    assert.deepEqual(urls, [
        "http://127.0.0.1:4101/control/operations/list-prompt-versions?name=audit&offset=0",
        `http://127.0.0.1:4101/control/operations/get-prompt-version?name=audit&versionHash=${versionHash}`
    ]);

    const mismatchedVersion = await fetchPromptVersion("audit", versionHash, config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-prompt-version-v1",
                name: "other-command",
                versionHash,
                updatedAt: "2026-01-02T03:04:05Z",
                content: "# Other",
                diff: ""
            })
    });
    assert.equal(mismatchedVersion.kind, "invalid-response");

    const mismatchedHistory = await fetchPromptVersions("audit", config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-prompt-versions-v2",
                name: "other-command",
                status: "available",
                versions: [],
                hasMore: false,
                offset: 0,
                limit: 20
            })
    });
    assert.equal(mismatchedHistory.kind, "invalid-response");

    const malformedUnavailable = await fetchPromptVersions("audit", config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-prompt-versions-v2",
                name: "audit",
                status: "unavailable",
                versions: [{ versionHash, updatedAt: "2026-01-02T03:04:05Z" }],
                hasMore: false,
                offset: 0,
                limit: 20
            })
    });
    assert.equal(malformedUnavailable.kind, "invalid-response");
});

test("Skills fetcher validates the v2 catalog contract and rejects stale responses", async () => {
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "server-only"
    };
    const payload = {
        schema: "autodev-control-skills-v2",
        source: ".rulesync/skills+execution-contract",
        readOnly: true,
        executionContractObserved: true,
        valid: true,
        executionContractRevision: "b".repeat(64),
        assignmentRoles: ["validator"],
        issues: [],
        telemetryObserved: false,
        skills: [
            {
                name: "audit",
                description: "Review canonical sources.",
                path: ".rulesync/skills/audit/SKILL.md",
                roles: ["validator"],
                roleAssignment: "explicit",
                scope: "user",
                scopeLocation: "/home/operator/.agents/skills/audit",
                workspace: null,
                observedUse: null,
                observedError: null
            }
        ],
        unresolvedAssignments: []
    };
    const valid = await fetchSkills(config, {
        fetchImpl: async () => incurOperationResponse(payload)
    });
    assert.equal(valid.kind, "ok");
    if (valid.kind === "ok") assert.deepEqual(valid.data, payload);

    const noContract = await fetchSkills(config, {
        fetchImpl: async () => incurOperationResponse({ ...payload, executionContractRevision: null })
    });
    assert.equal(noContract.kind, "ok", "no contract file is an observed state the page renders, not a broken read");

    // A revision the assignment form would post is the only thing detecting a
    // concurrent write, so a missing or malformed one has to fail the whole
    // response. Treating it as optional would let the page render a form that is
    // refused on every submission.
    for (const executionContractRevision of [undefined, "not-a-digest", 17]) {
        const malformedRevision = await fetchSkills(config, {
            fetchImpl: async () => incurOperationResponse({ ...payload, executionContractRevision })
        });
        assert.equal(malformedRevision.kind, "invalid-response", `revision ${String(executionContractRevision)} must not be accepted`);
    }

    const stale = await fetchSkills(config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-skills-v1",
                source: "execution-contract",
                readOnly: true,
                skills: [{ name: "audit", roles: ["validator"] }]
            })
    });
    assert.equal(stale.kind, "invalid-response");
    if (stale.kind === "invalid-response") {
        assert.equal(stale.code, "autodev_control_api_invalid_skills_response");
        assert.match(stale.message, /requires the v2 canonical catalog contract/);
    }

    // The skills collection is repository-owned and read-only in the Console
    // and Control API, so a response that claims it is writable is refused.
    const writable = await fetchSkills(config, {
        fetchImpl: async () => incurOperationResponse({ ...payload, readOnly: false })
    });
    assert.equal(writable.kind, "invalid-response");

    // The unresolved assignments are null when the catalogue was not read, and
    // a list when it was. The Runtime publishes the first beside a catalogue
    // that is not valid, because the join between the contract's assignments and
    // the catalogue's names was not performed.
    const unobserved = await fetchSkills(config, {
        fetchImpl: async () => incurOperationResponse({ ...payload, valid: null, unresolvedAssignments: null })
    });
    assert.equal(unobserved.kind, "ok", "a catalogue nobody read leaves the unresolved assignments not observed");
    if (unobserved.kind === "ok") {
        assert.equal(unobserved.data.unresolvedAssignments, null);
    }
    const unreadable = await fetchSkills(config, {
        fetchImpl: async () => incurOperationResponse({ ...payload, unresolvedAssignments: "none" })
    });
    assert.equal(unreadable.kind, "invalid-response");
});

test("the Control API reader extracts code and message from the error envelope", async () => {
    const fetchImpl: typeof fetch = async () =>
        Response.json(
            {
                error: {
                    code: "autodev_control_api_unauthorized",
                    message: "Control API requires the AutoDev server-side service credential.",
                    type: "autodev_control_api_error"
                }
            },
            { status: 401 }
        );
    const result = await fetchSkills(
        {
            baseUrl: "http://127.0.0.1:4101",
            serviceToken: "test"
        },
        { fetchImpl }
    );
    assert.equal(result.kind, "unauthorized");
    if (result.kind !== "unauthorized") {
        return;
    }

    assert.equal(result.status, 401);
    assert.equal(result.code, "autodev_control_api_unauthorized");
    assert.equal(result.message, "Control API requires the AutoDev server-side service credential.");
});

test("a Control API read transparently retries transient connection errors like ECONNREFUSED", async () => {
    let callCount = 0;
    const fetchImpl: typeof fetch = async () => {
        callCount += 1;
        if (callCount === 1) {
            throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
        }
        return incurOperationResponse({
            schema: "autodev-control-skills-v2",
            source: "rulesync",
            readOnly: true,
            valid: true,
            issues: [],
            executionContractObserved: true,
            executionContractRevision: "b".repeat(64),
            assignmentRoles: [],
            telemetryObserved: false,
            skills: [],
            unresolvedAssignments: []
        });
    };
    const result = await fetchSkills(
        {
            baseUrl: "http://127.0.0.1:4101",
            serviceToken: "test"
        },
        { fetchImpl, retryDelayMs: 10 }
    );
    assert.equal(callCount, 2);
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") {
        assert.equal(result.data.schema, "autodev-control-skills-v2");
    }
});

test("fetchControlApiBinary transparently retries transient connection errors like ECONNREFUSED", async () => {
    let callCount = 0;
    const fetchImpl: typeof fetch = async () => {
        callCount += 1;
        if (callCount === 1) {
            throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
        }
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { "Content-Type": "image/png" }
        });
    };
    const result = await fetchControlApiBinary(
        "/control/playtesting/episodes/ep-1/media/step-0.png?workspaceId=simulatorlife/autodev",
        {
            baseUrl: "http://127.0.0.1:4101",
            serviceToken: "test"
        },
        { fetchImpl, retryDelayMs: 10 }
    );
    assert.equal(callCount, 2);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") {
        return;
    }

    assert.equal(result.data.mediaType, "image/png");
    assert.equal(result.data.bytes.byteLength, 4);
});

test("readControlApiConfig falls back to the canonical secret file when its token is unset", (t) => {
    const secretsHome = temporaryDirectory(t, "autodev-console-test-secrets-");
    const secretFile = join(secretsHome, "openlit-secrets.env");
    writeFileSync(secretFile, "AUTODEV_CONTROL_API_TOKEN=file-control-token\n");
    const controlConfig = readControlApiConfig({
        CODEX_HOME: secretsHome
    } as unknown as NodeJS.ProcessEnv);
    assert.ok(controlConfig);
    assert.equal(controlConfig.serviceToken, "file-control-token");
});

/**
Regression suite: missing data must NOT render green/optimistic state.

Each view must report `Not observed` -- and only that word -- rather than
fabricated `100%`, `Connected`, `Active`, `Recorded`, or `Available`.
*/

test("Usage role and provider breakdowns use distinct semantic chart series", () => {
    const metrics: UsageMetricsData = {
        logicalRequests: 3,
        unobservedSignals: [],
        totalInputTokens: 1000,
        totalOutputTokens: 2000,
        cacheReadRate: 50,
        p95LatencyMs: 100,
        p95ProviderQueueMs: null,
        p95ProviderSiteMs: null,
        estimatedCostUsd: 0.003,
        physicalAttempts: 5,
        mcpCalls: 1,
        p95McpDurationMs: 10,
        mcpErrors: 0,
        failedAttempts: 1,
        attemptErrorsByProvider: [{ provider: "codex", count: 1 }],
        contextCompactions: 1,
        contextCompactionRatePercent: (1 / 3) * 100,
        contextCompactionsOverTime: [{ bucket: "10/06 00:00", count: 1 }],
        contextCompactionsByWorkspace: [{ name: "repo-a", count: 1 }],
        contextCompactionsByModel: [{ name: "gpt-6-luna", count: 1 }],
        contextCompactionsByAgent: [{ name: "orchestrator", count: 1 }],
        contextCompactionsByProvider: [{ name: "anthropic", count: 1 }],
        contextCompactionsUnsupportedFilters: [],
        contextCompactionsBreakdownsPartial: false,
        gitChanges: UNOBSERVED_GIT_CHANGES,
        skillEventsByEvent: [{ event: "used", count: 1 }],
        requestsByRole: [{ role: "orchestrator", count: 3 }],
        requestsByModel: null,
        requestsByWorkspace: {
            rows: [{ workspace: "SimulatorLife/AutoDev", count: 3 }],
            partial: false
        },
        agentLaunches: UNOBSERVED_AGENT_LAUNCHES,
        attemptsByProvider: [{ provider: "codex", count: 5 }],
        attemptsByModel: null,
        mcpCallsByServer: null,
        mcpCallsByServerPartial: false,
        mcpToolCallsByServerAndTool: null,
        mcpToolCallsByServerAndToolPartial: true,
        mcpToolErrorsByServerAndTool: null,
        mcpToolErrorsByServerAndToolPartial: true
    };
    const markup = renderToStaticMarkup(React.createElement(UsageView, { metrics }));

    // Each breakdown is its own series, so both the bar it draws and the value it
    // prints carry that series colour and never the other's.
    assert.ok(markup.includes("bg-chart-1"), "role breakdown draws a chart-1 bar");
    assert.ok(markup.includes("text-chart-1"), "role breakdown value is chart-1");
    assert.ok(markup.includes("bg-chart-2"), "provider breakdown draws a chart-2 bar");
    assert.ok(markup.includes("text-chart-2"), "provider breakdown value is chart-2");
    // The bar is the value encoding; it is an inline percentage because it comes
    // from the data rather than from the class list.
    assert.match(markup, /class="block h-full rounded-sm bg-chart-1" style="width:100%"/);
    // And the exact value is still readable as text, so the chart never becomes
    // the only way to get a number.
    assert.ok(markup.includes(">3</span>"));
    assert.ok(markup.includes(">5</span>"));
});

test("UsageView before its telemetry read returns reads as loading, not as unobserved", () => {
    const markup = renderToStaticMarkup(React.createElement(UsageView, {}));
    assert.match(markup, /data-usage-observed="false"/);
    // No read has returned yet, so nothing is claimed unobserved: the filters
    // say their options are still loading.
    assert.equal((markup.match(/data-filter-options-observed="pending"/g) ?? []).length, 5);
    assert.doesNotMatch(markup, /data-filter-options-observed="false"/);
    assert.match(markup, /telemetry read is still loading/);
    // Filters must NOT seed hardcoded providers/workspaces/models/roles.
    assert.equal(markup.includes("SimulatorLife/AutoDev"), false, "UsageView must not seed workspaces with fixture values");
    assert.equal(markup.includes("gpt-5.6-terra"), false, "UsageView must not seed models with fixture values");
});

test("Usage values stay readable at large scales and keep unattributed groups explicit", () => {
    assert.equal(formatCount(8320), "8,320");
    assert.equal(formatTokenCount(1_443_517_000), "1.4B");
    assert.equal(formatTokenCount(3_561_000), "3.6M");
    assert.equal(formatLatencyMs(42_364.660695649996), "42.4 s");
    assert.equal(formatLatencyMs(84.31341649999999), "84.3 ms");
    assert.equal(formatLatencyMs(null), "Not observed");

    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: {
                logicalRequests: 8320,
                unobservedSignals: [],
                totalInputTokens: 1_443_517_000,
                totalOutputTokens: 3_561_000,
                cacheReadRate: null,
                p95LatencyMs: 42_364.660695649996,
                p95ProviderQueueMs: null,
                p95ProviderSiteMs: null,
                estimatedCostUsd: 0.01,
                physicalAttempts: 8320,
                mcpCalls: 7,
                p95McpDurationMs: 84.31341649999999,
                mcpErrors: 1,
                failedAttempts: 0,
                attemptErrorsByProvider: [],
                contextCompactions: 0,
                contextCompactionRatePercent: 0,
                contextCompactionsOverTime: [],
                contextCompactionsByWorkspace: [],
                contextCompactionsByModel: [],
                contextCompactionsByAgent: [],
                contextCompactionsByProvider: [],
                contextCompactionsUnsupportedFilters: [],
                contextCompactionsBreakdownsPartial: false,
                gitChanges: UNOBSERVED_GIT_CHANGES,
                skillEventsByEvent: [],
                requestsByRole: [{ role: "", count: 126 }],
                requestsByModel: null,
                requestsByWorkspace: {
                    rows: [{ workspace: "repo-a", count: 126 }],
                    partial: false
                },
                agentLaunches: UNOBSERVED_AGENT_LAUNCHES,
                attemptsByProvider: [{ provider: "codex", count: 3419 }],
                attemptsByModel: null,
                mcpCallsByServer: [{ server: "filesystem", role: "orchestrator", count: 5 }],
                mcpCallsByServerPartial: true,
                mcpToolCallsByServerAndTool: [
                    { server: "filesystem", tool: "read_text_file", calls: 5, p95DurationMs: 84.3 },
                    { server: "lsp", tool: "read_text_file", calls: 2, p95DurationMs: 31.5 }
                ],
                mcpToolCallsByServerAndToolPartial: false,
                mcpToolErrorsByServerAndTool: [{ server: "filesystem", tool: "read_text_file", errors: 1 }],
                mcpToolErrorsByServerAndToolPartial: false
            },
            mcpInventory: {
                kind: "observed",
                servers: [
                    {
                        name: "filesystem",
                        enabled: true,
                        transport: "stdio",
                        targetOverrides: [],
                        declared: true,
                        roles: ["orchestrator"]
                    }
                ],
                sourceValidity: true,
                validationIssues: [],
                runtime: null,
                runtimeFailure: null
            }
        })
    );
    assert.match(markup, /1\.4B \/ 3\.6M/);
    assert.match(markup, /42\.4 s/);
    assert.match(markup, /84\.3 ms/);
    assert.match(markup, /Not attributed/);
    assert.match(markup, /8,320/);
    assert.match(markup, /3,419/);
    assert.match(markup, /Calls by server and backend tool/);
    assert.match(markup, /≥ 5/);
    assert.match(markup, /Historical server coverage is incomplete/);
    assert.equal(markup.match(/<a[^>]*>read_text_file<\/a>/gu)?.length, 2);
    assert.match(markup, /href="\/tools\/mcp__filesystem__read_text_file"/u);
    assert.match(markup, /href="\/tools\/mcp__lsp__read_text_file"/u);
    assert.match(markup, /filesystem/);
    assert.match(markup, /lsp/);
    assert.match(markup, /84\.3 ms/);
    assert.match(markup, /1/);
    assert.doesNotMatch(markup, /MCP Calls by Tool Name/);
});

test("the Usage scope control offers Active sessions and is no longer labelled a time range", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "24H", values: {} }
        })
    );

    // The control now holds a selection that is not a time range, so a label
    // promising only a window would misdescribe one of its own options.
    assert.match(markup, /Usage scope:/);
    assert.doesNotMatch(markup, /Time range:/);
    assert.match(markup, /value="ACTIVE_SESSIONS"/);
    assert.match(markup, /Active sessions/);
    // The historical ranges stay in the same control.
    for (const value of ["24H", "7D", "1M", "3M", "CUSTOM"]) {
        assert.match(markup, new RegExp(`value="${value}"`));
    }
});

test("the Active sessions URL selection carries no custom bounds", () => {
    const now = new Date("2026-10-01T12:00:00.000Z");

    // Parsed, and distinct from a range.
    assert.deepEqual(selectionFor({ range: "ACTIVE_SESSIONS" }, now), { range: "ACTIVE_SESSIONS", values: {} });

    // The live scope has no interval, so the date bounds must not be defaulted
    // onto it: a 14-day window on a selection with no window would describe
    // something that does not apply.
    assert.equal(selectionFor({ range: "ACTIVE_SESSIONS" }, now).customRange, undefined);

    // An unrecognised scope still falls back rather than passing through.
    assert.equal(selectionFor({ range: "live" }, now).range, "24H");

    // Routing: only historical selections may reach the telemetry query.
    assert.equal(isHistoricalUsageSelection({ range: "ACTIVE_SESSIONS" }), false);
    assert.equal(isHistoricalUsageSelection({ range: "24H" }), true);
    assert.equal(isHistoricalUsageSelection({ range: "CUSTOM" }), true);
});

test("a session, goal or task Usage view with no range opens on its whole retained usage", () => {
    const now = new Date("2026-10-01T12:00:00.000Z");

    // The fleet views keep their last-day default.
    assert.equal(selectionFor({}, now).range, "24H");

    // An ID scope with no range opens on the widest historical window.
    for (const scope of [{ sessionId: "sess-1" }, { goalId: "goal-1" }, { taskId: "task-1" }]) {
        assert.equal(selectionFor(scope, now).range, "3M");
        // An unrecognised range falls back to the same scoped default.
        assert.equal(selectionFor({ ...scope, range: "live" }, now).range, "3M");
        // A range the operator chose is kept.
        assert.equal(selectionFor({ ...scope, range: "24H" }, now).range, "24H");
    }

    // A blank ID is no scope.
    assert.equal(selectionFor({ sessionId: "  " }, now).range, "24H");
});

test("an Active sessions read that failed renders unavailable, not an empty scope", () => {
    const unavailable = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "ACTIVE_SESSIONS", values: {} }
        })
    );

    // The historical widgets must not survive under a live-scope heading: the
    // previous window's numbers would read as though they described now.
    assert.doesNotMatch(unavailable, /Router &amp; GenAI Observability/);
    assert.match(unavailable, /Live session state is unavailable/);
    // An unavailable read is not an idle Runtime, so no count is shown at all.
    assert.doesNotMatch(unavailable, />0</);
    assert.match(unavailable, /an unavailable read is not an idle Runtime/i);
});

test("a measured zero and an unreported counter stay different readings", () => {
    const measured = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "ACTIVE_SESSIONS", values: {} },
            activeSessions: {
                schema: "autodev-usage-active-sessions-v3",
                lifecycle: "ready",
                lifecycleChangedAt: "2026-10-01T12:00:00.000Z",
                activeSessions: 0,
                identifiedSessionCount: 0,
                activeSubagentThreads: 0,
                inFlightRequests: 0,
                sessionIdentities: [],
                sessionIdentitiesPartial: false,
                unattributedLiveActivityCount: 0
            }
        })
    );
    // Runtime reachable and reporting zero is a real reading.
    assert.match(measured, />0</);
    assert.doesNotMatch(measured, /Live session state is unavailable/);

    const unreported = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "ACTIVE_SESSIONS", values: {} },
            activeSessions: {
                schema: "autodev-usage-active-sessions-v3",
                lifecycle: "ready",
                lifecycleChangedAt: "2026-10-01T12:00:00.000Z",
                activeSessions: null,
                identifiedSessionCount: null,
                activeSubagentThreads: null,
                inFlightRequests: null,
                sessionIdentities: null,
                sessionIdentitiesPartial: null,
                unattributedLiveActivityCount: null
            }
        })
    );
    // Absent counters are "not observed" rather than a synthesized zero. The
    // earlier selection already rendered "0" three times, so a bare `0` here
    // would prove the fallback was added.
    assert.match(unreported, /Not observed/);
    assert.doesNotMatch(unreported, />0</);
});

test("live session state projects Runtime counters without inventing defaults", () => {
    const base = {
        schema: "autodev-control-runtime-v3" as const,
        routerInstanceId: "router-1",
        lifecycle: {
            state: "ready" as const,
            draining: false,
            changedAt: "2026-10-01T12:00:00.000Z",
            activeResponseRequests: 2
        },
        concurrency: {},
        inFlightRequestCount: 2,
        liveSessions: null,
        liveAgents: null
    };

    // Reported counters pass through.
    assert.deepEqual(
        activeSessionsFromRuntime({
            ...base,
            concurrency: { activeSessions: 3, activeSubagentThreads: 1 },
            liveSessions: {
                identitiesObserved: [
                    {
                        sessionId: "session-a",
                        state: "active",
                        lastActivityAt: 10,
                        provider: "fixture-provider",
                        model: "fixture-model",
                        role: "worker",
                        clientSurface: "codex_desktop"
                    },
                    {
                        sessionId: "session-b",
                        state: "tool_wait",
                        lastActivityAt: 20,
                        provider: null,
                        model: null,
                        role: null,
                        clientSurface: null
                    },
                    {
                        sessionId: "session-c",
                        state: "resumed",
                        lastActivityAt: 30,
                        provider: null,
                        model: null,
                        role: null,
                        clientSurface: "codex_exec"
                    }
                ],
                identifiedSessionCount: 3,
                partial: false,
                unattributedLiveActivityCount: 0
            }
        }),
        {
            schema: "autodev-usage-active-sessions-v3",
            lifecycle: "ready",
            lifecycleChangedAt: "2026-10-01T12:00:00.000Z",
            activeSessions: 3,
            identifiedSessionCount: 3,
            activeSubagentThreads: 1,
            inFlightRequests: 2,
            sessionIdentities: [
                {
                    sessionId: "session-a",
                    state: "active",
                    lastActivityAt: 10,
                    provider: "fixture-provider",
                    model: "fixture-model",
                    role: "worker",
                    clientSurface: "codex_desktop"
                },
                {
                    sessionId: "session-b",
                    state: "tool_wait",
                    lastActivityAt: 20,
                    provider: null,
                    model: null,
                    role: null,
                    clientSurface: null
                },
                {
                    sessionId: "session-c",
                    state: "resumed",
                    lastActivityAt: 30,
                    provider: null,
                    model: null,
                    role: null,
                    clientSurface: "codex_exec"
                }
            ],
            sessionIdentitiesPartial: false,
            unattributedLiveActivityCount: 0
        }
    );

    // A counter the Runtime never measured is null, not 0.
    const scalarWithoutIdentity = activeSessionsFromRuntime({
        ...base,
        concurrency: { activeSessions: 3 }
    });
    assert.equal(scalarWithoutIdentity.activeSessions, 3);
    assert.equal(scalarWithoutIdentity.sessionIdentities, null);

    const unreported = activeSessionsFromRuntime({ ...base, concurrency: {} });
    assert.equal(unreported.activeSessions, null);
    assert.equal(unreported.activeSubagentThreads, null);
    assert.equal(unreported.sessionIdentities, null);
    assert.equal(unreported.identifiedSessionCount, null);

    const partlyAttributed = activeSessionsFromRuntime({
        ...base,
        concurrency: { activeSessions: 3 },
        liveSessions: {
            identitiesObserved: [
                {
                    sessionId: "session-known",
                    state: "active",
                    lastActivityAt: 10,
                    provider: null,
                    model: null,
                    role: null,
                    clientSurface: null
                }
            ],
            identifiedSessionCount: 1,
            partial: false,
            unattributedLiveActivityCount: 2
        }
    });
    assert.equal(partlyAttributed.identifiedSessionCount, 1);
    assert.equal(partlyAttributed.activeSessions, 3);
    assert.equal(partlyAttributed.unattributedLiveActivityCount, 2);
});

test("Usage URL filters preserve stock time ranges and custom dates", () => {
    const now = new Date("2026-10-01T12:00:00.000Z");
    assert.deepEqual(
        selectionFor(
            {
                range: "7D",
                workspace: ["repo-a", "repo-b", "repo-a", ""],
                provider: "openai",
                skill: "python-docs",
                startDate: "2026-09-20",
                endDate: "2026-10-01"
            },
            now
        ),
        {
            range: "7D",
            values: {
                workspace: ["repo-a", "repo-b"],
                provider: ["openai"],
                skill: ["python-docs"]
            },
            customRange: { startDate: "2026-09-20", endDate: "2026-10-01" }
        }
    );
    assert.deepEqual(selectionFor({ range: "CUSTOM", startDate: "2026-09-01", endDate: "2026-10-01" }, now), {
        range: "CUSTOM",
        values: {},
        customRange: { startDate: "2026-09-01", endDate: "2026-10-01" }
    });
    assert.equal(selectionFor({ range: "all-time" }, now).range, "24H");
});

test("UsageView persists selected filters in GET controls without defaults", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: {
                range: "7D",
                values: { provider: ["openai"], skill: ["python-docs"] },
                customRange: { startDate: "2026-09-20", endDate: "2026-10-01" }
            },
            filterOptions: {
                workspace: [],
                provider: ["openai", "anthropic"],
                model: null,
                agent: [],
                skill: ["python-docs"]
            }
        })
    );
    // The form method is spelled by the shared FilterBar primitive now, so this
    // asserts the behaviour (a GET filter submission) rather than the casing one
    // call site happened to use.
    assert.match(markup, /method="GET"/i);
    assert.match(markup, /aria-label="Usage filters"/);
    assert.match(markup, /name="range"/);
    assert.match(markup, /value="7D" selected/);
    assert.match(markup, /name="startDate" value="2026-09-20"/);
    assert.match(markup, /name="endDate" value="2026-10-01"/);
    assert.match(markup, /name="startDate"/);
    assert.match(markup, /name="endDate"/);
    assert.match(markup, /value="openai" selected/);
    assert.match(markup, /name="skill"/);
    assert.match(markup, /value="python-docs" selected/);
    assert.match(markup, /data-filter-options-observed="false"/);
    assert.match(markup, /data-usage-observed="false"/);
});

test("UsageView auto-submits the single Active Sessions scope and stages historical filters", () => {
    const activeSessions = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "ACTIVE_SESSIONS", values: {} }
        })
    );
    assert.match(activeSessions, /data-submit-mode="on-change"/);
    assert.match(activeSessions, /name="range"/);
    assert.match(activeSessions, /data-submit-on-change="true"/);
    assert.doesNotMatch(activeSessions, /<button\b/);
    assert.match(activeSessions, /Project, provider, model, role, and skill filters do not narrow live session state\./);

    const historical = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "7D", values: {} },
            filterOptions: {
                workspace: ["workspace-a"],
                provider: ["provider-a"],
                model: ["model-a"],
                agent: ["agent-a"],
                skill: ["skill-a"]
            }
        })
    );
    assert.doesNotMatch(historical, /data-submit-mode="on-change"/);
    assert.doesNotMatch(historical, /data-submit-on-change="true"/);
    assert.match(historical, /name="workspace"/);
    assert.match(historical, /name="provider"/);
    assert.match(historical, /name="model"/);
    assert.match(historical, /name="agent"/);
    assert.match(historical, /name="skill"/);
    assert.match(historical, />Apply filters<\/button>/);
});

test("UsageView exposes custom-range controls with UTC date state", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: {
                range: "CUSTOM",
                values: {},
                customRange: { startDate: "2026-09-17", endDate: "2026-10-01" }
            }
        })
    );
    assert.match(markup, /<details[^>]*open=""/);
    assert.match(markup, /value="24H"/);
    assert.match(markup, /value="7D"/);
    assert.match(markup, /value="1M"/);
    assert.match(markup, /value="3M"/);
    assert.match(markup, /value="CUSTOM" selected/);
    assert.match(markup, /Custom range accepts up to 90 days/);
    assert.match(markup, /current telemetry retention is about 30 days/);
    assert.equal(markup.includes("OpenLIT"), false);
});

test("UsageView with empty arrays still reports no synthetic counts", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageView, {
            metrics: {
                logicalRequests: null,
                unobservedSignals: [],
                totalInputTokens: null,
                totalOutputTokens: null,
                cacheReadRate: null,
                p95LatencyMs: null,
                p95ProviderQueueMs: null,
                p95ProviderSiteMs: null,
                estimatedCostUsd: null,
                physicalAttempts: null,
                mcpCalls: null,
                p95McpDurationMs: null,
                mcpErrors: null,
                failedAttempts: null,
                attemptErrorsByProvider: null,
                contextCompactions: null,
                contextCompactionRatePercent: null,
                contextCompactionsOverTime: null,
                contextCompactionsByWorkspace: null,
                contextCompactionsByModel: null,
                contextCompactionsByAgent: null,
                contextCompactionsByProvider: null,
                contextCompactionsUnsupportedFilters: [],
                contextCompactionsBreakdownsPartial: false,
                gitChanges: UNOBSERVED_GIT_CHANGES,
                skillEventsByEvent: null,
                requestsByRole: [],
                requestsByModel: [],
                requestsByWorkspace: { rows: [], partial: false },
                agentLaunches: UNOBSERVED_AGENT_LAUNCHES,
                attemptsByProvider: [],
                attemptsByModel: [],
                mcpCallsByServer: null,
                mcpCallsByServerPartial: false,
                mcpToolCallsByServerAndTool: null,
                mcpToolCallsByServerAndToolPartial: true,
                mcpToolErrorsByServerAndTool: null,
                mcpToolErrorsByServerAndToolPartial: true
            }
        })
    );
    assert.match(markup, /Not observed/);
    assert.match(markup, /No logical requests were observed in this time range/);
    assert.match(markup, /No provider attempts were observed in this time range/);
    assert.match(markup, /Per-tool telemetry was not observed/);
    assert.match(markup, /data-usage-observed="true"/);
});

test("McpsView never reports 'Connected' or '100%' without runtime evidence", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [
                {
                    name: "playwright",
                    enabled: false,
                    transport: "stdio",
                    declared: true,
                    roles: ["browser-tester"],
                    targetOverrides: [{ target: "codexcli", enabled: false }]
                }
            ],
            runtime: NO_MCP_OBSERVATIONS,
            sourceValidity: true,
            validationIssues: []
        })
    );
    assert.equal(markup.includes("Connected"), false);
    assert.equal(markup.includes("100%"), false);
    assert.equal(markup.includes("All servers available"), false);
    assert.match(markup, /data-mcp-connection-observed="false"/);
    assert.match(markup, /Source valid/);
    assert.equal(markup.includes("RuleSync source valid"), false);
    assert.match(markup, /codexcli: disabled/);
    assert.match(markup, />Disabled</);
    assert.match(markup, /data-status="configured"/);
    assert.match(markup, /STDIO/);
    assert.match(markup, /href="\/mcps\/playwright"/);
});

test("McpsView reports the runtime's connection per server rather than for the page", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [
                {
                    name: "lsp",
                    enabled: true,
                    transport: "stdio",
                    declared: true,
                    roles: ["orchestrator"],
                    targetOverrides: []
                },
                {
                    name: "playwright",
                    enabled: false,
                    transport: "stdio",
                    declared: true,
                    roles: ["browser-tester"],
                    targetOverrides: []
                }
            ],
            runtime: {
                schema: "autodev-control-mcp-runtime-v4",
                source: "runtime.telemetry",
                publishedAt: null,
                inFlight: null,
                nativeTasks: null,
                nativeTaskScopes: null,
                observedServers: 1,
                health: {
                    ready: 1,
                    error: 0,
                    stale: 0,
                    configured: 0,
                    observed: 0
                },
                servers: [
                    {
                        name: "lsp",
                        health: "ready",
                        lastSeenAt: "2026-10-22T12:00:00.000Z",
                        lastStatus: "ready",
                        initAttempts: 1,
                        toolDiscoveryAttempts: 1,
                        failures: 0,
                        toolCalls: 4,
                        averageDurationMs: 42,
                        roles: [],
                        tools: []
                    }
                ]
            },
            sourceValidity: true,
            validationIssues: []
        })
    );
    // The server the Runtime has observed says so, in its own row.
    assert.match(markup, /data-mcp-connection-observed="true"/);
    assert.match(markup, /data-mcp-runtime-health="ready"/);
    assert.match(markup, /Runtime health: ready/);
    // The server a live gateway ledger does not list has not been called (and
    // so not connected) since the gateway started; the two claims are not
    // merged into one for the page.
    assert.match(markup, /data-mcp-connection-observed="false"/);
    assert.match(markup, /Not called since gateway start/);
    assert.equal(markup.includes("Connected"), false);
});

test("McpsView reports an unavailable observation read as unavailable, not as an empty observation", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [
                {
                    name: "lsp",
                    enabled: true,
                    transport: "stdio",
                    declared: true,
                    roles: ["orchestrator"],
                    targetOverrides: []
                }
            ],
            runtime: null,
            sourceValidity: true,
            validationIssues: []
        })
    );
    // An unreadable read is not a read of nothing. The summary says the evidence
    // is unavailable rather than reporting zero observed servers.
    assert.match(markup, /Observed Servers/);
    assert.match(markup, /Runtime observation unavailable/);
    assert.match(markup, /data-mcp-connection-observed="false"/);
    // Without a ledger, nothing can be said about the server's connection.
    assert.doesNotMatch(markup, /Not called since gateway start/);
});

test("McpsView reports an observation of nothing as nothing, not as an unavailable read", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [
                {
                    name: "lsp",
                    enabled: true,
                    transport: "stdio",
                    declared: true,
                    roles: ["orchestrator"],
                    targetOverrides: []
                }
            ],
            runtime: NO_MCP_OBSERVATIONS,
            sourceValidity: true,
            validationIssues: []
        })
    );
    // The Runtime was asked and has seen no MCP server. That is a finding, and
    // the page says so instead of calling the evidence unavailable.
    assert.match(markup, /Observed Servers/);
    assert.doesNotMatch(markup, /Runtime observation unavailable/);
    assert.match(markup, />0</);
});

test("McpDetailView combines canonical desired state with unknown runtime health", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [{ target: "codexcli", enabled: false }],
        declared: true,
        roles: ["docs-researcher"]
    };
    const overviewMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "overview"
        })
    );
    assert.match(overviewMarkup, /Desired state/);
    assert.match(overviewMarkup, /Enabled by default/);
    assert.match(overviewMarkup, /Runtime connection/);
    assert.match(overviewMarkup, /Not observed/);
    assert.doesNotMatch(overviewMarkup, /Connected/);

    const configMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "configuration"
        })
    );
    assert.match(configMarkup, /codexcli: disabled/);

    const roleAccessMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "role-access"
        })
    );
    assert.match(roleAccessMarkup, /docs-researcher/);

    const toolsMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "tools"
        })
    );
    assert.match(toolsMarkup, /Configured tool allowlist/);
    assert.match(toolsMarkup, /data-tool-allowlist-projection="unknown"/);
    assert.match(toolsMarkup, />Not observed</);
    assert.doesNotMatch(toolsMarkup, /Connected/);

    const activityMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "activity"
        })
    );
    assert.match(activityMarkup, /Runtime evidence: Not observed/);
    assert.match(activityMarkup, /A declaration is not a reached server/);
});

test("McpDetailView renders populated configured tool allowlist from the Tools capability projection", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [],
        declared: true,
        roles: ["docs-researcher"]
    };
    const configuredTools: readonly ToolCatalogItem[] = [
        {
            name: "resolve-library-id",
            source: "mcp",
            server: "context7",
            sourceAuthority: "execution-contract",
            availability: "configured",
            exposedRoles: ["docs-researcher"]
        },
        {
            name: "get-library-docs",
            source: "mcp",
            server: "context7",
            sourceAuthority: "execution-contract",
            availability: "configured",
            exposedRoles: ["docs-researcher", "code-reviewer"]
        }
    ];
    const toolsMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "tools"
        })
    );
    assert.match(toolsMarkup, /Configured tool allowlist/);
    assert.match(toolsMarkup, /data-tool-allowlist-projection="partial"/);
    assert.match(toolsMarkup, /data-enumerated-tool-count="2"/);
    assert.match(toolsMarkup, /resolve-library-id/);
    assert.match(toolsMarkup, /get-library-docs/);
    assert.match(toolsMarkup, />docs-researcher</);
    assert.match(toolsMarkup, />code-reviewer</);
    assert.doesNotMatch(toolsMarkup, /Connected/);
    assert.doesNotMatch(toolsMarkup, /data-status="ready"/);

    const activityMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "activity"
        })
    );
    assert.match(activityMarkup, /Not observed/);
    assert.match(activityMarkup, /Runtime evidence: Not observed/);
    assert.match(activityMarkup, /A declaration is not a reached server/);
});

test("McpDetailView shows the applied MCP configuration and the runtime's verdict on it", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [],
        declared: true,
        roles: ["docs-researcher"]
    };
    const applied: ControlApiMcpAppliedResponse = {
        schema: "autodev-control-mcp-applied-v3",
        source: "/codex/provider-runtime/mcp-servers.json",
        declarationSource: ".rulesync/mcp.jsonc",
        target: "codexcli",
        available: true,
        declaredServers: [
            {
                name: "context7",
                command: null,
                args: [],
                cwd: null,
                url: "https://mcp.context7.com/mcp",
                bearerTokenEnvVar: "CONTEXT7_API_KEY",
                httpHeaderNames: []
            }
        ],
        servers: [
            {
                name: "context7",
                command: null,
                args: [],
                cwd: null,
                url: "https://mcp.context7.com/mcp",
                bearerTokenEnvVar: "CONTEXT7_API_KEY",
                httpHeaderNames: []
            }
        ],
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "a".repeat(64),
                observedGeneration: "a".repeat(64),
                lastApplyAt: null,
                lastObservationAt: "2026-10-22T12:00:00.000Z",
                lastError: null,
                explanation: "The runtime has observed the latest desired generation; convergence is recorded."
            },
            history: []
        }
    };

    const markup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied,
            configuredTools: null,
            server,
            activeTab: "configuration"
        })
    );
    // The applied launch configuration is the Runtime's own, rendered next to
    // the declaration rather than in place of it.
    assert.match(markup, /Applied configuration/);
    assert.match(markup, /https:\/\/mcp.context7.com\/mcp/);
    assert.match(markup, /CONTEXT7_API_KEY/);
    // The applied fields are labelled as applied ones, because the declaration
    // panel above labels its own fields with the same names.
    assert.match(markup, /Applied endpoint URL/);
    assert.match(markup, /Applied bearer token environment variable/);
    // And the verdict on the comparison is the Runtime's, rendered by the shared
    // reconciliation panel.
    assert.match(markup, /data-feature="reconciliation"/);
    assert.match(markup, /Desired generation/);
    assert.match(markup, /Observed generation/);
    assert.match(markup, /convergence is recorded/);
});

test("McpDetailView reports an unreadable applied configuration as unobserved", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [],
        declared: true,
        roles: ["docs-researcher"]
    };
    const markup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "configuration"
        })
    );
    // An unreadable applied read is not an applied configuration with nothing in
    // it, so nothing is claimed about what the Runtime published.
    assert.match(markup, /Applied configuration: Not observed/);
    assert.match(markup, /could not be read/);
    assert.doesNotMatch(markup, /data-feature="reconciliation"/);
});

test("McpDetailView offers the canonical MCP declaration as the edit surface", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [],
        declared: true,
        roles: ["docs-researcher"]
    };
    const applied: ControlApiMcpAppliedResponse = {
        schema: "autodev-control-mcp-applied-v3",
        source: "/codex/provider-runtime/mcp-servers.json",
        declarationSource: ".rulesync/mcp.jsonc",
        target: "codexcli",
        available: true,
        declaredServers: [
            {
                name: "context7",
                command: null,
                args: [],
                cwd: null,
                url: "https://mcp.context7.com/mcp",
                bearerTokenEnvVar: "CONTEXT7_API_KEY",
                httpHeaderNames: []
            }
        ],
        servers: [],
        reconciliation: {
            status: {
                convergence: "pending",
                desiredGeneration: "a".repeat(64),
                observedGeneration: "b".repeat(64),
                lastApplyAt: null,
                lastObservationAt: "2026-10-22T12:00:00.000Z",
                lastError: null,
                explanation: "The runtime has not observed the latest desired generation yet."
            },
            history: []
        }
    };
    const markup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "c".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied,
            configuredTools: null,
            server,
            activeTab: "configuration"
        })
    );
    // The declaration is the canonical source, so the edit surface is on the
    // configuration tab and names the target whose declaration it writes.
    assert.match(markup, /data-mcp-declaration-editor="true"/);
    assert.match(markup, /Declared configuration for the codexcli target/);
    // It is filled from what the declaration declares, not from what the Runtime
    // published: the two are different readings.
    assert.match(markup, /https:\/\/mcp\.context7\.com\/mcp/);
    assert.match(markup, /CONTEXT7_API_KEY/);
    assert.match(markup, /Save and apply/);
    // The edit surface is a plain form, because the Console's navigation owner
    // is the only thing that may drive its router. A feature that refreshes the
    // page itself renders the destination without committing it, and the page
    // keeps the state it had before the write.
    assert.match(markup, /<form[^>]*method="POST"/u);
    assert.match(markup, /<form[^>]*action="\/api\/mcps\/context7"/u);
    // The write is a compare-and-swap, so the form carries the revision the
    // editor was filled from.
    assert.match(markup, /name="expectedRevision"[^>]*value="c{64}"/u);
});

test("McpDetailView leaves the MCP edit surface disabled when the declaration was not read", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [],
        declared: true,
        roles: ["docs-researcher"]
    };
    const markup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            // No revision means the declaration could not be read, and a write has
            // nothing to compare against.
            revision: null,
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "configuration"
        })
    );
    // The surface stays in place, with the reason it has no form.
    assert.match(markup, /data-mcp-declaration-editor="unavailable"/);
    assert.match(markup, /could not be read/);
    assert.doesNotMatch(markup, /<form[^>]*action="\/api\/mcps\/context7"/u);
});

test("McpDetailView says how the last write to the declaration ended", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [],
        declared: true,
        roles: ["docs-researcher"]
    };
    const markup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "c".repeat(64),
            editorRevision: "c".repeat(64),
            saveOutcome: "conflict",
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "configuration"
        })
    );
    // A conflict is not a failure: the edit was not lost, and the declaration
    // moved under it. The page says so rather than reporting a generic failure.
    assert.match(markup, /data-mcp-declaration-save="conflict"/);
    assert.match(markup, /your edit was not saved/);
});

test("McpDetailView renders the runtime's own evidence for a server it has observed", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [],
        declared: true,
        roles: ["docs-researcher"]
    };
    const runtime: ControlApiMcpRuntimeResponse = {
        schema: "autodev-control-mcp-runtime-v4",
        source: "runtime.telemetry",
        publishedAt: null,
        inFlight: null,
        nativeTasks: null,
        nativeTaskScopes: null,
        observedServers: 1,
        health: {
            ready: 1,
            error: 0,
            stale: 0,
            configured: 0,
            observed: 0
        },
        servers: [
            {
                name: "context7",
                health: "ready",
                lastSeenAt: "2026-10-22T12:00:00.000Z",
                lastStatus: "ready",
                initAttempts: 2,
                toolDiscoveryAttempts: 1,
                failures: 0,
                toolCalls: 7,
                averageDurationMs: 128.4,
                roles: [
                    {
                        role: "docs-researcher",
                        health: "ready",
                        lastSeenAt: "2026-10-22T12:00:00.000Z",
                        lastStatus: "ready"
                    }
                ],
                tools: [{ name: "resolve-library-id", count: 5, errors: 0 }]
            }
        ]
    };

    const connectionHealthMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "connection-health"
        })
    );
    // The verdict is the Runtime's, and the page shows it as reported.
    assert.match(connectionHealthMarkup, /Runtime health: ready/);
    assert.match(connectionHealthMarkup, /2026-10-22T12:00:00.000Z/);
    assert.match(connectionHealthMarkup, /Initialization attempts/);
    assert.match(connectionHealthMarkup, /Tool discovery attempts/);
    assert.doesNotMatch(connectionHealthMarkup, /Runtime evidence: Not observed/);

    const overviewMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "overview"
        })
    );
    // The overview's connection panel carries the same claim as the row list.
    assert.match(overviewMarkup, /Runtime health: ready/);

    const activityMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "activity"
        })
    );
    assert.match(activityMarkup, /Observed calls/);
    assert.match(activityMarkup, /docs-researcher/);
    assert.match(activityMarkup, /href="\/agents\/docs-researcher"/);
    assert.match(activityMarkup, /Average call duration/);

    const toolsMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "tools"
        })
    );
    // The observed calls are listed as what was seen in use, and the page keeps
    // them apart from the configured allowlist above them.
    assert.match(toolsMarkup, /Observed tool calls/);
    assert.match(toolsMarkup, /resolve-library-id/);
    assert.match(toolsMarkup, /href="\/tools\/mcp__context7__resolve-library-id"/);
    assert.match(toolsMarkup, /what was seen in use/);
    assert.match(toolsMarkup, /Configured tool allowlist/);
});

test("McpDetailView says a count the Runtime does not observe is not observed", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [],
        declared: true,
        roles: ["docs-researcher"]
    };
    // The Runtime does not observe the MCP client's own initialization, so it
    // publishes no count for it. A zero there would claim the server was never
    // brought up, which is a claim about a read that never happens.
    const runtime: ControlApiMcpRuntimeResponse = {
        schema: "autodev-control-mcp-runtime-v4",
        source: "runtime.telemetry",
        publishedAt: null,
        inFlight: null,
        nativeTasks: null,
        nativeTaskScopes: null,
        observedServers: 1,
        health: {
            ready: 1,
            error: 0,
            stale: 0,
            configured: 0,
            observed: 0
        },
        servers: [
            {
                name: "context7",
                health: "ready",
                lastSeenAt: "2026-10-22T12:00:00.000Z",
                lastStatus: "ready",
                initAttempts: null,
                toolDiscoveryAttempts: null,
                failures: 0,
                toolCalls: 0,
                averageDurationMs: 0,
                roles: [],
                tools: []
            }
        ]
    };
    const connectionHealthMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "connection-health"
        })
    );
    assert.match(connectionHealthMarkup, /Initialization attempts/);
    assert.match(connectionHealthMarkup, /Tool discovery attempts/);
    assert.doesNotMatch(connectionHealthMarkup, /Initialization attempts[^<]*<[^>]*>0</);
    assert.doesNotMatch(connectionHealthMarkup, /Tool discovery attempts[^<]*<[^>]*>0</);
    assert.match(connectionHealthMarkup, /Not observed/);
});

test("McpDetailView distinguishes no enumerated allowlist entries from an empty live inventory", () => {
    const server: McpServerResource = {
        name: "context7",
        enabled: true,
        transport: "http",
        targetOverrides: [],
        declared: true,
        roles: ["docs-researcher"]
    };
    const toolsMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: [],
            server,
            activeTab: "tools"
        })
    );
    assert.match(toolsMarkup, /Configured tool allowlist/);
    assert.match(toolsMarkup, /data-tool-allowlist-projection="partial-empty"/);
    assert.match(toolsMarkup, /data-enumerated-tool-count="0"/);
    assert.match(toolsMarkup, /No allowlist entries enumerated/);
    assert.match(toolsMarkup, /live inventory remains unknown/);
    assert.doesNotMatch(toolsMarkup, /None configured/);
    assert.doesNotMatch(toolsMarkup, /Connected/);
    assert.doesNotMatch(toolsMarkup, /data-status="ready"/);

    const overviewMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: [],
            server,
            activeTab: "overview"
        })
    );
    assert.match(overviewMarkup, /Not observed/);
});

test("McpDetailView distinguishes an unavailable tool source from an empty allowlist", () => {
    const server: McpServerResource = {
        name: "playwright",
        enabled: false,
        transport: "stdio",
        targetOverrides: [],
        declared: true,
        roles: ["browser-tester"]
    };
    const toolsMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "tools"
        })
    );
    assert.match(toolsMarkup, /Configured tool allowlist/);
    assert.match(toolsMarkup, /data-tool-allowlist-projection="unknown"/);
    assert.doesNotMatch(toolsMarkup, /data-enumerated-tool-count="0"/);
    assert.match(toolsMarkup, />Not observed</);
    assert.doesNotMatch(toolsMarkup, /None configured/);
    assert.doesNotMatch(toolsMarkup, /Connected/);
    assert.doesNotMatch(toolsMarkup, /data-status="ready"/);

    const activityMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "activity"
        })
    );
    assert.match(activityMarkup, /Runtime evidence: Not observed/);
    assert.match(activityMarkup, /A declaration is not a reached server/);
    assert.match(activityMarkup, /Not observed/);
});

test("McpDetailView renders full §14 diagnostic sub-panels across their owning tabs with configuration and unobserved runtime state", () => {
    const server: McpServerResource = {
        name: "lsp",
        enabled: true,
        transport: "stdio",
        command: "bash",
        args: ["-lc", "exec run-lsp.sh"],
        cwd: "/Users/test/workspace",
        envKeys: ["LSP_SERVER_PATH", "LSP_TIMEOUT"],
        defaultToolsApprovalMode: "approve",
        targetOverrides: [
            {
                target: "codexcli",
                enabled: true,
                defaultToolsApprovalMode: "approve",
                enabledTools: ["lsp_goto_definition"]
            }
        ],
        declared: true,
        roles: ["orchestrator"]
    };
    const configuredTools: readonly ToolCatalogItem[] = [
        {
            name: "lsp_goto_definition",
            source: "mcp",
            server: "lsp",
            sourceAuthority: "execution-contract",
            availability: "configured",
            exposedRoles: ["orchestrator"]
        }
    ];

    const configMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "configuration"
        })
    );
    assert.match(configMarkup, /data-section="mcp-configuration"/);
    assert.match(configMarkup, /Server configuration/);
    assert.match(configMarkup, /exec run-lsp\.sh/);
    assert.match(configMarkup, /\/Users\/test\/workspace/);
    assert.match(configMarkup, /LSP_SERVER_PATH, LSP_TIMEOUT/);
    assert.match(configMarkup, /mode: approve/);
    assert.match(configMarkup, /tools: lsp_goto_definition/);

    const connectionHealthMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "connection-health"
        })
    );
    assert.match(connectionHealthMarkup, /data-section="mcp-connection-health"/);
    assert.match(connectionHealthMarkup, /Connection &amp; Health/);
    assert.match(connectionHealthMarkup, /Runtime evidence: Not observed/);

    const roleAccessMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "role-access"
        })
    );
    assert.match(roleAccessMarkup, /data-section="mcp-role-access"/);

    const toolsMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "tools"
        })
    );
    assert.match(toolsMarkup, /data-section="mcp-tools"/);

    const resourcesMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "resources"
        })
    );
    assert.match(resourcesMarkup, /data-section="mcp-resources"/);
    assert.match(resourcesMarkup, /Resources inventory: Not observed/);

    const promptsMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "prompts"
        })
    );
    assert.match(promptsMarkup, /data-section="mcp-prompts"/);
    assert.match(promptsMarkup, /Prompts inventory: Not observed/);

    const activityMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "activity"
        })
    );
    assert.match(activityMarkup, /data-section="mcp-activity"/);
    assert.match(activityMarkup, /Runtime evidence: Not observed/);

    const errorsLogsMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools,
            server,
            activeTab: "errors-logs"
        })
    );
    assert.match(errorsLogsMarkup, /data-section="mcp-errors-logs"/);
    assert.match(errorsLogsMarkup, /Runtime evidence: Not observed/);
});

test("MCP_DETAIL_TABS declares the exact target-state tab order and count", () => {
    assert.equal(MCP_DETAIL_TABS.length, 9);
    assert.deepEqual(
        MCP_DETAIL_TABS.map((tab) => tab.id),
        ["overview", "configuration", "connection-health", "tools", "resources", "prompts", "role-access", "activity", "errors-logs"]
    );
    assert.deepEqual(
        MCP_DETAIL_TABS.map((tab) => tab.label),
        ["Overview", "Configuration", "Connection / Health", "Tools", "Resources", "Prompts", "Role Access", "Activity", "Errors / Logs"]
    );
});

test("McpDetailView tab navigation renders all nine tabs as deterministic, URL-addressable links with aria-current on the active tab", () => {
    const server: McpServerResource = {
        name: "playwright",
        enabled: false,
        transport: "stdio",
        targetOverrides: [],
        declared: true,
        roles: []
    };
    const markup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "resources"
        })
    );
    assert.match(markup, /aria-label="playwright detail sections"/);
    for (const tab of MCP_DETAIL_TABS) {
        const expectedHref = "/mcps/playwright?tab=" + tab.id;
        assert.ok(markup.includes('href="' + expectedHref + '"'), "expected tab href " + expectedHref);
    }
    const activeCurrentMatches = markup.match(/aria-current="page"/g) ?? [];
    // The body owns the active tab; the shell owns the breadcrumb.
    assert.equal(activeCurrentMatches.length, 1);
    assert.match(markup, /aria-current="page"[^>]*data-tab-item="resources"/);
    assert.doesNotMatch(markup, /<nav aria-label="Breadcrumb"/);
});

test("McpDetailView falls back to the Overview tab for an unknown or missing ?tab= value", () => {
    const server: McpServerResource = {
        name: "playwright",
        enabled: false,
        transport: "stdio",
        targetOverrides: [],
        declared: true,
        roles: []
    };
    const unknownTabMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server,
            activeTab: "not-a-real-tab"
        })
    );
    assert.match(unknownTabMarkup, /data-section="mcp-overview"/);
    assert.match(unknownTabMarkup, /Desired state/);
    assert.doesNotMatch(unknownTabMarkup, /data-section="mcp-configuration"/);
    assert.match(unknownTabMarkup, /aria-current="page"[^>]*data-tab-item="overview"/);

    const missingTabMarkup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: null,
            server
        })
    );
    assert.match(missingTabMarkup, /data-section="mcp-overview"/);
    assert.match(missingTabMarkup, /Desired state/);
    assert.match(missingTabMarkup, /aria-current="page"[^>]*data-tab-item="overview"/);
});

test("McpDetailView renders exactly one data-section panel per tab with no content discarded across all nine tabs", () => {
    const server: McpServerResource = {
        name: "lsp",
        enabled: true,
        transport: "stdio",
        command: "bash",
        args: ["-lc", "exec run-lsp.sh"],
        targetOverrides: [],
        declared: true,
        roles: ["orchestrator"]
    };
    const configuredTools: readonly ToolCatalogItem[] = [
        {
            name: "lsp_goto_definition",
            source: "mcp",
            server: "lsp",
            sourceAuthority: "execution-contract",
            availability: "configured",
            exposedRoles: ["orchestrator"]
        }
    ];
    const observedSectionIds = new Set<string>();
    for (const tab of MCP_DETAIL_TABS) {
        const markup = renderToStaticMarkup(
            React.createElement(McpDetailView, {
                revision: "b".repeat(64),
                sourceValidity: true,
                runtime: NO_MCP_OBSERVATIONS,
                applied: null,
                configuredTools,
                server,
                activeTab: tab.id
            })
        );
        const sectionMatches = markup.match(/data-section="mcp-[a-z-]+"/g) ?? [];
        assert.equal(sectionMatches.length, 1, "expected exactly one rendered data-section for tab " + tab.id);
        const sectionId = sectionMatches[0];
        if (sectionId === undefined) {
            throw new Error("expected a rendered data-section for tab " + tab.id);
        }
        observedSectionIds.add(sectionId);
    }
    assert.deepEqual(
        [...observedSectionIds].sort(compareStrings),
        [
            'data-section="mcp-activity"',
            'data-section="mcp-configuration"',
            'data-section="mcp-connection-health"',
            'data-section="mcp-errors-logs"',
            'data-section="mcp-overview"',
            'data-section="mcp-prompts"',
            'data-section="mcp-resources"',
            'data-section="mcp-role-access"',
            'data-section="mcp-tools"'
        ].sort(compareStrings)
    );
});

test("TabNav and tab helpers render accessible native links and fall back for unknown tab ids", () => {
    const tabs = [
        { id: "alpha", label: "Alpha" },
        { id: "beta", label: "Beta" }
    ];
    assert.equal(resolveActiveTabId(tabs, "beta", "alpha"), "beta");
    assert.equal(resolveActiveTabId(tabs, "unknown", "alpha"), "alpha");
    assert.equal(resolveActiveTabId(tabs, undefined, "alpha"), "alpha");
    assert.equal(tabHref("/x", "beta"), "/x?tab=beta");
    assert.equal(tabHref("/x", "beta", "view"), "/x?view=beta");
    assert.equal(tabHref("/x", "tab value", "view name"), "/x?view%20name=tab%20value");

    const markup = renderToStaticMarkup(
        React.createElement(TabNav, {
            navLabel: "Test tabs",
            basePath: "/x",
            tabs,
            activeTabId: "beta"
        })
    );
    assert.match(markup, /<nav aria-label="Test tabs"/);
    assert.match(markup, /href="\/x\?tab=alpha"/);
    assert.match(markup, /href="\/x\?tab=beta"/);
    const activeCurrentMatches = markup.match(/aria-current="page"/g) ?? [];
    assert.equal(activeCurrentMatches.length, 1);
    assert.match(markup, /aria-current="page"[^>]*data-tab-item="beta"/);
});

test("McpDetailView labels execution-contract role assignments as configured access, not runtime exposure", () => {
    const server: McpServerResource = {
        name: "lsp",
        enabled: true,
        transport: "stdio",
        declared: true,
        roles: [],
        targetOverrides: []
    };
    const markup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: [],
            server,
            activeTab: "role-access"
        })
    );
    assert.match(markup, /Configured role access/);
    assert.match(markup, /No roles assigned to this server/);
    assert.equal(markup.includes("runtime projection"), false);
});

test("McpDetailView links configured server roles to their Agent details", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpDetailView, {
            revision: "b".repeat(64),
            sourceValidity: true,
            runtime: NO_MCP_OBSERVATIONS,
            applied: null,
            configuredTools: [],
            server: {
                name: "commands",
                enabled: true,
                transport: "stdio",
                declared: true,
                roles: ["worker"],
                targetOverrides: []
            },
            activeTab: "role-access"
        })
    );

    assert.match(markup, /href="\/agents\/worker"/);
});

test("McpsView renders an explicit empty configured-role scope", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [
                {
                    name: "lsp",
                    enabled: true,
                    transport: "stdio",
                    declared: true,
                    roles: [],
                    targetOverrides: []
                }
            ],
            runtime: NO_MCP_OBSERVATIONS,
            sourceValidity: true,
            validationIssues: []
        })
    );
    assert.match(markup, /Configured roles/);
    assert.match(markup, /No roles assigned/);
});

test("McpsView distinguishes invalid canonical configuration from an empty list", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [],
            runtime: NO_MCP_OBSERVATIONS,
            sourceValidity: false,
            validationIssues: []
        })
    );
    assert.match(markup, /data-mcp-source-validity="false"/);
    assert.match(markup, /Source invalid/);
    assert.equal(markup.includes("RuleSync source invalid"), false);
    assert.match(markup, /Configured MCPs/);
    assert.match(markup, />Invalid</);
    assert.match(markup, /no MCP configuration was projected/);
    // The configured-count card must not report a count of zero: the source
    // declares servers that could not be applied, so zero would be a claim the
    // evidence does not support. Scoped to that card, because the observation
    // summary beside it may legitimately report a count of its own.
    const configuredCard = markup.slice(markup.indexOf("Configured MCPs"));
    assert.ok(configuredCard.length > 0);
    assert.doesNotMatch(
        configuredCard.slice(0, configuredCard.indexOf("</dl>")),
        />0</,
        "an invalid source must not report a count of configured servers"
    );
});

test("SkillsView never reports 'Active' or 'Recorded' without OTel evidence", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills: [
                {
                    name: "orchestration",
                    description: "Coordination",
                    path: ".rulesync/skills/orchestration",
                    scope: "user",
                    scopeLocation: "/home/operator/.agents/skills/orchestration",
                    workspace: null
                }
            ],
            eligibility: [],
            unresolvedAssignments: [],
            sourceValidity: true,
            validationIssues: [],
            assignmentRoles: ["orchestrator"],
            executionContractRevision: "c".repeat(64),
            telemetry: { observed: false, bySkill: new Map() }
        })
    );
    assert.equal(markup.includes("Active"), false);
    assert.equal(markup.includes("Recorded"), false);
    assert.match(markup, /data-skill-runtime-observed="false"/);
});

test("SkillsView distinguishes declared role scope from missing eligibility evidence", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills: [
                {
                    name: "assigned",
                    description: "",
                    path: "assigned",
                    scope: "user",
                    scopeLocation: "/home/operator/.agents/skills/assigned",
                    workspace: null
                },
                {
                    name: "unscoped",
                    description: "",
                    path: "unscoped",
                    scope: "user",
                    scopeLocation: "/home/operator/.agents/skills/unscoped",
                    workspace: null
                },
                {
                    name: "unobserved",
                    description: "",
                    path: "unobserved",
                    scope: "user",
                    scopeLocation: "/home/operator/.agents/skills/unobserved",
                    workspace: null
                }
            ],
            eligibility: [
                { skill: "assigned", roles: ["orchestrator"], roleAssignment: "explicit" },
                { skill: "unscoped", roles: [], roleAssignment: "explicit" }
            ],
            unresolvedAssignments: [{ skill: "missing", roles: ["worker"], roleAssignment: "explicit" }],
            sourceValidity: true,
            validationIssues: [],
            assignmentRoles: ["orchestrator", "worker"],
            executionContractRevision: "c".repeat(64),
            telemetry: { observed: false, bySkill: new Map() }
        })
    );
    assert.match(markup, /Role-assigned/);
    assert.match(markup, /of 3 in the catalog/);
    assert.match(markup, /orchestrator/);
    // A skill the contract assigns to nobody says so in the roles cell and in
    // the state cell: the roles cell names the empty set, the state cell says
    // nothing can invoke it.
    assert.match(markup, /No roles assigned/);
    assert.match(markup, /Not assigned/);
    assert.match(markup, /Not observed/);
    assert.equal(markup.includes("Universal / All"), false);
    assert.match(markup, /Unresolved role assignments/);
    assert.match(markup, /Assigned to: worker/);
});

test("SkillsView does not synthesize empty catalog counts for an unavailable RuleSync source", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills: [],
            eligibility: [],
            unresolvedAssignments: [],
            sourceValidity: null,
            validationIssues: [],
            assignmentRoles: ["orchestrator"],
            executionContractRevision: "c".repeat(64),
            telemetry: { observed: false, bySkill: new Map() }
        })
    );
    assert.match(markup, /data-skill-source-validity="not-observed"/);
    assert.match(markup, /RuleSync `.rulesync\/skills\/` has not been observed/);
    assert.match(markup, /Not observed/);
    assert.doesNotMatch(markup, /Configured[\s\S]*?>0</);
    assert.match(markup, /RuleSync `.rulesync\/skills\/` was not observed/);
});

test("WorkspacesView keeps availability and unconfigured role scope explicit", () => {
    const markup = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [
                {
                    id: "SimulatorLife/AutoDev",
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null,
                    configuration: { status: "configured" },
                    runtime: { status: "not-observed" }
                },
                {
                    id: "SimulatorLife/Other",
                    baseBranch: "main",
                    enabled: false,
                    agentRoles: [],
                    configuration: { status: "configured" },
                    runtime: { status: "not-observed" }
                }
            ],
            approvals: new Map(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            observedProjectCatalog: { readOnly: true, status: "available", projects: [] }
        })
    );
    assert.equal(markup.includes("Available"), false);
    assert.equal(markup.includes("All roles"), false);
    assert.match(markup, /data-workspace-availability-observed="false"/);
    assert.match(markup, /Configuration, not runtime availability/);
    assert.match(markup, /data-enablement="workspace"/u);
    assert.match(markup, />Any role<\/dd>/u);
    assert.match(markup, />No roles<\/dd>/u);
    assert.equal((markup.match(/data-status="not-observed"/gu) ?? []).length, 2);
    // A healthy configuration is not badged: the control on the row is the
    // statement that the configuration is readable, and a badge that says
    // "Configured" beside an editable control would be noise. A fault is badged.
    assert.equal((markup.match(/data-status="configured"/gu) ?? []).length, 0);
    // A scope that is not configured and a scope that names no role are
    // different facts, and the control on each row says which one it carries.
    assert.match(markup, /data-role-scope="not-configured"/u);
    assert.match(markup, /data-role-scope="empty"/u);
    assert.match(markup, />Enabled</);
    assert.match(markup, />Disabled</);
});

test("WorkspacesView reports measured availability and a broken role scope instead of hiding either", () => {
    // The Availability column used to read "Not observed" for every workspace
    // forever, because no runtime evidence was ever wired to it. It now reads
    // what the runtime answered: a measured count, a measured zero, or the
    // honest absence of evidence.
    const markup = renderToStaticMarkup(
        React.createElement(WorkspacesView, {
            workspaces: [
                {
                    id: "SimulatorLife/AutoDev",
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null,
                    configuration: { status: "configured" },
                    runtime: { status: "observed", liveAgents: 2 }
                },
                {
                    id: "SimulatorLife/Idle",
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: ["orchestrator"],
                    configuration: { status: "configured" },
                    runtime: { status: "observed", liveAgents: 0 }
                },
                {
                    id: "SimulatorLife/Broken",
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: ["not-a-role"],
                    configuration: {
                        status: "invalid-role-scope",
                        unknownRoles: ["not-a-role"]
                    },
                    runtime: { status: "not-observed" }
                }
            ],
            approvals: new Map(),
            revision: "a".repeat(64),
            catalogStatus: "valid",
            observedProjectCatalog: { readOnly: true, status: "available", projects: [] }
        })
    );
    // A workspace the runtime answered for reports its count; a workspace it
    // did not list is idle, which is a measurement rather than a gap.
    assert.match(markup, />2 live</);
    assert.match(markup, />Idle</);
    assert.match(markup, /data-workspace-availability-observed="true"/);
    // The broken scope is named in the cell that owns the scope: listing the
    // roles anyway would show a scope that excludes every agent that could
    // work here, and say nothing about why.
    assert.match(markup, /Unknown role: not-a-role/);
    assert.match(markup, /data-status="invalid"/);
});

test("GithubView renders parsed workflow triggers and keeps Actions API facts explicitly unavailable", () => {
    const workflows: readonly GithubWorkflowDefinition[] = [
        {
            id: "_scheduler.yml",
            name: "scheduler",
            path: ".github/workflows/_scheduler.yml",
            events: ["schedule", "workflow_dispatch"],
            schedules: ["*/15 * * * *"]
        },
        {
            id: "agent-invoke.yml",
            name: null,
            path: ".github/workflows/agent-invoke.yml",
            events: ["workflow_call"],
            schedules: []
        }
    ];
    const markup = renderToStaticMarkup(React.createElement(GithubView, { workflows }));

    // Observed definition facts render as real content.
    assert.ok(markup.includes("scheduler"));
    assert.ok(markup.includes("*/15 * * * *"));
    assert.ok(markup.includes(".github/workflows/_scheduler.yml"));
    assert.ok(markup.includes("workflow_call"));
    assert.ok(markup.includes("No schedule trigger"));

    // Unobserved runtime facts must never be synthesized as live/healthy.
    assert.equal(markup.includes("Enabled"), false);
    assert.equal(markup.includes("Active"), false);
    assert.match(markup, /data-github-actions-facts-observed="false"/);
    assert.ok(markup.includes("Unavailable"));
    assert.match(markup, /GitHub Actions could not be read, so workflow state and runs are not shown\./u);

    // No dispatch/cancel/rerun/schedule controls ship in this slice.
    assert.equal(markup.includes("<button"), false);
});

test("GithubView renders an explicit empty state with no workflow definitions", () => {
    const markup = renderToStaticMarkup(React.createElement(GithubView, { workflows: [] }));
    assert.ok(markup.includes("No workflow definitions were found."));
});

test("GithubView renders authoritative read-only GitHub Actions runtime state and scoped stats when observed", () => {
    const workflows: readonly GithubWorkflowDefinition[] = [
        {
            id: "_scheduler.yml",
            name: "scheduler",
            path: ".github/workflows/_scheduler.yml",
            events: ["schedule", "workflow_dispatch"],
            schedules: ["*/15 * * * *"],
            actionsState: "active",
            actionsWorkflowId: 101,
            actionsHtmlUrl: "https://github.com/SimulatorLife/AutoDev/actions/workflows/_scheduler.yml",
            recentRunsCount: 2,
            lastRunStatus: "completed",
            lastRunConclusion: "success",
            lastRunCreatedAt: "2026-10-04T05:00:00Z",
            lastRunHtmlUrl: "https://github.com/SimulatorLife/AutoDev/actions/runs/5001"
        },
        {
            id: "agent-invoke.yml",
            name: "Agent Invoke",
            path: ".github/workflows/agent-invoke.yml",
            events: ["workflow_call"],
            schedules: [],
            actionsState: "disabled_manually",
            actionsWorkflowId: 102,
            actionsHtmlUrl: "https://github.com/SimulatorLife/AutoDev/actions/workflows/agent-invoke.yml",
            recentRunsCount: 0,
            lastRunStatus: null,
            lastRunConclusion: null,
            lastRunCreatedAt: null,
            lastRunHtmlUrl: null
        }
    ];

    const markup = renderToStaticMarkup(
        React.createElement(GithubView, {
            workflows,
            runtimeFactsAvailable: true,
            runtimeStatus: "available",
            repository: "SimulatorLife/AutoDev",
            stats: {
                totalRuns: 1,
                successfulRuns: 1,
                failedRuns: 0,
                inProgressRuns: 0,
                cancelledRuns: 0,
                successRate: 1
            },
            recentRuns: [
                {
                    id: 5001,
                    name: "scheduler",
                    workflowId: 101,
                    workflowPath: ".github/workflows/_scheduler.yml",
                    headBranch: "main",
                    headSha: "c47aeaa297b555fbd0b3cf961028bc8ae06485ed",
                    event: "schedule",
                    status: "completed",
                    conclusion: "success",
                    htmlUrl: "https://github.com/SimulatorLife/AutoDev/actions/runs/5001",
                    createdAt: "2026-10-04T05:00:00Z",
                    updatedAt: "2026-10-04T05:05:00Z",
                    runAttempt: 1
                }
            ]
        })
    );

    // Observed facts and indicators
    assert.match(markup, /data-github-actions-facts-observed="true"/);
    assert.ok(markup.includes("Actions API Connected"));
    assert.ok(markup.includes("SimulatorLife/AutoDev"));
    assert.ok(markup.includes("Active"));
    assert.ok(markup.includes("Disabled (Manual)"));

    // Statistics
    assert.ok(markup.includes("Recent Workflow Runs"));
    assert.ok(markup.includes(">1<"));
    assert.ok(markup.includes("most recent 1 returned run"));
    assert.ok(markup.includes("not total-history counts"));
    assert.ok(markup.includes("Recent Success Rate"));
    assert.ok(markup.includes(">100%<"));

    // Recent run row
    assert.ok(markup.includes("#5001"));
    assert.ok(markup.includes("c47aeaa"));
    assert.ok(markup.includes("schedule"));

    // Distinguishes YAML schedule from observed state:
    assert.ok(markup.includes("*/15 * * * *"));
    assert.ok(markup.includes("No schedule trigger"));

    // Read-only: the page displays observations but exposes no browser mutation
    // affordances, including forms, buttons, or operator-action labels.
    assert.equal(markup.includes("<form"), false);
    assert.equal(markup.includes("<button"), false);
    assert.equal(markup.includes("Dispatch workflow"), false);
    assert.equal(markup.includes("Enable workflow"), false);
    assert.equal(markup.includes("Disable workflow"), false);
});

test("GithubView displays explicit unavailable notice without synthesizing zero or healthy values", () => {
    const markup = renderToStaticMarkup(
        React.createElement(GithubView, {
            workflows: [
                {
                    id: "ci.yml",
                    name: "CI",
                    path: ".github/workflows/ci.yml",
                    events: ["push"],
                    schedules: []
                }
            ],
            runtimeFactsAvailable: false,
            runtimeStatus: "unavailable",
            runtimeMessage: "AUTODEV_GITHUB_TOKEN is not configured on the server."
        })
    );

    assert.match(markup, /data-github-actions-facts-observed="false"/);
    assert.ok(markup.includes("AUTODEV_GITHUB_TOKEN is not configured on the server."));
    assert.ok(markup.includes("Unavailable"));
    assert.equal(markup.includes("Recent Success Rate"), false);
    assert.equal(markup.includes("Active Workflows"), false);
});

test("GithubView names the workflows whose Actions state was not observed", () => {
    // The Actions API does not report every workflow the repository declares, and
    // a workflow it did not report has no state to count. The active count is
    // right for what arrived, and the card says how much of the catalogue
    // arrived, so the number is not read as the whole.
    const markup = renderToStaticMarkup(
        React.createElement(GithubView, {
            workflows: [
                {
                    id: "ci.yml",
                    name: "CI",
                    path: ".github/workflows/ci.yml",
                    events: ["push"],
                    schedules: [],
                    actionsState: "active" as const
                },
                {
                    id: "unreported.yml",
                    name: "Unreported",
                    path: ".github/workflows/unreported.yml",
                    events: ["push"],
                    schedules: [],
                    actionsState: "unknown" as const
                }
            ],
            runtimeFactsAvailable: true,
            runtimeStatus: "available",
            repository: "SimulatorLife/AutoDev",
            stats: {
                totalRuns: 1,
                successfulRuns: 1,
                failedRuns: 0,
                inProgressRuns: 0,
                cancelledRuns: 0,
                successRate: 1
            },
            recentRuns: []
        })
    );

    assert.match(markup, /the state of 1 of 2 workflows was not observed/u);
});

test("ToolsView renders explicit availability per tool with the catalog coverage banner", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "partial",
            validity: "valid",
            executionContractObserved: true,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: [
                {
                    name: "read_file",
                    source: "native",
                    sourceAuthority: "codex-native",
                    availability: "configured",
                    exposedRoles: ["orchestrator"]
                }
            ]
        })
    );
    assert.equal(markup.includes(">ready<"), false);
    assert.match(markup, /data-status="configured"/);
    assert.match(markup, /data-tools-coverage="partial"/);
    assert.match(markup, /Partial catalog: the execution-contract role projection is observed/);
    assert.doesNotMatch(markup, /Universal/);
    // The banner must carry real utility classes. It selects them through a
    // helper that returns a string, so it is exactly the shape of mistake that
    // emits the constant's *name* as the class and silently drops every style.
    assert.match(markup, new RegExp(`class="${CALLOUT_WARNING_CLASS}"`));
    assert.doesNotMatch(markup, /CALLOUT_[A-Z_]+_CLASS/);
});

test("ToolsView keeps an unavailable capability source unknown instead of zero", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "unknown",
            validity: "not-observed",
            executionContractObserved: false,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: []
        })
    );
    assert.match(markup, /Composite catalog/);
    assert.match(markup, />Not observed</);
    assert.match(markup, /The canonical RuleSync MCP source was not observed/);
    assert.doesNotMatch(markup, /Composite catalog[\s\S]*?>0</);
});

test("ToolsView states no catalogue count when the execution contract was not read", () => {
    // The catalogue is a composite of two independent reads. When the contract's
    // read failed, the entries that arrived are the ones the RuleSync source
    // alone declared: the number of them is exactly right for what arrived and
    // incomplete for what the unread source would have contributed. The page
    // shows the entries and states no count, and it does not claim the role
    // projection was observed when nobody read it.
    const markup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "complete",
            validity: "valid",
            executionContractObserved: false,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: [
                {
                    name: "read_file",
                    source: "mcp",
                    sourceAuthority: "rulesync-mcp",
                    server: "code-graph",
                    availability: "configured",
                    exposedRoles: []
                }
            ]
        })
    );
    // The count is not observed: it was a number before, and it was exactly
    // right for the entries that arrived and merely incomplete for the ones the
    // contract would have contributed.
    assert.match(markup, /Composite catalog<\/dt>[\s\S]*?>Not observed</);
    assert.match(markup, /data-tools-observed="false"/);
    assert.match(markup, /data-tools-contract-observed="false"/);
    // The banner names the read that failed instead of claiming both sources
    // were observed.
    assert.match(markup, /the execution contract was not read/);
    assert.doesNotMatch(markup, /RuleSync MCP declarations and the execution-contract role projection are both observed/);
    // The role projection was not observed, so the cell says so rather than
    // claiming that no role reaches the tool.
    assert.match(markup, /data-roles-observed="false"/);
    assert.doesNotMatch(markup, /No roles assigned/);
});

test("ToolsView surfaces availability through the StatusBadge vocabulary and never invents ready", () => {
    const configuredMarkup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "partial",
            validity: "valid",
            executionContractObserved: true,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: [
                {
                    name: "exec_command",
                    source: "native",
                    sourceAuthority: "codex-native",
                    availability: "configured",
                    exposedRoles: ["orchestrator"]
                }
            ]
        })
    );
    assert.match(configuredMarkup, /data-status="configured"/);

    const unavailableMarkup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "partial",
            validity: "valid",
            executionContractObserved: true,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: [
                {
                    name: "exec_command",
                    source: "native",
                    sourceAuthority: "codex-native",
                    availability: "invalid",
                    exposedRoles: ["orchestrator"]
                }
            ]
        })
    );
    assert.match(unavailableMarkup, /data-status="invalid"/);
});

test("the sidebar counts the resource, not the filter that emptied it", async () => {
    // The badge described the narrowed window, so a filter that excluded
    // everything rendered "Evaluations (0)" in the sidebar while the card on the
    // same screen said 5,000 retained: two numbers for one resource, with nothing
    // saying which was which, and the sidebar's reading the worse one. It is the
    // same correction the retained-results card needed, in the last place on this
    // page still reporting the window as the whole.
    //
    // This has to be a page test. A view test renders `EvaluationsView` directly
    // and never sees the badge at all -- it is the page that owns both the read
    // and the shell's counts, so the page is the only level where "the badge
    // disagrees with the card" is expressible.
    const originalFetch = fetch;
    process.env.AUTODEV_CONTROL_API_TOKEN = "evaluation-badge-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    setGlobalFetch(async (input) => {
        const url = String(input);
        if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
            return evaluationOperationResponse({
                schema: "autodev-control-evaluations-v1",
                source: "openlit_evaluation",
                readOnly: true,
                totalEvaluations: 5000,
                truncated: true,
                evaluations: [
                    {
                        id: "evaluation-1",
                        agentRole: "orchestrator",
                        promptName: "dry",
                        model: "gpt-5.6-terra",
                        metrics: [{ name: "quality", value: 1, pass: true }],
                        passed: true,
                        timestamp: "2026-10-05T12:00:00.000Z"
                    },
                    {
                        id: "evaluation-2",
                        agentRole: "worker",
                        promptName: "smoke",
                        model: "gpt-5.6-terra",
                        metrics: [{ name: "quality", value: 1, pass: true }],
                        passed: false,
                        timestamp: "2026-10-05T12:01:00.000Z"
                    }
                ]
            });
        }
        throw new Error(`Unexpected Evaluations page request: ${url}`);
    });

    try {
        // Unfiltered: the badge is the store, which the card beside it also shows.
        const whole = renderToStaticMarkup(await EvaluationsPage({ searchParams: Promise.resolve({}) }));
        assert.match(whole, /title="Evaluations \(5000\)"/);
        assert.match(whole, /5000/);

        // A filter that excludes everything: the sidebar still describes a resource
        // holding 5,000 runs rather than claiming it is empty.
        const emptied = renderToStaticMarkup(
            await EvaluationsPage({
                searchParams: Promise.resolve({ prompt: "does-not-exist" })
            })
        );
        assert.match(emptied, /title="Evaluations \(5000\)"/, "a filter that empties the view does not empty the sidebar");
        assert.match(emptied, /No evaluation results match these filters/, "and the page still says plainly that the filters matched nothing");
        assert.doesNotMatch(emptied, /title="Evaluations \(0\)"/);
    } finally {
        setGlobalFetch(originalFetch);
    }
});

test("a Control API that is reachable but slow is not reported as unreachable", async () => {
    // The Console gives up on a read at 5s, and the abort was caught as
    // `unreachable` carrying the browser's own error text. Measured in Chromium
    // against a fixture that accepts the request and never answers, this page
    // rendered three untrue things at once: the code `autodev_unreachable`, the
    // message "This operation was aborted", and the shared advice to configure the
    // server-side integration and restart. The service was reachable -- it was
    // holding the connection open -- and the credential was working.
    //
    // The deadline is the Console's own, so the fact is knowable at the one place
    // that raises it. Asserted at both levels that can express it: the reader
    // records it, and the page reports it. A reader-only test would pass while the
    // page still said "unreachable", which is the half an operator reads.
    const originalFetch = fetch;
    process.env.AUTODEV_CONTROL_API_TOKEN = "evaluation-timeout-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";

    // A fetch that never settles, so the Console's own deadline is what ends it.
    let isHungRead = true;
    setGlobalFetch(((input: RequestInfo | URL) => {
        const url = String(input);
        if (isHungRead && fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
            return new Promise<Response>((_resolve, reject) => {
                // Reject on abort, exactly as the platform fetch does, so the reader's
                // catch is reached the way it is in production rather than by a stub
                // that throws synchronously.
                const timer = setTimeout(() => {
                    const error = new DOMException("This operation was aborted", "AbortError");
                    reject(error);
                }, 5000);
                void timer;
            });
        }
        throw new Error(`Unexpected Evaluations page request: ${url}`);
    }) as typeof globalThis.fetch);

    try {
        const timedOut = await EvaluationsPage({
            searchParams: Promise.resolve({})
        });
        const timedOutMarkup = renderToStaticMarkup(timedOut);

        assert.match(
            timedOutMarkup,
            /autodev_control_api_timeout/,
            "a read abandoned at the Console's deadline has its own code: " + timedOutMarkup.slice(0, 400)
        );
        assert.doesNotMatch(timedOutMarkup, /autodev_unreachable/, "the service is reachable and merely slow, so the unreachable code is false");
        assert.match(timedOutMarkup, /did not answer within 5s/, "the message names the deadline rather than forwarding the browser's AbortError");
        assert.doesNotMatch(timedOutMarkup, /This operation was aborted/, "a browser implementation detail is not a diagnostic for an operator");
        assert.doesNotMatch(
            timedOutMarkup,
            /Configure the required server-side integration/,
            "a slow read is not a misconfigured integration, so the shared default advice " +
                "would send the operator to reconfigure a credential that is working"
        );
        // The page must still be an honest empty-of-results state, not a rendered
        // list: no table, no rows, no stat cards.
        assert.doesNotMatch(timedOutMarkup, /<table/);
        assert.doesNotMatch(timedOutMarkup, /data-stat-grid/);

        // The other direction, which is the one that would be easy to break by
        // treating every read failure as a timeout. A read that fails immediately is
        // the service not being there, and it must keep saying so.
        isHungRead = false;
        setGlobalFetch((async (input: RequestInfo | URL) => {
            const url = String(input);
            if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
                throw new TypeError("fetch failed");
            }
            throw new Error(`Unexpected Evaluations page request: ${url}`);
        }) as typeof globalThis.fetch);

        const refused = renderToStaticMarkup(await EvaluationsPage({ searchParams: Promise.resolve({}) }));
        assert.match(refused, /autodev_unreachable/, "a transport failure is still the unreachable state: " + refused.slice(0, 400));
        assert.doesNotMatch(refused, /autodev_control_api_timeout/, "a connection that never opened was not abandoned at a deadline");
        assert.match(
            refused,
            /Configure the required server-side integration/,
            "and it keeps the shared advice, which is the right advice for this one"
        );
    } finally {
        setGlobalFetch(originalFetch);
    }
});

test("a refused connection says what was refused without printing the address", async () => {
    // Every transport failure reaches this reader as `TypeError: fetch failed`,
    // which says that something failed and nothing about what. What separates them
    // is `cause.code`, and each code points somewhere different: `ECONNREFUSED` at
    // a Control API that is not running, `ENOTFOUND` at a host that does not
    // resolve, `ECONNRESET` at one that accepted the connection and dropped it.
    //
    // The cause's own message is the trap. It reads
    // "connect ECONNREFUSED 127.0.0.1:4101", which would put the configured
    // Control API address into a panel the browser renders. So the reader names the
    // errno and not the message, and that is asserted here rather than trusted.
    const originalFetch = fetch;
    process.env.AUTODEV_CONTROL_API_TOKEN = "evaluation-refused-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";

    const failWith = (code: string): void => {
        const cause = Object.assign(new Error(`connect ${code} 127.0.0.1:4101`), {
            code
        });
        const error = new TypeError("fetch failed", { cause });
        setGlobalFetch((async (input: RequestInfo | URL) => {
            const url = String(input);
            if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) throw error;
            throw new Error(`Unexpected Evaluations page request: ${url}`);
        }) as typeof globalThis.fetch);
    };

    try {
        failWith("ECONNREFUSED");
        const refusedMarkup = renderToStaticMarkup(await EvaluationsPage({ searchParams: Promise.resolve({}) }));
        assert.match(
            refusedMarkup,
            /Nothing is listening at the configured AutoDev Control API address\./,
            "a refused connection names the one thing to check: " + refusedMarkup.slice(0, 500)
        );
        assert.doesNotMatch(refusedMarkup, /fetch failed/, "the platform's generic message is not a diagnostic");

        // The privacy property, and the reason the cause message is not forwarded:
        // the configured address must not reach a browser-rendered panel.
        assert.doesNotMatch(refusedMarkup, /127\.0\.0\.1/, "the configured Control API address must not be printed into the page");
        assert.doesNotMatch(refusedMarkup, /4101/, "nor its port, which appears in the cause message this reader discards");

        // A cause the Console has never seen is still named rather than flattened
        // into a sentence that claims to be the whole story.
        failWith("EPROTO");
        const unknownMarkup = renderToStaticMarkup(await EvaluationsPage({ searchParams: Promise.resolve({}) }));
        assert.match(unknownMarkup, /EPROTO/, "an unrecognised errno is still reported: " + unknownMarkup.slice(0, 500));

        // And the failure remains an honest one, not a rendered empty result set.
        assert.doesNotMatch(refusedMarkup, /<table/);
        assert.doesNotMatch(refusedMarkup, /data-stat-grid/);
    } finally {
        setGlobalFetch(originalFetch);
    }
});

test("a write abandoned at the deadline reads the same as a read that was", async () => {
    // Two functions catch a failed request in this reader -- the GET and the POST
    // -- and they answered differently. The GET grew a deadline branch; the POST
    // kept forwarding `error.message`, so a write abandoned at the Console's own 5s
    // reported "This operation was aborted" where a read reported a timeout. Two
    // answers to one question, decided by which verb the request used.
    //
    // Asserted here rather than left to the read path because the read path's test
    // cannot see it: reverting only the POST branch leaves every GET assertion
    // green, which is the shape of a guard that covers one of two siblings and
    // reads as though it covers both.
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4101"), {
        code: "ECONNREFUSED"
    });
    const abort = new TypeError("fetch failed", { cause });

    const hang = (): void => {
        setGlobalFetch(
            ((_input: RequestInfo | URL, init?: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    const signal = init?.signal;
                    if (!signal) return;
                    const abortError = new DOMException("This operation was aborted", "AbortError");
                    signal.addEventListener("abort", () => reject(abortError), {
                        once: true
                    });
                    // Never settles on its own: only the reader's own deadline ends it, which
                    // is the thing under test.
                })) as typeof globalThis.fetch
        );
    };
    const refuse = (): void => {
        setGlobalFetch((async () => {
            throw abort;
        }) as typeof globalThis.fetch);
    };

    const originalFetch = fetch;
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "post-classifier-test-token"
    };
    type PostResult = Awaited<ReturnType<typeof updateProviderRouting>>;
    function assertUnreachable(result: PostResult): asserts result is Extract<PostResult, { readonly kind: "unreachable" }> {
        assert.equal(result.kind, "unreachable", "expected a transport failure, got " + JSON.stringify(result));
    }

    try {
        hang();
        const writeTimedOut = await updateProviderRouting({ provider: "codex" }, config, { timeoutMs: 60 });
        assertUnreachable(writeTimedOut);
        assert.equal(writeTimedOut.timedOut, true, "a write abandoned at the deadline is a timeout too: " + JSON.stringify(writeTimedOut));
        assert.match(writeTimedOut.message, /did not answer within/, "and names the deadline rather than the platform's abort text");

        refuse();
        const writeRefused = await updateProviderRouting({ provider: "codex" }, config);
        assertUnreachable(writeRefused);
        assert.equal(writeRefused.timedOut, undefined, "a refused write is not a timeout: " + JSON.stringify(writeRefused));
        assert.match(
            writeRefused.message,
            /Nothing is listening at the configured AutoDev Control API address\./,
            "and classifies the cause the same way the read does"
        );

        // The two answers must actually be the same. Asserted as an equality rather
        // than as two separate expectations, because "both mention a problem" is what
        // the drift looked like when both messages happened to be `fetch failed`.
        assert.equal(writeRefused.message, "Nothing is listening at the configured AutoDev Control API address.");
    } finally {
        setGlobalFetch(originalFetch);
    }
});

test("an unconfigured Control API says which results it would have read", async (t) => {
    // Every sibling page names what its own page reads when the credential is
    // missing. This one said "evaluation definitions" -- a surface the Runtime does
    // not have, behind the same token: `/control/operations/get-evaluations` is a single GET
    // returning retained results. An operator who set the token and then went
    // looking for definitions was looking for something the credential was never
    // going to produce, and the one line that was supposed to tell them what the
    // token buys sent them the wrong way.
    //
    // This branch had no test at all on any page, so the message was free to name
    // the wrong resource for as long as it existed.
    const previousEnvironment = saveConsolePageEnvironment();
    const isolatedHome = temporaryDirectory(t, "autodev-evaluations-unset-");
    process.env.HOME = isolatedHome;
    process.env.CODEX_HOME = isolatedHome;
    delete process.env.AUTODEV_CONTROL_API_TOKEN;
    delete process.env.AUTODEV_OPENLIT_SECRET_FILE;
    const previousFetch = fetch;
    setGlobalFetch((async (input: RequestInfo | URL) => {
        throw new Error(`An unconfigured read must not reach the network: ${String(input)}`);
    }) as typeof fetch);

    try {
        const markup = renderToStaticMarkup(await EvaluationsPage({}));
        assert.match(markup, /data-status="unavailable"/);
        assert.match(markup, /data-error-code="autodev_control_api_disabled"/);
        assert.match(markup, /to read evaluation results/, "the message names what this page reads");
        assert.doesNotMatch(markup, /evaluation definitions/, "and not a surface the Runtime does not expose");
        // The credential being unset is not an empty store, so nothing that reads as
        // a successful result may render beside the failure.
        assert.doesNotMatch(markup, /Retained results/);
        assert.doesNotMatch(markup, /No evaluation results match these filters/);
        assert.doesNotMatch(markup, /Pass Rate/);
    } finally {
        setGlobalFetch(previousFetch);
        restoreConsolePageEnvironment(previousEnvironment);
    }
});

test("a trace lookup that failed says what failed and offers the way back", async (t) => {
    // Two defects in one place, and both are visible only when a lookup fails.
    //
    // The page validates `?spanId=` before calling the canonical trace-detail
    // operation, so `invalid-span-id` can only mean the URL asked for an invalid
    // span id. The message said the opposite: it blamed the selected evaluation
    // for a trace reference the page never consulted. This test proves malformed
    // input is rejected before the operation is called.
    //
    // And the observed state offers "Back to evaluations" while every failed state
    // offered nothing at all. A failed lookup is reached by hand-editing the URL or
    // by following a link to a span telemetry no longer holds, so the one case
    // where an operator most needs to try a different span was a dead end.
    const previousFetch = fetch;
    const previousEnvironment = saveConsolePageEnvironment();
    const isolatedHome = temporaryDirectory(t, "autodev-evaluations-trace-");
    const requested: string[] = [];
    const spanId = "0123456789abcdef";
    try {
        process.env.HOME = isolatedHome;
        process.env.CODEX_HOME = isolatedHome;
        process.env.AUTODEV_CONTROL_API_TOKEN = "evaluation-control-test-token";
        process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
        setGlobalFetch(async (input) => {
            const url = fetchInputUrl(input);
            requested.push(url);
            if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
                return evaluationOperationResponse({
                    schema: "autodev-control-evaluations-v1",
                    source: "openlit_evaluation",
                    readOnly: true,
                    totalEvaluations: 1,
                    truncated: false,
                    evaluations: [
                        {
                            id: "evaluation-1",
                            spanId,
                            agentRole: "orchestrator",
                            promptName: "dry",
                            model: "gpt-5.6-terra",
                            metrics: [{ name: "quality", value: 1, pass: true }],
                            passed: true,
                            timestamp: "2026-10-05T12:00:00.000Z"
                        }
                    ]
                });
            }
            if (isUsageOperationRequest(input, { scope: "trace-detail", spanId })) {
                return evaluationOperationResponse({
                    schema: USAGE_API_SCHEMA,
                    scope: "trace-detail",
                    spanId,
                    result: { kind: "not-found" }
                });
            }
            throw new Error(`Unexpected Evaluations page request: ${url}`);
        });

        // A span id that is not a span id. Nothing is requested, because nothing
        // could be: the failure is the request itself.
        requested.length = 0;
        const malformed = renderToStaticMarkup(
            await EvaluationsPage({
                searchParams: Promise.resolve({ spanId: "not-a-span" })
            })
        );
        assert.equal(
            requested.filter((url) => isUsageOperationRequest(url, { scope: "trace-detail" })).length,
            0,
            "an unusable span id is refused before the reader is called"
        );
        assert.match(malformed, /data-trace-state="invalid-span-id"/);
        assert.match(malformed, /The span id in this URL is not a valid OpenTelemetry span id/, "the message names the request the operator made");
        assert.doesNotMatch(malformed, /The selected evaluation does not contain/, "and not an evaluation the page never consulted");

        // A span id of the right shape that telemetry no longer holds.
        requested.length = 0;
        const missing = renderToStaticMarkup(
            await EvaluationsPage({
                searchParams: Promise.resolve({ spanId })
            })
        );
        assert.equal(
            requested.filter((url) => isUsageOperationRequest(url, { scope: "trace-detail", spanId })).length,
            1,
            "a well-formed span id is looked up"
        );
        assert.match(missing, /data-trace-state="not-found"/);
        assert.match(missing, /was not observed in retained telemetry/);

        // Every failed state offers the way back the observed one does. The panel
        // keeps `data-trace-state` on the element that carries `data-feature`, so
        // the alert stays the element a screen reader announces and the link beside
        // it is not part of the announcement.
        for (const markup of [malformed, missing]) {
            assert.match(markup, /data-feature="evaluation-trace-detail"[^>]*data-trace-state="/, "the trace state stays on the panel's own element");
            assert.match(
                anchorMarkupForHref(markup, "/evaluations#evaluation-history"),
                />Back to evaluations<\/a>/u,
                "a failed lookup is not a dead end"
            );
        }
    } finally {
        setGlobalFetch(previousFetch);
        restoreConsolePageEnvironment(previousEnvironment);
    }
});

test("EvaluationsPage loads the linked trace through the authenticated Usage operation and keeps prompt scope", async (t) => {
    const previousFetch = fetch;
    const previousEnvironment = saveConsolePageEnvironment();
    const isolatedHome = temporaryDirectory(t, "autodev-evaluations-page-");
    const requests: Array<{
        url: string;
        headers: Headers;
        method: string | undefined;
    }> = [];
    const spanId = "0123456789abcdef";
    const traceId = "0123456789abcdef0123456789abcdef";
    try {
        process.env.HOME = isolatedHome;
        process.env.CODEX_HOME = isolatedHome;
        process.env.AUTODEV_CONTROL_API_TOKEN = "evaluation-control-test-token";
        process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
        setGlobalFetch(async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = request.url;
            requests.push({
                url,
                headers: new Headers(request.headers),
                method: request.method
            });
            if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
                return evaluationOperationResponse({
                    schema: "autodev-control-evaluations-v1",
                    source: "openlit_evaluation",
                    readOnly: true,
                    totalEvaluations: 1,
                    truncated: false,
                    evaluations: [
                        {
                            id: "evaluation-1",
                            spanId,
                            agentRole: "orchestrator",
                            promptName: "dry",
                            model: "gpt-5.6-terra",
                            metrics: [{ name: "quality", value: 1, pass: true }],
                            passed: true,
                            timestamp: "2026-10-05T12:00:00.000Z"
                        }
                    ]
                });
            }
            if (isUsageOperationRequest(input, { scope: "trace-detail", spanId })) {
                return evaluationOperationResponse({
                    schema: USAGE_API_SCHEMA,
                    scope: "trace-detail",
                    spanId,
                    result: {
                        kind: "ok",
                        data: {
                            schema: "autodev-openlit-trace-detail-v1",
                            traceId,
                            selectedSpanId: spanId,
                            partial: false,
                            spans: [
                                {
                                    spanId,
                                    parentSpanId: null,
                                    spanName: "gen_ai.client_operation",
                                    serviceName: "autodev-router",
                                    timestamp: "2026-10-05T12:00:00.000Z",
                                    durationNs: 12_300_000,
                                    statusCode: "OK"
                                }
                            ]
                        }
                    }
                });
            }
            throw new Error(`Unexpected Evaluations page request: ${url}`);
        });

        const markup = renderToStaticMarkup(
            await EvaluationsPage({
                searchParams: Promise.resolve({ prompt: "dry", spanId })
            })
        );
        assert.match(markup, /data-trace-state="observed"/);
        assert.match(markup, /Trace ID:/);
        assert.match(markup, /gen_ai\.client_operation/);
        assert.match(markup, /Root span/);
        assert.match(markup, /12\.3 ms/);
        assert.match(markup, /href="\/evaluations\?prompt=dry&amp;spanId=0123456789abcdef#evaluation-trace-span-0123456789abcdef"/);
        assert.equal(requests.length, 2);
        assert.equal(requests[0]?.headers.get("authorization"), "Bearer evaluation-control-test-token");
        assert.equal(requests[1]?.method, "GET");
        assert.ok(isUsageOperationRequest(requests[1]!.url, { scope: "trace-detail", spanId }));
        assert.equal(new URL(requests[1]!.url).searchParams.has("prompt"), false);
        assert.equal(requests[1]?.headers.get("authorization"), "Bearer evaluation-control-test-token");
        assert.equal(markup.includes("evaluation-control-test-token"), false);
    } finally {
        setGlobalFetch(previousFetch);
        restoreConsolePageEnvironment(previousEnvironment);
    }
});

test("the trace table marks the span the trace was opened for, and only that one", async (t) => {
    // The panel is opened *for* one span: `?spanId=` names it, the reader carries
    // it back as `selectedSpanId`, and the table then rendered every span of the
    // trace with nothing saying which one was asked about. Harmless over three
    // spans; a hunt through 200 with no fold mark.
    //
    // The shape below is chosen so the obvious wrong answers fail rather than
    // pass. The selected span is the LAST of four, so a marker that simply marked
    // the first row is wrong; and the three children all link to it from the
    // Parent column, so the selected id appears four times in the table while only
    // one of those links is the cell that is selected. A marker that fell on a
    // parent link would satisfy "marked once" while pointing at the wrong cell.
    const previousFetch = fetch;
    const previousEnvironment = saveConsolePageEnvironment();
    const isolatedHome = temporaryDirectory(t, "autodev-evaluations-selection-");
    const root = "4444444444444444";
    const spans = [
        { spanId: "1111111111111111", parentSpanId: root },
        { spanId: "2222222222222222", parentSpanId: root },
        { spanId: "3333333333333333", parentSpanId: root },
        { spanId: root, parentSpanId: null }
    ].map((span, index) => ({
        spanId: span.spanId,
        parentSpanId: span.parentSpanId,
        spanName: `gen_ai.client_operation.step_${index}`,
        serviceName: "autodev-router",
        timestamp: "2026-10-05T12:00:00.000Z",
        durationNs: 1_000_000 + index,
        statusCode: "OK"
    }));
    try {
        process.env.HOME = isolatedHome;
        process.env.CODEX_HOME = isolatedHome;
        process.env.AUTODEV_CONTROL_API_TOKEN = "evaluation-control-test-token";
        process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
        setGlobalFetch(async (input) => {
            if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
                return evaluationOperationResponse({
                    schema: "autodev-control-evaluations-v1",
                    source: "openlit_evaluation",
                    readOnly: true,
                    totalEvaluations: 0,
                    truncated: false,
                    evaluations: []
                });
            }
            if (isUsageOperationRequest(input, { scope: "trace-detail", spanId: root })) {
                return evaluationOperationResponse({
                    schema: USAGE_API_SCHEMA,
                    scope: "trace-detail",
                    spanId: root,
                    result: {
                        kind: "ok",
                        data: {
                            schema: "autodev-openlit-trace-detail-v1",
                            traceId: "0123456789abcdef0123456789abcdef",
                            selectedSpanId: root,
                            partial: false,
                            spans
                        }
                    }
                });
            }
            throw new Error(`Unexpected Evaluations page request: ${fetchInputUrl(input)}`);
        });

        const markup = renderToStaticMarkup(await EvaluationsPage({ searchParams: Promise.resolve({ spanId: root }) }));

        // One marker, on the span that was asked for, and not on the three parent
        // links that also name it.
        assert.equal(markup.match(/data-trace-selected="true"/g)?.length, 1, "exactly one span in the trace is the selected one");
        assert.equal(
            markup.match(new RegExp(`data-trace-span-id="${root}"`, "g"))?.length,
            4,
            "the fixture really does name the selected span four times"
        );
        // Which row the marker landed on. The selected span is the trace's root, so
        // its own row is the one whose Parent cell says "Root span"; the other three
        // rows merely *link* to it. A marker on one of those would still be "marked
        // once", so the row is read rather than counted.
        const markedRow = markup.split("</tr>").find((row) => row.includes('data-trace-selected="true"'));
        assert.ok(markedRow, "exactly one row carries the selection");
        assert.match(markedRow, /Root span/, "the marker is on the selected span's own row, not on a row that links to it");
        assert.equal(markup.match(/aria-current="true"/g)?.length, 1, "one element in the page claims to be the current one");
        assert.match(markup, />Selected</, "the marked span carries a visible marker, not colour alone");
        assert.equal(
            markup.match(/aria-label="Open span \d{16}, the selected span"/g)?.length,
            1,
            "no other span claims the selection in its accessible name"
        );

        // The id in full, because the cells only show an eight-character prefix.
        assert.match(markup, /data-trace-selected-span="4444444444444444"/, "the meta line names the span the table marked");

        // The anchor. A trace link names the span twice -- once in the query and
        // once in the fragment -- and the fragment only scrolls if it matches the id
        // the opened page will render. Nothing here would report the two drifting
        // apart: the link would look right and scroll nowhere. So the assertion is
        // that each fragment is the anchor of the span its own query names.
        //
        // It cannot be "every fragment resolves here": a panel carries links to
        // every other span in the trace, and each of those fragments resolves on the
        // page that link opens, where that span is the selected one.
        const traceLinks = Array.from(markup.matchAll(/href="[^"]*[?&]spanId=([0-9a-f]{16})#([^"]+)"/g), (m) => ({ spanId: m[1], fragment: m[2] }));
        assert.ok(traceLinks.length > 0, "the page links to at least one trace");
        for (const link of traceLinks) {
            assert.equal(link.fragment, `evaluation-trace-span-${link.spanId}`, `a link to ${link.spanId} scrolls to that span and no other`);
        }
        assert.match(markup, /id="evaluation-trace-span-4444444444444444"/, "the selected span is the one element that carries the anchor");
        assert.equal(
            markup.match(/id="evaluation-trace-span-/g)?.length,
            1,
            "only the selected span is an anchor, so a link scrolls to exactly one place"
        );
    } finally {
        setGlobalFetch(previousFetch);
        restoreConsolePageEnvironment(previousEnvironment);
    }
});

test("EvaluationsPage rejects malformed trace query IDs without calling the trace detail operation", async (t) => {
    const previousFetch = fetch;
    const previousEnvironment = saveConsolePageEnvironment();
    const isolatedHome = temporaryDirectory(t, "autodev-evaluations-page-");
    let usageRequests = 0;
    try {
        process.env.HOME = isolatedHome;
        process.env.CODEX_HOME = isolatedHome;
        process.env.AUTODEV_CONTROL_API_TOKEN = "evaluation-control-test-token";
        process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
        setGlobalFetch(async (input) => {
            const url = String(input);
            if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
                return evaluationOperationResponse({
                    schema: "autodev-control-evaluations-v1",
                    source: "openlit_evaluation",
                    readOnly: true,
                    totalEvaluations: 0,
                    truncated: false,
                    evaluations: []
                });
            }
            if (isUsageOperationRequest(input, { scope: "trace-detail" })) {
                usageRequests += 1;
                throw new Error(`Unexpected trace lookup: ${url}`);
            }
            throw new Error(`Unexpected Evaluations page request: ${url}`);
        });

        const markup = renderToStaticMarkup(
            await EvaluationsPage({
                searchParams: Promise.resolve({ spanId: "not-a-span-id" })
            })
        );
        assert.match(markup, /data-trace-state="invalid-span-id"/);
        assert.equal(usageRequests, 0);
    } finally {
        setGlobalFetch(previousFetch);
        restoreConsolePageEnvironment(previousEnvironment);
    }
});

test("opening a run keeps the page of the history it was opened from", () => {
    // The history table pages at 50 rows, so any history longer than a screen has
    // a page the operator is genuinely reading rather than the only page. The
    // drawer is inline -- the list beneath it is the context the detail is read
    // against -- and the drawer's own close link already keeps the page, so the
    // link that opened it has to carry it too or the round trip cannot close.
    //
    // Measured before the fix against a 120-row history: page 3's row links
    // carried no page, so opening one landed on page 1. The clicked row was not in
    // the list beneath the drawer at all, and because the page had already left
    // the URL, closing the drawer could not put the operator back on page 3
    // either. The page was the one piece of list state the link dropped while
    // carrying the filters.
    const row = {
        id: "run-page-3",
        agentRole: "implementer",
        promptName: "dry",
        model: "gpt-5.6-terra",
        metrics: [{ name: "quality", value: 1, pass: true }],
        passed: true,
        timestamp: "2026-10-05T12:00:00.000Z"
    };

    assert.match(
        renderEvaluations({ evaluations: [row], page: 3 }),
        /href="\/evaluations\?result=run-page-3&amp;page=3#evaluation-detail-drawer"/,
        "a row on page 3 opens a run without leaving page 3"
    );
    // Scoped to the drawer, because the pager on the same page links to page 3 as
    // well and a bare href assertion would pass on the wrong element.
    const selected = renderEvaluations({
        evaluations: [row],
        selection: row.id,
        page: 3
    });
    const drawerStart = selected.indexOf('data-feature="evaluation-detail"');
    assert.notEqual(drawerStart, -1, "the run's drawer is open");
    const drawerMarkup = selected.slice(drawerStart);
    assert.match(drawerMarkup, /href="\/evaluations\?page=3"/, "closing the drawer returns to the page it was opened from");

    // The first page is what an unparameterised link already means, so carrying
    // the page must not start putting it on every row's link.
    assert.match(renderEvaluations({ evaluations: [row], page: 1 }), /href="\/evaluations\?result=run-page-3#evaluation-detail-drawer"/);
    assert.doesNotMatch(
        renderEvaluations({ evaluations: [row], page: 1 }),
        /href="\/evaluations\?result=run-page-3&amp;page=1"/,
        "page 1 stays implicit rather than appearing on every link"
    );
});

test("the other two links out of a row's page keep it too", () => {
    // The run link, the trace link and the section links all leave the list and
    // come back to it, so all three carry the page or none of them should. The
    // run link already did; the other two did not, and their round trips were the
    // ones an operator actually makes.
    //
    // Measured before the fix against a 120-row history, from page 2 of 3: a row's
    // "View trace" produced `?spanId=...` with no page, so the list beside the
    // trace re-rendered as rows 1-50 rather than 51-100. Both section links
    // produced the same, so looking at the same runs grouped by role and coming
    // back put the operator at the top of the list.
    const row = {
        id: "run-page-2",
        agentRole: "implementer",
        promptName: "dry",
        model: "gpt-5.6-terra",
        metrics: [{ name: "quality", value: 1, pass: true }],
        passed: true,
        timestamp: "2026-10-05T12:00:00.000Z"
    };
    const traced = { ...row, id: "run-traced", spanId: "4bf92f3577b34da6" };

    assert.match(
        renderEvaluations({ evaluations: [traced], page: 2 }),
        /href="\/evaluations\?spanId=4bf92f3577b34da6&amp;page=2#/,
        "a trace opened from page 2 does not leave page 2"
    );

    const onPage2 = renderEvaluations({ evaluations: [row], page: 2 });
    const navStart = onPage2.indexOf('aria-label="Evaluations sections"');
    const navEnd = onPage2.indexOf("</nav>", navStart);
    assert.ok(navStart !== -1 && navEnd !== -1, "the section nav is rendered");
    const sectionLinks = Array.from(onPage2.slice(navStart, navEnd).matchAll(/href="([^"]*)"/g), (match) => match[1]);
    assert.equal(sectionLinks.length, 2, "both sections are linked from here");
    assert.deepEqual(
        sectionLinks,
        ["/evaluations?page=2", "/evaluations?tab=comparisons&amp;page=2"],
        "both section links carry the page, so the way back is the page they left"
    );

    // And the other half of the same rule: page 1 is what an unparameterised link
    // means, so this must not put a page on every link on every list.
    const onPage1 = renderEvaluations({ evaluations: [traced], page: 1 });
    assert.doesNotMatch(
        onPage1,
        /href="\/evaluations\?spanId=4bf92f3577b34da6&amp;page=1#/,
        "a trace opened from the first page keeps that implicit"
    );
    assert.doesNotMatch(renderEvaluations({ evaluations: [row], page: 1 }), /href="\/evaluations\?page=1/, "and so does a section link");
});

test("a duration that rounds into its next minute says how many minutes", () => {
    // The trace's Duration column steps units so the number stays short. It used
    // to floor the minutes and round the leftover seconds separately, which is two
    // roundings of one value: at 119.9 seconds the column read "1m 60s". Sixty
    // seconds inside a minute is not a duration, and an operator reading it has no
    // way to tell whether the trace took just under two minutes or twenty.
    //
    // Measured before the fix at each boundary: 119.4s printed "1m 59s" and
    // 119.9s printed "1m 60s", so two spans one second apart differed by a whole
    // minute on the page and agreed with neither.
    const spanWith = (durationNs: number): string => {
        const spanId = "0123456789abcdef";
        const markup = renderEvaluations({
            evaluations: [],
            spanId,
            traceLookup: {
                kind: "observed",
                detail: {
                    schema: "autodev-openlit-trace-detail-v1",
                    traceId: "0123456789abcdef0123456789abcdef",
                    selectedSpanId: spanId,
                    partial: false,
                    spans: [
                        {
                            spanId,
                            parentSpanId: null,
                            spanName: "gen_ai.client_operation",
                            serviceName: "autodev-router",
                            timestamp: "2026-10-05T12:00:00.000Z",
                            durationNs,
                            statusCode: "OK" as const
                        }
                    ]
                }
            }
        });
        // Scoped to the trace panel, because the history above it renders its own
        // numbers and a bare match would read whichever came first.
        const traceStart = markup.indexOf('data-feature="evaluation-trace-detail"');
        assert.notEqual(traceStart, -1, "the trace panel is rendered");
        // Four bounded alternatives rather than one optional group: `\d+(\.\d+)?`
        // nested under an alternation is the shape the unsafe-regex rule rejects.
        // The whole-second case is its own alternative because a duration with no
        // fractional part carries no decimal point to match.
        const found = />(\d+m \d+s|\d+\.\d+ (?:ms|s|h)|\d+ (?:ms|s|h)|\d+ µs)</.exec(markup.slice(traceStart));
        assert.ok(found !== null, `a duration is rendered for ${durationNs} ns`);
        return found[1] as string;
    };

    assert.equal(spanWith(119_400_000_000), "1m 59s", "just under the carry");
    assert.equal(spanWith(119_900_000_000), "2m 0s", "and just past it");
    assert.equal(spanWith(119_999_000_000), "2m 0s", "which is the whole point");
    assert.equal(spanWith(119_900_000_000) === spanWith(119_400_000_000), false, "so a minute boundary is still visible rather than swallowed");
    // The units either side of the boundary stay where they were.
    assert.equal(spanWith(999_999), "1000 µs", "sub-millisecond still reads in µs");
    assert.equal(spanWith(1_250_000), "1.3 ms", "milliseconds still read in ms");
    assert.equal(spanWith(1_000_000_000), "1 s", "seconds still read in s");
    assert.equal(spanWith(60_000_000_000), "1m 0s", "a whole minute still reads as one");
});

test("the trace panel counts its spans in the singular when it shows one", () => {
    // The panel said "1 spans shown" for a trace holding one span. A count and
    // its noun have to be read together, the way the filter bar's "1 retained
    // result" is: a trace holding one span is the case an operator is most
    // likely to be looking at, and it is the first thing the panel says.
    const panelWith = (spanCount: number): string => {
        const spanId = "0123456789abcdef";
        const markup = renderEvaluations({
            evaluations: [],
            spanId,
            traceLookup: {
                kind: "observed",
                detail: {
                    schema: "autodev-openlit-trace-detail-v1",
                    traceId: "0123456789abcdef0123456789abcdef",
                    selectedSpanId: spanId,
                    partial: false,
                    spans: Array.from({ length: spanCount }, (_unused, index) => ({
                        spanId: `${index}`.padStart(16, "0"),
                        parentSpanId: null,
                        spanName: "gen_ai.client_operation",
                        serviceName: "autodev-router",
                        timestamp: "2026-10-05T12:00:00.000Z",
                        durationNs: 1_250_000,
                        statusCode: "OK" as const
                    }))
                }
            }
        });
        const traceStart = markup.indexOf('data-feature="evaluation-trace-detail"');
        assert.notEqual(traceStart, -1, "the trace panel is rendered");
        const found = />(\d+ spans? shown)</.exec(markup.slice(traceStart));
        assert.ok(found !== null, "the panel states how many spans it shows");
        return found[1] ?? "";
    };

    assert.equal(panelWith(1), "1 span shown", "one span reads as one");
    assert.equal(panelWith(2), "2 spans shown", "two still read as two");
});

test("the filter bar's leading sentence agrees with itself when there is one result", () => {
    // The sentence the filter bar leads with ends in a noun, and it has four
    // shapes. Three of them were reachable with the wrong plural: a store holding
    // exactly one evaluation rendered "1 retained results", which is the first
    // thing a workspace that has evaluated anything once shows its operator.
    //
    // The capped branch is in scope for the same reason even though a cap implies
    // more than one result in practice: `truncated` is the driver's flag, and the
    // Console does not get to decide what it implies.
    const sentence = (
        properties: Partial<React.ComponentProps<typeof EvaluationsView>> & Pick<React.ComponentProps<typeof EvaluationsView>, "evaluations">
    ): string => {
        const markup = renderEvaluations(properties);
        const found = />([^<]*retained[^<]*)</.exec(markup);
        assert.ok(found !== null, "the filter bar states a result count");
        return (found[1] ?? "").trim();
    };
    const oneRow = {
        id: "run-1",
        agentRole: "implementer",
        promptName: "dry",
        model: "gpt-5.6-terra",
        metrics: [],
        passed: null,
        timestamp: "2026-10-05T12:00:00.000Z"
    };
    const twoRows = [oneRow, { ...oneRow, id: "run-2" }];

    assert.equal(sentence({ evaluations: [oneRow], totalCount: 1 }), "1 retained result", "one result in the store reads as one");
    assert.equal(sentence({ evaluations: twoRows, totalCount: 2 }), "2 retained results", "two still read as two");
    assert.equal(
        sentence({
            evaluations: [oneRow],
            totalCount: 1,
            filters: evaluationsFilters({ role: "implementer" })
        }),
        "1 of 1 retained result",
        "and so does a narrowed one-result view"
    );
    assert.equal(
        sentence({ evaluations: [oneRow], totalCount: 1, truncated: true }),
        "Most recent 1 of 1 retained result",
        "the capped branch agrees when the store it names holds one"
    );
    assert.equal(
        sentence({ evaluations: [oneRow], totalCount: 5000, truncated: true }),
        "Most recent 1 of 5000 retained results",
        "and still says results when the store holds many"
    );
});

test("closing a run leaves the trace open, and leaving the trace closes neither", () => {
    // The two selections are alternatives, so a link that opens one closes the
    // other. That rule does not settle this pair: closing a run and closing a
    // trace are both "leave this open", and what each leaves is the question.
    //
    // The drawer's link says "Close evaluation detail", so it closes the detail.
    // It used to hand back the same href as the trace panel's "Back to
    // evaluations", which closed the trace too -- so on a URL naming both, closing
    // a drawer destroyed the trace that was open beside it, and nothing on the
    // page offered a way back to it. The trace's own link is the one that says
    // "back to evaluations", so it is the one that closes both.
    const run = {
        id: "run-1",
        agentRole: "implementer",
        promptName: "dry",
        model: "gpt-5.6-terra",
        metrics: [],
        passed: true,
        timestamp: "2026-10-05T12:00:00.000Z"
    };
    const spanId = "0123456789abcdef";
    const traceLookup = {
        kind: "observed",
        detail: {
            schema: "autodev-openlit-trace-detail-v1",
            traceId: "0123456789abcdef0123456789abcdef",
            selectedSpanId: spanId,
            partial: false,
            spans: [
                {
                    spanId,
                    parentSpanId: null,
                    spanName: "gen_ai.client_operation",
                    serviceName: "autodev-router",
                    timestamp: "2026-10-05T12:00:00.000Z",
                    durationNs: 1_250_000,
                    statusCode: "OK" as const
                }
            ]
        }
    } as const;

    const both = renderEvaluations({
        evaluations: [run],
        filters: evaluationsFilters({ role: "worker" }),
        page: 2,
        selection: run.id,
        spanId,
        traceLookup
    });

    const drawerStart = both.indexOf('data-feature="evaluation-detail"');
    assert.notEqual(drawerStart, -1, "the run's drawer is open");
    assert.match(
        both.slice(drawerStart, both.indexOf("</main>")),
        new RegExp(String.raw`href="/evaluations\?role=worker&amp;spanId=${spanId}&amp;page=2#evaluation-history"`),
        "closing the run keeps the span, the filters and the page"
    );

    // The trace's own way back leaves both selections, because that is what
    // "back to evaluations" says.
    assert.match(
        both.slice(both.indexOf('data-feature="evaluation-trace-detail"')),
        /href="\/evaluations\?role=worker&amp;page=2#evaluation-history"/,
        "leaving the trace leaves the list with neither selection"
    );

    // With no span open, closing a run is the plain list.
    assert.match(
        renderEvaluations({ evaluations: [run], selection: run.id }),
        /href="\/evaluations#evaluation-history"/,
        "a page with one selection still closes to the plain list"
    );
});

test("clearing the filters keeps the section and the run being looked for", () => {
    // Both "clear" links used to hand back a bare `/evaluations`, and neither of
    // them means "forget everything". The one beside the section links says
    // "Clear filters" on a page whose shape is the section being read; the one in
    // the callout for an excluded run says "Clear the filters and look for it in
    // the whole retained history", which is a promise to go to that run -- and in
    // an unfiltered list of fifty-row pages the run it is looking for may not be
    // on the first one.
    const clearLinks = (markup: string): string[] => {
        const found: string[] = [];
        const clearTags = Array.from(markup.matchAll(/<a\b[^>]*>/gu), (match) => match[0]).filter((tag) =>
            tag.includes('data-evaluations-clear="true"')
        );
        for (const tag of clearTags) {
            const captured = /\bhref="([^"]+)"/u.exec(tag)?.[1];
            if (captured !== undefined) found.push(captured);
        }
        return found;
    };

    const clearedFilterMarkup = renderEvaluations({
        evaluations: [],
        filters: evaluationsFilters({ role: "worker" }),
        tab: "comparisons"
    });
    assert.deepEqual(
        clearLinks(clearedFilterMarkup),
        ["/evaluations?tab=comparisons"],
        "clearing the filters leaves the section the operator was reading"
    );

    // The callout link, with the run it is about. Scoped to the callout, because
    // the section link is on the same page and would satisfy a bare href match.
    const callout = renderEvaluations({
        evaluations: [],
        filters: evaluationsFilters({ outcome: "failed" }),
        selection: "run-1"
    });
    const calloutStart = callout.indexOf('data-detail-state="not-found"');
    const calloutEnd = callout.indexOf('aria-label="Evaluation filters"');
    assert.notEqual(calloutStart, -1, "the excluded run renders its callout");
    assert.notEqual(calloutEnd, -1, "the filter bar follows the callout");
    // Bounded at the filter bar: the section row carries a second clear link on
    // the same page, and a slice to the end of the document would collect it.
    assert.deepEqual(
        clearLinks(callout.slice(calloutStart, calloutEnd)),
        ["/evaluations?result=run-1"],
        "the way out of an excluded run goes to that run, not to the top of the list"
    );

    const unfilteredMarkup = renderEvaluations({ evaluations: [], filters: evaluationsFilters({}) });
    assert.deepEqual(clearLinks(unfilteredMarkup), [], "there is nothing to clear, so there is no clear link");
});

test("applying a filter keeps the tab the operator was reading", () => {
    // A GET form rebuilds the query string from its own controls, so anything not
    // on the bar resets. The tab links already carry the narrowing; this is the
    // other direction, and this resource's pager names the omission as the bug it
    // had twice -- "a link that preserved the narrowing and dropped the section,
    // or vice versa".
    //
    // Measured before the fix: narrowing a comparison and applying it landed the
    // operator on Results, so the filter they chose took them to a different view
    // of the data rather than a narrower one. The shared `FilterBar` primitive
    // already owns the mechanism for this (`preserved`, documented as "losing the
    // active tab"); this surface was the one not using it.
    const form = (markup: string): string => {
        const label = markup.indexOf('aria-label="Evaluation filters"');
        assert.notEqual(label, -1, "the filter bar is rendered");
        // `<form` precedes the attributes that name it, so the tag is found by
        // searching back from the label rather than forward from it.
        const open = markup.lastIndexOf("<form", label);
        assert.notEqual(open, -1, "the filter bar is a form");
        return markup.slice(open, markup.indexOf("</form>", open));
    };

    assert.match(
        form(renderEvaluations({ evaluations: [], tab: "comparisons" })),
        /<input type="hidden" name="tab" value="comparisons"\/?>/,
        "a submission from Comparisons carries the tab"
    );
    assert.match(
        form(renderEvaluations({ evaluations: [], tab: "results" })),
        /action="\/evaluations"/,
        "the results tab is what a bare /evaluations means, so nothing carries it"
    );
    assert.doesNotMatch(
        form(renderEvaluations({ evaluations: [], tab: "results" })),
        /name="tab"/,
        "the default tab stays implicit rather than appearing on every submission"
    );
});

test("a repeated selection parameter is not a choice, and opens nothing", async (t) => {
    // `?result=a&result=b` and `?spanId=x&spanId=y` each name two things, and
    // taking the first answers a question the URL did not ask. The filter bar
    // already refused to do this to a filter -- a duplicated key resolved to "not
    // set" and the page showed the unfiltered list -- while the page resolved
    // `result` by taking the first and `spanId` by the same rule, so one resource
    // answered the same question two ways. One resolver, in the module that owns
    // the URL contract, for every parameter that selects something.
    const previousFetch = fetch;
    const previousEnvironment = saveConsolePageEnvironment();
    const isolatedHome = temporaryDirectory(t, "autodev-evaluations-page-");
    let usageRequests = 0;
    try {
        process.env.HOME = isolatedHome;
        process.env.CODEX_HOME = isolatedHome;
        process.env.AUTODEV_CONTROL_API_TOKEN = "evaluation-control-test-token";
        process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
        setGlobalFetch(async (input) => {
            const url = String(input);
            if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
                return evaluationOperationResponse({
                    schema: "autodev-control-evaluations-v1",
                    source: "openlit_evaluation",
                    readOnly: true,
                    totalEvaluations: 0,
                    truncated: false,
                    evaluations: []
                });
            }
            usageRequests += 1;
            throw new Error(`Unexpected trace lookup: ${url}`);
        });

        // Two valid span ids: the span id is well formed, so this is not a
        // malformed-id request -- it is two answers to one question. The page
        // refuses to pick one, and says the selection could not be read rather than
        // quietly rendering no trace at all, because the URL did ask for one and
        // silence would report an unrequested absence.
        const markup = renderToStaticMarkup(
            await EvaluationsPage({
                searchParams: Promise.resolve({
                    spanId: ["0123456789abcdef", "fedcba9876543210"]
                })
            })
        );
        assert.equal(usageRequests, 0, "a repeated span id must not pick a span");
        assert.match(markup, /data-trace-state="invalid-span-id"/);
        assert.equal(markup.includes("data-trace-span-id"), false, "neither of the two spans may be presented as the one that was opened");

        const repeatedResult = renderToStaticMarkup(
            await EvaluationsPage({
                searchParams: Promise.resolve({ result: ["run-1", "run-2"] })
            })
        );
        assert.equal(
            repeatedResult.includes('data-feature="evaluation-detail"'),
            false,
            "a repeated result id resolves to no selection, so no drawer opens"
        );
    } finally {
        setGlobalFetch(previousFetch);
        restoreConsolePageEnvironment(previousEnvironment);
    }
});

test("EvaluationsView with empty results renders the explicit empty state", () => {
    const markup = renderEvaluations({ evaluations: [] });
    assert.match(markup, /No evaluation results are present in the available history/);
    assert.match(markup, /data-evaluation-pass-rate-observed="false"/);
    assert.match(markup, /Pass Rate<\/dt>[\s\S]{0,200}?>No results</);
    assert.equal(markup.includes("100%"), false);
});

test("EvaluationsView renders safe trace details and prompt-preserving span links", () => {
    const spanId = "0123456789abcdef";
    const markup = renderEvaluations({
        evaluations: [],
        filters: {
            outcome: "all",
            role: "",
            model: "",
            prompt: "dry",
            from: "",
            until: ""
        },
        traceLookup: {
            kind: "observed",
            detail: {
                schema: "autodev-openlit-trace-detail-v1",
                traceId: "0123456789abcdef0123456789abcdef",
                selectedSpanId: spanId,
                partial: true,
                spans: [
                    {
                        spanId,
                        parentSpanId: null,
                        spanName: "gen_ai.client_operation",
                        serviceName: "autodev-router",
                        timestamp: "2026-10-05T12:00:00.000Z",
                        durationNs: 1_250_000,
                        statusCode: "OK"
                    }
                ]
            }
        }
    });
    assert.match(markup, /data-feature="evaluation-trace-detail"/);
    assert.match(markup, /data-trace-partial="true"/);
    assert.match(markup, /Trace ID:/);
    assert.match(markup, /gen_ai\.client_operation/);
    assert.match(markup, /autodev-router/);
    assert.match(markup, /href="\/evaluations\?prompt=dry&amp;spanId=0123456789abcdef#evaluation-trace-span-0123456789abcdef"/);
    assert.match(markup, /Back to evaluations/);
});

test("a span link keeps the full id reachable behind its eight characters", () => {
    const spanId = "0123456789abcdef";
    const parentSpanId = "fedcba9876543210";
    const markup = renderEvaluations({
        evaluations: [],
        filters: evaluationsFilters(),
        traceLookup: {
            kind: "observed",
            detail: {
                schema: "autodev-openlit-trace-detail-v1",
                traceId: "0123456789abcdef0123456789abcdef",
                selectedSpanId: spanId,
                partial: false,
                spans: [
                    {
                        spanId,
                        parentSpanId: null,
                        spanName: "gen_ai.client_operation",
                        serviceName: "autodev-router",
                        timestamp: "2026-10-05T12:00:00.000Z",
                        durationNs: 1_000_000,
                        statusCode: "OK"
                    },
                    {
                        spanId: parentSpanId,
                        parentSpanId: spanId,
                        spanName: "gen_ai.client_operation.child",
                        serviceName: "autodev-router",
                        timestamp: "2026-10-05T12:00:00.000Z",
                        durationNs: 1_000_000,
                        statusCode: "OK"
                    }
                ]
            }
        }
    });
    // A span cell shows eight characters of a sixteen-character id, so the full
    // value has to stay reachable -- which is what every other shortened value in
    // this page already does (the run-time column its full timestamp, the run
    // detail its full run id). The span columns were the exception, and the gap
    // was invisible to anyone testing with a screen reader because the
    // `aria-label` already carried the full id: the rows were distinguishable to
    // one reader and not the other.
    //
    // Measured against a fixture whose ids are counter-derived, 199 of 200 rows
    // rendered as `00000000` and nothing on hover told them apart. Real
    // OpenTelemetry ids are 128-bit random and collide this rarely -- about 5 in a
    // million across 200 spans -- but a source that numbers spans structurally
    // makes it certain, and the Console does not get to assume otherwise.
    const spanTags = Array.from(markup.matchAll(/<a\b[^>]*data-trace-span-id="[^"]*"[^>]*>/g), (match) => match[0]);
    assert.ok(spanTags.length > 0, "the trace table links its spans");
    for (const tag of spanTags) {
        const id = /data-trace-span-id="([^"]*)"/.exec(tag)?.[1] ?? "";
        assert.equal(/title="([^"]*)"/.exec(tag)?.[1], id, `a span link showing ${id.slice(0, 8)} of ${id} must keep the full id reachable on hover`);
    }
});

test("EvaluationsView keeps a missing trace out of its empty-history state", () => {
    const markup = renderEvaluations({
        evaluations: [],
        traceLookup: { kind: "not-found" }
    });
    assert.match(markup, /data-trace-state="not-found"/);
    assert.match(markup, /data-status="not-observed"/);
    assert.match(markup, /was not observed in retained telemetry/);
    assert.match(markup, /No evaluation results are present/);
});

test("EvaluationsView keeps missing verdicts unobserved", () => {
    const markup = renderEvaluations({
        evaluations: [
            {
                id: "eval-unscored",
                agentRole: "orchestrator",
                model: "unknown",
                metrics: [{ name: "quality", value: 0.99, pass: null }],
                passed: null,
                timestamp: "2026-10-04 12:00:00"
            }
        ]
    });
    assert.match(markup, /data-evaluation-pass-rate-observed="false"/);
    // A result without a verdict is its own category, named as one.
    assert.match(markup, />1 no verdict<\/span><span[^>]*>quality 0\.99</u);
    // Assert on the badge, not the word. The filter bar offers "Failed" as a
    // selectable outcome, so the string alone can no longer distinguish "this run
    // failed" from "the operator may filter to failed runs". `data-status` is the
    // rendered verdict, so no badge may claim a verdict that was never supplied.
    assert.equal(markup.includes('data-status="invalid"'), false);
    assert.equal(markup.includes("99%"), false);
});

test("a capped read says so instead of describing its window as the history", () => {
    // The read is capped at 100 rows. Before this, the API answered
    // `totalEvaluations: evaluations.length`, so a table holding 5,000 rows
    // reported a total of 100 and the page said "100 retained results" with no
    // hint that 4,900 more existed. The store's own size and the fact that the
    // window is bounded are both now on the wire, and the page states them.
    const rows = [
        {
            id: "run-1",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-04T12:00:00Z"
        },
        {
            id: "run-2",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: false,
            timestamp: "2026-10-04T12:01:00Z"
        }
    ];

    const capped = renderEvaluations({
        evaluations: rows,
        availableCount: 2,
        totalCount: 5000,
        truncated: true
    });
    assert.match(capped, /data-evaluations-truncated="true"/);
    assert.match(capped, /Most recent 2 of 5000 retained results/);
    assert.equal(capped.includes("2 retained results"), false);

    // Narrowed on top of a capped window, the count is of the window -- and the
    // store's real size stays on screen, because "1 of 2" reads as "1 of
    // everything" to anyone who does not already have the unfiltered line open
    // beside it.
    const narrowed = renderEvaluations({
        evaluations: [rows[1]!],
        availableCount: 2,
        totalCount: 5000,
        truncated: true,
        filters: {
            outcome: "failed",
            role: "",
            model: "",
            prompt: "",
            from: "",
            until: ""
        }
    });
    assert.match(narrowed, /1 of the most recent 2 · 5000 retained/);

    // Uncapped and unfiltered, the window is the history and nothing is implied
    // beyond it.
    const complete = renderEvaluations({
        evaluations: rows,
        availableCount: 2,
        totalCount: 2,
        truncated: false
    });
    assert.match(complete, /data-evaluations-truncated="false"/);
    assert.match(complete, /2 retained results/);
    assert.equal(complete.includes("Most recent"), false);
});

test("the history table pages instead of rendering a whole read window", () => {
    // The read is capped at a thousand rows and the table renders every row it is
    // given, so the response was carrying a thousand rows, 25,913 DOM nodes and
    // 2.9MiB of markup -- measured against 8ms of layout, which meant the entire
    // cost was emitting and parsing rows nobody scrolls past. The table now takes
    // one page and the pager says which part of the window that page is, because
    // a shorter table that does not say what it left out would be the same defect
    // as a long one that does.
    const many = Array.from({ length: 120 }, (_, index) => ({
        id: `run-${index}`,
        agentRole: "worker",
        model: "m-1",
        metrics: [],
        passed: index % 3 === 0,
        timestamp: "2026-10-04T12:00:00Z"
    }));

    const first = renderEvaluations({ evaluations: many });
    const rendered = Array.from(first.matchAll(/data-evaluation-result-id="([^"]+)"/gu), (match) => match[1]);
    assert.equal(rendered.length, 50, "one page of the window, not all of it");
    assert.equal(rendered[0], "run-0");
    assert.match(first, />1–50 of 120 in this view</);
    assert.match(first, /<span aria-current="page"[^>]*>1<\/span>/u);
    assert.match(first, /aria-label="Page 3"/u);
    // The window itself is unchanged: paging is a view concern, so the honest
    // summary about the store is the same one an unpaged page gave.
    assert.match(first, /120 retained results/);

    const second = renderEvaluations({ evaluations: many, page: 2 });
    assert.match(second, /data-evaluation-result-id="run-50"/);
    assert.match(second, />51–100 of 120 in this view</);
    assert.match(second, /<span aria-current="page"[^>]*>2<\/span>/u);

    // A bookmark to a page a narrower filter has emptied clamps to the page that
    // exists rather than rendering an empty table that reads as "no results".
    const clamped = renderEvaluations({ evaluations: many, page: 99 });
    assert.match(clamped, /<span aria-current="page"[^>]*>3<\/span>/u);
    assert.match(clamped, />101–120 of 120 in this view</);

    // The clamp is bounded by the page count, not by the requested number, so a
    // page far past the end lands where a page just past it does. This half was
    // never wrong; it is pinned because the pairing with the URL layer below is
    // what regressed, and this is the half that makes the other one observable.
    const farClamped = renderEvaluations({ evaluations: many, page: 100_000 });
    assert.match(farClamped, /<span aria-current="page"[^>]*>3<\/span>/u);
    assert.match(farClamped, />101–120 of 120 in this view</);

    // One page of rows needs no pager navigation, but the range is still stated.
    const short = renderEvaluations({ evaluations: many.slice(0, 3) });
    assert.match(short, />1–3 of 3 in this view</);
    assert.doesNotMatch(short, /aria-label="Evaluation history pagination"/u);

    // An empty view has no first row. The range arithmetic is right for a
    // non-empty window and produced "Rows 1-0 of 0" here, which reads as a broken
    // range rather than as the absence it is.
    const empty = renderEvaluations({
        evaluations: [],
        filters: {
            outcome: "all",
            role: "",
            model: "",
            prompt: "",
            from: "2026-10-06",
            until: "2026-10-06"
        }
    });
    assert.match(empty, /No rows in this view/);
    assert.equal(empty.includes("1–0"), false);
});

test("page links keep the filters and the section and drop the open run", () => {
    // The pager moves along the list. Carrying an open drawer across the move
    // would reopen a detail for a run that is no longer on screen, and dropping
    // the filters would silently widen a narrowed view mid-read.
    const rows = Array.from({ length: 120 }, (_, index) => ({
        id: `run-${index}`,
        agentRole: "implementer",
        model: "m-1",
        metrics: [],
        passed: true,
        timestamp: "2026-10-04T12:00:00Z"
    }));

    const onSecondPage = renderEvaluations({
        evaluations: rows,
        page: 2,
        tab: "results",
        filters: {
            outcome: "passed",
            role: "implementer",
            model: "",
            prompt: "",
            from: "",
            until: ""
        }
    });
    // The assertion is scoped to the pager: every row on the page legitimately
    // carries a `result=` link of its own, so a whole-page check would only prove
    // that the history table renders.
    const pager = onSecondPage.slice(
        onSecondPage.indexOf('data-pagination="evaluations"'),
        onSecondPage.indexOf("</nav>", onSecondPage.indexOf('data-pagination="evaluations"'))
    );
    assert.match(pager, /href="\/evaluations\?outcome=passed&amp;role=implementer&amp;page=3#evaluation-history"/);
    // The first page is what a link without the parameter already means, so
    // Previous drops it rather than writing `page=1`.
    assert.match(pager, /href="\/evaluations\?outcome=passed&amp;role=implementer#evaluation-history"/);
    assert.equal(pager.includes("page=1"), false, "the first page is implicit, so a page link does not spell it out");
    assert.equal(pager.includes("result="), false, "a page link must not carry an open run across the move");

    // Comparisons aggregates every row in the window into one line per group, so
    // there is nothing there to page: the pager belongs to the history table, and
    // its absence is the contract rather than an omission. What matters is that
    // the comparisons still describe the whole window, not the page that was open.
    const comparisons = renderEvaluations({
        evaluations: rows,
        tab: "comparisons",
        page: 2,
        filters: {
            outcome: "all",
            role: "implementer",
            model: "",
            prompt: "",
            from: "",
            until: ""
        }
    });
    assert.equal(comparisons.includes('data-pagination="evaluations"'), false, "a tab that aggregates every row has nothing to page");
    // The group is named by the role it aggregated, and the role is a named
    // agent with its own page, so the name opens it.
    assert.match(comparisons, /<a\b[^>]*href="\/agents\/implementer"[^>]*>implementer<\/a>/);
    assert.match(comparisons, />120<\/span>/, "the group counts every run in the window");
});

/**
Nests the HTML parser rewrites, which is what breaks hydration.

Deliberately not a general content-model check. A content model is stricter
than the parser: `<dl><div>` is conforming and `<ul><div>` is not, yet the
parser preserves both, so both are safe. React's #418 is the parser producing
a *different tree* than React built, and only these rules do that.

Derived by measuring it rather than by reading a spec: each rule below was
confirmed against Chromium's own parser to move an element, and each one is
pinned by the self-check at the end of the test below. A rule that cannot be
shown to move something is not in this table.
*/
const PARSER_REWRITES = new Map<string, ReadonlySet<string>>([
    // A block element closes an open <p> and becomes its sibling.
    [
        "p",
        new Set([
            "address",
            "article",
            "aside",
            "blockquote",
            "details",
            "div",
            "dl",
            "fieldset",
            "figcaption",
            "figure",
            "footer",
            "form",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "header",
            "hgroup",
            "hr",
            "main",
            "nav",
            "ol",
            "p",
            "pre",
            "search",
            "section",
            "table",
            "ul"
        ])
    ],
    // A second link or button is not nested; the inner one is taken out.
    ["a", new Set(["a", "button", "input", "select", "textarea"])],
    ["button", new Set(["a", "button", "input", "select", "textarea"])],
    ["select", new Set(["div", "p", "span", "table", "ul"])],
    // A label cannot contain another label.
    ["label", new Set(["label"])]
]);

/**
The same, for table structure, which behaves differently and is the reason
these two tables are not one.

Content that is not table structure is foster-parented out only when the parser
meets it as a DIRECT child of the table, thead, tbody, tfoot or tr. The same tag
one level deeper is ordinary content: a `<span>` inside a `<th>` inside a `<tr>`
is exactly how a column header is built, and a rule that reached through the
`<th>` to the `<tr>` would report every such header as a hydration bug.
*/
const TABLE_STRUCTURE_REWRITES = new Map<string, ReadonlySet<string>>([
    ["table", new Set(["div", "p", "span", "a", "ul", "ol", "section", "img", "h1", "h2"])],
    ["thead", new Set(["div", "p", "span", "a"])],
    ["tbody", new Set(["div", "p", "span", "a"])],
    ["tfoot", new Set(["div", "p", "span", "a"])],
    ["tr", new Set(["div", "p", "span", "a", "ul", "table"])]
]);

/**
Fragment and strict-mode emit nothing, so they occupy no index or path.
*/
const TRANSPARENT_TYPES: ReadonlySet<symbol> = new Set([Symbol.for("react.fragment"), Symbol.for("react.strict_mode")]);

/**
React 19 renamed the element tag from `react.element` to
`react.transitional.element`. Checking only the old name makes every node look
like a non-element, so the walk sees nothing and reports a clean page.
*/
const ELEMENT_TYPES: ReadonlySet<symbol> = new Set([Symbol.for("react.element"), Symbol.for("react.transitional.element")]);

/**
The element's `$$typeof` tag, which React 19 renamed but kept the shape of.

`React.JSX.Element` does not declare `$$typeof`, so this is read through a
narrow structural type from `unknown` rather than cast from the element. A cast
from `React.JSX.Element` to a shape carrying `$$typeof` is rejected outright,
and widening the argument to `ReactNode` instead -- which does cast -- throws
away the narrowing the walk depends on and puts the error somewhere else.
*/
function elementTagOf(node: unknown): symbol | null {
    if (node === null || typeof node !== "object") return null;
    const tag = (node as { $$typeof?: unknown }).$$typeof;
    return typeof tag === "symbol" ? tag : null;
}

function isReactElement(node: unknown): node is React.JSX.Element {
    const tag = elementTagOf(node);
    return tag !== null && ELEMENT_TYPES.has(tag);
}

function elementChildrenOf(node: React.JSX.Element): React.JSX.Element[] {
    const flat: React.JSX.Element[] = [];
    const push = (child: React.ReactNode): void => {
        if (Array.isArray(child)) {
            for (const nestedChild of child) {
                push(nestedChild);
            }
            return;
        }
        if (
            typeof child === "function" ||
            child === null ||
            child === undefined ||
            typeof child === "boolean" ||
            typeof child === "string" ||
            typeof child === "number"
        )
            return;
        const resolved = resolveForNesting(child);
        if (resolved === null) return;
        const tag = elementTagOf(resolved);
        if (tag !== null && TRANSPARENT_TYPES.has(tag)) {
            for (const c of elementChildrenOf(resolved)) flat.push(c);
            return;
        }
        flat.push(resolved);
    };
    push(node.props.children);
    return flat;
}

/**
Render a component far enough to see the elements it emits.

The Console is server-rendered, so a component is a function call with no hooks
to run and no state to lose. Without this the walk would never see the table
inside `DataTable` or the form inside `FilterBar`, and would report a clean
page having looked at almost none of it.
*/
function resolveForNesting(node: React.ReactNode): React.JSX.Element | null {
    if (!isReactElement(node)) return null;
    const type = node.type;
    if (typeof type !== "function") return node;
    try {
        const rendered = (type as (properties: unknown) => React.ReactNode)(node.props);
        // Narrowed here rather than widened at the call site. A component that
        // returned an array or a primitive used to be pushed as though it were an
        // element, and the walk then read `.props` off it; every component in this
        // tree returns one element or a fragment, so skipping the rest is both the
        // honest answer and the one that cannot throw.
        return isReactElement(rendered) ? rendered : null;
    } catch {
        return null;
    }
}

interface NestingOffence {
    readonly parent: string;
    readonly child: string;
    readonly chain: string;
}

/**
The nestings the parser rewrites, anywhere below `node`.

`ancestors` is the chain of enclosing tags and the entry point seeds it with the
node's own tag, because the root is a parent like any other. Seeding inside the
recursive function instead adds the root twice per level, and the doubled chain
reports nonsense like `tr > span` for a `<span>` inside a `<th>` -- a false
positive produced entirely by the walk, not by the markup.
*/
function nestingsBelow(node: React.JSX.Element, ancestors: readonly string[]): NestingOffence[] {
    const found: NestingOffence[] = [];
    for (const child of elementChildrenOf(node)) {
        const tag = typeof child.type === "string" ? child.type : null;
        if (tag === null) {
            found.push(...nestingsBelow(child, ancestors));
            continue;
        }
        const here = [...ancestors, tag];
        // Any open ancestor counts for these: the parser closes a `<p>` on meeting a
        // block start tag however deep the parser is inside it.
        const openAncestor = ancestors.findLast((parentTag) => PARSER_REWRITES.get(parentTag)?.has(tag));
        // Only the immediate parent counts for table structure.
        const directParent = ancestors.at(-1);
        const hoisted = directParent !== undefined && TABLE_STRUCTURE_REWRITES.get(directParent)?.has(tag) ? directParent : undefined;
        const offender = openAncestor ?? hoisted;
        if (offender !== undefined) {
            found.push({ parent: offender, child: tag, chain: here.join(" > ") });
            continue;
        }
        found.push(...nestingsBelow(child, here));
    }
    return found;
}

function parserRewritesIn(node: React.ReactNode): NestingOffence[] {
    if (!isReactElement(node)) return [];
    const rootTag = typeof node.type === "string" ? node.type : null;
    return nestingsBelow(node, rootTag === null ? [] : [rootTag]);
}

test("nothing on this page nests in a way the HTML parser rewrites", () => {
    // React #418 is "the server rendered HTML didn't match the client", which is
    // defined as the parser building a different tree than React did. That makes
    // it checkable without reproducing a hydration error: compare what React
    // builds against what the parser builds from the same markup.
    //
    // It is checkable, and it was checked. Chromium's DOMParser builds the tree
    // React built for all fourteen states of this page -- results and comparisons,
    // a run open, a trace open, a partial trace, every failed trace state, an
    // empty window and unreadable timestamps -- at 183 to 315 host elements each.
    // Invalid nesting is not what fires here.
    //
    // What this test keeps is that answer true. It walks the same tree with the
    // same fragment and text handling the comparison used, so a nesting the parser
    // would rewrite is caught before it ships rather than by a hydration warning
    // that says nothing about where.

    // The rules have to be able to fail this test, so they are shown to, on the
    // five nestings measured to be rewritten. A table of rules nothing exercises
    // is a comment that looks like a check.
    const element = (type: string, children: React.ReactNode): React.JSX.Element => React.createElement(type, null, children) as React.JSX.Element;
    const invalidCell = element("div", "x");
    const invalidRow = element("tr", invalidCell);
    const nestedInvalidTable = element("table", element("tbody", invalidRow));
    const preservedDefinitionList = element("dl", element("div", element("dt", "x")));
    const preservedInlineContent = element("div", element("p", element("span", "x")));
    const preservedCell = element("td", "x");
    const preservedRow = element("tr", preservedCell);
    const preservedBody = element("tbody", preservedRow);
    const preservedTableCell = element("table", preservedBody);
    const rewrites = [
        { parent: "p", child: "div", tree: element("p", element("div", "x")) },
        {
            parent: "p",
            child: "p",
            tree: element("p", ["a", element("p", "b")])
        },
        {
            parent: "table",
            child: "div",
            tree: element("table", element("div", "x"))
        },
        {
            parent: "tr",
            child: "div",
            tree: nestedInvalidTable
        },
        {
            parent: "a",
            child: "a",
            tree: element("a", element("a", "z"))
        }
    ];
    for (const sample of rewrites) {
        const hits = parserRewritesIn(sample.tree);
        assert.ok(
            hits.some((h) => h.parent === sample.parent && h.child === sample.child),
            `the rules must catch ${sample.parent} > ${sample.child}, or they catch nothing`
        );
    }
    // And the other direction: nesting the parser preserves is not a finding, even
    // where it breaks the content model. `<ul><div>` is not conforming and cannot
    // cause a mismatch; a rule that flagged it would be reported as a defect.
    for (const tree of [element("ul", element("li", "x")), preservedDefinitionList, preservedInlineContent, preservedTableCell]) {
        assert.deepEqual(parserRewritesIn(tree), [], "markup the parser preserves must not be reported");
    }

    const rows = Array.from({ length: 3 }, (_, index) => ({
        id: `run-${index}`,
        agentRole: "docs-researcher",
        promptName: "release-notes",
        model: "gemini-3.8-flash-high",
        metrics: [{ name: "tool_calls", value: 4, pass: true }],
        passed: true,
        timestamp: "2026-10-04T12:00:00.000Z",
        spanId: "4bf92f3577b34da6"
    }));
    const filters = evaluationsFilters();
    const span = {
        spanId: "4bf92f3577b34da6",
        parentSpanId: null,
        spanName: "gen_ai.client_operation",
        serviceName: "autodev-router",
        timestamp: "2026-10-04T12:00:00.000Z",
        durationNs: 1_000_000,
        statusCode: "OK"
    } as const;
    const observed = {
        kind: "observed",
        detail: {
            schema: "autodev-openlit-trace-detail-v1",
            traceId: "4bf92f3577b34da64bf92f3577b34da6",
            selectedSpanId: "4bf92f3577b34da6",
            partial: false,
            spans: [span]
        }
    } as const;

    const states: Readonly<Record<string, Partial<React.ComponentProps<typeof EvaluationsView>>>> = {
        "results, no selection": {},
        "results, run open": { selection: "run-0" },
        "results, page 2": { page: 2 },
        "results, filtered": { filters: { ...filters, outcome: "passed" } },
        "results, empty": { evaluations: [] },
        "results, unreadable times": {
            evaluations: rows.map((row) => ({ ...row, timestamp: "not-a-time" }))
        },
        comparisons: { tab: "comparisons" },
        "missing run": { selection: "run-absent" },
        "trace open": { spanId: "4bf92f3577b34da6", traceLookup: observed },
        "trace + run open": {
            selection: "run-0",
            spanId: "4bf92f3577b34da6",
            traceLookup: observed
        },
        "trace partial": {
            spanId: "4bf92f3577b34da6",
            traceLookup: {
                kind: "observed",
                detail: { ...observed.detail, partial: true }
            }
        },
        "trace not found": {
            spanId: "4bf92f3577b34da6",
            traceLookup: { kind: "not-found" }
        },
        "trace unauthorized": {
            spanId: "4bf92f3577b34da6",
            traceLookup: { kind: "unauthorized" }
        }
    };

    for (const [label, over] of Object.entries(states)) {
        const offences = parserRewritesIn(
            EvaluationsView({
                evaluations: rows,
                availableCount: 120,
                totalCount: 5000,
                truncated: true,
                filters,
                filterOptions: {
                    roles: ["docs-researcher"],
                    models: ["gemini-3.8-flash-high"],
                    prompts: ["release-notes"]
                },
                tab: "results",
                page: 1,
                ...over
            })
        );
        assert.deepEqual(
            offences,
            [],
            `${label}: the parser would move ${offences[0]?.parent ?? ""} > ${offences[0]?.child ?? ""} (${offences[0]?.chain ?? ""})`
        );
    }
});

test("every link whose destination is the history table names an element that is on the page", () => {
    // A fragment that matches nothing is a link that scrolls nowhere and moves the
    // keyboard nowhere, so it fails in the way that is hardest to notice: the page
    // still renders, the link still works, and the operator simply arrives at the
    // top of the document every time. Nothing in the markup says the destination
    // was missing.
    //
    // The invariant is per link: a fragment has to name an element on the page
    // that link *reaches*, read from the link's own query string. Checking against
    // the union of every state this page can be in is weaker than it looks and was
    // the defect this replaced -- see the note where the sweep runs. Three of the
    // links reach a state that is not the one rendered beside them -- a row link's
    // fragment is the drawer, which only exists once a run is open, and the trace
    // link's is a span row, which only exists once the trace is -- so each is
    // checked by rendering the state its href names.
    const spanId = "0123456789abcdef";
    const rows = Array.from({ length: 120 }, (_, index) => ({
        id: `run-${index}`,
        agentRole: "implementer",
        model: "m-1",
        metrics: [],
        passed: true,
        timestamp: "2026-10-04T12:00:00Z",
        spanId
    }));
    // A capture group is `string | undefined` under `noUncheckedIndexedAccess`, so
    // reading one needs a narrowing step rather than a cast: a cast would also
    // silence the case where the group simply did not participate, which is a
    // selector that stopped matching and not a value.
    const captured = (re: RegExp, markup: string): string[] =>
        markup
            .matchAll(re)
            .flatMap((match) => (match[1] === undefined ? [] : [match[1]]))
            .toArray();

    const listPage = renderEvaluations({
        evaluations: rows,
        page: 2,
        tab: "results",
        selection: "run-60",
        spanId,
        filters: evaluationsFilters()
    });
    // An observed trace for a given span, so a link that opens one is checked
    // against the state it asks for rather than against a failure it may or may
    // not have reached: the reader refuses a detail that does not contain the span
    // the URL names, so a link's fragment is only promised on the state where the
    // lookup came back.
    const observedTrace = (traceSpanId: string) =>
        ({
            kind: "observed",
            detail: {
                schema: "autodev-openlit-trace-detail-v1",
                traceId: `${traceSpanId}${traceSpanId}`,
                selectedSpanId: traceSpanId,
                partial: false,
                spans: [
                    {
                        spanId: traceSpanId,
                        parentSpanId: null,
                        spanName: "gen_ai.client_operation",
                        serviceName: "autodev-router",
                        timestamp: "2026-10-05T12:00:00.000Z",
                        durationNs: 1_000_000,
                        statusCode: "OK"
                    }
                ]
            }
        }) as const;

    const tracePage = renderEvaluations({
        evaluations: rows,
        tab: "results",
        spanId,
        traceLookup: observedTrace(spanId),
        filters: evaluationsFilters()
    });

    // The states an operator reaches by clicking, then the two that only a
    // hand-edited or shared URL reaches: the Comparisons tab with a run open and
    // with a trace open.
    const barePage = renderEvaluations({
        evaluations: rows,
        page: 2,
        tab: "results",
        filters: evaluationsFilters()
    });
    const comparisonsPage = renderEvaluations({
        evaluations: rows,
        tab: "comparisons",
        filters: evaluationsFilters()
    });
    const comparisonsSelectionsPage = renderEvaluations({
        evaluations: rows,
        tab: "comparisons",
        selection: "run-60",
        spanId,
        traceLookup: observedTrace(spanId),
        filters: evaluationsFilters()
    });
    const states = [barePage, listPage, tracePage, comparisonsPage, comparisonsSelectionsPage];

    // An href holds at most one `#`, so the split is done in code rather than with
    // `/([^"]*#[^"]*)/`: the two quantifiers there can exchange characters with each
    // other, which is both polynomial backtracking on a long attribute and a rule
    // the linter refuses. One capture over the whole value has neither problem.
    //
    // `&amp;` is decoded first because this sweep reads the hrefs out of markup
    // rather than off the page. Left escaped, `URLSearchParams` reads
    // `?tab=comparisons&amp;spanId=x` as a parameter named `amp;spanId`, so the
    // state a link reaches resolves with no span in it -- and the fragment check
    // then reports a dangling anchor for a link whose anchor is perfectly present.
    // That is not a hypothetical: it is what this sweep reported on its first run
    // over a link that was fine. Every href with two or more parameters carries the
    // escape, so only single-parameter links were ever read correctly.
    const fragmentHrefs = (markup: string): string[] =>
        captured(/href="([^"]*)"/g, markup)
            .map((href) => href.replaceAll("&amp;", "&"))
            .filter((href) => href.includes("#"));
    const fragments = states.flatMap(fragmentHrefs).map((href) => ({
        href,
        fragment: href.slice(href.indexOf("#") + 1)
    }));
    assert.ok(fragments.length >= 4, `expected the row, pager, close, back and trace links; got ${fragments.length}`);

    // Every fragment is checked against the state its own href names -- not against
    // the union of every state this page can be in, which is what this used to do
    // and which is exactly what hid the defect.
    //
    // The union could not have caught it. Every Results state carries
    // `evaluation-history`, so a link emitted on the *Comparisons* tab passed by
    // naming it, on a page that renders no such element. Measured in the browser
    // across all eight combinations of tab and the two selections, the drawer's
    // close link and the trace panel's back link both emitted
    // `/evaluations?tab=comparisons#evaluation-history` there: the browser scrolled
    // nowhere and left `document.activeElement` on `<body>`. That is the silent
    // arrival the fragment was added to remove, reproduced one tab over, and no
    // link on the page reaches those states by clicking -- which is why only a
    // sweep over the tab/selection matrix found it and three rounds of Results-only
    // states did not.
    //
    // The href is read with the module's own parsers, so the guard and the product
    // cannot disagree about what a URL means.
    //
    // The result is one id set *per state the destination can be in*, not a union
    // across them. This used to render `observedTrace(requestedSpan)` alone and
    // return its ids -- the same mistake as the union of states this guard
    // replaced, one level in, and it hid a defect of the same shape.
    //
    // The anchor used to sit on the "Selected" chip inside the *observed* panel,
    // so it existed only when the trace loaded. With the source answering 404 the
    // panel rendered its alert, carried no id at all, the fragment resolved to
    // nothing, and this guard passed -- because it only ever looked at the one
    // state where the id was present. Measured in Chromium: the browser stayed at
    // scrollY 0 with the failure callout 487px below at 1280 and 1137px below at
    // 390, so the operator landed at the top of the page and never saw the one
    // sentence explaining the failure.
    //
    // Unioning the states would hide it again -- the observed state supplies the
    // id for every state. So each state is checked on its own, and the anchor has
    // to be there in all of them: which state an operator lands in is the
    // *source's* decision, not theirs.
    const UNAVAILABLE_TRACE_LOOKUPS: ReadonlyArray<readonly [string, EvaluationTraceLookup]> = [
        ["not-configured", { kind: "not-configured" }],
        ["not-found", { kind: "not-found" }],
        ["unauthorized", { kind: "unauthorized" }],
        ["http-error", { kind: "http-error", status: 404 }],
        ["unavailable", { kind: "unavailable" }]
    ];

    const knownRowIds = new Set(rows.map((row) => row.id));
    const statesByDestinationKey = new Map<string, Map<string, Set<string>>>();

    const idsPerState = (href: string, fragment: string): Map<string, Set<string>> => {
        // The fragment comes off first: a link to the bare list carries no `?`, so
        // splitting on that alone leaves `#evaluation-history` glued to the path and
        // every such link reports as leaving the resource.
        const [withoutFragment = href] = href.split("#", 1);
        const [path, query] = withoutFragment.split("?", 2);
        assert.equal(path, "/evaluations", `the link ${href} leaves this resource`);
        const parameters: Record<string, string> = Object.fromEntries(new URLSearchParams(query ?? ""));
        const selection = singleQueryValue(parameters[EVALUATION_RESULT_PARAM]);
        const requestedSpan = singleQueryValue(parameters[EVALUATION_SPAN_PARAM]);
        const filters = parseEvaluationsFilters(parameters);
        const tab = resolveEvaluationsTab(parameters.tab);
        const page = resolveEvaluationsPage(parameters[EVALUATIONS_PAGE_PARAM]);

        // All fixture rows share identical fields apart from `id`, so valid row
        // links on the same `(tab, page, filters, spanId)` produce the exact same
        // set of target element IDs. Deduplicating them avoids hundreds of redundant
        // full-table SSR renders while still verifying every href's row ID exists.
        const selectionKey = selection === undefined ? "" : knownRowIds.has(selection) && !fragment.includes(selection) ? "__known_row__" : selection;
        const cacheKey = JSON.stringify([tab, page, filters, requestedSpan ?? "", selectionKey]);
        const cached = statesByDestinationKey.get(cacheKey);
        if (cached !== undefined) return cached;

        const shape = {
            evaluations: rows,
            filters,
            tab,
            page,
            ...(selection !== undefined && { selection })
        };

        const byState = new Map<string, Set<string>>();
        const collect = (label: string, properties: Record<string, unknown>): void => {
            const markup = renderEvaluations({ ...shape, ...properties });
            byState.set(label, new Set(captured(/id="([^"]+)"/g, markup)));
        };

        if (requestedSpan === undefined) {
            collect("no trace", {});
            statesByDestinationKey.set(cacheKey, byState);
            return byState;
        }
        for (const [label, lookup] of [["observed", observedTrace(requestedSpan)] as const, ...UNAVAILABLE_TRACE_LOOKUPS]) {
            collect(label, { spanId: requestedSpan, traceLookup: lookup });
        }
        statesByDestinationKey.set(cacheKey, byState);
        return byState;
    };

    for (const { href, fragment } of fragments) {
        assert.notEqual(fragment, "", `the link ${href} names no element`);
        for (const [label, ids] of idsPerState(href, fragment)) {
            assert.ok(ids.has(fragment), `${href} names id="${fragment}", which the page does not carry in its ${label} state`);
        }
    }

    // The named element must be able to take focus, or the keyboard half of the
    // fix is absent while the viewport half still measures correct.
    assert.match(listPage, /<h2 id="evaluation-history"[^>]*tabindex="-1"/, "the history heading is the arrival point, and takes focus");

    // The drawer is a different arrival point to a different element: naming it the
    // history heading would scroll the operator past the panel they just opened.
    assert.match(listPage, /id="evaluation-detail-drawer"[^>]*tabindex="-1"/, "the drawer is the row link's arrival point, and takes focus");
    assert.equal(
        listPage.includes('id="evaluation-history"') && listPage.includes('id="evaluation-detail-drawer"'),
        true,
        "the two anchors are distinct elements, not one id used twice"
    );

    // Direction, not just membership. Both ids exist either way, so every check
    // above is satisfied by wiring every link at the history heading -- which
    // scrolls the operator past the panel they just opened, the exact mistake the
    // constant's own comment describes. Mutation: pointing the row link at
    // `EVALUATIONS_HISTORY_ANCHOR_ID` passed all of it.
    // Read each link's whole opening tag rather than assuming `href` comes first.
    // The pager emits `aria-label` before `href`, so `/<a href="/` matches its
    // steps never and reports zero of them -- which reads as "the pager is gone"
    // rather than as a selector that is wrong.
    const hrefsOnLinks = (wanted: RegExp): string[] =>
        Array.from(listPage.matchAll(/<a\b[^>]*>/g), (match) => match[0])
            .filter((tag) => wanted.test(tag))
            .flatMap((tag) => captured(/href="([^"]*)"/g, tag));

    const rowLinks = hrefsOnLinks(/\?result=/);
    assert.ok(rowLinks.length > 0, "the history table links to its rows");
    for (const href of rowLinks) {
        assert.ok(href.endsWith("#evaluation-detail-drawer"), `${href} opens a run, so it names the drawer rather than the history heading`);
    }
    // And the other way round: a step along the list is not the drawer.
    const steps = hrefsOnLinks(/rel="(?:prev|next)"/);
    assert.ok(steps.length > 0, "the pager's steps are on this page");
    for (const href of steps) {
        assert.ok(href.endsWith("#evaluation-history"), `${href} moves along the list, so it names the history heading`);
    }

    // The links that mean "the top of the page" must not claim the history anchor.
    // Clearing filters changes the row set but puts the reader in front of the
    // stat cards that just changed; changing section does not move along the list
    // at all. Steering either past those would trade one wrong landing for another.
    // Rendered with a filter applied, because that is the only state in which the
    // clear link exists -- checking it on an unfiltered page would assert nothing.
    const narrowedPage = renderEvaluations({
        evaluations: rows,
        page: 2,
        tab: "results",
        filters: evaluationsFilters({ outcome: "passed" })
    });
    const clearHrefs = Array.from(narrowedPage.matchAll(/<a\b[^>]*>/gu), (match) => match[0])
        .filter((tag) => tag.includes('data-evaluations-clear="true"'))
        .flatMap((tag) => captured(/href="([^"]*)"/gu, tag));
    assert.ok(clearHrefs.length > 0, "the clear link has an href to read");
    for (const href of clearHrefs) {
        assert.equal(href.includes("#"), false, "clearing filters lands at the top of the page, where the counts are");
    }
    const sectionHrefs = Array.from(narrowedPage.matchAll(/<a\b[^>]*>/gu), (match) => match[0])
        .filter((tag) => tag.includes("data-tab-item="))
        .flatMap((tag) => captured(/href="([^"]*)"/gu, tag));
    assert.ok(sectionHrefs.length > 0, "the section links are on this page");
    for (const href of sectionHrefs) {
        assert.equal(href.includes("#"), false, `changing section is not moving along the list, so ${href} names no anchor`);
    }
});

test("a row link's arrival point survives the run not being in the view", () => {
    // The reachability sweep above cannot reach this state, and saying so is the
    // point of the test rather than a caveat on it. Every fragment it checks comes
    // from a link some page rendered, and a link only names a run that page found
    // -- so the destination it reconstructs always contains the run, always draws
    // the drawer, and the not-found callout is never rendered by the sweep at all.
    //
    // That is the state the defect lived in. A filter or the read's window can
    // exclude the very run a row link names, the page then answers with a callout
    // naming which of the reasons applied, and the link's fragment
    // `#evaluation-detail-drawer` resolved to nothing: measured in Chromium,
    // `main.scrollTop` 0 and `document.activeElement` on `<body>`, at 390 and at
    // 1280. The viewport happened to be roughly right because the callout renders
    // near the top -- which is exactly why the screenshot looked fine and the
    // measurement did not.
    //
    // So the sweep is left as it is and this asserts the one thing it cannot.
    const rows = [
        {
            id: "run-in-view",
            spanId: "4bf92f3577b34da6",
            agentRole: "implementer",
            promptName: "dry",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T09:48:00Z"
        }
    ];

    const notInView = renderEvaluations({
        evaluations: rows,
        tab: "results",
        selection: "run-not-in-view",
        filters: evaluationsFilters({ role: "architect" })
    });

    // The callout does render, and says which reason applied -- this is not a page
    // that silently ignored the request.
    assert.match(notInView, /Run run-not-in-view is not in this view\./);
    assert.match(notInView, /The filters in this view exclude it\./);
    assert.match(notInView, /data-detail-state="not-found"/);

    // The assertion that matters: the arrival point is there, and it takes focus.
    assert.match(
        notInView,
        /id="evaluation-detail-drawer"[^>]*tabindex="-1"/,
        "the callout is the row link's arrival point when there is no run to open"
    );

    // Still one element, not two. The drawer and the callout are chosen by one
    // ternary, so sharing the id cannot make `getElementById` ambiguous -- and an
    // id that resolved to two elements would break the arrival just as surely.
    assert.equal((notInView.match(/id="evaluation-detail-drawer"/g) ?? []).length, 1, "exactly one element carries the arrival id");

    // And the drawer, in the state that draws it, still carries it -- the two are
    // alternatives, so one appearing must not be at the other's expense.
    const inView = renderEvaluations({
        evaluations: rows,
        tab: "results",
        selection: "run-in-view",
        filters: evaluationsFilters()
    });
    assert.equal((inView.match(/id="evaluation-detail-drawer"/g) ?? []).length, 1, "the drawer carries the same arrival id when the run is in view");
    assert.match(inView, /data-feature="evaluation-detail"/, "the drawer is what renders in this state");
});

test("a page past the end clamps to the last page, however far past it is", async () => {
    // The defect this pins was between two layers that are each correct alone: the
    // URL layer resolved a well-formed page number, and the view clamped it to a
    // page that exists. Testing either half alone passes -- the view clamps
    // whatever page it is handed, so a view test never sees the URL layer's
    // decision. Only rendering the page proves the two agree, which is the only
    // level at which "a bookmark rewound to the top of the list" is expressible.
    //
    // The URL layer used to refuse any page of five digits or more and answer with
    // the first page instead, so `?page=99` clamped to the last page while
    // `?page=100000` silently became the first. One operator mistake, two answers.
    const originalFetch = fetch;
    process.env.AUTODEV_CONTROL_API_TOKEN = "evaluation-page-clamp-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    setGlobalFetch(async (input) => {
        if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
            return evaluationOperationResponse({
                schema: "autodev-control-evaluations-v1",
                source: "openlit_evaluation",
                readOnly: true,
                totalEvaluations: 120,
                truncated: false,
                evaluations: Array.from({ length: 120 }, (_, index) => ({
                    id: `run-${index}`,
                    agentRole: "worker",
                    model: "m-1",
                    metrics: [],
                    passed: index % 2 === 0,
                    timestamp: "2026-10-05T12:00:00.000Z"
                }))
            });
        }
        throw new Error(`Unexpected Evaluations page request: ${String(input)}`);
    });

    try {
        const render = async (query: Record<string, string>) => renderToStaticMarkup(await EvaluationsPage({ searchParams: Promise.resolve(query) }));

        const past = await render({ page: "100000" });
        assert.match(past, />101–120 of 120 in this view</, "a page six digits out is the same mistake as one two digits out");
        assert.match(past, /<span aria-current="page"[^>]*>3<\/span>/u);

        // The neighbouring shapes still resolve to themselves: this is a clamp, not
        // a rule that every page is the last one.
        const second = await render({ page: "2" });
        assert.match(second, />51–100 of 120 in this view</);
        assert.match(second, /<span aria-current="page"[^>]*>2<\/span>/u);
    } finally {
        setGlobalFetch(originalFetch);
    }
});

test("a page parameter that is not a page resolves to the first one", () => {
    // A page is an address. `?page=0`, `?page=-2`, `?page=1.5`, `?page=` and a
    // repeated `?page=2&page=3` are not addresses to any page, and resolving one
    // of them to an arbitrary page would show rows the URL never asked for.
    for (const value of [undefined, "", "0", "-2", "1.5", "abc", "1e3", " 2"]) {
        assert.equal(resolveEvaluationsPage(value as string | undefined), 1, `${JSON.stringify(value)} is not a page`);
    }
    assert.equal(resolveEvaluationsPage(["2", "3"]), 1, "a repeated page is two answers to one question");
    assert.equal(resolveEvaluationsPage("3"), 3);

    // How large a page is not a question this layer answers, and the distinction
    // matters: a page past the end of the read is clamped by whoever renders it,
    // which keeps the operator's place. Rejecting a long run of digits here
    // instead split one rule in two -- `?page=99` clamped to the last page, while
    // `?page=100000` silently became the first -- and the first page is the one
    // answer that contradicts the rule, silently, with nothing on the page to say
    // the request was discarded rather than clamped.
    for (const value of ["99", "100000", "9".repeat(64)]) {
        assert.equal(resolveEvaluationsPage(value), Number(value), `${value.length} digits is still a page, not a malformed one`);
    }
});

test("the run-time window narrows on UTC days, and names the runs it cannot place", () => {
    // Every other axis on this resource is categorical, so "which failures
    // happened on Tuesday" had no answer at all -- the read is capped at the most
    // recent thousand, and the only route to an older run was to page through
    // twenty pages of rows reading their timestamps.
    //
    // The bounds are UTC days and the ends are inclusive. `until` is exclusive at
    // the start of the next day rather than at midnight of the named one,
    // because "to 2026-10-05" that excluded everything on the fifth after its
    // first second, and the adjacent windows would have left that second in
    // neither.
    const rows = [
        {
            id: "before",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: false,
            timestamp: "2026-10-04T23:59:59Z"
        },
        {
            id: "first-second",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: false,
            timestamp: "2026-10-05T00:00:00Z"
        },
        {
            id: "last-second",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: false,
            timestamp: "2026-10-05T23:59:59Z"
        },
        {
            id: "after",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: false,
            timestamp: "2026-10-06T00:00:00Z"
        }
    ];
    const window = (from: string, until: string): EvaluationsFilters => ({
        outcome: "all",
        role: "",
        model: "",
        prompt: "",
        from,
        until
    });

    const oneDay = filterEvaluations(rows, window("2026-10-05", "2026-10-05"));
    assert.deepEqual(
        oneDay.results.map((row) => row.id),
        ["first-second", "last-second"],
        "a named day is the whole UTC day, both ends of it"
    );
    assert.equal(oneDay.unplaceable, 0);

    // Adjacent windows cover every instant exactly once rather than repeating or
    // losing the boundary between them.
    const split = [
        ...filterEvaluations(rows, window("2026-10-04", "2026-10-04")).results,
        ...filterEvaluations(rows, window("2026-10-05", "2026-10-05")).results,
        ...filterEvaluations(rows, window("2026-10-06", "2026-10-06")).results
    ];
    assert.deepEqual(
        split.map((row) => row.id),
        ["before", "first-second", "last-second", "after"],
        "no instant is left out or counted twice across adjacent windows"
    );

    // A row the window cannot place is counted and stated, never absorbed: the
    // target state forbids silently dropping a row and biasing the totals.
    const unplaceable = filterEvaluations(
        [
            ...rows,
            {
                id: "unreadable",
                agentRole: "worker",
                model: "m-1",
                metrics: [],
                passed: false,
                timestamp: "whenever it was"
            }
        ],
        window("2026-10-05", "2026-10-05")
    );
    assert.equal(unplaceable.unplaceable, 1);
    assert.equal(
        unplaceable.results.some((row) => row.id === "unreadable"),
        false
    );
    // With no bound set there is nothing to place, so nothing can be unplaceable.
    assert.equal(filterEvaluations(rows, window("", "")).unplaceable, 0, "an unbounded filter never has to place a row");
});

test("a window the operator cannot have meant narrows nothing", () => {
    // `2026-02-31` matches a date's shape and is not a date; `Date.parse` rolls it
    // to March 3rd, which would quietly start the window three days late. A bound
    // that cannot be read is treated as unset rather than guessed at, and the
    // control renders empty so it cannot display a date the filter ignores.
    for (const value of ["", "2026-13-01", "2026-02-31", "2026-2-3", "yesterday"]) {
        const parsed = parseEvaluationsFilters({ from: value });
        assert.equal(parsed.from, "", `${JSON.stringify(value)} is not a UTC day`);
    }
    assert.equal(parseEvaluationsFilters({ from: "2026-02-28" }).from, "2026-02-28");
    assert.equal(parseEvaluationsFilters({ from: ["2026-02-28", "2026-03-01"] }).from, "", "two values for one key is not one answer");

    // Both ends travel through every link on the page.
    const narrowed = parseEvaluationsFilters({
        outcome: "failed",
        role: "worker",
        from: "2026-10-01",
        until: "2026-10-05"
    });
    assert.ok(hasActiveFilters(narrowed));
    assert.equal(evaluationsTabHref(narrowed, "results"), "/evaluations?outcome=failed&role=worker&from=2026-10-01&until=2026-10-05");
    assert.equal(
        hasActiveFilters(parseEvaluationsFilters({ from: "2026-10-01" })),
        true,
        "a window alone is a narrowed view, so the clear affordance offers itself"
    );
});

test("each filter axis still offers its own values while one of them is chosen", () => {
    // Faceting has two halves, and only one was pinned. Narrowing one axis must
    // narrow the *other* axes' offers, so the two already had tests. But an axis
    // must also ignore its own choice: selecting `role=architect` has to leave
    // `browser-tester` and `planner` in the role dropdown, because that dropdown
    // is how an operator changes the role back.
    //
    // Nothing tested that, and it is invisible to the property the neighbouring
    // test asserts -- every offered value leading somewhere still holds when the
    // offers are only the one already chosen. Replacing the faceted scope with
    // the whole filter set, so each axis collapses onto its own selection, passed
    // the suite at 396/396 while leaving a filter control that could only ever
    // re-select what it already had.
    const rows = [
        {
            id: "a",
            agentRole: "architect",
            promptName: "migration-plan",
            model: "opus",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T09:00:00Z"
        },
        {
            id: "b",
            agentRole: "architect",
            promptName: "migration-plan",
            model: "opus",
            metrics: [],
            passed: false,
            timestamp: "2026-10-05T10:00:00Z"
        },
        {
            id: "c",
            agentRole: "browser-tester",
            promptName: "smoke-check",
            model: "sonnet",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T11:00:00Z"
        }
    ] as const;
    const filters = (over: Partial<Parameters<typeof filterOptionsFor>[1]> = {}): Parameters<typeof filterOptionsFor>[1] => ({
        outcome: "all",
        role: "",
        model: "",
        prompt: "",
        from: "",
        until: "",
        ...over
    });

    // Each axis, choosing one of its own values, still offers every value of
    // itself that the window holds.
    assert.deepEqual(
        filterOptionsFor(rows, filters({ role: "architect" })).roles,
        ["architect", "browser-tester"],
        "a chosen role leaves the other roles in the role dropdown"
    );
    assert.deepEqual(
        filterOptionsFor(rows, filters({ model: "opus" })).models,
        ["opus", "sonnet"],
        "a chosen model leaves the other models in the model dropdown"
    );
    assert.deepEqual(
        filterOptionsFor(rows, filters({ prompt: "migration-plan" })).prompts,
        ["migration-plan", "smoke-check"],
        "a chosen prompt leaves the other prompts in the prompt dropdown"
    );

    // And both halves together, because the point of ignoring the axis's own
    // filter is that the *other* filters still narrow what it offers.
    assert.deepEqual(
        filterOptionsFor(rows, filters({ role: "architect", model: "opus" })).roles,
        ["architect"],
        "narrowed by the model, the role dropdown offers only roles that ran on it"
    );
});

test("the filter bar only offers combinations that exist", () => {
    // The options were computed once over the whole fetched window with the
    // filters ignored, and the measured consequence was that they never moved:
    // narrowing to one role still offered every model, so a quarter of the offered
    // combinations produced no rows. On a window that excluded everything the bar
    // offered fifteen values that each led to the same empty page -- and then the
    // page reported "No results in this view" for a combination it had just
    // invited the operator to pick.
    const rows = [
        {
            id: "a",
            agentRole: "architect",
            promptName: "migration-plan",
            model: "opus",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T09:00:00Z"
        },
        {
            id: "b",
            agentRole: "architect",
            promptName: "migration-plan",
            model: "opus",
            metrics: [],
            passed: false,
            timestamp: "2026-10-05T10:00:00Z"
        },
        {
            id: "c",
            agentRole: "browser-tester",
            promptName: "smoke-check",
            model: "sonnet",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T11:00:00Z"
        },
        {
            id: "d",
            agentRole: "planner",
            model: "opus",
            metrics: [],
            passed: true,
            timestamp: "2026-10-04T11:00:00Z"
        }
    ];
    const filters = (over: Partial<EvaluationsFilters>): EvaluationsFilters => ({
        outcome: "all",
        role: "",
        model: "",
        prompt: "",
        from: "",
        until: "",
        ...over
    });

    // Every offered value must lead somewhere: re-filter with each option and
    // require rows.
    for (const scope of [
        filters({}),
        filters({ role: "architect" }),
        filters({ role: "architect", prompt: "migration-plan" }),
        filters({ model: "sonnet" })
    ]) {
        const options = filterOptionsFor(rows, scope);
        const combinations: readonly (readonly [string, string])[] = [
            ...options.roles.map((role) => ["role", role] as const),
            ...options.models.map((model) => ["model", model] as const),
            ...options.prompts.map((prompt) => ["prompt", prompt] as const)
        ];
        for (const [axis, value] of combinations) {
            const narrowed = filterEvaluations(rows, filters({ ...scope, [axis]: value }));
            assert.ok(narrowed.results.length > 0, `${axis}=${value} under ${JSON.stringify(scope)} offers no rows`);
        }
    }

    // Narrowing one axis must narrow the others' offers: an architect never ran on
    // sonnet, so offering it would be offering an empty result.
    assert.deepEqual(filterOptionsFor(rows, filters({ role: "architect" })).models, ["opus"]);
    assert.deepEqual(filterOptionsFor(rows, filters({ model: "sonnet" })).roles, ["browser-tester"]);

    // The window is an axis like any other.
    assert.deepEqual(
        filterOptionsFor(rows, filters({ from: "2026-10-05" })).roles,
        ["architect", "browser-tester"],
        "a window that excludes a day excludes that day's roles from the offers"
    );

    // An empty view offers nothing, because there is nothing to narrow on.
    const empty = filterOptionsFor(rows, filters({ from: "2030-01-01" }));
    assert.deepEqual(empty.roles, []);
    assert.deepEqual(empty.models, []);
    assert.deepEqual(empty.prompts, []);

    // The axis's own selection survives, so changing another axis cannot silently
    // change the one already chosen.
    const stranded = filterOptionsFor(rows, filters({ role: "architect", prompt: "does-not-exist" }));
    assert.ok(stranded.roles.includes("architect"), "the selected role stays offered even when nothing matches it");

    // A prompt-less row matches any prompt filter but contributes no prompt option.
    assert.equal(filterOptionsFor(rows, filters({})).prompts.includes(""), false);
});

test("a run that reports no prompt is counted, not hidden", () => {
    // Measured in Chromium: `?prompt=release-notes` rendered 35 rows of which 17
    // read "No prompt", directly under a filter bar saying "Prompt:
    // release-notes". The inclusion is deliberate -- a row that named no prompt is
    // not evidence it ran under another one, so dropping it would report less
    // history than the source holds -- but it was silent, so the view contradicted
    // itself in one viewport. The rule stays; the page now states it.
    const rows = [
        {
            id: "named",
            agentRole: "architect",
            promptName: "release-notes",
            model: "opus",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T09:00:00Z"
        },
        {
            id: "absent",
            agentRole: "architect",
            model: "opus",
            metrics: [],
            passed: false,
            timestamp: "2026-10-05T09:01:00Z"
        },
        {
            // The wire validated `prompt_name` as optional without checking the
            // optional value, so an empty string reaches the view typed as a string.
            id: "blank",
            agentRole: "architect",
            promptName: "",
            model: "opus",
            metrics: [],
            passed: null,
            timestamp: "2026-10-05T09:02:00Z"
        },
        {
            id: "whitespace",
            agentRole: "architect",
            promptName: " ".repeat(3),
            model: "opus",
            metrics: [],
            passed: null,
            timestamp: "2026-10-05T09:03:00Z"
        },
        {
            id: "other-prompt",
            agentRole: "architect",
            promptName: "smoke-check",
            model: "opus",
            metrics: [],
            passed: false,
            timestamp: "2026-10-05T09:04:00Z"
        }
    ];
    const filters = (over: Partial<EvaluationsFilters>): EvaluationsFilters => ({
        outcome: "all",
        role: "",
        model: "",
        prompt: "",
        from: "",
        until: "",
        ...over
    });

    const narrowed = filterEvaluations(rows, filters({ prompt: "release-notes" }));
    assert.deepEqual(
        narrowed.results.map((row) => row.id),
        ["named", "absent", "blank", "whitespace"],
        "every run that named no prompt still matches; only another prompt excludes"
    );
    assert.equal(narrowed.promptless, 3, "all three spellings of 'no prompt' are counted, not just the absent field");
    assert.equal(filterEvaluations(rows, filters({})).promptless, 0, "with no prompt filter there is no inclusion to explain");

    // Nothing unreadable is offered as a value an operator could select.
    assert.deepEqual(
        filterOptionsFor(rows, filters({})).prompts,
        ["release-notes", "smoke-check"],
        "a blank prompt name is not a prompt an operator can narrow on"
    );

    // The cell and the caveat read from the same predicate, so a blank prompt
    // cannot render as an empty cell above a count that says it has one.
    const html = renderEvaluations({
        evaluations: narrowed.results,
        filterOptions: filterOptionsFor(rows, filters({ prompt: "release-notes" })),
        filters: filters({ prompt: "release-notes" }),
        promptless: narrowed.promptless
    });
    assert.match(html, /data-evaluations-promptless="3"/);
    assert.match(html, /3 runs report no prompt and therefore match any prompt filter/, "the count is stated where the filter that caused it is set");
    assert.equal(html.match(/No prompt/g)?.length, 3, "each counted row shows why it is in the view");

    // Nothing to explain, nothing rendered.
    assert.doesNotMatch(
        renderEvaluations({
            evaluations: narrowed.results,
            filters: filters({ prompt: "release-notes" })
        }),
        /data-evaluations-caveats/,
        "an unremarkable view states nothing"
    );
});

test("what the view could not include is stated under the filter bar", () => {
    // Two filters admit rows the operator did not ask for, and both are said out
    // loud in one block. The block sits directly under the controls that produced
    // it rather than beside the counts: each sentence explains a filter the
    // operator just used, and a caveat about a filter belongs where the filter is.
    const rows = [
        {
            id: "placed",
            agentRole: "worker",
            promptName: "dry",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T09:00:00Z"
        },
        {
            id: "no-prompt",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T09:01:00Z"
        },
        {
            id: "unreadable",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "whenever it was"
        }
    ];

    const html = renderEvaluations({
        evaluations: rows.filter((row) => row.id === "placed"),
        filters: {
            outcome: "all",
            role: "",
            model: "",
            prompt: "dry",
            from: "2026-10-05",
            until: "2026-10-05"
        },
        unplaceable: 1,
        promptless: 1
    });

    assert.match(html, /1 run reports no readable run time and cannot be placed in this time window/);
    assert.match(html, /1 run reports no prompt and therefore match any prompt filter/);
    assert.ok(
        html.indexOf("data-evaluations-caveats") < html.indexOf("Retained results"),
        "the caveats sit with the filters, above the counts they qualify"
    );
});

test("every section heading on this page sits one level below the page title", () => {
    // A page is navigable by its headings, and an outline that skips a level is
    // an outline whose structure does not match the page. The results tab carried
    // "Evaluation history" as an h2 and the drawer "Trace detail" as an h2, but
    // the comparisons tab's two sections were h3 with nothing between them and the
    // h1 -- so moving by heading on that tab read "Evaluations" and then two
    // headings whose parent section did not exist.
    const rows = [
        {
            id: "run-0",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T12:00:00Z"
        }
    ];

    // Walk the rendered outline and fail on any jump of more than one level.
    const outlineOf = (html: string) =>
        Array.from(html.matchAll(/<h([1-6])\b[^>]*>(.*?)<\/h\1>/gu), (match) => ({
            level: Number(match[1]),
            text: (match[2] ?? "").replaceAll(/<[^>]*>/gu, "").trim()
        }));

    for (const [label, query] of [
        ["results", {}],
        ["comparisons", { tab: "comparisons" }],
        ["a run selected", { result: "run-0" }]
    ] as const) {
        const html = renderEvaluations({
            evaluations: rows,
            filters: {
                outcome: "all",
                role: "",
                model: "",
                prompt: "",
                from: "",
                until: ""
            },
            ...query
        });

        const outline = outlineOf(html);
        // Start from the page's own title, which the view does not render; the view
        // is rendered inside a page that supplies it.
        const withTitle: { level: number; text: string }[] = [{ level: 1, text: "the page title" }, ...outline];
        for (let index = 1; index < withTitle.length; index += 1) {
            const previous = withTitle[index - 1]!;
            const current = withTitle[index]!;
            assert.ok(
                current.level - previous.level <= 1,
                `${label}: h${previous.level} "${previous.text}" -> h${current.level} "${current.text}" skips a level`
            );
        }
    }
});

test("every history row names its run for assistive technology", () => {
    // The visible text of a row's link is the agent role, and roles repeat. A
    // fifty-row page over six roles announced six words fifty times, so a
    // non-sighted operator moving through the history could not tell the runs
    // apart -- while the trace link in the same row announced
    // "View trace for evaluation <id>" and did. The two links disagreed about how
    // much a run needs to be named.
    const roles = ["docs-researcher", "browser-tester", "code-reviewer", "architect"];
    const rows = roles.flatMap((role, group) =>
        Array.from({ length: 3 }, (_, index) => ({
            id: `run-${group}-${index}`,
            agentRole: role,
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T12:00:00Z"
        }))
    );

    const html = renderEvaluations({ evaluations: rows });
    const names = Array.from(html.matchAll(/aria-label="([^"]*)"[^>]*data-evaluation-result-id="([^"]*)"/gu), (match) => match[1]);

    assert.equal(names.length, rows.length, "every row's link is named");
    assert.equal(new Set(names).size, rows.length, `every run is named distinctly, got ${new Set(names).size} names for ${rows.length} rows`);
    // The naming matches the row's other link rather than replacing the visible
    // text: the role is still what a sighted reader sees, and it is also in the
    // name -- a stated name replaces the control's own content, so a name that
    // left the role out would have taken it away from a screen reader as well.
    assert.match(html, /aria-label="docs-researcher: Open detail for evaluation run-0-0"/);
    assert.match(html, />docs-researcher</);
});

test("a window whose own bounds exclude every instant says so", () => {
    // `?from=2026-10-06&until=2026-10-05` names a later start than end, so it
    // holds no instants at all -- knowable from the URL, with no read involved.
    // It used to render as an ordinary empty result and be answered with the same
    // "clear or widen" any narrow window gets, which is advice that cannot work
    // until the operator also moves the other bound. The two date controls
    // cross-link with min/max, so the picker refuses to produce this; the URL is
    // hand-edited, bookmarked and shared, so it arrives anyway.
    const filters = (from: string, until: string): EvaluationsFilters => ({
        outcome: "all",
        role: "",
        model: "",
        prompt: "",
        from,
        until
    });

    const inverted = renderEvaluations({
        evaluations: [],
        filters: filters("2026-10-06", "2026-10-05")
    });
    assert.match(inverted, /data-evaluations-contradictory-window="true"/);
    assert.match(inverted, /From 2026-10-06 is after To 2026-10-05/, "the sentence names which bound to move");
    // It qualifies the empty state rather than replacing it: the history is still
    // empty and still says so.
    assert.match(inverted, /No evaluation results match these filters/);

    // The shapes that are empty for an ordinary reason must stay quiet, or the
    // sentence becomes noise and an operator stops reading the block. A single day,
    // a wide window and a window with one bound on its own are all valid.
    for (const [from, until] of [
        ["2026-10-05", "2026-10-05"],
        ["2026-10-01", "2026-10-31"],
        ["2026-10-05", ""],
        ["", "2026-10-05"],
        ["", ""]
    ] as const) {
        assert.doesNotMatch(
            renderEvaluations({ evaluations: [], filters: filters(from, until) }),
            /data-evaluations-contradictory-window/,
            `from=${from} until=${until} is a window, not a contradiction`
        );
    }
});

test("a window older than the bounded read is not an empty history", () => {
    // Measured in Chromium: `?from=2020-01-01&until=2020-12-31` rendered "No
    // evaluation results match these filters" against a store holding five
    // thousand rows, because the read is capped and only ever fetched the most
    // recent slice. That is the target state's "must not be represented as a
    // successful empty result set" in the form it forbids: an incomplete read
    // answering a question it never read. The time window made it reachable, so
    // the time window is where it gets answered.
    const rows = [
        {
            id: "recent",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T09:31:00Z"
        },
        {
            id: "newest",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T11:02:00Z"
        },
        {
            // No readable run time, so it cannot date the read.
            id: "unreadable",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "whenever it was"
        }
    ];
    const filters = (over: Partial<EvaluationsFilters>): EvaluationsFilters => ({
        outcome: "all",
        role: "",
        model: "",
        prompt: "",
        from: "",
        until: "",
        ...over
    });

    // Older than everything the read holds, and the read was capped: the window
    // is outside what the page ever saw. `until` is exclusive at the next day's
    // midnight, so the fourth is the last day the window can name without
    // reaching the oldest run the read holds.
    const gap = unreadWindow(rows, filters({ until: "2026-10-04" }), true);
    assert.deepEqual(gap, { oldestReadAt: Date.parse("2026-10-05T09:31:00Z") });
    assert.deepEqual(filterEvaluations(rows, filters({ until: "2026-10-04" })).results, [], "which is exactly why the empty result was misleading");

    // Three ways this must stay quiet, or the page cries wolf on a window it did
    // read: an untruncated read is the whole store, a window with no end may span
    // the boundary, and a window in the future passes over the read entirely.
    assert.equal(
        unreadWindow(rows, filters({ until: "2026-10-04" }), false),
        undefined,
        "an untruncated read is the whole store, so an empty window really is empty"
    );
    assert.equal(unreadWindow(rows, filters({ from: "2020-01-01" }), true), undefined, "a window with no end may still reach into the read");
    assert.equal(unreadWindow(rows, filters({ from: "2030-01-01" }), true), undefined, "a future window is honestly empty: the read covered it");
    // The boundary itself: a window whose last day is the day the oldest read run
    // falls in reaches that run.
    assert.equal(
        unreadWindow(rows, filters({ until: "2026-10-05" }), true),
        undefined,
        "a window that reaches the oldest run the read holds was read"
    );

    const html = renderEvaluations({
        evaluations: [],
        availableCount: 3,
        totalCount: 5000,
        truncated: true,
        filters: filters({ until: "2026-10-04" }),
        oldestReadAt: gap?.oldestReadAt
    });
    assert.match(html, /data-evaluations-unread-window="\d+"/);
    assert.match(
        html,
        /Runs before <time dateTime="2026-10-05T09:31:00\.000Z">2026-10-05 09:31:00 UTC<\/time> were never read/,
        "the boundary is the oldest run the read holds, in the Run Time column's own format"
    );
    assert.match(html, /the read holds the most recent 3 of 5000 retained results/);
    assert.match(html, /this view is empty because it was not read, not because nothing ran/);
});

test("a run a link asked for and the page cannot show says so", () => {
    // The trace selection has five named states for every way a lookup can come
    // back empty. The run selection had none: a `?result=` that resolved to nothing
    // rendered the same page as no selection at all, so a link silently did
    // nothing. The lookup is over the narrowed window, which makes a filter the
    // commonest cause -- a bookmarked run plus a filter that excludes it used to
    // render an ordinary-looking list, as if the run had never been asked for.
    const rows = [
        {
            id: "run-1",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T09:00:00Z"
        }
    ];
    const filters = (over: Partial<EvaluationsFilters>): EvaluationsFilters => ({
        outcome: "all",
        role: "",
        model: "",
        prompt: "",
        from: "",
        until: "",
        ...over
    });

    // Filtered out: named as such, with the one-click way out.
    const narrowed = renderEvaluations({
        evaluations: [],
        availableCount: 120,
        totalCount: 5000,
        truncated: true,
        filters: filters({ outcome: "failed" }),
        selection: "run-1"
    });
    assert.match(narrowed, /data-detail-state="not-found"/);
    assert.match(narrowed, /Run run-1 is not in this view/);
    assert.match(narrowed, /The filters in this view exclude it/);
    assert.match(
        narrowed,
        /The read holds the most recent 120 of 5000 retained results/,
        "the capped read is named too, because it is a second reason the run is absent"
    );
    assert.match(
        narrowed,
        /href="\/evaluations\?result=run-1"[^>]*>Clear the filters and look for it in the whole retained history/,
        "the way out is one click, and it goes to the run the callout is about"
    );

    // No filters and an untruncated read: there is exactly one reason left to give.
    const plain = renderEvaluations({
        evaluations: rows,
        filters: filters({}),
        selection: "nope"
    });
    assert.match(plain, /The retained history holds no run with that id/);
    assert.doesNotMatch(plain, /Clear the filters and look for it/, "nothing was filtered, so there is nothing to clear");
    assert.doesNotMatch(plain, /The read holds the most recent/);

    // The run the link names still opens, and still keeps the filters.
    const found = renderEvaluations({
        evaluations: rows,
        filters: filters({ outcome: "passed" }),
        selection: "run-1"
    });
    assert.doesNotMatch(found, /not in this view/);
    assert.match(found, /run-1/);

    // No selection, no complaint: an ordinary list is not a missing run.
    assert.doesNotMatch(renderEvaluations({ evaluations: rows, filters: filters({}) }), /not in this view/);
});

test("the retained-results card counts the store, not the window and not the filter", () => {
    // The card used to read `evaluations.length` under the title "Total
    // Evaluations" -- the same lie the filter bar sentence was rewritten to stop
    // telling, one row below it. Filtered it reported a handful as the total;
    // capped it reported the window as the whole table. The value is the store's
    // own size and the subtitle states the relationship to what is on screen, so
    // the number and the sentence cannot disagree about either figure.
    const rows = [
        {
            id: "run-1",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-04T12:00:00Z"
        },
        {
            id: "run-2",
            agentRole: "worker",
            model: "m-1",
            metrics: [],
            passed: false,
            timestamp: "2026-10-04T12:01:00Z"
        }
    ];

    const capped = renderEvaluations({
        evaluations: rows,
        availableCount: 2,
        totalCount: 5000,
        truncated: true
    });
    assert.match(capped, /Retained results/);
    // 5000 is the store; 2 is what is on screen, and the card says which is which.
    assert.match(capped, /5000<\/span>|>5000</);
    assert.match(capped, /the most recent 2 in this view/);

    // Filtered, the card's number is still the store's, and the subtitle is what
    // says three of them are on screen -- rather than a card reading "3" under
    // the word "Total".
    const narrowed = renderEvaluations({
        evaluations: [rows[1]!],
        availableCount: 2,
        totalCount: 5000,
        truncated: true,
        filters: {
            outcome: "failed",
            role: "",
            model: "",
            prompt: "",
            from: "",
            until: ""
        }
    });
    assert.match(narrowed, /1 of the most recent 2 in this view/);
    assert.equal(narrowed.includes("Total Evaluations"), false);
});

test("fetchEvaluations rejects a response that will not say whether it is capped", async () => {
    // Without `truncated` the consumer has to infer the bound by comparing
    // `totalEvaluations` to `evaluations.length`, and a consumer that forgets
    // renders the cap as the whole history. The field is required so the inference
    // has nowhere to happen.
    const base = {
        schema: "autodev-control-evaluations-v1",
        source: "openlit_evaluation",
        readOnly: true,
        totalEvaluations: 5000,
        evaluations: []
    };

    const withoutFlag: typeof fetch = async () => evaluationOperationResponse(base);
    const rejected = await fetchEvaluations({ baseUrl: "http://127.0.0.1:4101", serviceToken: "t" }, { fetchImpl: withoutFlag });
    assert.equal(rejected.kind, "invalid-response");
    if (rejected.kind === "invalid-response") {
        assert.equal(rejected.code, "autodev_control_api_invalid_evaluations_response");
        assert.match(rejected.message, /autodev-control-evaluations-v1/);
        // The code is the only thing an operator has to search with, so it has to
        // name the read that failed. This one reported `..._catalog_response` --
        // a code for a resource this read is not -- shared with five other reads.
        assert.match(rejected.code, /evaluations/, "an invalid Evaluations read is reported as an Evaluations read");
    }

    const withFlag: typeof fetch = async () => evaluationOperationResponse({ ...base, truncated: true });
    const accepted = await fetchEvaluations({ baseUrl: "http://127.0.0.1:4101", serviceToken: "t" }, { fetchImpl: withFlag });
    assert.equal(accepted.kind, "ok");
    if (accepted.kind !== "ok") {
        return;
    }

    assert.equal(accepted.data.totalEvaluations, 5000);
    assert.equal(accepted.data.truncated, true);
});

test("fetchEvaluations rejects a response whose size claims contradict its rows", async () => {
    // `truncated` being present is not the same as it being right. The envelope
    // makes two claims about how much exists -- `totalEvaluations` and `truncated` --
    // and the view renders each as a different fact: the retained-results card
    // shows the total, and the card's own subtitle and the pager describe the
    // window. When the claims contradict the rows they ship with, those two
    // renderings disagree in a way no operator can resolve from the page.
    //
    // A total below the row count is the loud one, and it was reachable: the card
    // rendered "1" with the subtitle "the most recent 120 in this view" -- a
    // denominator smaller than its own numerator, which is the target state's
    // "biasing displayed totals" with nothing on screen saying the numbers are
    // wrong. The Runtime cannot produce it (`totalEvaluations` is the table's own
    // size), so it is unreadable evidence rather than a surprising store.
    //
    // `truncated: false` over a total larger than the rows is the same defect told
    // quietly: a capped window describing itself as the whole history, which is
    // the one thing the field exists to prevent. The Runtime derives the flag with
    // this exact comparison, so requiring the same one here cannot reject a
    // response this Runtime produced.
    const row = (id: string) => ({
        id,
        agentRole: "orchestrator",
        promptName: "dry",
        model: "gpt-5.6-terra",
        metrics: [{ name: "relevance", value: 0.95, pass: true }],
        passed: true,
        timestamp: "2026-10-05T12:00:00.000Z"
    });
    const envelope = (totalEvaluations: number, isTruncated: boolean, evaluations: unknown[]) => ({
        schema: "autodev-control-evaluations-v1",
        source: "openlit_evaluation",
        readOnly: true,
        totalEvaluations,
        truncated: isTruncated,
        evaluations
    });
    const read = async (body: unknown) =>
        fetchEvaluations(
            { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" },
            { fetchImpl: (async () => evaluationOperationResponse(body)) as typeof fetch }
        );

    for (const [what, body] of [
        ["a total smaller than the rows it totals", envelope(1, false, [row("a"), row("b")])],
        ["a window that will not say it is capped", envelope(5000, false, [])]
    ] as const) {
        const rejected = await read(body);
        assert.equal(rejected.kind, "invalid-response", `${what} must not reach the view`);
        if (rejected.kind === "invalid-response") {
            assert.equal(rejected.code, "autodev_control_api_invalid_evaluations_response", `${what} is reported as a malformed Evaluations read`);
        }
    }

    // The two consistent shapes, so the rejections above are not just a stricter
    // rule with nothing behind it.
    for (const [total, truncated, count] of [
        [1, false, 1],
        [5000, true, 0]
    ] as const) {
        const ok = await read(
            envelope(
                total,
                truncated,
                Array.from({ length: count }, (_, index) => row(`r${index}`))
            )
        );
        assert.equal(ok.kind, "ok", `total ${total}, truncated ${truncated} is consistent`);
    }

    // Page level, because the boundary alone does not say what an operator sees.
    // The target state's rule for this resource is that an unreadable source is
    // never represented as a successful empty result: the page has to render the
    // failure, with no retained-results card and no run table beside it.
    const originalFetch = fetch;
    process.env.AUTODEV_CONTROL_API_TOKEN = "evaluations-total-test-token";
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    setGlobalFetch((async (input: RequestInfo | URL) => {
        const url = String(input);
        if (fetchInputUrl(input).endsWith(EVALUATIONS_OPERATION_PATH)) {
            return evaluationOperationResponse(envelope(1, false, [row("a"), row("b")]));
        }
        throw new Error(`Unexpected Evaluations page request: ${url}`);
    }) as typeof fetch);

    try {
        const markup = renderToStaticMarkup(await EvaluationsPage({}));
        assert.match(
            markup,
            /data-error-code="autodev_control_api_invalid_evaluations_response"/,
            "the page reports the contradictory envelope instead of rendering it"
        );
        assert.doesNotMatch(markup, /Retained results/, "a rejected read states no retained-results card, rather than stating zero");
        assert.doesNotMatch(
            markup,
            /No evaluation results match these filters/,
            "and it is not the successful empty result the target state forbids"
        );
    } finally {
        setGlobalFetch(originalFetch);
    }
});

test("a timestamp is never stamped with an offset the source did not write", () => {
    // The two tables on this resource rendered a timestamp two different ways --
    // the history table matched a regex, the trace table sliced the raw string --
    // and both appended a `Z` the source never had to contain. A span stamped
    // `+02:00` rendered as `09:31:00Z`: the same clock reading under a zone label
    // it was not in, which is a claim about the data rather than about formatting.
    // The wire only requires a timestamp to parse -- the trace validator checks
    // `Date.parse`, the evaluation validator only `typeof === "string"` -- so an
    // offset, a date-only value and an unreadable one all reach the view intact.
    const spanId = "0123456789abcdef";
    const trace = (timestamp: string): string =>
        renderEvaluations({
            evaluations: [],
            filters: {
                outcome: "all",
                role: "",
                model: "",
                prompt: "",
                from: "",
                until: ""
            },
            traceLookup: {
                kind: "observed",
                detail: {
                    schema: "autodev-openlit-trace-detail-v1",
                    traceId: "0123456789abcdef0123456789abcdef",
                    selectedSpanId: spanId,
                    partial: false,
                    spans: [
                        {
                            spanId,
                            parentSpanId: null,
                            spanName: "gen_ai.client_operation",
                            serviceName: "autodev-router",
                            timestamp,
                            durationNs: 1_250_000,
                            statusCode: "OK"
                        }
                    ]
                }
            }
        });
    const run = (timestamp: string): string =>
        renderEvaluations({
            evaluations: [
                {
                    id: "run-1",
                    agentRole: "worker",
                    model: "m-1",
                    metrics: [],
                    passed: true,
                    timestamp
                }
            ]
        });

    // The source's own offset is kept.
    assert.match(trace("2026-10-05T09:31:00Z"), /2026-10-05 09:31:00 UTC/);
    assert.match(trace("2026-10-05T09:31:00.000Z"), /2026-10-05 09:31:00 UTC/, "a fractional second is not part of the clock reading");
    assert.match(trace("2026-10-05T09:31:00+02:00"), /2026-10-05 09:31:00 \+02:00/, "a non-UTC offset is shown, not silently relabelled as UTC");
    assert.doesNotMatch(trace("2026-10-05T09:31:00+02:00"), /2026-10-05 09:31:00 UTC/, "a source that wrote +02:00 is not shown in UTC");
    assert.match(trace("2026-10-05T09:31:00"), />2026-10-05 09:31:00</, "a timestamp with no offset shows none rather than borrowing one");

    // A value that is not an ISO instant is shown whole, not cut into a date and a
    // clock that never were one.
    assert.match(trace("whenever it was"), /whenever it was/, "an unreadable instant is not sliced into invented parts");
    assert.doesNotMatch(trace("whenever it was"), /Z<\/span>/);
    assert.match(trace("2026-10-05"), /2026-10-05/, "a date-only value keeps its date and invents no clock");
    assert.doesNotMatch(trace("2026-10-05"), />Z</);

    // Both tables, because the two copies are the defect: the history table gets
    // the same treatment, so the columns cannot disagree about what a timestamp is.
    assert.match(run("2026-10-05T09:31:00+02:00"), /09:31:00\+02:00/);
    assert.match(run("2026-10-05T09:31:00Z"), /09:31:00Z/);
    assert.match(run("whenever it was"), /whenever it was/);

    // Every part carries `min-w-0`, which is what keeps a narrow column from
    // painting through the table's right edge; the trace column never had it.
    assert.match(trace("2026-10-05T09:31:00Z"), /break-words/);
});

test("an evaluation with no metrics reads as unobserved, not as an empty cell", () => {
    // The fixture reports a run with an empty `metrics` array. Rendering nothing
    // there makes the row indistinguishable from one that failed to render, and
    // "no measurement was supplied" is a different answer from "no measurement
    // displayed" -- so it gets the same Not observed badge every other unobserved
    // verdict does.
    const markup = renderEvaluations({
        evaluations: [
            {
                id: "eval-no-metrics",
                agentRole: "orchestrator",
                model: "unknown",
                metrics: [],
                passed: null,
                timestamp: "2026-10-04 12:00:00"
            }
        ]
    });
    const historyRow = markup.slice(markup.indexOf('data-evaluation-result-id="eval-no-metrics"'));
    assert.match(historyRow, /Not observed/);
    assert.equal(historyRow.includes("data-evaluation-metrics="), false);
});

test("the pass-rate denominator counts only supplied verdicts", () => {
    // Six runs, four of which supplied a verdict: one pass and three failures.
    // Counting the two unobserved runs in the denominator instead would report 17%
    // for a window where one run in four actually passed, and would let a store
    // that mostly reports nothing score a single pass as 100%.
    const evaluations = [
        {
            id: "pass",
            agentRole: "a",
            model: "m",
            metrics: [],
            passed: true,
            timestamp: "2026-10-04T12:00:00Z"
        },
        {
            id: "fail-1",
            agentRole: "a",
            model: "m",
            metrics: [],
            passed: false,
            timestamp: "2026-10-04T12:01:00Z"
        },
        {
            id: "fail-2",
            agentRole: "a",
            model: "m",
            metrics: [],
            passed: false,
            timestamp: "2026-10-04T12:02:00Z"
        },
        {
            id: "fail-3",
            agentRole: "a",
            model: "m",
            metrics: [],
            passed: false,
            timestamp: "2026-10-04T12:03:00Z"
        },
        {
            id: "unobserved-1",
            agentRole: "a",
            model: "m",
            metrics: [],
            passed: null,
            timestamp: "2026-10-04T12:04:00Z"
        },
        {
            id: "unobserved-2",
            agentRole: "a",
            model: "m",
            metrics: [],
            passed: null,
            timestamp: "2026-10-04T12:05:00Z"
        }
    ];
    const markup = renderEvaluations({ evaluations });
    assert.match(markup, /data-evaluation-pass-rate-observed="true"/);
    assert.match(markup, /4 of 6 with explicit verdicts/);
    assert.match(markup, /25%/);
    // Each of the three counts is its own card, so an operator can read the
    // failed and unobserved populations without counting rows.
    assert.match(markup, /<dt[^>]*>Passed<\/dt>[\s\S]{0,400}?>1</);
    assert.match(markup, /<dt[^>]*>Failed<\/dt>[\s\S]{0,400}?>3</);
    assert.match(markup, /No verdict<\/dt>[\s\S]{0,400}?>2</);
});

test("every filter axis is offered and every link states what it keeps", () => {
    // The resource had one reachable filter -- `?prompt=`, reachable only by
    // following a link from Prompts -- and no way to narrow by the outcomes the
    // page is about. Each axis now offers exactly the values the results contain,
    // so no control can select a narrowing that matches nothing.
    const evaluations = [
        {
            id: "1",
            agentRole: "orchestrator",
            promptName: "dry",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-04T12:00:00Z"
        },
        {
            id: "2",
            agentRole: "worker",
            model: "m-2",
            metrics: [],
            passed: false,
            timestamp: "2026-10-04T12:01:00Z"
        },
        {
            id: "3",
            agentRole: "worker",
            promptName: "smoke",
            model: "m-2",
            metrics: [],
            passed: null,
            timestamp: "2026-10-04T12:02:00Z"
        }
    ];
    const markup = renderEvaluations({
        // The page narrows before the view renders, so the rows here are the
        // filtered set and `availableCount` is the window they came from.
        evaluations: [evaluations[1]!],
        availableCount: 3,
        filters: {
            outcome: "failed",
            role: "worker",
            model: "",
            prompt: "",
            from: "",
            until: ""
        },
        filterOptions: {
            roles: ["orchestrator", "worker"],
            models: ["m-1", "m-2"],
            prompts: ["dry", "smoke"]
        }
    });
    assert.match(markup, /data-select="evaluations-outcome"/);
    assert.match(markup, /data-select="evaluations-role"/);
    assert.match(markup, /data-select="evaluations-model"/);
    assert.match(markup, /data-select="evaluations-prompt"/);
    assert.match(markup, /<option value="orchestrator"/);
    assert.match(markup, /<option value="worker"/);
    assert.match(markup, /<option value="m-1"/);
    assert.match(markup, /<option value="dry"/);
    // The applied filters are reflected back into the controls, and the count
    // states the narrowing rather than implying the store holds this many rows.
    assert.match(markup, /data-evaluations-filtered="true"/);
    assert.match(markup, /1 of 3 retained results/);
    // Opening a run from a narrowed list keeps the narrowing, so the drawer's
    // close link returns to the list the operator was reading. The surviving row
    // is the failed `worker` run, which is id "2".
    assert.match(markup, /href="\/evaluations\?outcome=failed&amp;role=worker&amp;result=2#evaluation-detail-drawer"/);
    assert.match(markup, /href="\/evaluations\?outcome=failed&amp;role=worker&amp;tab=comparisons"/);
    assert.match(markup, /<a\b(?=[^>]*href="\/evaluations")(?=[^>]*data-evaluations-clear="true")[^>]*>/u);
});

test("the section tabs keep the filters and the open section keeps its own links", () => {
    // The comparisons tab is a second reading of the same rows, and every link on
    // the page says which of the two it keeps. A tab link that dropped the
    // narrowing would silently widen the list an operator was reading; a row link
    // that dropped the tab would return them to the results page after they had
    // opened a comparison.
    const evaluations = [
        {
            id: "run-1",
            spanId: "4bf92f3577b34da6",
            agentRole: "orchestrator",
            promptName: "dry",
            model: "m-1",
            metrics: [],
            passed: true,
            timestamp: "2026-10-04T12:00:00Z"
        }
    ];

    const results = renderEvaluations({ evaluations });
    assert.match(
        results,
        /<a\b(?=[^>]*href="\/evaluations\?spanId=4bf92f3577b34da6#evaluation-trace-span-4bf92f3577b34da6")(?=[^>]*data-evaluation-trace-span-id="4bf92f3577b34da6")[^>]*>/u
    );
    assert.match(results, /href="\/evaluations\?result=run-1#evaluation-detail-drawer"/);
    assert.match(results, /Evaluation history/);

    // Unfiltered, the two sections are one parameter apart.
    const comparisons = renderEvaluations({ evaluations, tab: "comparisons" });
    assert.match(comparisons, /Outcomes by target role/);
    assert.match(comparisons, /Outcomes by model/);
    assert.equal(comparisons.includes("Evaluation history"), false);
    assert.match(comparisons, /<a\b(?=[^>]*href="\/evaluations")(?=[^>]*data-tab-item="results")[^>]*>/);
    assert.match(comparisons, /<a\b(?=[^>]*href="\/evaluations\?tab=comparisons")(?=[^>]*data-tab-item="comparisons")[^>]*>/);

    // Narrowed, the section links carry the narrowing, and a row link opened from
    // the narrowed list carries it too.
    const filters = {
        outcome: "failed" as const,
        role: "worker",
        model: "",
        prompt: "",
        from: "",
        until: ""
    };
    const narrowed = renderEvaluations({
        evaluations,
        filters,
        tab: "comparisons"
    });
    assert.match(narrowed, /<a\b(?=[^>]*href="\/evaluations\?outcome=failed&amp;role=worker")(?=[^>]*data-tab-item="results")[^>]*>/);

    const narrowedResults = renderEvaluations({ evaluations, filters });
    assert.match(narrowedResults, /href="\/evaluations\?outcome=failed&amp;role=worker&amp;result=run-1#evaluation-detail-drawer"/);
    assert.match(
        narrowedResults,
        /href="\/evaluations\?outcome=failed&amp;role=worker&amp;spanId=4bf92f3577b34da6#evaluation-trace-span-4bf92f3577b34da6"/
    );
});

test("a comparison names the rows it is comparing, not the whole store", () => {
    // The blurb above the role table read "Every retained run grouped by the
    // agent role it evaluated" whatever the filters selected, so
    // `?prompt=release-notes` described its 35 rows as every run the retained
    // history holds. One page cannot describe its own contents two ways, and the
    // rule for naming them already exists here: "in this view", and "retained"
    // only when nothing has narrowed it.
    const rows = [
        {
            id: "a",
            agentRole: "architect",
            promptName: "release-notes",
            model: "opus",
            metrics: [],
            passed: true,
            timestamp: "2026-10-05T09:00:00Z"
        },
        {
            id: "b",
            agentRole: "architect",
            promptName: "smoke-check",
            model: "opus",
            metrics: [],
            passed: false,
            timestamp: "2026-10-05T10:00:00Z"
        }
    ];
    const filters = (over: Partial<EvaluationsFilters>): EvaluationsFilters => ({
        outcome: "all",
        role: "",
        model: "",
        prompt: "",
        from: "",
        until: "",
        ...over
    });
    const narrowed = filterEvaluations(rows, filters({ prompt: "release-notes" }));

    const filtered = renderEvaluations({
        evaluations: narrowed.results,
        availableCount: 2,
        totalCount: 5000,
        truncated: true,
        tab: "comparisons",
        filters: filters({ prompt: "release-notes" })
    });
    assert.match(filtered, /Every run in this view grouped by the agent role/);
    assert.doesNotMatch(filtered, /Every retained run/, "a narrowed view is not every run the retained history holds");

    const whole = renderEvaluations({
        evaluations: rows,
        availableCount: 2,
        totalCount: 5000,
        truncated: true,
        tab: "comparisons",
        filters: filters({})
    });
    assert.match(whole, /Every retained run grouped by the agent role/);

    // "This window" was the leftover from before the page settled on "this view",
    // and on a page that also uses "window" for the capped read it read as the
    // read rather than the filters that actually emptied the table.
    assert.match(
        renderEvaluations({
            evaluations: [],
            tab: "comparisons",
            filters: filters({ role: "nobody" })
        }),
        /No evaluation targets were observed in this view/
    );
    assert.doesNotMatch(
        renderEvaluations({
            evaluations: [],
            tab: "comparisons",
            filters: filters({ role: "nobody" })
        }),
        /in this window/
    );
});

test("comparisons report a pass rate over supplied verdicts only", () => {
    // A target whose runs all report no verdict must not score 0%, and one whose
    // runs all failed must. Both are readings of the same runs, so they can only
    // differ by what the source actually said.
    const markup = renderEvaluations({
        evaluations: [
            {
                id: "1",
                agentRole: "silent",
                model: "m",
                metrics: [],
                passed: null,
                timestamp: "2026-10-04T12:00:00Z"
            },
            {
                id: "2",
                agentRole: "broken",
                model: "m",
                metrics: [],
                passed: false,
                timestamp: "2026-10-04T12:01:00Z"
            }
        ],
        tab: "comparisons"
    });
    // Both groups share one model, so read the by-role table. Its rows are sorted,
    // so slice by position rather than assuming either name comes first.
    const silentAt = markup.indexOf(">silent<");
    const brokenAt = markup.indexOf(">broken<");
    assert.notEqual(silentAt, -1);
    assert.notEqual(brokenAt, -1);
    const [silent, broken] =
        silentAt < brokenAt
            ? [markup.slice(silentAt, brokenAt), markup.slice(brokenAt, markup.indexOf("Outcomes by model"))]
            : [markup.slice(silentAt, markup.indexOf("Outcomes by model")), markup.slice(brokenAt, silentAt)];
    // A target whose only run reported no verdict is unobserved, not 0%.
    assert.match(silent, /Not observed/);
    assert.equal(silent.includes(">0%<"), false);
    // A target whose run did fail reports the failure.
    assert.match(broken, /0%/);
});

test("EvaluationsView links valid span references and marks invalid ones", () => {
    const markup = renderEvaluations({
        evaluations: [
            {
                id: "eval-with-trace",
                spanId: "0123456789abcdef",
                agentRole: "orchestrator",
                model: "gpt-5.6-terra",
                metrics: [],
                passed: null,
                timestamp: "2026-10-04 12:00:00"
            },
            {
                id: "eval-without-otel-span",
                spanId: "offline_0123",
                agentRole: "worker",
                model: "unknown",
                metrics: [],
                passed: null,
                timestamp: "2026-10-04 12:01:00"
            }
        ]
    });
    assert.match(
        markup,
        /<a\b(?=[^>]*href="\/evaluations\?spanId=0123456789abcdef#evaluation-trace-span-0123456789abcdef")(?=[^>]*data-evaluation-trace-span-id="0123456789abcdef")[^>]*>/u
    );
    assert.match(markup, /Invalid span/);
    assert.equal(markup.includes('data-evaluation-trace-span-id="offline_0123"'), false);

    // The drawer had two more answers than the table, and the two it added were
    // both wrong: it applied no validity check at all, so a malformed reference
    // rendered as plain text on the same run the table beside it labelled
    // "Invalid span", and a valid one rendered as plain text too, offering no way
    // onward to the trace the table linked.
    const spanId = "0123456789abcdef";
    const row = (reported: string | undefined) => ({
        id: "eval-with-trace",
        ...(reported !== undefined && { spanId: reported }),
        agentRole: "orchestrator",
        model: "gpt-5.6-terra",
        metrics: [],
        passed: null,
        timestamp: "2026-10-04T12:00:00Z"
    });
    const drawer = (reported: string | undefined): string =>
        renderEvaluations({
            evaluations: [row(reported)],
            selection: "eval-with-trace"
        });

    assert.match(
        drawer(spanId),
        new RegExp(
            String.raw`<a\b(?=[^>]*href="/evaluations\?spanId=${spanId}#evaluation-trace-span-${spanId}")(?=[^>]*data-evaluation-trace-span-id="${spanId}")[^>]*>`
        ),
        "a valid span is a link to the trace from the drawer too"
    );
    const invalid = drawer("offline_0123");
    assert.match(invalid, /Invalid span/, "a malformed reference is labelled in the drawer, not printed as one");
    assert.doesNotMatch(invalid, />offline_0123</);
    const absent = drawer(undefined);
    assert.doesNotMatch(absent, /Invalid span/);
    assert.match(absent, /Not observed/);
});

test("fetchEvaluations uses the authenticated generated Evaluations operation client", async () => {
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "test-token-123"
    };
    const mockFetch: typeof fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        assert.equal(request.url, `http://127.0.0.1:4101${EVALUATIONS_OPERATION_PATH}`);
        assert.equal(request.method, "GET");
        const headers = new Headers(request.headers);
        assert.equal(headers.get("authorization"), "Bearer test-token-123");
        assert.equal(headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
        return evaluationOperationResponse({
            schema: "autodev-control-evaluations-v1",
            source: "openlit_evaluation",
            readOnly: true,
            totalEvaluations: 1,
            truncated: false,
            evaluations: [
                {
                    id: "eval-1",
                    spanId: "0123456789abcdef",
                    agentRole: "orchestrator",
                    promptName: "dry",
                    model: "gpt-5.6-terra",
                    metrics: [{ name: "relevance", value: 0.95, pass: true }],
                    passed: true,
                    timestamp: "2026-10-04 12:00:00"
                }
            ]
        });
    };
    const result = await fetchEvaluations(config, { fetchImpl: mockFetch });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") {
        return;
    }

    assert.equal(result.data.totalEvaluations, 1);
    assert.equal(result.data.evaluations[0]?.agentRole, "orchestrator");
    assert.equal(result.data.evaluations[0]?.spanId, "0123456789abcdef");
});

test("fetchEvaluations preserves unavailable telemetry status", async () => {
    const result = await fetchEvaluations(
        {
            baseUrl: "http://127.0.0.1:4101",
            serviceToken: "test-token-123"
        },
        {
            fetchImpl: async () =>
                Response.json(
                    {
                        error: {
                            code: "autodev_control_evaluations_unavailable",
                            message: "Evaluation history is unavailable from the telemetry store."
                        }
                    },
                    { status: 503 }
                )
        }
    );
    assert.equal(result.kind, "http-error");
    if (result.kind !== "http-error") {
        return;
    }

    assert.equal(result.status, 503);
    assert.equal(result.code, "autodev_control_evaluations_unavailable");
});

test("Prompts fetcher validates source state and rejects stale contracts", async () => {
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "server-only"
    };
    const current = await fetchPrompts(config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-prompts-v2",
                source: ".rulesync/commands",
                readOnly: true,
                issues: [],
                valid: true,
                totalCommands: 1,
                commands: [
                    {
                        name: "dry",
                        path: ".rulesync/commands/dry.md",
                        description: "Run a dry pass."
                    }
                ],
                rolePrompts: []
            })
    });
    assert.equal(current.kind, "ok");
    if (current.kind === "ok") assert.equal(current.data.commands[0]?.description, "Run a dry pass.");

    const stale = await fetchPrompts(config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-prompts-v1",
                source: "rulesync",
                readOnly: true,
                totalCommands: 1,
                commands: [],
                rolePrompts: []
            })
    });
    assert.equal(stale.kind, "invalid-response");
    if (stale.kind === "invalid-response") {
        assert.equal(stale.code, "autodev_control_api_invalid_prompts_response");
        assert.match(stale.message, /requires the v2 source-validity contract/);
    }

    // The role prompts are their own read, and the response says whether that
    // read happened: null when it did not, a list when it did. A page that
    // counts the catalogue needs both answers, so a payload that carries
    // neither shape is refused rather than read as an empty list.
    const unreadRolePrompts = await fetchPrompts(config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-prompts-v2",
                source: ".rulesync/commands",
                readOnly: true,
                issues: [],
                valid: true,
                totalCommands: 1,
                commands: [
                    {
                        name: "dry",
                        path: ".rulesync/commands/dry.md",
                        description: "Run a dry pass."
                    }
                ],
                rolePrompts: null
            })
    });
    assert.equal(unreadRolePrompts.kind, "ok");
    const driftedRolePrompts = await fetchPrompts(config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-prompts-v2",
                source: ".rulesync/commands",
                readOnly: true,
                issues: [],
                valid: true,
                totalCommands: 1,
                commands: [
                    {
                        name: "dry",
                        path: ".rulesync/commands/dry.md",
                        description: "Run a dry pass."
                    }
                ],
                rolePrompts: "none"
            })
    });
    assert.equal(driftedRolePrompts.kind, "invalid-response");

    // The prompts collection is repository-owned and read-only in the Console
    // and Control API, so a response that claims it is writable is refused.
    const writable = await fetchPrompts(config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-prompts-v2",
                source: ".rulesync/commands",
                readOnly: false,
                issues: [],
                valid: true,
                totalCommands: 1,
                commands: [
                    {
                        name: "dry",
                        path: ".rulesync/commands/dry.md",
                        description: "Run a dry pass."
                    }
                ],
                rolePrompts: []
            })
    });
    assert.equal(writable.kind, "invalid-response");
});

test("fetchGithubWorkflows issues authenticated GET to the generated GitHub operation", async () => {
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "test-token-123"
    };
    const mockFetch: typeof fetch = async (input) => {
        const request = input as Request;
        assert.equal(new URL(request.url).pathname, "/control/operations/get-github-workflows");
        const headers = new Headers(request.headers);
        assert.equal(headers.get("authorization"), "Bearer test-token-123");
        assert.equal(headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
        return Response.json({
            ok: true,
            data: {
                schema: "autodev-control-github-v2",
                source: ".github/workflows",
                readOnly: false,
                capabilities: {
                    workflowEnablement: { supported: true, available: false, reason: "AUTODEV_GITHUB_TOKEN is not configured." },
                    managedJobEnablement: { supported: true, available: false, reason: "Scheduler policy unavailable." },
                    dispatch: false,
                    cancel: false,
                    rerun: false,
                    scheduleMutation: false,
                    definitionEdits: false
                },
                catalogStatus: "valid",
                totalWorkflows: 1,
                runtimeFactsAvailable: false,
                // The Runtime emits the whole envelope on both the observed and the
                // unavailable path, so the fixture carries every one of these: a partial
                // fixture is what let a drifted payload pass unnoticed before the guard.
                runtimeStatus: "unavailable",
                runtimeMessage: "AUTODEV_GITHUB_TOKEN is not configured.",
                repository: null,
                stats: null,
                // The Actions read did not happen, so the runs are not observed rather
                // than empty: an empty list would say the workflows had never run.
                recentRuns: null,
                scheduling: {
                    status: "unavailable",
                    source: ".github/workflows/weights.json",
                    revision: null,
                    message: "Scheduler policy unavailable.",
                    sharedScheduler: null,
                    agents: [],
                    repositories: [],
                    managedJobs: []
                },
                workflows: [
                    {
                        id: "_scheduler.yml",
                        name: "scheduler",
                        path: ".github/workflows/_scheduler.yml",
                        events: ["schedule", "workflow_dispatch"],
                        schedules: ["*/15 * * * *"]
                    }
                ]
            },
            meta: { operation: "get-github-workflows" }
        });
    };
    const result = await fetchGithubWorkflows(config, { fetchImpl: mockFetch });
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") {
        return;
    }

    assert.equal(result.data.catalogStatus, "valid");
    assert.equal(result.data.runtimeFactsAvailable, false);
    assert.equal(result.data.workflows[0]?.id, "_scheduler.yml");
    assert.deepEqual(result.data.workflows[0]?.schedules, ["*/15 * * * *"]);
});

test("EvaluationsView renders metrics, pass rate, and outcome badges when evaluations exist", () => {
    const markup = renderEvaluations({
        evaluations: [
            {
                id: "eval-1",
                agentRole: "orchestrator",
                promptName: "dry",
                model: "gpt-5.6-terra",
                metrics: [{ name: "relevance", value: 0.95, pass: true }],
                passed: true,
                timestamp: "2026-10-04 12:00:00"
            }
        ]
    });
    assert.match(markup, /data-evaluation-pass-rate-observed="true"/);
    assert.match(markup, /100%/);
    assert.match(markup, /orchestrator/);
    assert.match(markup, /gpt-5\.6-terra/);
    assert.match(markup, />1 passed<\/span><span[^>]*>relevance 0\.95</u);
    assert.match(markup, /Passed/);
});

test("a history row counts metric verdicts in words and names the failures first", () => {
    const passing = Array.from({ length: 6 }, (_, index) => ({ name: `check_${index}`, value: index, pass: true }));
    const render = (
        metrics: ReadonlyArray<{ readonly name: string; readonly value: number; readonly pass: boolean | null }>,
        selection?: string
    ): string =>
        renderEvaluations({
            evaluations: [
                {
                    id: "eval-metrics",
                    agentRole: "orchestrator",
                    model: "gemini-3.8-flash-high",
                    metrics,
                    passed: false,
                    timestamp: "2026-10-05T09:48:00.000Z"
                }
            ],
            ...(selection !== undefined && { selection })
        });

    const mixed = [
        ...passing,
        { name: "tool_failures", value: 4, pass: false },
        { name: "an_exceptionally_long_metric_name_without_any_break", value: 0, pass: false },
        { name: "latency", value: 12, pass: false },
        { name: "tone", value: 0.5, pass: null }
    ];
    const history = render(mixed);
    assert.match(history, />3 failed, 6 passed, 1 no verdict</u);
    // A zero is a value, and what is left out is counted rather than dropped.
    assert.match(history, />Failed: tool_failures 4, an_exceptionally_long_metric_name_without_any_break 0, and 1 more</u);
    assert.doesNotMatch(history, /check_0/u);

    assert.match(render(passing), />6 passed<\/span><span[^>]*>check_0 0, check_1 1, and 4 more</u);

    // The run's own detail is where every metric is read.
    const detail = render(mixed, "eval-metrics");
    for (const { name } of mixed) assert.ok(detail.includes(`>${name}<`), `${name} is listed in the detail`);
});

const PROVIDERS_FIXTURE: ControlApiProvidersResponse = {
    schema: "autodev-control-providers-v5",
    quotaAxi: null,
    orchestratorTier: "orchestrator",
    tiers: [
        { tier: "default", groups: [["claude"], ["codex"]] },
        { tier: "orchestrator", groups: [["codex"], ["claude"]] }
    ],
    providers: [
        {
            id: "claude",
            links: {
                usage: "https://usage.example.test/claude",
                documentation: "https://docs.example.test/claude"
            },
            disabled: false,
            agentLimits: { perSession: 3, acrossSessions: 8 },
            agentModels: [],
            route: {
                baseUrl: "http://127.0.0.1:4000/v1",
                healthUrl: "http://127.0.0.1:4000/health/liveliness"
            },
            credential: { envKey: "LITELLM_API_KEY", configured: false },
            roles: {
                orchestrator: {
                    priority: 1,
                    model: "claude-opus-5-5",
                    mutable: true,
                    convergence: {
                        convergence: "converged",
                        desiredGeneration: "orchestrator:1/claude-opus-5-5",
                        observedGeneration: "orchestrator:1/claude-opus-5-5",
                        lastApplyAt: "2026-10-05T15:00:00.000Z",
                        lastObservationAt: "2026-10-05T15:00:00.000Z",
                        lastError: null,
                        explanation: "Converged."
                    },
                    canServe: true,
                    cannotServeReason: null
                },
                subagent: {
                    priority: 2,
                    model: "sonnet",
                    mutable: true,
                    convergence: {
                        convergence: "converged",
                        desiredGeneration: "subagent:2/sonnet",
                        observedGeneration: "subagent:2/sonnet",
                        lastApplyAt: "2026-10-05T15:00:00.000Z",
                        lastObservationAt: "2026-10-05T15:00:00.000Z",
                        lastError: null,
                        explanation: "Converged."
                    },
                    canServe: true,
                    cannotServeReason: null
                }
            },
            models: [
                { tier: "default", model: "sonnet" },
                { tier: "orchestrator", model: "claude-opus-5-5" }
            ],
            priorities: [
                { tier: "default", group: 1 },
                { tier: "orchestrator", group: 2 }
            ],
            orchestratorReasoningEffort: "medium",
            health: {
                cooldown: {
                    kind: "transient",
                    failureClass: "session_limit",
                    until: "2026-10-05T16:00:00.000Z",
                    resetsAt: null,
                    lastResortEligible: true
                },
                failureStreak: 2,
                probeFailureStreak: 0,
                lastCheck: null,
                inFlightRequests: 1,
                activeAgents: 1,
                attempts: 10,
                successes: 8,
                failures: 2,
                lastSuccessAt: "2026-10-05T15:00:00.000Z",
                lastFailure: {
                    at: "2026-10-05T15:30:00.000Z",
                    failureClass: "session_limit",
                    status: 429
                }
            },
            reconciliation: {
                status: {
                    convergence: "converged",
                    desiredGeneration: "provider:claude",
                    observedGeneration: "provider:claude",
                    lastApplyAt: "2026-10-05T15:00:00.000Z",
                    lastObservationAt: "2026-10-05T15:00:00.000Z",
                    lastError: null,
                    explanation: "Converged."
                },
                history: []
            }
        },
        {
            id: "codex",
            // A provider may configure one page and not the other.
            links: { usage: "https://usage.example.test/codex", documentation: null },
            disabled: true,
            agentLimits: { perSession: null, acrossSessions: null },
            agentModels: [],
            route: {
                baseUrl: "https://chatgpt.com/backend-api/codex",
                healthUrl: null
            },
            credential: { envKey: null, configured: true },
            roles: {
                orchestrator: {
                    priority: "disabled",
                    model: null,
                    mutable: true,
                    convergence: {
                        convergence: "converged",
                        desiredGeneration: "orchestrator:disabled/none",
                        observedGeneration: "orchestrator:disabled/none",
                        lastApplyAt: "2026-10-05T15:30:00.000Z",
                        lastObservationAt: "2026-10-05T15:30:00.000Z",
                        lastError: null,
                        explanation: "Converged."
                    },
                    canServe: true,
                    cannotServeReason: null
                },
                subagent: {
                    priority: 3,
                    model: "gpt-6-luna",
                    mutable: false,
                    convergence: {
                        convergence: "not-observed",
                        desiredGeneration: null,
                        observedGeneration: null,
                        lastApplyAt: null,
                        lastObservationAt: null,
                        lastError: null,
                        explanation: "Not observed."
                    },
                    canServe: true,
                    cannotServeReason: null
                }
            },
            models: [
                { tier: "default", model: "gpt-6-luna" },
                { tier: "orchestrator", model: "gpt-6-luna" }
            ],
            priorities: [
                { tier: "default", group: 2 },
                { tier: "orchestrator", group: 1 }
            ],
            orchestratorReasoningEffort: null,
            health: null,
            reconciliation: {
                status: {
                    convergence: "not-observed",
                    desiredGeneration: "provider:codex",
                    observedGeneration: null,
                    lastApplyAt: null,
                    lastObservationAt: null,
                    lastError: null,
                    explanation: "Not observed."
                },
                history: []
            }
        }
    ]
};

const MODELS_FIXTURE: ControlApiModelsResponse = {
    schema: "autodev-control-models-v2",
    source: "providers.jsonc",
    models: [
        {
            id: "claude-opus-5-5",
            provider: "claude",
            tiers: ["orchestrator"],
            displayName: null,
            enablement: {
                enabled: true,
                mutable: true,
                convergence: {
                    convergence: "converged",
                    desiredGeneration: "enabled=true",
                    observedGeneration: "enabled=true",
                    lastApplyAt: "2026-10-05T15:00:00.000Z",
                    lastObservationAt: "2026-10-05T15:00:00.000Z",
                    lastError: null,
                    explanation: "Converged."
                }
            }
        },
        {
            id: "sonnet",
            provider: "claude",
            tiers: ["default"],
            displayName: "Claude Sonnet subscription",
            // Never written through the Control API, so the Runtime reports no
            // observation. The model being disabled is a separate, evidenced fact.
            enablement: {
                enabled: false,
                mutable: true,
                convergence: {
                    convergence: "not-observed",
                    desiredGeneration: "enabled=false",
                    observedGeneration: "enabled=false",
                    lastApplyAt: null,
                    lastObservationAt: null,
                    lastError: null,
                    explanation: "Not observed."
                }
            }
        },
        {
            id: "gpt-6-luna",
            provider: "codex",
            tiers: ["default", "orchestrator"],
            displayName: "GPT-6 Luna",
            enablement: {
                enabled: true,
                mutable: true,
                convergence: {
                    convergence: "pending",
                    desiredGeneration: "enabled=true",
                    observedGeneration: null,
                    lastApplyAt: "2026-10-06T09:30:00.000Z",
                    lastObservationAt: null,
                    lastError: null,
                    explanation: "Applied, awaiting observation."
                }
            }
        }
    ]
};

const PROVIDER_MODEL_DISCOVERY_FIXTURE: ProviderModelDiscoveryState = {
    status: "available",
    data: {
        schema: "autodev-control-provider-model-discovery-v2",
        source: "runtime-provider-discovery",
        providers: PROVIDERS_FIXTURE.providers.map((provider) => ({
            provider: provider.id,
            discovery: {
                status: "observed" as const,
                source: "synthetic-provider-list",
                observedAt: "2026-10-14T12:00:00.000Z",
                lastAttemptAt: "2026-10-14T12:00:00.000Z",
                models: Array.from(
                    new Set([
                        ...provider.models.map((entry) => entry.model),
                        ...MODELS_FIXTURE.models.filter((model) => model.provider === provider.id).map((model) => model.id)
                    ]),
                    (id) => ({
                        id,
                        displayName: null,
                        routeability: { status: "supported" as const }
                    })
                )
            }
        }))
    }
};

function formTags(markup: string): string[] {
    return Array.from(markup.matchAll(/<form\b[^>]*>/gu), (match) => match[0]);
}

function hiddenValue(markup: string, form: string, name: string): string | null {
    const start = markup.indexOf(form);
    const end = markup.indexOf("</form>", start);
    const match = new RegExp(`name="${name}" value="([^"]*)"`, "u").exec(markup.slice(start, end));
    return match?.[1] ?? null;
}

test("AgentsView shows read-only provider summaries that link to Providers", () => {
    const markup = renderToStaticMarkup(
        React.createElement(AgentsView, {
            executionContractObserved: true,
            agents: [CONFIGURED_AGENT],
            providers: PROVIDERS_FIXTURE,
            runtime: {
                schema: "autodev-control-runtime-v3",
                routerInstanceId: "router-uuid-test",
                lifecycle: {
                    state: "ready",
                    draining: false,
                    changedAt: "2026-10-05T15:00:00.000Z",
                    activeResponseRequests: 1
                },
                concurrency: { effectivePerSessionLimit: 2, activeSubagentThreads: 1 },
                inFlightRequestCount: 1,
                liveSessions: null,
                liveAgents: {
                    count: 1,
                    byRole: { orchestrator: 1 },
                    byProvider: {},
                    byModel: {},
                    byWorkspace: {},
                    byProviderRole: {},
                    byModelRole: {},
                    missingProvider: 1,
                    missingModel: 1
                }
            }
        })
    );
    assert.match(markup, /data-section="configured-agents"/);
    assert.match(markup, /data-section="runtime-health"/);
    assert.match(markup, /router-uuid-test/);
    assert.match(markup, /Active instances: <span[^>]*data-live-count-state="observed"[^>]*>1</);
    assert.match(markup, /data-agent-providers="orchestrator"/);
    assert.match(markup, /href="\/providers\/codex"/);
    // codex is disabled for the orchestrator role the agent runs as. The summary
    // carries that as a status mark rather than a spelled-out badge, so density
    // does not cost the state: it must stay available to assistive technology
    // and as a hover title.
    assert.match(markup, /aria-label="Disabled" data-status="disabled" data-status-cue="ring"/);
    // Agent enablement lives on the Agent row; provider controls and routing do not.
    assert.match(markup, /data-enablement-form="agent"/);
    assert.equal((markup.match(/data-enablement-form="agent"/gu) ?? []).length, 1, "each Agent row renders one shared enablement control");
    assert.equal(markup.includes('data-section="providers-routing"'), false);
    assert.equal(markup.includes("chatgpt.com"), false);
});

test("AgentDetailView renders a read-only provider summary and concurrency details", () => {
    const markup = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent: CONFIGURED_AGENT,
            reconciliation: AGENT_RECONCILIATION,
            providers: PROVIDERS_FIXTURE
        })
    );
    assert.match(markup, /data-section="agent-providers"/);
    assert.match(markup, /data-section="agent-concurrency"/);
    assert.match(markup, /href="\/providers\/codex"/);
    assert.match(markup, /Provider controls and routing live in Providers/);
    assert.match(markup, /Session concurrency limit/);
    assert.match(markup, /data-enablement-form="agent"/);
    assert.equal((markup.match(/data-enablement-form="agent"/gu) ?? []).length, 1, "Agent detail renders one shared enablement control");
});

test("Agents provider summaries stay not observed without provider configuration", () => {
    const agentsMarkup = renderToStaticMarkup(
        React.createElement(AgentsView, {
            executionContractObserved: true,
            agents: [CONFIGURED_AGENT]
        })
    );
    const summaryStart = agentsMarkup.indexOf("data-agent-providers=");
    const summaryEnd = agentsMarkup.indexOf("</ul>", summaryStart);
    const summary = agentsMarkup.slice(summaryStart, summaryEnd);
    assert.match(summary, /data-status="not-observed"/);
    assert.equal(summary.includes(">Enabled<"), false);
    assert.equal(summary.includes(">Disabled<"), false);

    const detailMarkup = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent: CONFIGURED_AGENT,
            reconciliation: AGENT_RECONCILIATION
        })
    );
    const detailStart = detailMarkup.indexOf('data-section="agent-providers"');
    const detailEnd = detailMarkup.indexOf('data-section="agent-concurrency"');
    const detail = detailMarkup.slice(detailStart, detailEnd);
    assert.match(detail, /data-status="not-observed"/);
    assert.equal(detail.includes(">Enabled<"), false);
    assert.equal(detail.includes(">Disabled<"), false);
});

/**
The canonical JSONC a hook declaration holds.

The comments are the point: a raw view that lost them would be a
serialization of the declaration rather than its source.
*/
const HOOKS_SOURCE_TEXT = `{
  // The session's own start hook.
  "hooks": {
    "sessionStart": [{ "type": "command", "command": "echo hi" }]
  }
}`;

/**
The canonical JSONC a permission policy holds.
*/
const PERMISSIONS_SOURCE_TEXT = `{
  // The portable policy the session runs under.
  "codexcli": {
    "approval_policy": "on-request",
    "approvals_reviewer": "operator",
    "tools": { "web_search": false }
  }
}`;

test("HooksView renders the target's effective hook events read-only", () => {
    const hooks = hooksFromControlApi({
        schema: "autodev-control-hooks-v2",
        source: "test",
        readOnly: true,
        valid: true,
        issues: [],
        revision: "a".repeat(64),
        sourceText: HOOKS_SOURCE_TEXT,
        target: "codexcli",
        events: [
            {
                event: "sessionStart",
                origin: "shared",
                actions: [{ type: "command", command: "echo hi", matcher: ".*" }]
            },
            {
                event: "sessionEnd",
                origin: "target",
                actions: [{ type: "command", command: "echo bye" }]
            }
        ]
    });
    const markup = renderToStaticMarkup(
        React.createElement(HooksView, {
            hooks,
            sourceValidity: true,
            validationIssues: [],
            revision: "a".repeat(64),
            sourceText: HOOKS_SOURCE_TEXT,
            applied: null
        })
    );
    assert.match(markup, /echo hi/);
    assert.match(markup, /echo bye/);
    assert.match(markup, /Source validation/);
    // The source card names the source and the revision it was read at, so the
    // list identifies the same declaration the event's own page does.
    assert.match(markup, /\.rulesync\/hooks\.jsonc revision aaaaaaaaaaaa/);
    // Each event carries its own declaration, and it says where the event is
    // declared, because that is what decides who else the declaration reaches.
    assert.match(markup, /data-hook-event="sessionStart"/);
    assert.match(markup, /data-hook-event="sessionEnd"/);
    assert.match(markup, /data-hook-origin="sessionStart"/);
    assert.match(markup, /Declared for every target/);
    assert.match(markup, /data-hook-origin="sessionEnd"/);
    assert.match(markup, /Declared for Codex only/);
    // The actions are the shared read-only renderer.
    assert.match(markup, /aria-label="Declared hook actions"/);
    assert.doesNotMatch(markup, /<form|<textarea|name="expectedRevision"/);
    assert.doesNotMatch(markup, /data-validation-issue-count/, "a valid source has no faults, and a panel saying so would add nothing");
});

test("the hooks and permissions pages offer one JSONC view of the canonical source", () => {
    const hooks = renderToStaticMarkup(
        React.createElement(HooksView, {
            hooks: [],
            sourceValidity: true,
            validationIssues: [],
            revision: "a".repeat(64),
            sourceText: HOOKS_SOURCE_TEXT,
            applied: null
        })
    );
    // One selector over one declaration: the rendered side is the declaration
    // the target receives, and the JSONC side is that source with its comments.
    assert.match(hooks, /aria-label="Source representation"/);
    assert.match(hooks, />JSONC</);
    assert.match(hooks, />Rendered</);
    // The page opens on the rendered side; the raw view is a switch, not a
    // separate page, and switching it writes nothing.
    assert.match(hooks, /data-source-view="rendered"/);

    const permissions = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            executionContractObserved: true,
            policy: {
                approvalPolicy: "on-request",
                approvalsReviewer: "user",
                webSearch: true
            },
            policyStatus: "valid",
            policyReason: null,
            revision: "a".repeat(64),
            sourceText: PERMISSIONS_SOURCE_TEXT,
            applied: null,
            appliedSource: "/tmp/codex/config.toml",
            roleMatrices: []
        })
    );
    assert.match(permissions, /aria-label="Source representation"/);
    assert.match(permissions, />JSONC</);
    assert.match(permissions, /data-source-view="rendered"/);
});

test("a canonical source that was not read has no raw view to open", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            executionContractObserved: true,
            policy: null,
            policyStatus: "unavailable",
            policyReason: "The canonical permission policy is missing.",
            revision: null,
            sourceText: null,
            applied: null,
            appliedSource: "/tmp/codex/config.toml",
            roleMatrices: []
        })
    );
    // The control that would open the raw source is disabled rather than
    // answering with an empty document, so "not observed" is never rendered as
    // "empty".
    assert.match(markup, /disabled[^>]*>JSONC</);
    assert.match(markup, /aria-label="Source representation"/);
});

test("HooksView reports source validity as unknown when no validation is available", () => {
    const markup = renderToStaticMarkup(
        React.createElement(HooksView, {
            hooks: [],
            validationIssues: [],
            revision: null,
            sourceText: null,
            applied: null
        })
    );
    assert.match(markup, /data-hook-state="not-observed"/);
    assert.equal(markup.includes(">Valid<"), false);
});

test("HooksView names the applied state in the Console's word", () => {
    // The card beside this one says "Valid" rather than "valid", and the
    // applied card used to print the wire's own key for the state -- "pending"
    // -- so two cards on one row read as two different kinds of answer rather
    // than two spellings of the same one. The Console has one word for a
    // state, and a card that shows a state shows that word.
    const markup = renderToStaticMarkup(
        React.createElement(HooksView, {
            hooks: [],
            sourceValidity: true,
            validationIssues: [],
            revision: "a".repeat(64),
            sourceText: HOOKS_SOURCE_TEXT,
            applied: {
                schema: "autodev-control-hooks-applied-v1",
                source: "test",
                declarationSource: ".rulesync/hooks.jsonc",
                target: "codexcli",
                available: false,
                declaredEvents: [],
                events: [],
                reconciliation: {
                    status: {
                        convergence: "pending",
                        desiredGeneration: null,
                        observedGeneration: null,
                        lastApplyAt: null,
                        lastObservationAt: null,
                        lastError: null,
                        explanation: "The Runtime has not published this projection on this machine yet."
                    },
                    history: []
                }
            }
        })
    );
    assert.match(markup, />Pending</, "the applied state reads in the Console's word");
    assert.doesNotMatch(markup, />pending</, "the wire's own key is not the Console's word for a state");
    assert.match(markup, /<h2[^>]*>Applied Hook Configuration<\/h2>/);
    assert.doesNotMatch(markup, /<h3[^>]*>Applied hooks<\/h3>/);
});
test("HooksView has no editor when the declaration could not be read", () => {
    const markup = renderToStaticMarkup(
        React.createElement(HooksView, {
            hooks: [
                {
                    event: "sessionStart",
                    origin: "shared",
                    actions: [{ type: "command", command: "echo hi" }]
                }
            ],
            validationIssues: [],
            // A declaration that could not be read has no revision to compare a
            // write against, so the editor stays in place, disabled, with the
            // reason.
            revision: null,
            sourceText: null,
            applied: null
        })
    );
    assert.doesNotMatch(markup, /<form|<textarea|data-hook-event-editor/);
    assert.match(markup, /Not observed/i);
    assert.match(markup, /data-hook-event="sessionStart"/);
});

test("HooksView names the fault the Runtime located instead of only calling the source invalid", () => {
    const markup = renderToStaticMarkup(
        React.createElement(HooksView, {
            hooks: [],
            sourceValidity: false,
            sourceText: HOOKS_SOURCE_TEXT,
            validationIssues: [
                {
                    location: "SessionStart action 2",
                    message: 'Action 2 of "SessionStart" is not a command hook with a non-empty command string.'
                },
                {
                    location: "PreCompact",
                    message: '"PreCompact" is not a hook event the Codex runtime runs.'
                }
            ],
            revision: "b".repeat(64),
            applied: null
        })
    );
    assert.match(markup, /data-validation-issue-count="2"/);
    assert.match(markup, /data-validation-issue="SessionStart action 2"/u);
    assert.match(markup, /is not a command hook with a non-empty command string/u);
    assert.match(markup, /data-validation-issue="PreCompact"/u);
    assert.match(markup, /is not a hook event the Codex runtime runs/u);
    // The count is in the empty-state line too, so an operator reading only the
    // hook list still learns there were two faults and not one.
    assert.match(markup, /2 problems found/);
});

/**
A hook declaration as one event's page receives it.
*/
const HOOK_DECLARATION = {
    event: "preToolUse" as const,
    origin: "shared" as const,
    actions: [{ type: "command" as const, command: "echo guarded" }]
};

test("each hook event on the list links to its own page", () => {
    const markup = renderToStaticMarkup(
        React.createElement(HooksView, {
            hooks: [HOOK_DECLARATION],
            sourceValidity: true,
            validationIssues: [],
            revision: "a".repeat(64),
            sourceText: HOOKS_SOURCE_TEXT,
            applied: null
        })
    );
    // The event is the item's name and the item's own address, and the card's
    // header is where the operator opens it.
    assert.match(markup, /href="\/hooks\/preToolUse"/);
    assert.match(markup, /data-hook-event-link="preToolUse"/);
    // The list is read-only, so it carries no write and no return target for
    // one: a declaration is changed in the canonical file and reconciled by the
    // standard workflow, not posted from the list.
    assert.doesNotMatch(markup, /name="returnTo"/);
    assert.doesNotMatch(markup, /<form\b/);
});

test("the hook event's page shares the read-only action renderer with the list", () => {
    const markup = renderToStaticMarkup(
        React.createElement(HookEventDetailView, {
            hook: HOOK_DECLARATION,
            source: ".rulesync/hooks.jsonc",
            sourceValidity: true,
            revision: "a".repeat(64),
            sourceText: HOOKS_SOURCE_TEXT,
            applied: null
        })
    );
    assert.doesNotMatch(markup, /<nav aria-label="Breadcrumb"/);
    // The editor is the shared one, and it writes back to this page.
    assert.match(markup, /aria-label="Declared hook actions"/);
    assert.doesNotMatch(markup, /<form|name="returnTo"|name="expectedRevision"/);
    // The origin is the same fact the card shows.
    assert.match(markup, /data-hook-origin="preToolUse"/);
    assert.match(markup, /Declared for every target/);
});

test("the hook event's page names the canonical source's own state and revision", () => {
    const read = renderToStaticMarkup(
        React.createElement(HookEventDetailView, {
            hook: HOOK_DECLARATION,
            source: ".rulesync/hooks.jsonc",
            sourceValidity: true,
            revision: "a".repeat(64),
            applied: null,
            sourceText: null
        })
    );
    // A source that was read and found sound is valid, and the revision
    // identifies the exact declaration the page describes.
    assert.match(read, /Canonical source<\/dt><dd[^>]*>Valid/u);
    assert.match(read, new RegExp("a".repeat(64), "u"));
    const unread = renderToStaticMarkup(
        React.createElement(HookEventDetailView, {
            hook: HOOK_DECLARATION,
            source: ".rulesync/hooks.jsonc",
            sourceValidity: null,
            revision: null,
            sourceText: null,
            applied: null
        })
    );
    // A source that could not be read has no state and no revision, and the
    // page says "not observed" rather than claiming a valid declaration.
    assert.match(unread, /Canonical source<\/dt><dd[^>]*><span[^>]*data-not-observed="true"/u);
    assert.doesNotMatch(unread, new RegExp("a".repeat(64), "u"));
    const invalid = renderToStaticMarkup(
        React.createElement(HookEventDetailView, {
            hook: HOOK_DECLARATION,
            source: ".rulesync/hooks.jsonc",
            sourceValidity: false,
            revision: "b".repeat(64),
            applied: null,
            sourceText: null
        })
    );
    // A source that was read and found invalid is a third fact, not a valid one.
    assert.match(invalid, /Canonical source<\/dt><dd[^>]*>Invalid/u);
});

test("the hook event's page shows what the Runtime published for that event", () => {
    const markup = renderToStaticMarkup(
        React.createElement(HookEventDetailView, {
            hook: HOOK_DECLARATION,
            source: ".rulesync/hooks.jsonc",
            sourceValidity: true,
            revision: "a".repeat(64),
            applied: {
                schema: "autodev-control-hooks-applied-v1",
                source: "/Users/test/.codex/hooks.json",
                declarationSource: ".rulesync/hooks.jsonc",
                target: "codexcli",
                available: true,
                declaredEvents: [
                    {
                        event: "preToolUse",
                        origin: "shared",
                        actions: [{ type: "command", command: "echo guarded" }]
                    }
                ],
                events: [
                    {
                        event: "preToolUse",
                        actions: [{ type: "command", command: "echo guarded" }]
                    }
                ],
                reconciliation: {
                    status: {
                        convergence: "converged",
                        desiredGeneration: "c".repeat(64),
                        observedGeneration: "c".repeat(64),
                        lastApplyAt: "2026-10-22T12:00:00.000Z",
                        lastObservationAt: "2026-10-22T12:00:00.000Z",
                        lastError: null,
                        explanation: "The runtime has observed the latest desired generation."
                    },
                    history: []
                }
            },
            sourceText: null
        })
    );
    assert.match(markup, /data-hook-applied-event="preToolUse"/);
    assert.match(markup, /echo guarded/);
    assert.match(markup, /data-feature="reconciliation"/);
});

test("the hook event's page says when the Runtime published nothing for the event", () => {
    // An event the Runtime published nothing for is a different fact from a
    // projection that could not be read, and the page says which one it is.
    const markup = renderToStaticMarkup(
        React.createElement(HookEventDetailView, {
            hook: HOOK_DECLARATION,
            source: ".rulesync/hooks.jsonc",
            sourceValidity: true,
            revision: "a".repeat(64),
            applied: {
                schema: "autodev-control-hooks-applied-v1",
                source: "/Users/test/.codex/hooks.json",
                declarationSource: ".rulesync/hooks.jsonc",
                target: "codexcli",
                available: true,
                declaredEvents: [],
                events: [],
                reconciliation: {
                    status: {
                        convergence: "pending",
                        desiredGeneration: "c".repeat(64),
                        observedGeneration: "d".repeat(64),
                        lastApplyAt: null,
                        lastObservationAt: null,
                        lastError: null,
                        explanation: "The runtime has not observed the latest desired generation."
                    },
                    history: []
                }
            },
            sourceText: null
        })
    );
    assert.match(markup, /data-hook-applied-missing="preToolUse"/);
    assert.match(markup, /published no action for this event/);
});

test("the hook list renders no mutation feedback and no write surface", () => {
    // A declaration is repository-owned: the list presents what the source
    // declares and nothing else. There is no write, so there is no write outcome
    // to report, and no form that could report one.
    const markup = renderToStaticMarkup(
        React.createElement(HooksView, {
            hooks: [HOOK_DECLARATION],
            sourceValidity: true,
            validationIssues: [],
            revision: "a".repeat(64),
            applied: null,
            sourceText: null
        })
    );
    assert.doesNotMatch(markup, /data-hook-declaration-save|your edit was not saved|<form/);
});

test("an empty list names its resource instead of inheriting a generic sentence", () => {
    // DataTable used to default `emptyMessage` to "No items to display.", and
    // fifteen of the seventeen list views overrode it -- the two that did not
    // rendered a sentence naming no resource at all, and the next list view added
    // would have inherited it silently. `emptyMessage` is now required, so the
    // typecheck is the guard; this pins the rendered outcome and keeps the
    // retired default from coming back.
    const agents = renderToStaticMarkup(
        React.createElement(AgentsView, {
            agents: [],
            executionContractObserved: true
        })
    );
    assert.match(agents, /No agents are configured\./u);

    const permissions = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            executionContractObserved: true,
            policy: {
                approvalPolicy: "on-request",
                approvalsReviewer: "user",
                webSearch: true
            },
            policyStatus: "valid",
            policyReason: null,
            revision: "a".repeat(64),
            sourceText: PERMISSIONS_SOURCE_TEXT,
            applied: null,
            appliedSource: "/tmp/codex/config.toml",
            roleMatrices: []
        })
    );
    assert.match(permissions, /No role capability matrices were observed\./u);

    for (const markup of [agents, permissions]) {
        assert.match(markup, /data-empty-state="table"/u);
        assert.doesNotMatch(markup, /No items to display\./u);
    }

    // Coverage is asserted rather than assumed: an unreadable directory would
    // make the scan below pass without having looked at anything.
    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const scanned: string[] = [];
    const offenders: string[] = [];
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const file = join(featuresDirectory, relative.toString());
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        scanned.push(file);
        if (readFileSync(file, "utf8").includes("No items to display.")) {
            offenders.push(relative.toString());
        }
    }
    assert.ok(scanned.length >= 20, "the scan must actually read the feature views");
    assert.deepEqual(offenders, []);
});

test("View adapters translate Control API responses without inventing data", () => {
    const skillsResponse: ControlApiSkillsResponse = {
        schema: "autodev-control-skills-v2",
        source: ".rulesync/skills+execution-contract",
        readOnly: true,
        executionContractObserved: true,
        valid: true,
        executionContractRevision: "a".repeat(64),
        assignmentRoles: ["browser-tester", "validator"],
        telemetryObserved: true,
        skills: [
            {
                name: "playwright",
                description: "Run browser checks.",
                path: ".rulesync/skills/playwright/SKILL.md",
                roles: ["browser-tester", "validator"],
                roleAssignment: "explicit",
                // The catalogue holds them; neither is installed anywhere, so the scope
                // is unobserved rather than guessed.
                scope: null,
                scopeLocation: null,
                workspace: null,
                observedUse: 1,
                observedError: 0
            },
            {
                name: "audit",
                description: "Audit catalog state.",
                path: ".rulesync/skills/audit/SKILL.md",
                roles: [],
                roleAssignment: "explicit",
                scope: "repo",
                scopeLocation: "/repo/.agents/skills/audit",
                workspace: "SimulatorLife/AutoDev",
                observedUse: null,
                observedError: null
            }
        ],
        unresolvedAssignments: [{ name: "missing", roles: ["worker"] }],
        issues: []
    };
    const skills = skillsFromControlApi(skillsResponse);
    assert.deepEqual(skills[0], {
        name: "playwright",
        description: "Run browser checks.",
        path: ".rulesync/skills/playwright/SKILL.md",
        scope: null,
        scopeLocation: null,
        workspace: null
    });
    assert.deepEqual(skills[1], {
        name: "audit",
        description: "Audit catalog state.",
        path: ".rulesync/skills/audit/SKILL.md",
        scope: "repo",
        scopeLocation: "/repo/.agents/skills/audit",
        workspace: "SimulatorLife/AutoDev"
    });
    assert.deepEqual(skillEligibilityFromControlApi(skillsResponse), [
        { skill: "playwright", roles: ["browser-tester", "validator"], roleAssignment: "explicit" },
        { skill: "audit", roles: [], roleAssignment: "explicit" }
    ]);
    assert.deepEqual(unresolvedSkillAssignmentsFromControlApi(skillsResponse), [{ skill: "missing", roles: ["worker"], roleAssignment: "explicit" }]);

    const prompts = promptsFromControlApi({
        schema: "autodev-control-prompts-v2",
        source: ".rulesync/commands",
        readOnly: true,
        issues: [],
        valid: true,
        totalCommands: 1,
        commands: [{ name: "dry", path: ".rulesync/commands/dry.md", description: "DRY" }],
        rolePrompts: [
            {
                role: "orchestrator",
                path: ".rulesync/subagents/orchestrator.md"
            }
        ]
    });
    assert.equal(prompts[0]?.name, "dry");
    assert.equal(prompts[1]?.name, "orchestrator");

    const promptDocument = promptDocumentFromControlApi({
        schema: "autodev-control-prompt-detail-v4",
        name: "dry",
        type: "command",
        source: ".rulesync/commands/dry.md",
        content: "Exact source",
        preview: "Parsed prompt body",
        revision: "b".repeat(64),
        diff: {
            summary: "Canonical RuleSync command.",
            identifier: "b".repeat(64)
        },
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "b".repeat(64),
                observedGeneration: "b".repeat(64),
                lastApplyAt: "2026-01-01T00:00:00.000Z",
                lastObservationAt: "2026-01-01T00:00:00.000Z",
                lastError: null,
                explanation: "Converged."
            },
            history: []
        }
    });
    assert.deepEqual(promptDocument, {
        name: "dry",
        kind: "command",
        path: ".rulesync/commands/dry.md",
        content: "Exact source",
        preview: "Parsed prompt body",
        revision: "b".repeat(64)
    });

    // The workspaces catalogue has no adapter to exercise: its entries are
    // already the view's shape, so the page reads them where the payload
    // publishes them and there is no second path to the same list.

    const perms = permissionsFromControlApi({
        schema: "autodev-control-permissions-v2",
        executionContractObserved: true,
        source: "test",
        readOnly: true,
        revision: "b".repeat(64),
        sourceText: PERMISSIONS_SOURCE_TEXT,
        policyStatus: "valid",
        policyReason: null,
        applied: null,
        appliedSource: "/tmp/codex/config.toml",
        policy: {
            approvalPolicy: "never",
            approvalsReviewer: "user",
            webSearch: true
        },
        rolePermissions: {
            orchestrator: {
                readOnly: false,
                mcp: ["cocoindex-code", "lsp"],
                mcpTools: { lsp: ["lsp_find_symbol", "lsp_goto_definition"] },
                skills: ["autodev-session-diagnostics", "ccc"]
            }
        }
    });
    assert.equal(perms.roleMatrices[0]?.readOnly, false);
    // The effective capability matrix must be the projected list, never a
    // placeholder empty list the UI would render as "None".
    assert.deepEqual(perms.roleMatrices[0]?.allowedMcpServers, ["cocoindex-code", "lsp"]);
    assert.deepEqual(perms.roleMatrices[0]?.allowedSkills, ["autodev-session-diagnostics", "ccc"]);
});

test("the matrix shows each role's access level", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            executionContractObserved: true,
            policy: {
                approvalPolicy: "never",
                approvalsReviewer: "user",
                webSearch: true
            },
            policyStatus: "valid",
            policyReason: null,
            revision: "c".repeat(64),
            applied: null,
            appliedSource: "/tmp/codex/config.toml",
            roleMatrices: [
                {
                    role: "orchestrator",
                    readOnly: false,
                    allowedMcpServers: [],
                    allowedSkills: [],
                    allowedMcpTools: {}
                },
                {
                    role: "explorer",
                    readOnly: true,
                    allowedMcpServers: [],
                    allowedSkills: [],
                    allowedMcpTools: {}
                }
            ],
            sourceText: null
        })
    );
    assert.match(markup, /data-permission-access="read-write"/u);
    assert.match(markup, /data-permission-access="read-only"/u);
});

test("the capability matrix lists the fixed roles in the one order the app uses", () => {
    const role = () => ({
        readOnly: false,
        mcp: [],
        mcpTools: {},
        skills: []
    });
    const ordered = permissionsFromControlApi({
        schema: "autodev-control-permissions-v2",
        executionContractObserved: true,
        source: "test",
        readOnly: true,
        revision: "c".repeat(64),
        sourceText: PERMISSIONS_SOURCE_TEXT,
        policyStatus: "valid",
        policyReason: null,
        applied: null,
        appliedSource: "/tmp/codex/config.toml",
        policy: {
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            webSearch: true
        },
        // Deliberately scrambled, plus two roles outside the fixed four.
        rolePermissions: {
            subagent: role(),
            worker: role(),
            orchestrator: role(),
            explorer: role(),
            smart: role(),
            default: role()
        }
    }).roleMatrices.map((matrix) => matrix.role);

    assert.deepEqual(ordered, ["default", "smart", "orchestrator", "subagent", "explorer", "worker"]);
});

test("the policy shows the canonical value the repository states", () => {
    // The policy is repository-owned and read-only here, so the page states the
    // value the canonical source holds: the same token an operator reads in
    // `.rulesync/permissions.jsonc`. A reworded spelling would be a second
    // vocabulary to keep in step with the file it describes.
    for (const approvalPolicy of ["on-request", "never"] as const) {
        const markup = renderToStaticMarkup(
            React.createElement(PermissionsView, {
                executionContractObserved: true,
                policy: {
                    approvalPolicy,
                    approvalsReviewer: "user",
                    webSearch: true
                },
                policyStatus: "valid",
                policyReason: null,
                revision: "1".repeat(64),
                applied: null,
                appliedSource: "/tmp/codex/config.toml",
                roleMatrices: [],
                sourceText: null
            })
        );
        assert.match(markup, new RegExp(`>${approvalPolicy}<`, "u"));
        assert.doesNotMatch(markup, /method="POST"|<select|name="expectedRevision"/iu);
    }
});

test("Every canonical Console route path maps to a canonical nav section", () => {
    for (const section of CANONICAL_NAVIGATION) {
        const path = canonicalNavPath(section);
        assert.equal(canonicalSectionFromPath(path), section);
    }
    assert.equal(canonicalSectionFromPath("/not-a-resource"), null);
});
test("Canonical nav order matches Configure/Observe/Operate grouping", () => {
    const expected: readonly CanonicalNavSection[] = [
        "Overview",
        "Agents",
        "Providers",
        "MCPs",
        "Skills",
        "Hooks",
        "Prompts",
        "Permissions",
        "Tools",
        "Usage",
        "Evaluations",
        "Playtesting",
        "Workspaces",
        "GitHub"
    ];
    assert.deepEqual([...CANONICAL_NAVIGATION], [...expected]);
});

test("a skill that reached the catalog but reached no agent says so", () => {
    // The memory system's last mile. A procedural memory promoted to a skill lands
    // in the RuleSync catalog with no role assignment; `/control/operations/get-skills` is
    // read-only and role assignment lives in the execution contract, so nothing in
    // the Console can give it one. The promotion reports success. The State column
    // used to badge every row "Configured" without reading the row, so this skill
    // sat beside "No roles assigned" under a green badge claiming it was fine.
    const renderWith = (eligibility: SkillEligibility[]): string =>
        renderToStaticMarkup(
            React.createElement(SkillsView, {
                executionContractObserved: true,
                skills: [
                    {
                        name: "release-checklist",
                        description: "Steps for cutting a release.",
                        path: ".rulesync/skills/release-checklist/SKILL.md",
                        scope: "user",
                        scopeLocation: "/home/operator/.agents/skills/release-checklist",
                        workspace: null
                    }
                ],
                eligibility,
                unresolvedAssignments: [],
                sourceValidity: true,
                validationIssues: [],
                assignmentRoles: ["orchestrator", "worker"],
                executionContractRevision: "c".repeat(64),
                telemetry: { observed: false, bySkill: new Map() }
            })
        );

    const unassigned = renderWith([{ skill: "release-checklist", roles: [], roleAssignment: "explicit" }]);
    assert.match(unassigned, /Not assigned/);
    assert.match(unassigned, /so nothing can invoke it/, "the badge says what the state costs, not just what it is");
    assert.doesNotMatch(unassigned, /data-status="configured"/, "the row is not badged as though being in the catalog were enough");

    assert.match(renderWith([{ skill: "release-checklist", roles: ["orchestrator", "reviewer"], roleAssignment: "explicit" }]), /Assigned/);

    const open = renderWith([{ skill: "release-checklist", roles: ["orchestrator", "worker"], roleAssignment: "default" }]);
    assert.equal(open.match(/All roles/gu)?.length, unassigned.match(/All roles/gu)!.length + 1, "the cell says so, besides the filter");
    assert.match(open, /Available/);
    assert.doesNotMatch(open, /No roles assigned|Open agent role/);
    const unverified = renderWith([{ skill: "release-checklist", roles: [], roleAssignment: "unavailable" }]);
    assert.match(unverified, /Unverified/);
    assert.doesNotMatch(unverified, /No roles assigned/);
    assert.equal(unverified.match(/All roles/gu)?.length, unassigned.match(/All roles/gu)?.length);

    // No eligibility entry at all is missing evidence, not an observed absence.
    // Folding it into "Not assigned" would claim we looked and found nothing.
    const unobserved = renderWith([]);
    assert.match(unobserved, /Not observed/);
    assert.doesNotMatch(unobserved, /Not assigned/);
});

test("Pagination reports the rows on the page and offers only the directions that exist", () => {
    const at = (offset: number, total: number): React.JSX.Element | null =>
        Pagination({
            label: "Records",
            offset,
            limit: 50,
            total,
            hrefForOffset: (next: number) => `/memory?offset=${next}`
        }) as React.JSX.Element | null;

    // The visible range is checked on the rendered component below, including
    // the short final page and a stale bookmark past the end.

    // A collection that fits in one page needs no bar at all.
    assert.equal(at(0, 12), null);
    assert.equal(at(0, 50), null);

    // The rendered strip stays short while retaining access to the first,
    // current, neighbouring, and last pages.
    const long = renderToStaticMarkup(at(600, 1204)) ?? "";
    assert.match(long, /aria-label="Page 1"/u);
    assert.match(long, /aria-label="Page 12"/u);
    assert.match(long, /aria-current="page"[^>]*>13<\/span>/u);
    assert.match(long, /aria-label="Page 14"/u);
    assert.match(long, /aria-label="Page 25"/u);
    assert.equal((long.match(/…/gu) ?? []).length, 2);

    const middle = renderToStaticMarkup(at(50, 120)) ?? "";
    assert.match(middle, /aria-label="Records pagination"/);
    assert.match(middle, /51–100 of 120/);
    assert.match(middle, /<a\b(?=[^>]*href="\/memory\?offset=0")(?=[^>]*rel="prev")[^>]*>/u);
    assert.match(middle, /<a\b(?=[^>]*href="\/memory\?offset=100")(?=[^>]*rel="next")[^>]*>/u);

    // The strip links to the pages, and every one of them is an exact multiple
    // of the page size -- the grid the URL resolver snaps an offset to.
    const strip = renderToStaticMarkup(at(50, 120)) ?? "";
    assert.match(strip, /<span aria-current="page"[^>]*>2<\/span>/u);
    assert.match(strip, /<a\b(?=[^>]*href="\/memory\?offset=0")(?=[^>]*aria-label="Page 1")[^>]*>/u);
    assert.match(strip, /<a\b(?=[^>]*href="\/memory\?offset=100")(?=[^>]*aria-label="Page 3")[^>]*>/u);

    // The unavailable direction is inert text, not a dead link a keyboard
    // operator could focus and find did nothing.
    const first = renderToStaticMarkup(at(0, 120)) ?? "";
    assert.match(first, /<span aria-disabled="true"[^>]*>Previous<\/span>/);
    assert.match(first, /<a\b(?=[^>]*href="\/memory\?offset=50")(?=[^>]*rel="next")[^>]*>/u);

    const last = renderToStaticMarkup(at(100, 120)) ?? "";
    assert.match(last, /<span aria-disabled="true"[^>]*>Next<\/span>/);
    assert.match(last, /<a\b(?=[^>]*href="\/memory\?offset=50")(?=[^>]*rel="prev")[^>]*>/u);

    // Past the end of a collection too small to paginate, the bar survives to
    // carry the way back.
    const pastEnd = renderToStaticMarkup(at(100, 12)) ?? "";
    assert.match(pastEnd, /No rows on this page/);
    assert.match(pastEnd, /<a\b(?=[^>]*href="\/memory\?offset=0")(?=[^>]*rel="prev")[^>]*>Last page<\/a>/u);
});

test("Agents responses fail closed rather than render an empty Configure surface", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const serve = (body: unknown) => ({
        fetchImpl: async (input: RequestInfo | URL) => controlApiMockResponse(input, body)
    });
    const agent = {
        id: "orchestrator",
        role: "orchestrator",
        kind: "orchestrator",
        readOnly: false,
        configured: true,
        valid: null,
        status: "configured",
        convergence: "not-observed",
        enablement: {
            kind: "observed",
            enabled: true,
            mutable: true,
            revision: "a".repeat(64)
        },
        primaryModel: "autodev/orchestrator",
        allowedProviders: ["claude"],
        mcps: [],
        skills: [],
        hasPrompt: true
    };
    const page = {
        schema: "autodev-control-agents-v2",
        source: "config/execution-contract.json",
        readOnly: false,
        executionContractObserved: true,
        totalAgents: 1,
        agents: [agent]
    };

    assert.equal((await fetchAgents(config, serve(page))).kind, "ok");

    // Agents had no guard, so a drifted payload rendered an empty Configure
    // surface that reads as "no agents are configured".
    for (const broken of [
        { ...page, schema: "autodev-control-agents-v0" },
        { ...page, totalAgents: "1" },
        // A payload that cannot say whether the execution contract was read cannot
        // support a count over its roles: the accessor that reads the contract
        // falls back to an empty contract when the read fails, so the roles alone
        // cannot tell an empty contract from a contract nobody read.
        { ...page, executionContractObserved: "yes" },
        { ...page, agents: {} },
        { ...page, agents: [{ ...agent, convergence: "healthy" }] },
        { ...page, agents: [{ ...agent, mcps: "lsp" }] },
        { ...page, agents: [{ ...agent, hasPrompt: "yes" }] },
        { ...page, agents: [{ ...agent, primaryModel: 7 }] },
        {
            ...page,
            agents: [
                {
                    ...agent,
                    enablement: { ...agent.enablement, revision: "malformed" }
                }
            ]
        },
        null
    ]) {
        assert.equal((await fetchAgents(config, serve(broken))).kind, "invalid-response", JSON.stringify(broken));
    }

    const detail = {
        ...agent,
        schema: "autodev-control-agent-detail-v3",
        promptPath: ".rulesync/subagents/orchestrator.md",
        systemPrompt: "You are the orchestrator.",
        reconciliation: {
            status: {
                convergence: "not-observed",
                desiredGeneration: "a".repeat(64),
                observedGeneration: null,
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: "The runtime has not yet reported observed state."
            },
            history: []
        }
    };
    assert.equal((await fetchAgentDetail("orchestrator", config, serve(detail))).kind, "ok");

    for (const broken of [
        { ...detail, schema: "autodev-control-agent-detail-v1" },
        { ...detail, promptPath: 5 },
        // The detail page composes configuration, runtime state, and reconciliation,
        // so a payload missing the reconciliation bundle must not render at all.
        { ...detail, reconciliation: undefined },
        {
            ...detail,
            reconciliation: {
                status: { convergence: "fine", explanation: "" },
                history: []
            }
        }
    ]) {
        assert.equal((await fetchAgentDetail("orchestrator", config, serve(broken))).kind, "invalid-response", JSON.stringify(broken));
    }

    // A prompt that is there and could not be read is published as null, and
    // null is a fact the Console understands: the prompt is not empty, it was
    // not read. The guard used to reject it, so the Runtime's honest answer
    // would have failed the page closed.
    assert.equal((await fetchAgentDetail("orchestrator", config, serve({ ...detail, systemPrompt: null }))).kind, "ok");
});

test("an agent detail whose prompt could not be read says the prompt is unavailable", () => {
    // The Runtime publishes null for a role prompt it could not read, and the
    // view already had a vocabulary for "the prompt is not available". What was
    // missing was a way for the Runtime to say so: it published an empty string,
    // which the page rendered as a prompt that was read and held nothing.
    const wire = {
        ...CONFIGURED_AGENT,
        schema: "autodev-control-agent-detail-v3",
        allowedProviders: ["claude"],
        mcps: [],
        skills: [],
        hasPrompt: true,
        promptPath: ".rulesync/subagents/orchestrator.md",
        systemPrompt: null,
        reconciliation: AGENT_RECONCILIATION
    } as unknown as ControlApiAgentDetailResponse;

    // The null is carried into the view as an absent prompt, not as an empty
    // one: the two say different things about the same role.
    const mapped = agentFromControlApi(wire);
    assert.equal(mapped.systemPrompt, undefined);

    const unavailable = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent: mapped,
            reconciliation: AGENT_RECONCILIATION
        })
    );
    assert.match(unavailable, /data-prompt-state="unavailable"/);
    assert.match(unavailable, /Role prompt content is unavailable\./);
    assert.equal(unavailable.includes("System prompt"), false);

    const read = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent: { ...CONFIGURED_AGENT, systemPrompt: "You are the orchestrator." },
            reconciliation: AGENT_RECONCILIATION
        })
    );
    assert.match(read, /You are the orchestrator\./);
    assert.equal(read.includes('data-prompt-state="unavailable"'), false);
});

test("Catalog collections fail closed on unreadable responses", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const serve = (body: unknown) => ({
        fetchImpl: async (input: RequestInfo | URL) => controlApiMockResponse(input, body)
    });

    // An unreadable catalog reaching a view is an empty collection, and an empty
    // collection is a claim ("no MCP servers are configured") that a shape the
    // Console cannot read does not support.
    //
    // Each accepted fixture below is a *complete* row. That is load-bearing: a row
    // missing only the identifier used to pass here, which is how an incomplete
    // payload reached the view and threw instead of failing closed. See "a catalog
    // row missing the fields its view reads fails closed instead of throwing".
    const mcps = {
        schema: "autodev-control-mcps-v3",
        gateway: {
            label: "com.codex.autodev-mcp-gateway",
            installed: true,
            ready: true,
            port: 3312,
            readinessUrl: "http://127.0.0.1:3312/readyz",
            generation: "generation-1",
            workspace: "/workspace",
            role: "orchestrator",
            roles: ["orchestrator"],
            surfaceUrl: "http://127.0.0.1:3312/chatgpt/mcp",
            reviewed: { lsp: ["lsp_hover"] },
            grants: { lsp: ["lsp_hover"] },
            error: null
        },
        source: ".rulesync/mcp.jsonc",
        revision: "b".repeat(64),
        readOnly: false,
        valid: true,
        issues: [],
        servers: [
            {
                name: "lsp",
                enabled: true,
                transport: "stdio",
                targetOverrides: [],
                declared: true,
                roles: []
            }
        ]
    };
    assert.equal((await fetchMcps(config, serve(mcps))).kind, "ok");
    for (const broken of [
        { ...mcps, schema: "autodev-control-mcps-v0" },
        { ...mcps, servers: {} },
        { ...mcps, servers: [{ enabled: true }] },
        { ...mcps, valid: "yes" },
        { ...mcps, valid: false, issues: [{ location: "mcpServers.lsp" }] },
        { ...mcps, valid: false, issues: [{ location: "a", message: 7 }] }
    ]) {
        assert.equal((await fetchMcps(config, serve(broken))).kind, "invalid-response", JSON.stringify(broken));
    }
    // A Runtime that omits the reasons entirely fails closed too. Without this
    // the field could be dropped at the source and every page would still render,
    // reporting "no servers" with no way to tell that from "the servers could not
    // be applied".
    const { issues: _omittedIssues, ...mcpsWithoutIssues } = mcps;
    assert.equal((await fetchMcps(config, serve({ ...mcpsWithoutIssues, valid: false }))).kind, "invalid-response");

    // The runtime observation read fails closed the same way. Its verdict is
    // what the page shows as the server's health, so an unreadable verdict must
    // not reach the page as a default.
    const mcpRuntime = {
        schema: "autodev-control-mcp-runtime-v4",
        source: "runtime.telemetry",
        publishedAt: null,
        inFlight: null,
        nativeTasks: null,
        nativeTaskScopes: null,
        observedServers: 1,
        health: {
            ready: 1,
            error: 0,
            stale: 0,
            configured: 0,
            observed: 0
        },
        servers: [
            {
                name: "lsp",
                health: "ready",
                lastSeenAt: "2026-10-22T12:00:00.000Z",
                lastStatus: "ready",
                initAttempts: 1,
                toolDiscoveryAttempts: 1,
                failures: 0,
                toolCalls: 4,
                averageDurationMs: 42,
                roles: [],
                tools: []
            }
        ]
    };
    assert.equal((await fetchMcpRuntime(config, serve(mcpRuntime))).kind, "ok");
    for (const broken of [
        { ...mcpRuntime, schema: "autodev-control-mcp-runtime-v0" },
        { ...mcpRuntime, observedServers: "1" },
        { ...mcpRuntime, health: { ...mcpRuntime.health, ready: "1" } },
        { ...mcpRuntime, servers: {} },
        // A verdict outside the Runtime's vocabulary is not a readiness claim, so
        // it must not be rendered as one.
        {
            ...mcpRuntime,
            servers: [{ ...mcpRuntime.servers[0], health: "healthy" }]
        },
        {
            ...mcpRuntime,
            servers: [{ ...mcpRuntime.servers[0], lastSeenAt: 17 }]
        },
        {
            ...mcpRuntime,
            servers: [{ ...mcpRuntime.servers[0], toolCalls: "4" }]
        },
        {
            ...mcpRuntime,
            servers: [{ ...mcpRuntime.servers[0], tools: [{ name: "x" }] }]
        },
        {
            ...mcpRuntime,
            servers: [{ ...mcpRuntime.servers[0], roles: [{ role: "x" }] }]
        }
    ]) {
        assert.equal((await fetchMcpRuntime(config, serve(broken))).kind, "invalid-response", JSON.stringify(broken));
    }

    // The applied read fails closed the same way: its launch keys and its
    // reconciliation are what the page compares the declaration against, so a
    // payload the Console cannot read must not reach the page.
    const mcpApplied = {
        schema: "autodev-control-mcp-applied-v3",
        source: "/codex/provider-runtime/mcp-servers.json",
        declarationSource: ".rulesync/mcp.jsonc",
        target: "codexcli",
        available: true,
        declaredServers: [
            {
                name: "context7",
                command: null,
                args: [],
                cwd: null,
                url: "https://mcp.context7.com/mcp",
                bearerTokenEnvVar: "CONTEXT7_API_KEY",
                httpHeaderNames: []
            }
        ],
        servers: [
            {
                name: "lsp",
                command: "bash",
                args: ["-lc", "exec lsp"],
                cwd: null,
                url: null,
                bearerTokenEnvVar: null,
                httpHeaderNames: []
            }
        ],
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "a".repeat(64),
                observedGeneration: "a".repeat(64),
                lastApplyAt: null,
                lastObservationAt: "2026-10-22T12:00:00.000Z",
                lastError: null,
                explanation: "The runtime has observed the latest desired generation."
            },
            history: []
        }
    };
    let operationUrl: string | undefined;
    const appliedResult = await fetchMcpApplied(config, {
        fetchImpl: async (input) => {
            operationUrl = fetchInputUrl(input);
            return Response.json({ ok: true, data: mcpApplied });
        }
    });
    assert.equal(appliedResult.kind, "ok");
    assert.equal(operationUrl, `${config.baseUrl}/control/operations/get-mcp-applied`);
    const serveAppliedOperation = (body: unknown) => ({ fetchImpl: async () => Response.json({ ok: true, data: body }) });
    for (const broken of [
        { ...mcpApplied, schema: "autodev-control-mcp-applied-v0" },
        { ...mcpApplied, available: "true" },
        { ...mcpApplied, target: 17 },
        // The reconciliation is the Runtime's own verdict; a payload without one
        // cannot be rendered as a verdict.
        { ...mcpApplied, reconciliation: undefined },
        { ...mcpApplied, servers: {} },
        {
            ...mcpApplied,
            servers: [{ ...mcpApplied.servers[0], command: 7 }]
        },
        {
            ...mcpApplied,
            servers: [{ ...mcpApplied.servers[0], args: "exec lsp" }]
        },
        {
            ...mcpApplied,
            servers: [{ ...mcpApplied.servers[0], httpHeaderNames: [7] }]
        },
        // The retired shape that carried header values is refused outright.
        {
            ...mcpApplied,
            servers: [
                {
                    ...mcpApplied.servers[0],
                    httpHeaderNames: undefined,
                    httpHeaders: { Authorization: "x" }
                }
            ]
        }
    ]) {
        assert.equal((await fetchMcpApplied(config, serveAppliedOperation(broken))).kind, "invalid-response", JSON.stringify(broken));
    }

    const tools = {
        schema: "autodev-control-tools-v2",
        source: "catalog",
        readOnly: true,
        coverage: "complete",
        validity: "valid",
        executionContractObserved: true,
        totalTools: 1,
        usageLink: "/usage",
        tools: [
            {
                name: "web_search",
                source: "native",
                sourceAuthority: "codex-native",
                exposedRoles: [],
                availability: "configured"
            }
        ]
    };
    assert.equal((await fetchTools(config, serve(tools))).kind, "ok");
    // A payload that does not say whether the execution contract was read cannot
    // support the catalogue's counts: the accessor that reads the contract falls
    // back to an empty contract when the read fails, so the roles alone cannot
    // tell an empty contract from a contract nobody read. The Console refuses
    // the payload rather than counting a catalogue whose second half nobody
    // looked at.
    const { executionContractObserved: _omitted, ...withoutContractObservation } = tools;
    for (const broken of [
        // Coverage and validity are the page's whole honesty budget; a drifted
        // vocabulary must not silently become "unknown"/"not-observed".
        { ...tools, coverage: "full" },
        { ...tools, validity: "ok" },
        { ...tools, tools: {} },
        { ...tools, totalTools: "1" },
        { ...tools, executionContractObserved: "yes" },
        withoutContractObservation
    ]) {
        assert.equal((await fetchTools(config, serve(broken))).kind, "invalid-response", JSON.stringify(broken));
    }

    const hooks = {
        schema: "autodev-control-hooks-v2",
        source: ".rulesync/hooks.jsonc",
        readOnly: true,
        valid: null,
        issues: [],
        revision: "c".repeat(64),
        sourceText: HOOKS_SOURCE_TEXT,
        target: "codexcli",
        events: [
            {
                event: "preToolUse",
                origin: "shared",
                actions: [{ type: "command", command: "echo hi" }]
            }
        ]
    };
    assert.equal((await fetchHooks(config, serve(hooks))).kind, "ok");
    assert.equal((await fetchHooks(config, serve({ ...hooks, readOnly: false }))).kind, "invalid-response");
    // A declaration that declares no events is a declaration, not a shape the
    // Console cannot read.
    assert.equal((await fetchHooks(config, serve({ ...hooks, events: [] }))).kind, "ok");
    // A shape the Console cannot read is not that.
    assert.equal((await fetchHooks(config, serve({ ...hooks, events: {} }))).kind, "invalid-response");
    // An event whose actions could not be read is not an event the operator can
    // act on, so the response fails closed rather than carrying it.
    assert.equal(
        (
            await fetchHooks(
                config,
                serve({
                    ...hooks,
                    events: [{ event: "preToolUse", origin: "shared", actions: "nope" }]
                })
            )
        ).kind,
        "invalid-response"
    );
    // A revision is the handle a write compares against, so a response without
    // one cannot offer a write that could be guarded.
    assert.equal((await fetchHooks(config, serve({ ...hooks, revision: undefined }))).kind, "invalid-response");
    // A response that reports the source invalid but carries no reasons at all is
    // the shape this field exists to end, so it fails closed with the rest.
    const { issues: _absentIssues, ...hooksWithoutIssues } = hooks;
    assert.equal((await fetchHooks(config, serve({ ...hooksWithoutIssues, valid: false }))).kind, "invalid-response");
    assert.equal((await fetchHooks(config, serve({ ...hooks, issues: [{ location: "line 3" }] }))).kind, "invalid-response");

    // The applied side is the Runtime's own projection, and a projection carries
    // no declaration origin: the Runtime publishes what it installed, not where
    // the declaration said the event was declared.
    //
    // The Console once required an origin of an applied event, so the applied
    // read could never be read on any Runtime -- including one that had
    // published a projection. The page then said the projection "could not be
    // read", which is indistinguishable from a Runtime that published nothing.
    // No fixture covered it: the one applied response the tests knew about was
    // the one the Console had made up.
    const hooksApplied = {
        schema: "autodev-control-hooks-applied-v1",
        source: "/codex/hooks.json",
        declarationSource: ".rulesync/hooks.jsonc",
        target: "codexcli",
        available: true,
        declaredEvents: [
            {
                event: "preToolUse",
                origin: "shared",
                actions: [{ type: "command", command: "echo hi" }]
            }
        ],
        events: [
            {
                event: "preToolUse",
                actions: [{ type: "command", command: "echo hi" }]
            }
        ],
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "1",
                observedGeneration: "1",
                lastApplyAt: null,
                lastObservationAt: "2026-01-01T00:00:00.000Z",
                lastError: null,
                explanation: "The projection matches the declaration."
            },
            history: []
        }
    };
    let hooksOperationUrl: string | undefined;
    const appliedHooksResult = await fetchHooksApplied(config, {
        fetchImpl: async (input) => {
            hooksOperationUrl = fetchInputUrl(input);
            return Response.json({ ok: true, data: hooksApplied });
        }
    });
    assert.equal(appliedHooksResult.kind, "ok");
    assert.equal(hooksOperationUrl, `${config.baseUrl}/control/operations/get-hooks-applied`);
    // The declared side still says where the event is declared, so a declared
    // event without one fails closed rather than losing the fact that decides
    // who else an edit reaches.
    assert.equal(
        (
            await fetchHooksApplied(
                config,
                serveAppliedOperation({
                    ...hooksApplied,
                    declaredEvents: [
                        {
                            event: "preToolUse",
                            actions: [{ type: "command", command: "echo hi" }]
                        }
                    ]
                })
            )
        ).kind,
        "invalid-response"
    );
    // An applied event whose actions could not be read is not an event the
    // operator can act on, so the response fails closed rather than carrying it.
    assert.equal(
        (
            await fetchHooksApplied(
                config,
                serveAppliedOperation({
                    ...hooksApplied,
                    events: [{ event: "preToolUse", actions: "nope" }]
                })
            )
        ).kind,
        "invalid-response"
    );
    // A projection that could not be read at all is a fact the Runtime states,
    // not a shape the Console refuses: an unavailable projection is still a
    // readable answer, and it must not read as an unreadable contract.
    assert.equal((await fetchHooksApplied(config, serveAppliedOperation({ ...hooksApplied, available: false, events: [] }))).kind, "ok");

    const evaluations = {
        schema: "autodev-control-evaluations-v1",
        source: "evaluations",
        readOnly: true,
        totalEvaluations: 0,
        truncated: false,
        evaluations: []
    };
    assert.equal((await fetchEvaluations(config, serve(evaluations))).kind, "ok");
    for (const broken of [
        { ...evaluations, schema: "autodev-control-evaluations-v0" },
        { ...evaluations, evaluations: {} },
        { ...evaluations, evaluations: [{ model: "x" }] }
    ]) {
        assert.equal((await fetchEvaluations(config, serve(broken))).kind, "invalid-response", JSON.stringify(broken));
    }

    // A well-formed but empty catalog is still an observed empty state and must
    // keep rendering as empty rather than turning into an error.
    assert.equal((await fetchMcps(config, serve({ ...mcps, servers: [] }))).kind, "ok");
});

test("the workspace catalog fetcher returns the canonical Incur operation result", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const serve = (body: unknown) => ({
        fetchImpl: async () => Response.json({ ok: true, data: body, meta: { operation: "list-workspace-catalog" } })
    });
    const workspaceId = "SimulatorLife/AutoDev";
    // The catalog result is passed to Console consumers in the shape defined
    // by the canonical operation.
    const catalog = {
        schema: "autodev-control-workspaces-v4",
        source: "config/workspaces.json",
        readOnly: true,
        catalogStatus: "valid",
        revision: "e".repeat(64),
        totalWorkspaces: 1,
        reconciliation: {
            status: {
                convergence: "converged",
                desiredGeneration: "e".repeat(64),
                observedGeneration: "e".repeat(64),
                lastApplyAt: "2026-10-07T00:00:00Z",
                lastObservationAt: "2026-10-07T00:00:05Z",
                lastError: null,
                explanation: "The canonical catalog matches the desired state."
            },
            history: []
        },
        workspaces: [
            {
                id: workspaceId,
                baseBranch: "main",
                enabled: true,
                agentRoles: null,
                configuration: { status: "configured" },
                runtime: { status: "not-observed" }
            }
        ],
        observedProjectCatalog: {
            readOnly: true,
            status: "available",
            projects: [
                {
                    projectId: "project_0123456789abcdef",
                    repositoryIds: ["SimulatorLife/AutoDev"],
                    checkouts: [
                        {
                            checkoutId: "checkout_0123456789abcdef",
                            checkoutRoot: "/Users/example/AutoDev",
                            branch: "main",
                            identityKind: "git"
                        }
                    ]
                }
            ]
        }
    };
    const listed = await fetchWorkspaces(config, serve(catalog));
    assert.deepEqual(listed, { kind: "ok", data: catalog });

    // An unavailable catalog is a legitimate operation result and keeps its
    // own status in the Console.
    const unavailable = await fetchWorkspaces(config, serve({ ...catalog, catalogStatus: "unavailable", totalWorkspaces: null }));
    assert.equal(unavailable.kind, "ok");
});

test("ProvidersView renders configuration columns and live provider counts", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProvidersView, {
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            providers: PROVIDERS_FIXTURE,
            models: { status: "available", data: MODELS_FIXTURE }
        })
    );
    assert.match(markup, /data-feature="providers"/);
    assert.match(markup, /<nav aria-label="Providers views"/);
    assert.match(markup, /data-tab-item="providers"[^>]*>|aria-current="page"[^>]*data-tab-item="providers"/);
    assert.match(markup, /data-tab-panel="providers"/);

    // Exactly the five columns the contract names, in its order. Read the label
    // element: two of them carry a help affordance beside the label, and that
    // affordance is not part of the column's name.
    const headers = Array.from(markup.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gu), (match) => {
        const label = /<span[^>]*data-column-label="[^"]*"[^>]*>([\s\S]*?)<\/span>/u.exec(match[1] ?? "");
        return (label?.[1] ?? "").replaceAll(/<[^>]*>/g, "").trim();
    });
    assert.deepEqual(headers, ["Provider", "Status", "Active Agents", "Roles", "Agent Limits"]);
    for (const provider of PROVIDERS_FIXTURE.providers) {
        const providerLink = anchorMarkupForHref(markup, `/providers/${encodeURIComponent(provider.id)}`);
        assert.ok(providerLink, `${provider.id} must link to its detail page`);
        assert.ok(providerLink.includes(`title="${provider.id}"`), "a clipped provider identifier must remain available to sighted users on hover");

        const marker = `data-live-agent-provider="${provider.id}"`;
        const start = markup.indexOf(marker);
        assert.notEqual(start, -1);
        const cell = markup.slice(start, markup.indexOf("</span>", start));
        // An absent live count is the shared placeholder -- a muted dash that
        // still carries the state -- and never a number borrowed from the
        // provider's health.
        assert.match(cell, /data-not-observed="true"/u, "provider health cannot substitute for the missing canonical Runtime live-count projection");
        assert.doesNotMatch(cell, />Not observed</u);
    }

    // The contract asks for a help affordance on the Roles and Agent Limits
    // headers, and on those two only.
    const helped = Array.from(markup.matchAll(/data-column-help="([^"]*)"/gu), (match) => match[1]);
    assert.deepEqual(helped, ["roles", "agentLimits"]);
    for (const id of helped) {
        const headerText = id === "roles" ? "Roles" : "Agent Limits";
        const button = new RegExp(`<button[^>]*data-column-help="${id}"[^>]*>[^<]*</button>`, "u").exec(markup);
        assert.ok(button, `${id} must render a keyboard-operable help button`);
        assert.match(button[0], new RegExp(`aria-label="Help for ${headerText}"`, "u"));
        assert.doesNotMatch(button[0], /title=/u, "the explanation must not be repeated in a native hover title");

        const descriptionId = /aria-describedby="([^"]+)"/u.exec(button[0])?.[1];
        assert.notEqual(descriptionId, undefined, `${id} must link its explanation to the help button`);
        const explanation = new RegExp(`<span id="${descriptionId}" class="sr-only">([^<]+)</span>`, "u").exec(markup)?.[1] ?? "";
        assert.ok(explanation.length >= 40, `${id} must carry real help text, not a bare glyph: ${JSON.stringify(explanation)}`);
        assert.equal(markup.split(explanation).length - 1, 1, `${id} must have only one accessible explanation source`);
        assert.match(markup, new RegExp(`<th[^>]*aria-label="${headerText}"`, "u"), `${id} must preserve the column's accessible name`);
    }
    for (const removed of ["Role enablement", "Health", "Credential", "Models", "Tier priority"]) {
        assert.ok(!headers.includes(removed), `the ${removed} column must not come back`);
    }

    // Every role gets its own form on every provider row, carrying both the
    // priority and the model it would set.
    const forms = formTags(markup);
    for (const provider of ["claude", "codex"]) {
        for (const role of ["orchestrator", "subagent"]) {
            const form = forms.find((tag) => tag.includes(`action="/api/providers/${provider}/roles/${role}"`));
            assert.ok(form, `${provider} ${role} controls must be in its row`);
            assert.equal(hiddenValue(markup, form, "returnTo"), "/providers");
            assert.equal(hiddenValue(markup, form, "provider"), provider);
            assert.equal(hiddenValue(markup, form, "role"), role);
        }
    }

    // No global row-order handle is presented: routing order is per role/tier.
    assert.equal(markup.includes("⠿"), false);
    assert.doesNotMatch(markup, /draggable=/u);

    // Every role form shares one grid so labels and selects stay aligned. The
    // label column is a fixed 92px -- what `Orchestrator` needs with its icon --
    // and a column sized to its own content gave every row its own geometry:
    // the four rows' controls started at four different x positions, so the
    // columns did not line up at all. `console/e2e/provider-role-alignment-
    // acceptance.spec.ts` measures that in the browser.
    const roleForms = forms.filter((form) => form.includes("data-role-form="));
    assert.equal(roleForms.length, PROVIDERS_FIXTURE.providers.length * 2);
    for (const roleForm of roleForms) {
        assert.match(roleForm, /grid-cols-\[5\.75rem_5rem_12rem_7rem\]/u);
        assert.doesNotMatch(roleForm, /flex-wrap/u);
    }
    assert.doesNotMatch(markup, /data-apply-role|>Apply<\/button>/u);
    const autoSubmitSelects = markup.match(/<select\b[^>]*data-submit-on-change="true"[^>]*>/gu) ?? [];
    assert.equal(
        autoSubmitSelects.length,
        PROVIDERS_FIXTURE.providers.length * 3,
        "priority and model selections both apply immediately for every role"
    );
    // The Subagent model is one hierarchical select per provider.
    for (const provider of ["claude", "codex"]) {
        assert.match(markup, new RegExp(`data-hierarchical-select="select-model-${provider}-subagent"`, "u"));
    }

    // The read-only codex provider keeps all four roles' controls in place,
    // disabled, with the reason. Its configuration is preserved, not hidden.
    assert.match(markup, /data-role-form="codex-subagent"[\s\S]*?data-role-priority="subagent"/);
    assert.match(markup, /This provider is disabled\. Enable it to change its roles\./);
    // A disabled role's model control stays visible so the chosen model remains
    // recoverable, and is disabled so it cannot become an active selection. The
    // fixture's disabled role is codex's orchestrator.
    assert.match(markup, /data-role-model="orchestrator"[^>]*data-dimmed="true"/);
    assert.match(markup, /class="[^"]*warning[^"]*"[^>]*data-role-priority="orchestrator"/);
    const disabledPrioritySelect = markup.match(/<select\b(?=[^>]*data-select="role-priority-codex-orchestrator")[^>]*>/u)?.[0] ?? "";
    const activePrioritySelect = markup.match(/<select\b(?=[^>]*data-select="role-priority-claude-subagent")[^>]*>/u)?.[0] ?? "";
    assert.ok(disabledPrioritySelect);
    assert.ok(activePrioritySelect);
    for (const sharedClass of [
        "appearance-none",
        "rounded",
        "border-border-strong",
        "bg-input",
        "pl-3",
        "pr-8",
        "py-1.5",
        "text-sm",
        "min-w-0",
        "max-w-full"
    ]) {
        assert.ok(disabledPrioritySelect.includes(sharedClass), `Disabled keeps shared select style ${sharedClass}`);
        assert.ok(activePrioritySelect.includes(sharedClass), `P1 uses shared select style ${sharedClass}`);
    }
    assert.match(disabledPrioritySelect, /data-tone="warning"/u);
    assert.match(disabledPrioritySelect, /data-\[tone=warning\]:border-warning\/60/u);
    assert.match(disabledPrioritySelect, /data-\[tone=warning\]:bg-warning\/15/u);
    assert.match(disabledPrioritySelect, /data-\[tone=warning\]:text-warning/u);
    assert.doesNotMatch(activePrioritySelect, /data-tone="warning"/u);

    // Each role control carries a distinct id: four role forms submit `priority`
    // from one page, so a shared id would leave every label ambiguous.
    const ids = Array.from(markup.matchAll(/id="(select-[^"]+)"/gu), (m) => m[1]);
    assert.equal(new Set(ids).size, ids.length, `duplicate select ids make labels ambiguous: ${ids.join(", ")}`);

    // Status is one verdict per provider, not a summary of parts. claude is both
    // cooling down and missing its credential, and the verdict names the
    // credential: that is the blocker the operator has to fix first, and a
    // verdict that also mentioned the cooldown would be two answers to one
    // question. Exactly one status badge per row.
    assert.match(markup, /Missing LITELLM_API_KEY/);
    assert.match(markup, />Disabled</);
    const badges = (markup.match(/<[^>]*data-status="[^>]*>/gu) ?? []).filter((tag) => !tag.includes("data-enablement="));
    // Two providers, two verdicts: the StatCards do not render badges, and the
    // enablement control reports its own state.
    assert.equal(badges.length, 2);

    // Agent Limits: both axes per provider, plus the provider-wide disable.
    for (const provider of ["claude", "codex"]) {
        const form = forms.find((tag) => tag.includes(`action="/api/providers/${provider}/limits"`));
        assert.ok(form, `${provider} agent limits must be in its row`);
        assert.equal(hiddenValue(markup, form, "provider"), provider);
        assert.match(markup, new RegExp(`data-limit-value="${provider}-perSession"`));
        assert.match(markup, new RegExp(`data-limit-value="${provider}-acrossSessions"`));
    }
    assert.match(markup, /action="\/api\/providers\/claude"[\s\S]*?data-enablement="provider" data-enablement-target="claude"/);

    assert.match(markup, /data-section="routing-priority"/);
    assert.match(markup, /Each scope tries groups in order; providers within a group share load\./);
    assert.match(markup, /orchestrator \(root\)/);
    assert.equal(markup.includes('data-enablement-form="model"'), false);
});

test("a Disabled role's rendered form still submits the five fields its route requires", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProvidersView, {
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            providers: PROVIDERS_FIXTURE,
            models: { status: "available", data: MODELS_FIXTURE }
        })
    );
    const formTag = formTags(markup).find((tag) => /data-role-form="codex-orchestrator"/u.test(tag));
    assert.ok(formTag, "the Disabled role's form must be present");
    // `formTags` yields the opening tag only, so slice the element body out of
    // the markup to inspect what the form actually contains.
    const start = markup.indexOf(formTag);
    const body = markup.slice(start, markup.indexOf("</form>", start));

    // Reproduce what a browser actually submits rather than what the markup
    // contains: a `disabled` control contributes nothing, and a control with no
    // name contributes nothing. The role route rejects anything that is not
    // exactly these five fields, so this is the list that decides whether
    // re-enabling the role works at all.
    //
    // The attribute test must not match Tailwind's `disabled:` variant, which
    // sits in every SelectField's class list: `\bdisabled\b` matches that text
    // and reports every select on the page as disabled.
    const DISABLED_ATTRIBUTE = /(?:^|\s)disabled(?=[\s/>=]|$)/u;
    const submitted: string[] = [];
    for (const control of body.matchAll(/<(input|select)\b([^>]*)>/gu)) {
        const attributes = control[2] ?? "";
        if (DISABLED_ATTRIBUTE.test(attributes)) continue;
        const name = /\bname="([^"]*)"/u.exec(attributes)?.[1];
        if (!name) continue;
        submitted.push(name);
    }
    assert.deepEqual(
        [...submitted].sort(compareStrings),
        ["model", "priority", "provider", "reasoningEffort", "returnTo", "role"],
        "the Disabled role's form must submit every field the route demands"
    );

    // The model is dimmed and non-interactive, so the value has to arrive from
    // the hidden carry. Drop that carry and this assertion is what fails.
    const isSelectIsDisabled = /<select[^>]*(?:^|\s)disabled(?:[\s/>=]|>)/u.test(body);
    assert.ok(isSelectIsDisabled, "the role's model select must be disabled while the role is Disabled");
    assert.equal(hiddenValue(markup, formTag, "model"), "");

    // A globally disabled provider keeps both fields disabled with their reason.
    // There is no redundant submit control that could only trigger a refused write.
    const immutableTag = formTags(markup).find((tag) => /data-role-form="codex-subagent"/u.test(tag));
    assert.ok(immutableTag, "the immutable role's form must be present");
    const immutableStart = markup.indexOf(immutableTag);
    const immutableBody = markup.slice(immutableStart, markup.indexOf("</form>", immutableStart));
    const immutableSelects = Array.from(immutableBody.matchAll(/<select\b([^>]*)>/gu), (match) => match[1] ?? "");
    assert.equal(immutableSelects.length, 1);
    for (const attributes of immutableSelects) {
        assert.match(attributes, /(?:^|\s)disabled(?=[\s/>=]|$)/u);
        assert.match(attributes, /title="This provider is disabled\. Enable it to change its roles\."/u);
    }
    // The Subagent model's menu is closed to changes too, with the same reason.
    assert.match(
        immutableBody,
        /id="select-model-codex-subagent"[^>]*aria-disabled="true"[^>]*title="[^"]*This provider is disabled\. Enable it to change its roles\."/u
    );
    assert.doesNotMatch(immutableBody, /<details/u);
    assert.doesNotMatch(immutableBody, /data-apply-role|>Apply<\/button>/u);
});

test("a Disabled role preserves its exact assignment while provider discovery is unavailable", () => {
    // A provider timeout must not erase an operator's existing choice. The
    // Console carries the exact current assignment while disabling new model
    // choices; Runtime accepts that unchanged value but rejects a replacement
    // until a current provider listing confirms it is routeable.
    const base = PROVIDERS_FIXTURE.providers[0]!;
    const markup = renderToStaticMarkup(
        React.createElement(ProvidersView, {
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            providers: {
                ...PROVIDERS_FIXTURE,
                providers: [
                    {
                        ...base,
                        id: "antigravity-gemini",
                        disabled: false,
                        // Keep the fixture shapes and change only what this case needs:
                        // the provider offers exactly one model, and Subagent is Disabled
                        // while holding a model that is not among them.
                        models: [
                            {
                                model: "gemini-3.8-flash-high",
                                tier: base.models[0]?.tier ?? "default"
                            }
                        ],
                        roles: {
                            ...base.roles,
                            subagent: {
                                ...base.roles.subagent,
                                priority: "disabled",
                                model: "a-removed-model"
                            }
                        }
                    }
                ]
            },
            models: { status: "available", data: MODELS_FIXTURE }
        })
    );
    const formTag = formTags(markup).find((tag) => /data-role-form="antigravity-gemini-subagent"/u.test(tag));
    assert.ok(formTag, "the Disabled role form must be present");
    assert.equal(
        hiddenValue(markup, formTag, "model"),
        "a-removed-model",
        "the exact existing assignment must be preserved during an unavailable read"
    );
    const start = markup.indexOf(formTag);
    const body = markup.slice(start, markup.indexOf("</form>", start));
    const submitted = [];
    for (const control of body.matchAll(/<(input|select)\b([^>]*)>/gu)) {
        const attributes = control[2] ?? "";
        if (/(?:^|\s)disabled(?=[\s/>=]|$)/u.test(attributes)) continue;
        const name = /\bname="([^"]*)"/u.exec(attributes)?.[1];
        if (!name) continue;
        submitted.push(name);
    }
    assert.deepEqual(
        [...submitted].sort(compareStrings),
        ["model", "priority", "provider", "reasoningEffort", "returnTo", "role"],
        "the role must still submit every field the route demands"
    );
});

test("ProvidersView Models tab puts each model's toggle next to the model", () => {
    const liveModelCounts = Object.fromEntries(MODELS_FIXTURE.models.map((model, index) => [`${model.provider}/${model.id}`, index + 1]));
    const markup = renderToStaticMarkup(
        React.createElement(ProvidersView, {
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            providers: PROVIDERS_FIXTURE,
            models: { status: "available", data: MODELS_FIXTURE },
            runtime: {
                schema: "autodev-control-runtime-v3",
                routerInstanceId: "router-fixture",
                lifecycle: {
                    state: "ready",
                    draining: false,
                    changedAt: "2026-10-05T15:00:00.000Z",
                    activeResponseRequests: 0
                },
                concurrency: {},
                inFlightRequestCount: 0,
                liveSessions: null,
                liveAgents: {
                    count: MODELS_FIXTURE.models.length,
                    byRole: {},
                    byProvider: {},
                    byWorkspace: {},
                    byProviderRole: {},
                    byModelRole: {},
                    byModel: liveModelCounts,
                    missingProvider: 0,
                    missingModel: 0
                }
            },
            activeTab: "models"
        })
    );
    assert.match(markup, /data-tab-panel="models"/);
    const forms = formTags(markup);
    assert.equal(forms.length, 3);
    for (const model of MODELS_FIXTURE.models) {
        const form = forms.find((tag) => tag.includes(`action="/api/models/${model.provider}/${model.id}"`));
        assert.ok(form, `${model.id} toggle must be next to the model`);
        assert.ok(markup.includes(`href="/providers/${model.provider}/models/${model.id}"`), `${model.id} must link to its detail view`);
        assert.ok(markup.includes(`data-live-agent-model="${model.id}"`), `${model.id} must show its live instance count`);
        assert.equal(hiddenValue(markup, form, "provider"), model.provider);
        assert.equal(hiddenValue(markup, form, "model"), model.id);
        assert.equal(hiddenValue(markup, form, "returnTo"), "/providers?tab=models");
        assert.equal(hiddenValue(markup, form, "enabled"), String(!model.enablement.enabled));
    }
    assert.equal(markup.includes('data-enablement-form="provider-role"'), false);

    const unavailable = renderToStaticMarkup(
        React.createElement(ProvidersView, {
            modelDiscovery: {
                status: "unavailable",
                message: "Runtime unreachable"
            },
            providers: PROVIDERS_FIXTURE,
            models: { status: "unavailable", message: "Runtime unreachable" },
            activeTab: "models"
        })
    );
    assert.match(unavailable, /data-model-routing-state="unavailable"/);
    assert.match(unavailable, /data-model-discovery-state="unavailable"/);
    assert.match(unavailable, /Runtime unreachable/);
    assert.equal(unavailable.includes('data-enablement-form="model"'), false);
});

test("Models tab keeps provider-reported IDs that Runtime cannot route visible without controls", () => {
    const modelDiscovery = {
        status: "available" as const,
        data: {
            ...PROVIDER_MODEL_DISCOVERY_FIXTURE.data,
            providers: PROVIDER_MODEL_DISCOVERY_FIXTURE.data.providers.map((entry) => {
                if (entry.provider !== "claude" || entry.discovery.status !== "observed") {
                    return entry;
                }
                return {
                    provider: entry.provider,
                    discovery: {
                        status: "observed" as const,
                        source: entry.discovery.source,
                        observedAt: entry.discovery.observedAt,
                        lastAttemptAt: entry.discovery.lastAttemptAt,
                        models: [
                            ...entry.discovery.models,
                            {
                                id: "claude-preview-unroutable",
                                displayName: "Claude Preview (unroutable)",
                                routeability: {
                                    status: "unsupported" as const,
                                    reason: "Runtime has no route for this model ID."
                                }
                            }
                        ]
                    }
                };
            })
        }
    };
    const markup = renderToStaticMarkup(
        React.createElement(ProvidersView, {
            modelDiscovery,
            providers: PROVIDERS_FIXTURE,
            models: { status: "available", data: MODELS_FIXTURE },
            activeTab: "models"
        })
    );
    assert.match(markup, /data-section="unsupported-models"/u);
    assert.match(markup, /data-unsupported-model="claude-preview-unroutable"/u);
    assert.match(markup, /Runtime has no route for this model ID\./u);
    assert.match(markup, /Observed · 3 models/u);
    assert.doesNotMatch(markup, /href="\/providers\/claude\/models\/claude-preview-unroutable"/u);
    assert.equal(
        formTags(markup).some((form) => form.includes("claude-preview-unroutable")),
        false,
        "unsupported models stay visible but have no enablement control"
    );
});

test("ProviderDetailView keeps the provider's role and model toggles on its page", () => {
    const claude = PROVIDERS_FIXTURE.providers[0]!;
    const markup = renderToStaticMarkup(
        React.createElement(ProviderDetailView, {
            usagePanel: providerUsageView({
                provider: claude,
                reading: { status: "observed", attempts: 42, failures: 3 }
            }),
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            provider: claude,
            tiers: PROVIDERS_FIXTURE.tiers,
            orchestratorTier: PROVIDERS_FIXTURE.orchestratorTier,
            models: MODELS_FIXTURE.models.filter((model) => model.provider === "claude")
        })
    );
    assert.match(markup, /data-feature="provider-detail"/);
    assert.doesNotMatch(markup, /<nav aria-label="Breadcrumb"/);
    assert.match(markup, /Selecting a priority or model applies immediately\./u);

    const forms = formTags(markup);
    // All four roles get the same controls the Providers row offers, because the
    // contextual-controls rule puts an item's controls on its row *and* in its
    // detail view. They used to drift: this panel used to list two roles.
    const roleForms = forms.filter((form) => form.includes("data-role-form="));
    const modelForms = forms.filter((form) => form.includes('data-enablement-form="model"'));
    assert.equal(roleForms.length, 2);
    assert.match(markup, /data-section="provider-agent-limits"/);
    assert.match(markup, /data-provider-limits="claude"/);
    assert.match(markup, /data-enablement="provider" data-enablement-target="claude"/);
    assert.equal(
        forms.filter((form) => form.includes('action="/api/providers/claude/limits"')).length,
        1,
        "provider detail reuses the same limits mutation as the Providers row"
    );
    assert.equal(
        forms.filter((form) => form.includes('action="/api/providers/claude"')).length,
        1,
        "provider detail reuses the same enablement mutation as the Providers row"
    );
    for (const role of ["orchestrator", "subagent"]) {
        assert.ok(
            roleForms.some((form) => form.includes(`action="/api/providers/claude/roles/${role}"`)),
            `${role} controls must be on the provider detail page`
        );
    }
    assert.equal(modelForms.length, 2);
    for (const form of forms) {
        assert.equal(hiddenValue(markup, form, "returnTo"), "/providers/claude");
    }
    assert.ok(modelForms.some((form) => form.includes('action="/api/models/claude/sonnet"')));

    assert.match(markup, /data-section="provider-health"/);
    assert.match(markup, /2026-10-05T16:00:00.000Z/);
    assert.match(markup, /session_limit · HTTP 429/);
    assert.match(markup, /Last check/);
    assert.match(markup, /data-section="provider-usage"[^>]*data-provider-usage-status="observed"/u);
    assert.match(markup, /Physical attempts · last 7 days/u);
    assert.match(markup, /Failed attempts · last 7 days/u);
    assert.match(markup, /href="\/usage\?range=7D&amp;provider=claude"/u);
    // The provider's own pages come from its record and open outside the Console.
    for (const [kind, href] of Object.entries(claude.links)) {
        assert.match(
            markup,
            new RegExp(`<a href="${href}" target="_blank" rel="noopener noreferrer"[^>]*data-provider-link="${kind}"`),
            `provider detail links to the provider's ${kind} page`
        );
    }
    assert.match(markup, /Orchestrator reasoning effort/);
    assert.match(markup, /Missing LITELLM_API_KEY/);
    assert.equal(markup.includes("gpt-6-luna"), false);

    const withoutModels = renderToStaticMarkup(
        React.createElement(ProviderDetailView, {
            usagePanel: providerUsageView({
                provider: PROVIDERS_FIXTURE.providers[1]!,
                reading: { status: "not-observed" }
            }),
            modelDiscovery: {
                status: "unavailable",
                message: "Runtime unreachable"
            },
            provider: PROVIDERS_FIXTURE.providers[1]!,
            tiers: PROVIDERS_FIXTURE.tiers,
            orchestratorTier: PROVIDERS_FIXTURE.orchestratorTier,
            models: null
        })
    );
    assert.equal(withoutModels.includes('data-enablement-form="model"'), false);
    // An unconfigured page renders no link rather than a dead one.
    assert.match(withoutModels, /data-provider-link="usage"/);
    assert.equal(withoutModels.includes('data-provider-link="documentation"'), false);
    assert.match(withoutModels, /Runtime routing state could not be read/);
    assert.match(withoutModels, /has not reported live evidence/);
});

test("ProviderDetailView reads an absent provider route without throwing", async () => {
    // `route` is nullable, but "nullable" means the Runtime sent an explicit
    // `null`. A payload that omits the key arrives as `undefined`, which is not
    // `null` -- so a `=== null` guard falls straight through to `.healthUrl` and
    // throws `TypeError: Cannot read properties of undefined`. Nothing in the v2
    // contract requires `route`, and the response guard does not check it, so an
    // omitted route reaches this view rather than being rejected as incompatible.
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const omittedRoute = {
        ...PROVIDERS_FIXTURE,
        providers: PROVIDERS_FIXTURE.providers.map((entry) => {
            const clone: Record<string, unknown> = { ...entry };
            delete clone.route;
            return clone;
        })
    };

    const accepted = await fetchProviders(config, {
        fetchImpl: async () => incurOperationResponse(omittedRoute)
    });
    assert.equal(accepted.kind, "ok", "an omitted route is not a v2 violation");
    assert.equal(accepted.kind === "ok" && "route" in accepted.data.providers[0]!, false, "the accepted record really has no route key");

    const render = (provider: ControlApiProviderRecord): string =>
        renderToStaticMarkup(
            React.createElement(ProviderDetailView, {
                usagePanel: providerUsageView({
                    provider,
                    reading: { status: "not-observed" }
                }),
                modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
                provider,
                tiers: PROVIDERS_FIXTURE.tiers,
                orchestratorTier: PROVIDERS_FIXTURE.orchestratorTier,
                models: null,
                runtime: {
                    schema: "autodev-control-runtime-v3",
                    routerInstanceId: "router-fixture",
                    lifecycle: {
                        state: "ready",
                        draining: false,
                        changedAt: "2026-10-10T12:00:00.000Z",
                        activeResponseRequests: 0
                    },
                    concurrency: {},
                    inFlightRequestCount: 0,
                    liveSessions: null,
                    liveAgents: {
                        count: 0,
                        byRole: {},
                        byProvider: {},
                        byModel: {},
                        byWorkspace: {},
                        byProviderRole: {},
                        byModelRole: {},
                        missingProvider: 0,
                        missingModel: 0
                    }
                }
            })
        );

    const omitted = render(omittedRoute.providers[0]! as unknown as ControlApiProviderRecord);
    assert.match(omitted, /data-feature="provider-detail"/);
    assert.match(omitted, new RegExp(NOT_OBSERVED_LABEL));

    // An explicit null route keeps saying the same thing it always did: the two
    // states stay distinguishable rather than collapsing into one label.
    const explicitNull = render({
        ...PROVIDERS_FIXTURE.providers[0]!,
        route: null
    });
    assert.match(explicitNull, new RegExp(NOT_OBSERVED_LABEL));

    // A present route with no health URL is still "None configured", not
    // "not observed": the fix must not widen the observed case away.
    const noHealthUrl = render({
        ...PROVIDERS_FIXTURE.providers[0]!,
        route: {
            baseUrl: "http://127.0.0.1:4000/v1",
            healthUrl: null
        }
    });
    assert.match(noHealthUrl, /None configured/);
    const healthSectionStart = noHealthUrl.indexOf('data-section="provider-health"');
    assert.notEqual(healthSectionStart, -1);
    const healthSectionEnd = noHealthUrl.indexOf("</section>", healthSectionStart);
    assert.ok(healthSectionEnd > healthSectionStart);
    assert.equal(noHealthUrl.slice(healthSectionStart, healthSectionEnd).includes(NOT_OBSERVED_LABEL), false);
});

test("ModelDetailView renders the model toggle under its provider's breadcrumbs", () => {
    const sonnet = MODELS_FIXTURE.models[1]!;
    const markup = renderToStaticMarkup(
        React.createElement(ModelDetailView, {
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            model: sonnet,
            provider: PROVIDERS_FIXTURE.providers[0]!
        })
    );
    assert.match(markup, /data-feature="model-detail"/);
    assert.doesNotMatch(markup, /<nav aria-label="Breadcrumb"/);
    const forms = formTags(markup);
    assert.equal(forms.length, 1);
    assert.match(forms[0]!, /action="\/api\/models\/claude\/sonnet"/);
    assert.equal(hiddenValue(markup, forms[0]!, "returnTo"), "/providers/claude/models/sonnet");
    assert.equal(hiddenValue(markup, forms[0]!, "enabled"), "true");
    // Every fixed role is listed read-only, with its priority rather than the
    // removed enabled boolean.
    for (const role of ["orchestrator", "subagent"]) {
        assert.match(markup, new RegExp(`${role}: (P[123]|Disabled)`));
    }
    assert.match(markup, /href="\/usage\?model=sonnet&amp;provider=claude"/);
});

test("ModelDetailView surfaces model convergence as its own verdict beside the toggle", () => {
    const cases = [
        { id: "claude-opus-5-5", status: "converged", generation: "enabled=true" },
        { id: "sonnet", status: "not-observed", generation: "enabled=false" },
        { id: "gpt-6-luna", status: "pending", generation: "enabled=true" }
    ];
    for (const { id, status, generation } of cases) {
        const model = MODELS_FIXTURE.models.find((entry) => entry.id === id)!;
        const markup = renderToStaticMarkup(
            React.createElement(ModelDetailView, {
                modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
                model,
                provider: PROVIDERS_FIXTURE.providers[0]!
            })
        );
        // The toggle states the desired change and the convergence verdict states
        // whether the runtime has observed it. Collapsing them would report a
        // model as settled purely because it is switched on.
        assert.match(
            markup,
            new RegExp(String.raw`data-section="model-enablement"[\s\S]*?data-status="${status}"`, "u"),
            `${id} must render its ${status} verdict`
        );
        assert.match(markup, new RegExp(`Desired: ${generation}`, "u"), `${id} must keep its desired generation reachable`);
    }
});

test("Providers surfaces report unconfirmed changes without optimistic state", () => {
    for (const element of [
        React.createElement(ProvidersView, {
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            providers: PROVIDERS_FIXTURE,
            models: { status: "available", data: MODELS_FIXTURE },
            controlFailed: true
        }),
        React.createElement(ProviderDetailView, {
            usagePanel: providerUsageView({
                provider: PROVIDERS_FIXTURE.providers[0]!,
                reading: { status: "not-observed" }
            }),
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            provider: PROVIDERS_FIXTURE.providers[0]!,
            tiers: PROVIDERS_FIXTURE.tiers,
            orchestratorTier: PROVIDERS_FIXTURE.orchestratorTier,
            models: null,
            controlFailed: true
        }),
        React.createElement(ModelDetailView, {
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            model: MODELS_FIXTURE.models[0]!,
            provider: null,
            controlFailed: true
        })
    ]) {
        const markup = renderToStaticMarkup(element);
        assert.match(markup, /data-control-outcome="failed"/);
        assert.match(markup, /could not be confirmed/);
    }
});

test("Providers toggles may only return to Providers pages", () => {
    for (const path of [
        "/providers",
        "/providers?tab=providers",
        "/providers?tab=models",
        "/providers/claude",
        "/providers/antigravity-gemini/models/gemini-3.8-flash-high"
    ]) {
        assert.equal(isProvidersReturnPath(path), true, path);
    }
    for (const path of [
        null,
        "",
        "/agents",
        "//attacker.test/providers",
        "https://attacker.test/providers",
        "/providers?tab=evil",
        "/providers/../agents",
        "/providers/claude/roles/orchestrator"
    ]) {
        assert.equal(isProvidersReturnPath(path), false, String(path));
    }
    assert.equal(withControlFailure("/providers?tab=models"), "/providers?tab=models&control=failed");
    assert.equal(withControlFailure("/providers/claude"), "/providers/claude?control=failed");
});

const CONTROL_ROUTE_ENV_KEYS = ["AUTODEV_CONTROL_API_TOKEN", "AUTODEV_CONTROL_API_BASE_URL"] as const;

async function withControlRouteEnvironment(token: string, fetchImpl: typeof fetch, run: () => Promise<void>): Promise<void> {
    const previousFetch = fetch;
    const saved = Object.fromEntries(CONTROL_ROUTE_ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.AUTODEV_CONTROL_API_TOKEN = token;
    process.env.AUTODEV_CONTROL_API_BASE_URL = "http://127.0.0.1:4101";
    setGlobalFetch(fetchImpl);
    try {
        await run();
    } finally {
        setGlobalFetch(previousFetch);
        for (const key of CONTROL_ROUTE_ENV_KEYS) {
            const value = saved[key];
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

function sameOriginFormRequest(
    path: string,
    body: string,
    overrides: {
        readonly origin?: string;
        readonly fetchSite?: string;
        readonly contentType?: string;
    } = {}
): NextRequest {
    return new NextRequest("http://console.test" + path, {
        method: "POST",
        headers: {
            origin: overrides.origin ?? "http://console.test",
            host: "console.test",
            "sec-fetch-site": overrides.fetchSite ?? "same-origin",
            "content-type": overrides.contentType ?? "application/x-www-form-urlencoded"
        },
        body
    });
}

test("every provider mutation addresses its canonical Control API operation path", async () => {
    const token = "provider-path-route-server-token";
    const requested: Array<{ readonly url: string; readonly method: string; readonly body: unknown }> = [];
    await withControlRouteEnvironment(
        token,
        async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            requested.push({ url: request.url, method: request.method, body: JSON.parse(await request.text()) });
            return incurOperationResponse({
                schema: "autodev-control-provider-limits-v1",
                provider: "claude",
                agentLimits: { perSession: 3, acrossSessions: null },
                agentModels: [],
                previous: null,
                actor: LOCAL_CONTROL_API_ACTOR,
                reconciliation: {
                    status: {
                        convergence: "converged",
                        desiredGeneration: "provider-limits=3",
                        observedGeneration: "provider-limits=3",
                        lastApplyAt: "2026-11-07T12:00:00.000Z",
                        lastObservationAt: "2026-11-07T12:00:00.000Z",
                        lastError: null,
                        explanation: "Provider limits match desired configuration."
                    },
                    history: []
                }
            });
        },
        async () => {
            const limits = await providerLimitsRoute.POST(
                sameOriginFormRequest(
                    "/api/providers/claude/limits",
                    new URLSearchParams({
                        provider: "claude",
                        returnTo: "/providers",
                        perSession: "unlimited",
                        acrossSessions: "unlimited",
                        setPerSession: "3"
                    }).toString()
                ),
                { params: Promise.resolve({ provider: "claude" }) }
            );
            assert.equal(limits.status, 303);
            assert.equal(limits.headers.get("location"), "/providers");
        }
    );

    assert.deepEqual(
        requested.map((entry) => ({ path: new URL(entry.url).pathname, method: entry.method, body: entry.body })),
        [{ path: "/control/operations/update-provider-limits", method: "PATCH", body: { provider: "claude", perSession: 3, acrossSessions: null } }]
    );
});

test("ProviderDetailView offers the Agent CLI choice only for a model-API provider", () => {
    const claude = PROVIDERS_FIXTURE.providers[0]!;
    const render = (provider: typeof claude) =>
        renderToStaticMarkup(
            React.createElement(ProviderDetailView, {
                usagePanel: providerUsageView({ provider, reading: { status: "observed", attempts: 0, failures: 0 } }),
                modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
                provider,
                tiers: PROVIDERS_FIXTURE.tiers,
                orchestratorTier: PROVIDERS_FIXTURE.orchestratorTier,
                models: []
            })
        );
    assert.doesNotMatch(render(claude), /data-section="provider-model-api-host"/u, "a provider with its own harness has no host choice");

    const lattice = {
        ...claude,
        id: "lattice",
        modelApi: {
            api: "openai-chat" as const,
            host: "mcode",
            chosenHost: null,
            hosts: [{ id: "mcode", label: "MiniMax Code", installed: true }]
        }
    };
    const markup = render(lattice);
    assert.match(markup, /data-section="provider-model-api-host"/u);
    const form = formTags(markup).find((tag) => tag.includes('action="/api/providers/lattice/host"'));
    assert.ok(form, "the host choice posts to the provider's host route");
    assert.match(markup, /<option value="default" selected="">Default \(MiniMax Code\)<\/option>/u);
    assert.match(markup, /<option value="mcode">MiniMax Code<\/option>/u);
    assert.match(markup, /Turns run in MiniMax Code over openai-chat\./u);

    const uninstalled = render({
        ...lattice,
        modelApi: { ...lattice.modelApi, chosenHost: "mcode", hosts: [{ id: "mcode", label: "MiniMax Code", installed: false }] }
    });
    assert.match(uninstalled, /<option value="mcode" selected="">MiniMax Code \(not installed\)<\/option>/u);
    assert.match(uninstalled, /MiniMax Code is not installed; this provider cannot run agents until it is\./u);
});

test("provider-host Console route sends a typed PATCH, mapping default to the protocol's default host", async () => {
    const token = "provider-host-route-server-token";
    const requests: Array<{ path: string; method: string | undefined; body: unknown }> = [];
    await withControlRouteEnvironment(
        token,
        async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            requests.push({ path: new URL(request.url).pathname, method: request.method, body: JSON.parse(await request.text()) });
            return incurOperationResponse({
                schema: "autodev-control-provider-host-v1",
                provider: "lattice",
                modelApi: { api: "openai-chat", host: "mcode", chosenHost: null, hosts: [{ id: "mcode", label: "MiniMax Code", installed: true }] },
                previous: "mcode",
                actor: LOCAL_CONTROL_API_ACTOR,
                reconciliation: {
                    status: {
                        convergence: "converged",
                        desiredGeneration: "provider-host=default",
                        observedGeneration: "provider-host=default",
                        lastApplyAt: "2026-12-09T12:00:00.000Z",
                        lastObservationAt: "2026-12-09T12:00:00.000Z",
                        lastError: null,
                        explanation: "Provider host matches desired configuration."
                    },
                    history: []
                }
            });
        },
        async () => {
            const post = (fields: Record<string, string>) =>
                providerHostRoute.POST(sameOriginFormRequest("/api/providers/lattice/host", new URLSearchParams(fields).toString()), {
                    params: Promise.resolve({ provider: "lattice" })
                });
            const cleared = await post({ provider: "lattice", returnTo: "/providers/lattice", host: "default" });
            assert.equal(cleared.status, 303);
            assert.equal(cleared.headers.get("location"), "/providers/lattice");
            const chosen = await post({ provider: "lattice", returnTo: "/providers/lattice", host: "mcode" });
            assert.equal(chosen.status, 303);
            const malformed = await post({ provider: "lattice", returnTo: "/providers/lattice", host: "Not A Host!" });
            assert.notEqual(malformed.headers.get("location"), "/providers/lattice", "a malformed host is never sent");
            const mismatched = await post({ provider: "claude", returnTo: "/providers/lattice", host: "mcode" });
            assert.notEqual(mismatched.headers.get("location"), "/providers/lattice", "the form must name the routed provider");
        }
    );
    assert.deepEqual(requests, [
        { path: "/control/operations/update-provider-host", method: "PATCH", body: { provider: "lattice", host: null } },
        { path: "/control/operations/update-provider-host", method: "PATCH", body: { provider: "lattice", host: "mcode" } }
    ]);
});

test("provider-role Console route sends only a same-origin typed PATCH and returns to the toggle's page", async () => {
    const token = "provider-role-route-server-token";
    const requests: Array<{
        readonly url: string;
        readonly method: string | undefined;
        readonly headers: Headers;
        readonly body: string;
    }> = [];
    await withControlRouteEnvironment(
        token,
        async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            requests.push({
                url: request.url,
                method: request.method,
                headers: request.headers,
                body: await request.text()
            });
            return incurOperationResponse({
                schema: "autodev-control-provider-role-v3",
                provider: "codex",
                role: "orchestrator",
                priority: "disabled",
                model: null,
                previous: null,
                actor: LOCAL_CONTROL_API_ACTOR,
                reconciliation: {
                    status: {
                        convergence: "converged",
                        desiredGeneration: "provider-role=disabled",
                        observedGeneration: "provider-role=disabled",
                        lastApplyAt: "2026-11-07T12:00:00.000Z",
                        lastObservationAt: "2026-11-07T12:00:00.000Z",
                        lastError: null,
                        explanation: "Provider role assignment converged."
                    },
                    history: []
                }
            });
        },
        async () => {
            const response = await providerRoleRoute.POST(
                sameOriginFormRequest(
                    "/api/providers/codex/roles/orchestrator",
                    new URLSearchParams({
                        provider: "codex",
                        role: "orchestrator",
                        priority: "disabled",
                        model: "",
                        returnTo: "/providers/codex"
                    }).toString()
                ),
                { params: Promise.resolve({ provider: "codex", role: "orchestrator" }) }
            );

            assert.equal(response.status, 303);
            assert.equal(response.headers.get("location"), "/providers/codex");
            assert.equal(requests.length, 1);
            assert.equal(requests[0]?.url, "http://127.0.0.1:4101/control/operations/update-provider-routing");
            assert.equal(requests[0]?.method, "PATCH");
            assert.equal(requests[0]?.headers.get("authorization"), "Bearer " + token);
            assert.equal(requests[0]?.headers.get("x-autodev-actor"), LOCAL_CONTROL_API_ACTOR);
            assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {
                provider: "codex",
                scope: "orchestrator",
                priority: "disabled",
                model: null
            });
        }
    );
});

test("provider-role Console route fails closed for CSRF, foreign return paths, and malformed or oversized forms", async () => {
    let fetchCalls = 0;
    const validFields = {
        provider: "codex",
        role: "orchestrator",
        priority: "1",
        model: "gpt-6-luna",
        returnTo: "/providers/codex"
    };
    const validBody = new URLSearchParams(validFields).toString();
    const DEFAULT_FAILURE = "/providers?control=failed";
    const PAGE_FAILURE = "/providers/codex?control=failed";
    const cases = [
        {
            name: "cross-origin Origin",
            origin: "http://attacker.test",
            fetchSite: "cross-site",
            expected: DEFAULT_FAILURE
        },
        {
            name: "same-site but not same-origin fetch",
            fetchSite: "same-site",
            expected: DEFAULT_FAILURE
        },
        {
            name: "malformed Origin with a path",
            origin: "http://console.test/attacker",
            expected: DEFAULT_FAILURE
        },
        {
            name: "content type prefix spoof",
            contentType: "application/x-www-form-urlencoded-evil",
            expected: DEFAULT_FAILURE
        },
        {
            name: "path traversal provider",
            provider: "..",
            expected: DEFAULT_FAILURE
        },
        {
            name: "oversized body",
            body: "x".repeat(4097),
            expected: DEFAULT_FAILURE
        },
        {
            name: "foreign return path",
            body: new URLSearchParams({
                ...validFields,
                returnTo: "https://attacker.test/"
            }).toString(),
            expected: DEFAULT_FAILURE
        },
        {
            name: "non-Providers return path",
            body: new URLSearchParams({
                ...validFields,
                returnTo: "/agents"
            }).toString(),
            expected: DEFAULT_FAILURE
        },
        {
            name: "extra form field",
            body: validBody + "&extra=value",
            expected: PAGE_FAILURE
        },
        {
            name: "provider and role mismatch",
            role: "subagent",
            expected: PAGE_FAILURE
        },
        {
            name: "priority the operator never chose",
            body: new URLSearchParams({
                ...validFields,
                priority: ""
            }).toString(),
            expected: PAGE_FAILURE
        },
        {
            name: "priority outside P1/P2/P3/Disabled",
            body: new URLSearchParams({
                ...validFields,
                priority: "P1"
            }).toString(),
            expected: PAGE_FAILURE
        }
    ];

    await withControlRouteEnvironment(
        "provider-role-no-fetch-token",
        async () => {
            fetchCalls += 1;
            return Response.json({ error: "unexpected mutation" }, { status: 500 });
        },
        async () => {
            for (const testCase of cases) {
                const provider = testCase.provider ?? "codex";
                const role = testCase.role ?? "orchestrator";
                const response = await providerRoleRoute.POST(
                    sameOriginFormRequest(`/api/providers/${provider}/roles/${role}`, testCase.body ?? validBody, testCase),
                    { params: Promise.resolve({ provider, role }) }
                );
                assert.equal(response.status, 303, testCase.name);
                assert.equal(response.headers.get("location"), testCase.expected, testCase.name);
            }
            assert.equal(fetchCalls, 0);
        }
    );
});

test("Providers mutation routes export only POST", () => {
    for (const route of [providerRoleRoute, providerRoute, providerCheckRoute, providerLimitsRoute, modelRoute]) {
        assert.equal(typeof route.POST, "function");
        assert.equal("GET" in route, false);
        assert.equal("PATCH" in route, false);
        assert.equal("PUT" in route, false);
        assert.equal("DELETE" in route, false);
    }
});

test("provider check Console route asks Runtime to re-check the provider and returns to Providers", async () => {
    const requests: Array<{ url: string; method: string | undefined; body: unknown }> = [];
    await withControlRouteEnvironment(
        "provider-check-route-token",
        async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            requests.push({ url: request.url, method: request.method, body: JSON.parse(await request.text()) });
            return incurOperationResponse({
                schema: "autodev-control-provider-check-v1",
                provider: "opencli-gemini",
                check: {
                    at: "2026-11-07T12:00:00.000Z",
                    ok: false,
                    failureClass: "probe_unavailable",
                    detail: "The provider's live probe failed."
                },
                health: null
            });
        },
        async () => {
            const send = (body: string, provider = "opencli-gemini") =>
                providerCheckRoute.POST(sameOriginFormRequest(`/api/providers/${provider}/check`, body), { params: Promise.resolve({ provider }) });
            const valid = new URLSearchParams({
                provider: "opencli-gemini",
                returnTo: "/providers?tab=providers"
            }).toString();
            // A check that ran is not a failed request, even if the provider is
            // still unavailable: the refreshed page carries that verdict.
            const ran = await send(valid);
            assert.equal(ran.status, 303);
            assert.equal(ran.headers.get("location"), "/providers?tab=providers");
            assert.equal(requests.length, 1);
            assert.equal(new URL(requests[0]!.url).pathname, "/control/operations/refresh-provider");
            assert.equal(requests[0]!.method, "POST");
            assert.deepEqual(requests[0]!.body, { provider: "opencli-gemini" });
            // A mismatched or padded form never reaches Runtime.
            const mismatched = await send(valid, "opencli-chatgpt");
            assert.equal(mismatched.headers.get("location"), "/providers?tab=providers&control=failed");
            const padded = await send(valid + "&extra=value");
            assert.equal(padded.headers.get("location"), "/providers?tab=providers&control=failed");
            assert.equal(requests.length, 1);
        }
    );
});

test("provider-role Console route returns an unconfirmed failure when Runtime rejects the PATCH", async () => {
    await withControlRouteEnvironment(
        "provider-role-rejected-token",
        async () =>
            Response.json(
                {
                    error: {
                        code: "autodev_control_api_operator_required",
                        message: "An operator actor is required.",
                        status: 403
                    }
                },
                { status: 403 }
            ),
        async () => {
            const response = await providerRoleRoute.POST(
                sameOriginFormRequest(
                    "/api/providers/codex/roles/orchestrator",
                    new URLSearchParams({
                        provider: "codex",
                        role: "orchestrator",
                        enabled: "false",
                        returnTo: "/providers?tab=providers"
                    }).toString()
                ),
                { params: Promise.resolve({ provider: "codex", role: "orchestrator" }) }
            );
            assert.equal(response.status, 303);
            assert.equal(response.headers.get("location"), "/providers?tab=providers&control=failed");
            assert.equal(response.headers.get("location")?.includes("rejected-token"), false);
        }
    );
});

test("model Console route uses the canonical enablement operation and returns to the toggle's page", async () => {
    const token = "model-route-server-token";
    const requests: Array<{
        readonly url: string;
        readonly method: string | undefined;
        readonly headers: Headers;
        readonly body: string;
    }> = [];
    await withControlRouteEnvironment(
        token,
        async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            requests.push({
                url: request.url,
                method: request.method,
                headers: request.headers,
                body: await request.text()
            });
            return incurOperationResponse({
                schema: "autodev-control-model-v2",
                provider: "antigravity-gemini",
                model: "gemini-3.8-flash-high",
                enabled: false,
                previous: true,
                actor: LOCAL_CONTROL_API_ACTOR,
                reconciliation: {
                    status: {
                        convergence: "converged",
                        desiredGeneration: "model=disabled",
                        observedGeneration: "model=disabled",
                        lastApplyAt: "2026-11-07T12:00:00.000Z",
                        lastObservationAt: "2026-11-07T12:00:00.000Z",
                        lastError: null,
                        explanation: "Model enablement converged."
                    },
                    history: []
                }
            });
        },
        async () => {
            const response = await modelRoute.POST(
                sameOriginFormRequest(
                    "/api/models/antigravity-gemini/gemini-3.8-flash-high",
                    new URLSearchParams({
                        provider: "antigravity-gemini",
                        model: "gemini-3.8-flash-high",
                        enabled: "false",
                        returnTo: "/providers?tab=models"
                    }).toString()
                ),
                {
                    params: Promise.resolve({
                        provider: "antigravity-gemini",
                        model: "gemini-3.8-flash-high"
                    })
                }
            );
            assert.equal(response.status, 303);
            assert.equal(response.headers.get("location"), "/providers?tab=models");
            assert.equal(requests.length, 1);
            assert.equal(requests[0]?.url, "http://127.0.0.1:4101/control/operations/update-model-enablement");
            assert.equal(requests[0]?.method, "PATCH");
            assert.equal(requests[0]?.headers.get("authorization"), "Bearer " + token);
            assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {
                provider: "antigravity-gemini",
                model: "gemini-3.8-flash-high",
                enabled: false
            });
        }
    );
});

test("model Console route fails closed and reports Runtime rejections without a success claim", async () => {
    let fetchCalls = 0;
    const fields = {
        provider: "claude",
        model: "sonnet",
        enabled: "true",
        returnTo: "/providers/claude/models/sonnet"
    };
    const cases = [
        {
            name: "cross-origin Origin",
            origin: "http://attacker.test",
            fetchSite: "cross-site",
            expected: "/providers?tab=models&control=failed"
        },
        {
            name: "invalid model segment",
            model: "../agents",
            expected: "/providers?tab=models&control=failed"
        },
        {
            name: "foreign return path",
            body: new URLSearchParams({
                ...fields,
                returnTo: "//attacker.test"
            }).toString(),
            expected: "/providers?tab=models&control=failed"
        },
        {
            name: "provider mismatch",
            provider: "copilot",
            expected: "/providers/claude/models/sonnet?control=failed"
        },
        {
            name: "invalid provider segment",
            provider: "../agents",
            expected: "/providers?tab=models&control=failed"
        },
        {
            name: "model mismatch",
            model: "claude-opus-5-5",
            expected: "/providers/claude/models/sonnet?control=failed"
        },
        {
            name: "non-boolean enabled",
            body: new URLSearchParams({ ...fields, enabled: "yes" }).toString(),
            expected: "/providers/claude/models/sonnet?control=failed"
        }
    ];
    await withControlRouteEnvironment(
        "model-route-no-fetch-token",
        async () => {
            fetchCalls += 1;
            return Response.json({ error: "unexpected mutation" }, { status: 500 });
        },
        async () => {
            for (const testCase of cases) {
                const provider = testCase.provider ?? "claude";
                const model = testCase.model ?? "sonnet";
                const response = await modelRoute.POST(
                    sameOriginFormRequest(`/api/models/${provider}/${model}`, testCase.body ?? new URLSearchParams(fields).toString(), testCase),
                    { params: Promise.resolve({ provider, model }) }
                );
                assert.equal(response.status, 303, testCase.name);
                assert.equal(response.headers.get("location"), testCase.expected, testCase.name);
            }
            assert.equal(fetchCalls, 0);
        }
    );

    await withControlRouteEnvironment(
        "model-route-rejected-token",
        async () =>
            Response.json(
                {
                    error: {
                        code: "autodev_control_api_unknown_model",
                        message: "Unknown model.",
                        status: 404
                    }
                },
                { status: 404 }
            ),
        async () => {
            const response = await modelRoute.POST(sameOriginFormRequest("/api/models/claude/sonnet", new URLSearchParams(fields).toString()), {
                params: Promise.resolve({ provider: "claude", model: "sonnet" })
            });
            assert.equal(response.headers.get("location"), "/providers/claude/models/sonnet?control=failed");
        }
    );
});

test("Console rejects provider and model responses that do not match the v2 contracts", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const providersV1 = await fetchProviders(config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-providers-v1",
                providers: [],
                disabledOrchestratorProviders: [],
                disabledSubagentProviders: []
            })
    });
    assert.equal(providersV1.kind, "invalid-response");
    const modelsV1 = await fetchModels(config, {
        fetchImpl: async () =>
            incurOperationResponse({
                schema: "autodev-control-models-v1",
                source: "codex-model-catalog.json",
                readOnly: true,
                totalModels: 0,
                models: []
            })
    });
    assert.equal(modelsV1.kind, "invalid-response");

    const providers = await fetchProviders(config, {
        fetchImpl: async () => incurOperationResponse(PROVIDERS_FIXTURE)
    });
    assert.equal(providers.kind, "ok");
    const models = await fetchModels(config, {
        fetchImpl: async () => incurOperationResponse(MODELS_FIXTURE)
    });
    assert.equal(models.kind, "ok");
});

test("Console rejects a runtime response that does not match the v3 contract", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const valid = {
        schema: "autodev-control-runtime-v3",
        routerInstanceId: "router-uuid-test",
        lifecycle: {
            state: "ready",
            draining: false,
            changedAt: "2026-10-05T15:00:00.000Z",
            activeResponseRequests: 1
        },
        concurrency: { effectivePerSessionLimit: 2, activeSubagentThreads: 1 },
        inFlightRequestCount: 1,
        liveSessions: null,
        liveAgents: {
            count: 2,
            byRole: { fixtureRole: 2 },
            byProvider: { fixtureProvider: 2 },
            byModel: { "fixtureProvider/fixtureModel": 1 },
            byWorkspace: { "SimulatorLife/AutoDev": 2 },
            byProviderRole: { fixtureProvider: { fixtureRole: 2 } },
            byModelRole: { "fixtureProvider/fixtureModel": { fixtureRole: 1 } },
            missingProvider: 0,
            missingModel: 1
        }
    };
    const operationResponse = (data: unknown) => Response.json({ ok: true, data });
    const firstRequest: Array<{ url: string; method: string }> = [];
    assert.equal(
        (
            await fetchRuntime(config, {
                fetchImpl: async (input, init) => {
                    const request = input instanceof Request ? input : new Request(input, init);
                    firstRequest.push({ url: request.url, method: request.method });
                    return operationResponse(valid);
                }
            })
        ).kind,
        "ok"
    );
    assert.deepEqual(firstRequest, [
        {
            url: "http://127.0.0.1:4101/control/operations/get-runtime-status",
            method: "GET"
        }
    ]);
    const boundedLiveSessions = await fetchRuntime(config, {
        fetchImpl: async () =>
            operationResponse({
                ...valid,
                liveSessions: {
                    identitiesObserved: Array.from({ length: CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT }, (_, index) => ({
                        sessionId: `session-${String(index).padStart(3, "0")}`,
                        state: "active",
                        lastActivityAt: index,
                        provider: null,
                        model: null,
                        role: null,
                        clientSurface: null
                    })),
                    identifiedSessionCount: CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT + 1,
                    partial: true,
                    unattributedLiveActivityCount: 0
                }
            })
    });
    assert.equal(boundedLiveSessions.kind, "ok", "the Console accepts the Runtime's valid capped identity projection");
    const withDenial = await fetchRuntime(config, {
        fetchImpl: async () =>
            operationResponse({
                ...valid,
                concurrency: {
                    effectivePerSessionLimit: 8,
                    denials: 17,
                    denialsByReason: { per_session_limit: 12 },
                    lastDenial: {
                        requestId: "req-1",
                        role: "orchestrator",
                        reason: "per_session_limit",
                        timestamp: "2026-10-06T09:38:02.000Z"
                    }
                }
            })
    });
    assert.equal(withDenial.kind, "ok");

    // Runtime had no response guard at all, so every one of these rendered as a
    // healthy runtime. Each must fail closed into an explicit unavailable state
    // instead of reporting numbers nobody measured.
    for (const broken of [
        { ...valid, schema: "autodev-control-runtime-v0" },
        { ...valid, routerInstanceId: 7 },
        { ...valid, lifecycle: { state: 1 } },
        // A string that is not a state this build has a word for. `typeof === "string"`
        // accepted it, and the Console renders this value as the operator-facing word
        // on a status badge — so an unknown state reached a reader verbatim instead of
        // failing closed. The Runtime only ever emits `ready` or `draining`.
        { ...valid, lifecycle: { ...valid.lifecycle, state: "restarting" } },
        { ...valid, lifecycle: { state: "ready", draining: "yes" } },
        { ...valid, concurrency: { effectivePerSessionLimit: "two" } },
        // The source of the limit in force is the word the Console prints beside
        // the limit, so a value it has no word for must not reach the page. The
        // Runtime publishes one of three.
        { ...valid, concurrency: { configSource: "fixture" } },
        { ...valid, concurrency: { configFileSource: "somewhere_else" } },
        { ...valid, concurrency: { denialsByReason: { cap: "many" } } },
        { ...valid, liveAgents: undefined },
        {
            ...valid,
            liveAgents: {
                count: -1,
                byRole: {},
                byProvider: {},
                byModel: {},
                missingProvider: 0,
                missingModel: 0
            }
        },
        {
            ...valid,
            liveAgents: {
                count: 1,
                byRole: {},
                byProvider: {},
                byModel: { invalid: -1 },
                missingProvider: 0,
                missingModel: 0
            }
        },
        // The per-role split is a map of count maps; a role count that is not a
        // count must not reach a tooltip that reads it as one.
        {
            ...valid,
            liveAgents: {
                ...valid.liveAgents,
                byProviderRole: { fixtureProvider: { fixtureRole: "two" } }
            }
        },
        { ...valid, liveAgents: { ...valid.liveAgents, byModelRole: undefined } },
        // A recorded denial is a real object; only its absence or nullness counts
        // as "no denial observed". Rejecting the object would discard evidence.
        { ...valid, concurrency: { lastDenial: "per_session_limit" } },
        { ...valid, inFlightRequestCount: null },
        {
            ...valid,
            liveSessions: {
                identitiesObserved: [{ sessionId: "thread/unsafe", state: "active", lastActivityAt: 1 }],
                identifiedSessionCount: 1,
                partial: false,
                unattributedLiveActivityCount: 0
            }
        },
        {
            ...valid,
            liveSessions: {
                identitiesObserved: [
                    { sessionId: "session-b", state: "active", lastActivityAt: 1 },
                    { sessionId: "session-a", state: "active", lastActivityAt: 1 }
                ],
                identifiedSessionCount: 2,
                partial: false,
                unattributedLiveActivityCount: 0
            }
        },
        {
            ...valid,
            liveSessions: {
                identitiesObserved: [
                    {
                        sessionId: "session-a",
                        state: "active",
                        lastActivityAt: Number.MAX_SAFE_INTEGER
                    }
                ],
                identifiedSessionCount: 1,
                partial: false,
                unattributedLiveActivityCount: 0
            }
        },
        {
            ...valid,
            liveSessions: {
                identitiesObserved: [
                    {
                        sessionId: "session-a",
                        state: "active",
                        lastActivityAt: 1,
                        prompt: "must not cross the server boundary"
                    }
                ],
                identifiedSessionCount: 1,
                partial: false,
                unattributedLiveActivityCount: 0
            }
        },
        {
            ...valid,
            liveSessions: {
                identitiesObserved: [
                    {
                        sessionId: "session-a",
                        state: "active",
                        lastActivityAt: 1,
                        provider: 7,
                        model: null,
                        role: null
                    }
                ],
                identifiedSessionCount: 2,
                partial: true,
                unattributedLiveActivityCount: 0
            }
        },
        {
            ...valid,
            liveSessions: {
                identitiesObserved: [
                    {
                        sessionId: "session-a",
                        state: "active",
                        lastActivityAt: 1,
                        provider: null,
                        model: null,
                        role: null,
                        clientSurface: "not_a_surface"
                    }
                ],
                identifiedSessionCount: 1,
                partial: false,
                unattributedLiveActivityCount: 0
            }
        }
    ]) {
        assert.equal(
            (
                await fetchRuntime(config, {
                    fetchImpl: async () => operationResponse(broken)
                })
            ).kind,
            "invalid-response",
            JSON.stringify(broken)
        );
    }
});

test("AgentsView reports runtime counters as unobserved instead of zero", () => {
    const runtime = {
        schema: "autodev-control-runtime-v3",
        routerInstanceId: "router-uuid-test",
        lifecycle: {
            state: "ready",
            draining: true,
            changedAt: "2026-10-06T09:00:00.000Z",
            activeResponseRequests: 0
        },
        // A Runtime that has no concurrency evidence omits the fields rather than
        // reporting zero, so the Console must not turn their absence into a zero.
        concurrency: {},
        inFlightRequestCount: 0,
        liveSessions: null,
        liveAgents: null
    } as const;
    const markup = renderToStaticMarkup(
        React.createElement(AgentsView, {
            executionContractObserved: true,
            agents: [CONFIGURED_AGENT],
            providers: PROVIDERS_FIXTURE,
            runtime
        })
    );
    assert.match(markup, /data-section="runtime-health"/);
    for (const label of ["Session Concurrency Limit", "Active Subagent Threads", "Active Sessions", "Total Denials"]) {
        const start = markup.indexOf(label);
        assert.ok(start > 0, `${label} must be rendered`);
        const cell = markup.slice(start, start + 400);
        assert.match(cell, /Not observed/u, `${label} must not read as a zero`);
    }
    // Draining is its own operational state and must not collapse into "ready".
    assert.match(markup, /Draining/);
});

test("next dev and the production build never share a dist directory", () => {
    // The LaunchAgent's `next start` and run-autodev-console.sh's BUILD_ID gate
    // read the production build from console/.next.
    assert.equal(CONSOLE_BUILD_DIST_DIR, ".next");
    assert.notEqual(CONSOLE_DEV_DIST_DIR, CONSOLE_BUILD_DIST_DIR);
    assert.equal(consoleDistributionDirectory(PHASE_DEVELOPMENT_SERVER), CONSOLE_DEV_DIST_DIR);
    assert.equal(consoleDistributionDirectory(PHASE_PRODUCTION_BUILD), CONSOLE_BUILD_DIST_DIR);
    assert.equal(consoleDistributionDirectory(PHASE_PRODUCTION_SERVER), CONSOLE_BUILD_DIST_DIR);
});

test("ToolsView applies URL-addressable source and role filters without losing catalog coverage banner", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "complete",
            validity: "valid",
            executionContractObserved: true,
            usageLink: "/usage",
            filters: { source: "mcp", role: "" },
            tools: [
                {
                    name: "lsp_goto_definition",
                    source: "mcp",
                    sourceAuthority: "execution-contract",
                    server: "lsp",
                    availability: "configured",
                    exposedRoles: ["default", "worker"]
                },
                {
                    name: "web_search",
                    source: "native",
                    sourceAuthority: "codex-native",
                    availability: "configured",
                    exposedRoles: ["docs-researcher"]
                },
                {
                    name: "request_user_input",
                    source: "plugin",
                    sourceAuthority: "rulesync-plugin",
                    server: "codex_app",
                    availability: "configured",
                    exposedRoles: ["orchestrator"]
                },
                {
                    name: "unknown_native",
                    source: "native",
                    sourceAuthority: "codex-native",
                    availability: "not-observed",
                    exposedRoles: []
                }
            ]
        })
    );
    // Filter is active for mcp only. Match the anchor as a whole so Next.js's
    // attribute ordering does not become part of the rendering contract.
    const selectedMcpFilter = /<a\b(?=[^>]*data-source-filter="mcp")[^>]*>/u.exec(markup)?.[0];
    assert.ok(selectedMcpFilter, "the MCP source filter is rendered");
    assert.match(selectedMcpFilter, /bg-surface-raised/u);
    assert.match(markup, /Showing 1 of 4 tool entries/);
    // MCP entry is visible; native and plugin are filtered out.
    assert.match(markup, /lsp_goto_definition/);
    assert.doesNotMatch(markup, /data-tool-name="web_search"/);
    assert.doesNotMatch(markup, /request_user_input/);
    // Composite catalog coverage banner stays accurate.
    assert.match(markup, /data-tools-coverage="complete"/);
    assert.match(markup, /Composite catalog: RuleSync MCP declarations/);
});

test("ToolsView renders a Not observed availability badge when source authority is missing", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "partial",
            validity: "valid",
            executionContractObserved: true,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: [
                {
                    name: "future_tool",
                    source: "mcp",
                    sourceAuthority: "execution-contract",
                    server: "future",
                    availability: "not-observed",
                    exposedRoles: [],
                    canonicalEditSurface: {
                        section: "mcps",
                        identifier: "future",
                        label: "MCP future"
                    }
                }
            ]
        })
    );
    assert.match(markup, /data-status="not-observed"/);
    assert.match(markup, /No roles assigned/);
    // The catalog still links to the canonical MCP edit surface.
    assert.match(markup, /href="\/mcps\/future"/);
});

test("ToolsView reports explicit invalid source via the error vocabulary", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ToolsView, {
            coverage: "unavailable",
            validity: "invalid",
            executionContractObserved: false,
            usageLink: "/usage",
            filters: { source: "", role: "" },
            tools: []
        })
    );
    assert.match(markup, /data-tools-validity="invalid"/);
    assert.match(markup, /source is invalid/);
});

test("ToolDetailView renders source authority, edit surface, and unobserved historical use", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ToolDetailView, {
            tool: {
                name: "lsp_goto_definition",
                source: "mcp",
                sourceAuthority: "execution-contract",
                server: "lsp",
                availability: "configured",
                exposedRoles: ["default", "worker"],
                canonicalEditSurface: {
                    section: "mcps",
                    identifier: "lsp",
                    label: "MCP lsp"
                }
            },
            coverage: "complete",
            validity: "valid",
            executionContractObserved: true,
            usagePanel: toolUsageView({
                state: { kind: "not-observed" },
                usageLink: "/usage"
            })
        })
    );
    assert.match(markup, /data-tool-name="mcp__lsp__lsp_goto_definition"/);
    assert.match(markup, /Source authority/);
    assert.match(markup, /Role exposure/);
    assert.match(markup, /Historical use/);
    assert.match(markup, /No per-tool evidence could be matched/);
    assert.match(markup, /href="\/mcps\/lsp"/);
    assert.ok(markup.includes('href="/agents/default"'));
    assert.ok(markup.includes('href="/agents/worker"'));
    // No raw usage values are rendered when unobserved.
    assert.doesNotMatch(markup, /0</);
});

test("ToolDetailView publishes one owner for the catalog's coverage and validity", () => {
    // The detail page used to publish `data-tools-coverage` and
    // `data-tools-validity` twice: once on the page body and once on the
    // coverage banner. Two owners make every `[data-tools-coverage]` selector
    // ambiguous -- a browser assertion resolves to a set and cannot tell which
    // element it read -- so the page body is the one owner, the way the Tools
    // list page already is.
    const markup = renderToStaticMarkup(
        React.createElement(ToolDetailView, {
            tool: {
                name: "lsp_goto_definition",
                source: "mcp",
                sourceAuthority: "execution-contract",
                server: "lsp",
                availability: "configured",
                exposedRoles: ["default", "worker"],
                canonicalEditSurface: {
                    section: "mcps",
                    identifier: "lsp",
                    label: "MCP lsp"
                }
            },
            coverage: "complete",
            validity: "valid",
            executionContractObserved: true,
            usagePanel: toolUsageView({
                state: { kind: "not-observed" },
                usageLink: "/usage"
            })
        })
    );
    assert.equal(markup.match(/data-tools-coverage="/gu)?.length ?? 0, 1, "the coverage tier has exactly one owner");
    assert.equal(markup.match(/data-tools-validity="/gu)?.length ?? 0, 1, "the source validity has exactly one owner");
    // The banner still says the tier out loud; only the attribute moved.
    assert.match(markup, /Composite catalog entry: source authority/u);
});

test("every detail view titles its resource with the one canonical entity title", () => {
    // A detail view used to invent its own title treatment: `/tools` emitted a
    // second `h1` under the shell's, `/memory` skipped to `h3` at a third of the
    // size, and each view spelled the class out separately. Every detail view now
    // renders the shared title, so moving between them cannot change how the
    // subject of the page looks or where it sits in the document outline.
    const views: ReadonlyArray<readonly [string, string, React.ReactElement]> = [
        [
            "ToolDetailView",
            "mcp__lsp__lsp_goto_definition",
            React.createElement(ToolDetailView, {
                tool: {
                    name: "lsp_goto_definition",
                    source: "mcp",
                    sourceAuthority: "execution-contract",
                    server: "lsp",
                    availability: "configured",
                    exposedRoles: ["default"],
                    canonicalEditSurface: {
                        section: "mcps",
                        identifier: "lsp",
                        label: "lsp"
                    }
                },
                coverage: "complete",
                validity: "valid",
                executionContractObserved: true,
                usagePanel: toolUsageView({
                    state: { kind: "not-observed" },
                    usageLink: "/usage"
                })
            })
        ],
        [
            "McpDetailView",
            "context7",
            React.createElement(McpDetailView, {
                revision: "b".repeat(64),
                sourceValidity: true,
                runtime: NO_MCP_OBSERVATIONS,
                applied: null,
                configuredTools: null,
                server: {
                    name: "context7",
                    enabled: true,
                    transport: "http",
                    declared: true,
                    targetOverrides: [{ target: "codexcli", enabled: false }],
                    roles: ["docs-researcher"]
                },
                activeTab: "overview"
            })
        ],
        [
            "PromptDetailView",
            "dry",
            React.createElement(PromptDetailView, {
                prompt: promptDocumentFromControlApi({
                    schema: "autodev-control-prompt-detail-v4",
                    name: "dry",
                    type: "command",
                    source: ".rulesync/commands/dry.md",
                    content: "# /dry\n\nUse a dry run.",
                    preview: "## Rendered Prompt\n\n**Use a dry run.**",
                    revision: "a".repeat(64),
                    diff: {
                        summary: "Canonical RuleSync command.",
                        identifier: "a".repeat(64)
                    },
                    reconciliation: {
                        status: {
                            convergence: "not-observed",
                            desiredGeneration: null,
                            observedGeneration: null,
                            lastApplyAt: null,
                            lastObservationAt: null,
                            lastError: null,
                            explanation: "Not observed."
                        },
                        history: []
                    }
                }),
                reconciliation: unobservedPromptReconciliation,
                history: unavailablePromptHistory
            })
        ]
    ];

    for (const [name, entityName, element] of views) {
        const markup = renderToStaticMarkup(element);
        // The title is the `h2` beneath the shell's `h1`, never another `h1`.
        assert.doesNotMatch(markup, /<h1[\s>]/, `${name} must not emit an h1`);
        assert.doesNotMatch(markup, /<h3[^>]*>\s*<\/h3>/);
        assert.match(
            markup,
            new RegExp(`<h2 class="${ENTITY_TITLE_CLASS}( font-mono)?">${entityName}</h2>`),
            `${name} must title the resource with the canonical entity title`
        );
        assert.doesNotMatch(markup, /text-2xl font-bold text-fg[^"]*"[^>]*><\/(?!h2)/, `${name} must not hand-roll an entity title`);

        // A title at the right level is only half the outline. `ToolDetailView`
        // emitted its title as the canonical `h2` and its four section headings as
        // `h2` as well, so they were siblings of the thing they belonged to -- the
        // outline read flat there and nested on every sibling surface, where
        // `/mcps`, `/providers` and `/prompts` all demote their sections to `h3`.
        // Nothing caught it because "no heading skips" is the opposite condition:
        // `h2` followed by `h2` skips nothing.
        //
        // Sections are identified by the shared class they render, not by the name
        // of the constant supplying it -- markup carries the value, so matching
        // "SECTION_HEADING" against the output finds nothing at all.
        const sectionLevels = Array.from(markup.matchAll(new RegExp(String.raw`<h([1-6])\b[^>]*class="${SECTION_HEADING_CLASS}"`, "gu")), (m) =>
            Number(m[1])
        );
        assert.ok(
            sectionLevels.length > 0,
            `${name} renders no SECTION_HEADING_CLASS heading, so the level check ` +
                `below proves nothing -- the shared class is what identifies a section`
        );
        for (const level of sectionLevels) {
            assert.equal(
                level,
                3,
                `${name} nests a section at h${level} (levels present: ` +
                    `${[...new Set(sectionLevels)].join(", ")}); the entity title is the ` +
                    `h2, so its sections must be h3 or they read as siblings of their ` +
                    `own title`
            );
        }
    }
});

test("tool usage joins historical evidence by exact server and backend tool identity", () => {
    const source = {
        kind: "available" as const,
        callsByServerAndTool: [
            { server: "filesystem", tool: "read_file", calls: 18, p95DurationMs: 24.5 },
            { server: "lsp", tool: "read_file", calls: 4, p95DurationMs: 11.2 }
        ],
        callsPartial: false,
        errorsByServerAndTool: [{ server: "lsp", tool: "read_file", errors: 1 }],
        errorsPartial: false
    };

    assert.deepEqual(toolUsageEvidence(source, { server: "lsp", name: "read_file" }), {
        calls: 4,
        errors: 1,
        p95DurationMs: 11.2,
        callsPartial: false,
        errorsPartial: false,
        observed: true
    });
    assert.deepEqual(toolUsageEvidence(source, { server: "commands", name: "read_file" }), {
        calls: 0,
        errors: 0,
        p95DurationMs: null,
        callsPartial: false,
        errorsPartial: false,
        observed: true
    });

    const partial = toolUsageEvidence(
        { ...source, callsPartial: true, errorsPartial: true },
        {
            server: "commands",
            name: "read_file"
        }
    );
    assert.deepEqual(partial, {
        calls: null,
        errors: null,
        p95DurationMs: null,
        callsPartial: false,
        errorsPartial: false,
        observed: false
    });
});

test("ToolDetailView surfaces observed historical use and falls back to Unavailable when telemetry errors", () => {
    const observedMarkup = renderToStaticMarkup(
        React.createElement(ToolDetailView, {
            tool: {
                name: "request_user_input",
                source: "plugin",
                sourceAuthority: "rulesync-plugin",
                server: "codex_app",
                availability: "configured",
                exposedRoles: ["orchestrator"],
                canonicalEditSurface: {
                    section: "mcps",
                    identifier: "codex_app",
                    label: "MCP codex_app"
                }
            },
            coverage: "complete",
            validity: "valid",
            executionContractObserved: true,
            usagePanel: toolUsageView({
                state: {
                    kind: "observed",
                    evidence: {
                        calls: 12,
                        errors: 2,
                        p95DurationMs: 4.2,
                        callsPartial: false,
                        errorsPartial: false,
                        observed: true
                    }
                },
                usageLink: "/usage"
            })
        })
    );
    assert.match(observedMarkup, /data-tool-name="mcp__codex_app__request_user_input"/);
    assert.match(observedMarkup, /Calls \(24h\)/);
    assert.match(observedMarkup, /12/);
    assert.match(observedMarkup, /Errors \(24h\)/);
    assert.match(observedMarkup, /P95 gateway duration \(24h\)/);
    assert.match(observedMarkup, /4\.2 ms/);

    const unavailableMarkup = renderToStaticMarkup(
        React.createElement(ToolDetailView, {
            tool: {
                name: "request_user_input",
                source: "plugin",
                sourceAuthority: "rulesync-plugin",
                server: "codex_app",
                availability: "configured",
                exposedRoles: ["orchestrator"],
                canonicalEditSurface: {
                    section: "mcps",
                    identifier: "codex_app",
                    label: "MCP codex_app"
                }
            },
            coverage: "complete",
            validity: "valid",
            executionContractObserved: true,
            usagePanel: toolUsageView({
                state: { kind: "unavailable" },
                usageLink: "/usage"
            })
        })
    );
    assert.match(unavailableMarkup, /Usage telemetry unavailable/);
});

test("ToolUsageView labels partial calls as a lower bound and withholds P95", () => {
    const markup = renderToStaticMarkup(
        toolUsageView({
            state: {
                kind: "observed",
                evidence: {
                    calls: 12,
                    errors: null,
                    p95DurationMs: null,
                    callsPartial: true,
                    errorsPartial: false,
                    observed: true
                }
            },
            usageLink: "/usage"
        })
    );

    assert.match(markup, /≥ 12/);
    assert.match(markup, /P95 gateway duration \(24h\)/);
    assert.match(markup, /lower bounds/);
    assert.doesNotMatch(markup, /4\.2 ms/);
});

test("the generic Runtime refusal makes no claim about why", async () => {
    // The one sentence that covers an unrecognised failure must not name a
    // cause. "It may still be citing this record" is true of one code out of many.
    const markup = renderToStaticMarkup(
        React.createElement(ControlFailureNotice, {
            refusal: "runtime_refused"
        })
    );

    assert.match(markup, /did not accept this change/u);
    assert.ok(!/citing/u.test(markup), "an unexplained refusal must not assert a particular cause");
});

test("ClosePanelLink renders the shared close mark and keeps its accessible name", () => {
    const markup = renderToStaticMarkup(React.createElement(ClosePanelLink, { href: "/memory?tab=records" }));

    // A real link: following it dismisses the panel, with or without scripting.
    assert.match(anchorMarkupForHref(markup, "/memory?tab=records"), /^<a\b/u);
    // The mark comes from the shared icon set, not a raw glyph typed into the
    // view, so it shares the product's grid, stroke, and currentColor behaviour.
    assert.match(markup, /<svg[^>]*viewBox="0 0 24 24"/);
    assert.match(markup, /<svg[^>]*stroke="currentColor"/);
    assert.equal(markup.includes("✕"), false, "must not re-type the close glyph");
    // Decorative icon beside a real word: the word is the accessible name.
    assert.match(markup, /aria-hidden="true"/);
    assert.match(markup, />Close<\/a>$/);
});

test("DataTable preserves each table's full declared minimum width", () => {
    interface TestRow {
        readonly id: string;
    }
    // The target contract treats column weights as a content budget. A table
    // narrower than their sum scrolls its own region instead of compressing
    // controls and values until they collide or clip.
    const wide = renderToStaticMarkup(
        DataTable<TestRow>({
            data: [{ id: "1" }],
            columns: [
                {
                    id: "a",
                    header: "A",
                    cell: ({ row: { original: r } }) => r.id,
                    meta: { weight: 500 }
                },
                {
                    id: "b",
                    header: "B",
                    cell: ({ row: { original: r } }) => r.id,
                    meta: { weight: 500 }
                },
                {
                    id: "c",
                    header: "C",
                    cell: ({ row: { original: r } }) => r.id,
                    meta: { weight: 300 }
                }
            ],
            keyExtractor: (r: TestRow) => r.id,
            emptyMessage: "No rows."
        })
    );
    const wideFloor = Number(wide.match(/style="min-width:([0-9]+)px"/)?.[1] ?? 0);
    assert.ok(wideFloor > 0, "a table must still declare a floor");
    assert.equal(wideFloor, 1300, "the floor must equal the declared column-weight sum");
    assert.match(wide, /overflow-x-auto/u);

    // Each table derives its own floor rather than inheriting another table's.
    const narrow = renderToStaticMarkup(
        DataTable<TestRow>({
            data: [{ id: "1" }],
            columns: [
                {
                    id: "a",
                    header: "A",
                    cell: ({ row: { original: r } }) => r.id,
                    meta: { weight: 120 }
                },
                {
                    id: "b",
                    header: "B",
                    cell: ({ row: { original: r } }) => r.id,
                    meta: { weight: 120 }
                }
            ],
            keyExtractor: (r: TestRow) => r.id,
            emptyMessage: "No rows."
        })
    );
    const narrowFloor = Number(narrow.match(/style="min-width:([0-9]+)px"/)?.[1] ?? 0);
    assert.equal(narrowFloor, 240, "the table floor equals this table's declared column-weight sum");
    assert.ok(narrowFloor < wideFloor, "each table keeps its own width budget");
});

test("the resource failure shell breaks an error code only at its own separators", () => {
    // The failure shell is what every route renders when a resource cannot be
    // loaded, so it is the one place a page must never look healthy by accident.
    //
    // Three failure modes are guarded here, all invisible to the type checker.
    // Composing `${DETAIL_PANEL_CLASS} bg-error/10` silently keeps `bg-surface`,
    // because Tailwind resolves two utilities on the same property by stylesheet
    // order rather than by class-attribute order. A shape constant that set
    // `whitespace-nowrap` could not be relaxed to `normal` by appending another
    // utility, which left the long code unable to wrap at all.
    //
    // The third is the one that rendered a value the page does not hold. The code
    // was given `break-all`, so a 45-character snake_case code had no choice but
    // to be cut at an arbitrary character, and the shell showed
    // `autodev_control_api_invalid_perm` + `issions_response` — two strings that
    // are not the code and match no log line. `break-all` on a machine token
    // makes an arbitrary cut permanent rather than a last resort.
    const code = "autodev_control_api_invalid_permissions_response";
    const markup = renderToStaticMarkup(
        React.createElement(ResourceUnavailable, {
            title: "Permissions could not be loaded",
            code,
            message: "The Control API returned an incompatible response."
        })
    );

    assert.match(markup, new RegExp(`data-error-code="${code}"`));
    assert.match(markup, /aria-label="Copy exact error code"/u);
    assert.match(markup, /bg-error\/10/);
    const panelClasses = /^<div class="([^"]+)" role="alert"/u.exec(markup)?.[1];
    assert.ok(panelClasses, "the failure shell renders its outer panel");
    assert.doesNotMatch(panelClasses, /\bbg-surface\b/u, "the default panel surface must not win over the error tint");
    assert.match(markup, /rounded-lg border shadow p-6/);
    assert.doesNotMatch(markup, /whitespace-nowrap/, "an error code must be able to wrap on a narrow card");

    // The rendered code must still be the code. This is the assertion that would
    // have caught the defect: `break-all` left the text intact too, so asserting
    // on the string alone passes on both the broken and the fixed shell.
    const visible = /<span class="max-w-full[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(markup)?.[1];
    assert.ok(visible, "the failure shell renders the code in its own span");
    const text = visible.replaceAll(/<wbr\s*\/?>/g, "");
    assert.equal(text, code, "breaking the code must not add, drop or split any character of the value");

    // Every separator is a break opportunity, so the browser's choice of where to
    // cut is constrained to positions between groups. `break-all`/`break-words`
    // remain only as the last resort for a single group too wide for the card.
    for (const group of code.split(/(?<=_)/u)) {
        assert.ok(visible.includes(`${group}<wbr`), `"${group}" must be followed by a break opportunity, not cut mid-segment`);
    }
    assert.doesNotMatch(markup, /break-all/, "break-all cuts a machine token at an arbitrary character on every render");
});

test("a drawer title row can lose space to its badges, never the other way round", () => {
    // The title row is the one flex line where the wrong item must not shrink.
    // Badges are `whitespace-nowrap` pills, so their automatic minimum size is
    // their full width and they cannot shrink at all; the title carries `min-w-0`
    // precisely so a long unbreakable id can, which made the title the only item
    // that *could* give. At a 390px viewport the memory experience drawer had a
    // 194px row holding "Role: orchestrator" (148px) and "not_run" (79px) plus a
    // 12px gap, and the entity name collapsed to a zero-width, 224px-tall box:
    // nothing painted, and the panel reserved the height of a name it was not
    // showing.
    //
    // Measured in Chromium before the fix and after it, on the real page; this
    // test holds the layout contract so it cannot come back through a refactor.
    // A `flex-wrap` row is what puts the badges on their own line instead.
    assert.match(DETAIL_DRAWER_TITLE_ROW_CLASS, /\bflex-wrap\b/, `the drawer title row must wrap, got: ${DETAIL_DRAWER_TITLE_ROW_CLASS}`);
    assert.match(
        DETAIL_DRAWER_TITLE_ROW_CLASS,
        /\bmin-w-0\b/,
        `the drawer title row must stay shrinkable as a whole, got: ${DETAIL_DRAWER_TITLE_ROW_CLASS}`
    );

    // Chips can wrap if a single label exceeds even a full row.
    const chip = renderToStaticMarkup(React.createElement(Chip, { label: "Filter" }, "Role: orchestrator"));
    assert.match(chip, /whitespace-normal wrap-anywhere/, `a long badge must wrap without losing its label, got: ${chip}`);
    assert.doesNotMatch(chip, /\btruncate\b/u);
});
test("a catalog row missing the fields its view reads fails closed instead of throwing", async () => {
    // The failure shell is only reachable when a fetcher reports `ok`. A guard
    // that narrows a payload to its catalog type but checks only the row's
    // identifier lets an incomplete payload through as `ok`, and the view then
    // dereferences the missing field during render -- an HTTP 500 with no <h1>
    // at all, which is the one outcome worse than a visible failure shell.
    //
    // Both directions are asserted for every collection below, because only the
    // first is easy: the identifier-only payload must be rejected, and the
    // payload the guard *does* accept must render without throwing. The second
    // assertion is what keeps a guard from drifting back toward identifier-only
    // checking, and it is the assertion that fails if a guard starts rejecting
    // rows the view can perfectly well render.
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "server-only"
    };
    const serve = (payload: unknown) => ({
        fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            return request.url.includes("/control/operations/") ? incurOperationResponse(payload) : Response.json(payload);
        }
    });
    const reconciliation = {
        convergence: "converged",
        desiredGeneration: "1",
        observedGeneration: "1",
        lastApplyAt: "2026-01-01T00:00:00.000Z",
        lastObservationAt: "2026-01-01T00:00:00.000Z",
        lastError: null,
        explanation: "Observed generation matches the desired generation."
    };

    // --- MCP servers: the view reads transport.toUpperCase(), targetOverrides
    // --- .length, and the role chips, and renders `declared`/`enabled` claims.
    const mcpRow = {
        name: "github",
        enabled: true,
        transport: "stdio",
        // Overrides are records, not strings. A string-list check on this field
        // rejects every well-formed catalog, which reads as "the data is bad"
        // rather than "the guard is wrong" -- so the fixture carries a real entry.
        targetOverrides: [{ target: "codexcli", enabled: true }],
        declared: true,
        roles: ["orchestrator"]
    };
    const mcpEnvelope = (servers: unknown[]) => ({
        schema: "autodev-control-mcps-v3",
        gateway: {
            label: "com.codex.autodev-mcp-gateway",
            installed: true,
            ready: true,
            port: 3312,
            readinessUrl: "http://127.0.0.1:3312/readyz",
            generation: "generation-1",
            workspace: "/workspace",
            role: "orchestrator",
            roles: ["orchestrator"],
            surfaceUrl: "http://127.0.0.1:3312/chatgpt/mcp",
            reviewed: { lsp: ["lsp_hover"] },
            grants: { lsp: ["lsp_hover"] },
            error: null
        },
        source: ".rulesync/mcp.jsonc",
        revision: "b".repeat(64),
        readOnly: false,
        valid: true,
        issues: [],
        servers
    });
    const mcpAccept = await fetchMcps(config, serve(mcpEnvelope([mcpRow])));
    assert.equal(mcpAccept.kind, "ok");
    // Dropping each required member in turn must fail closed.
    for (const dropped of ["enabled", "transport", "targetOverrides", "declared", "roles"]) {
        const incomplete = await fetchMcps(config, serve(mcpEnvelope([{ ...mcpRow, [dropped]: undefined }])));
        assert.equal(incomplete.kind, "invalid-response", `an MCP row without "${dropped}" must not reach the view`);
    }

    // --- Providers: the readiness badge reads `cooldown.failureClass`. The
    // --- nested record is nullable, but omitting the key yields `undefined`,
    // --- which is not `null`, so the badge's `!== null` test passes and the
    // --- read throws. This one crashed /providers in the browser sweep.
    const providerRole = () => ({
        priority: 1,
        model: "anthropic/claude",
        mutable: false,
        convergence: reconciliation
    });
    const providerRow = {
        id: "anthropic",
        links: { usage: null, documentation: null },
        disabled: false,
        agentLimits: { perSession: 2, acrossSessions: null },
        agentModels: [],
        route: null,
        credential: { envKey: "ANTHROPIC_API_KEY", configured: true },
        roles: {
            default: providerRole(),
            smart: providerRole(),
            orchestrator: providerRole(),
            subagent: providerRole()
        },
        models: [{ tier: "orchestrator", model: "anthropic/claude" }],
        priorities: [{ tier: "orchestrator", group: 1 }],
        orchestratorReasoningEffort: null,
        health: {
            cooldown: null,
            failureStreak: 0,
            probeFailureStreak: 0,
            lastCheck: null,
            inFlightRequests: 0,
            activeAgents: 0,
            attempts: 0,
            successes: 0,
            failures: 0,
            lastSuccessAt: null,
            lastFailure: null
        },
        reconciliation: {
            status: reconciliation,
            history: []
        }
    };
    const providersEnvelope = (providers: unknown[]) => ({
        schema: "autodev-control-providers-v5",
        quotaAxi: null,
        orchestratorTier: "orchestrator",
        tiers: [{ tier: "orchestrator", groups: [["anthropic"]] }],
        providers
    });
    const providersAccept = await fetchProviders(config, serve(providersEnvelope([providerRow])));
    assert.equal(providersAccept.kind, "ok");
    for (const dropped of ["links", "health", "credential", "models", "priorities", "roles", "disabled", "agentLimits", "reconciliation"]) {
        const incomplete = await fetchProviders(config, serve(providersEnvelope([{ ...providerRow, [dropped]: undefined }])));
        assert.equal(incomplete.kind, "invalid-response", `a provider row without "${dropped}" must not reach the view`);
    }
    // Every role Core declares must be present: a role missing from the response
    // is unobserved, and rendering a control for it would let an operator pick a
    // priority the Runtime never reported.
    for (const role of PROVIDER_ROLES) {
        const roles = { ...providerRow.roles } as Record<string, unknown>;
        delete roles[role];
        const missingRole = await fetchProviders(config, serve(providersEnvelope([{ ...providerRow, roles }])));
        assert.equal(missingRole.kind, "invalid-response", `a provider row missing the "${role}" role must not reach the view`);
    }
    // A half-present nested record is as unreadable as an absent one.
    const halfCooldown = await fetchProviders(config, serve(providersEnvelope([{ ...providerRow, health: { cooldown: { kind: "overloaded" } } }])));
    assert.equal(halfCooldown.kind, "invalid-response");
    for (const dropped of ["probeFailureStreak", "lastSuccessAt", "lastFailure"]) {
        const incompleteHealth = await fetchProviders(
            config,
            serve(
                providersEnvelope([
                    {
                        ...providerRow,
                        health: { ...providerRow.health, [dropped]: undefined }
                    }
                ])
            )
        );
        assert.equal(incompleteHealth.kind, "invalid-response", `health without ${dropped} is not a complete provider observation`);
    }

    // --- Permissions: the whole policy was checked only as "a record", so one
    // --- with no members passed. That produced four wrong cards in one row --
    // --- a blank Approval Policy card (React draws nothing for `undefined`),
    // --- and "Blocked"/"Disabled" read out of two falsy undefineds.
    const policyRow = {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        webSearch: true
    };
    const permissionsEnvelope = (policy: unknown) => ({
        schema: "autodev-control-permissions-v2",
        executionContractObserved: true,
        source: ".rulesync/permissions",
        readOnly: true,
        revision: "d".repeat(64),
        sourceText: PERMISSIONS_SOURCE_TEXT,
        policyStatus: "valid",
        policyReason: null,
        applied: null,
        appliedSource: "/tmp/codex/config.toml",
        policy,
        rolePermissions: {}
    });
    const completePolicy = await fetchPermissions(config, serve(permissionsEnvelope(policyRow)));
    assert.equal(completePolicy.kind, "ok", "a complete policy is accepted");
    const writablePolicy = await fetchPermissions(
        config,
        serve({
            ...permissionsEnvelope(policyRow),
            readOnly: false
        })
    );
    assert.equal(writablePolicy.kind, "invalid-response", "a writable Permissions response must not reach the read-only view");
    for (const dropped of ["approvalPolicy", "approvalsReviewer", "webSearch"]) {
        const incomplete = await fetchPermissions(config, serve(permissionsEnvelope({ ...policyRow, [dropped]: undefined })));
        assert.equal(incomplete.kind, "invalid-response", `a policy without "${dropped}" must not reach the view`);
    }
    const driftedResult = await fetchPermissions(config, serve(permissionsEnvelope({ ...policyRow, approvalPolicy: "sometimes" })));
    assert.equal(driftedResult.kind, "invalid-response", "a drifted policy vocabulary must fail closed");

    for (const approvalPolicy of APPROVAL_POLICIES) {
        const accepted = await fetchPermissions(config, serve(permissionsEnvelope({ ...policyRow, approvalPolicy })));
        assert.equal(accepted.kind, "ok", `the supported approval policy "${approvalPolicy}" must be accepted`);
    }
    for (const nearMiss of ["Never", "on_request", "on-demand", "always"]) {
        const rejected = await fetchPermissions(config, serve(permissionsEnvelope({ ...policyRow, approvalPolicy: nearMiss })));
        assert.equal(rejected.kind, "invalid-response", `the near-miss "${nearMiss}" must fail closed`);
    }

    // The role matrices are the execution contract's roles, and an unread
    // contract falls back to an empty one. The response has to say whether the
    // contract was read, or the Console cannot tell an empty matrix set from a
    // contract that declares no role.
    const unreadPermissionsContract = await fetchPermissions(
        config,
        serve({
            ...permissionsEnvelope(policyRow),
            executionContractObserved: undefined
        })
    );
    assert.equal(
        unreadPermissionsContract.kind,
        "invalid-response",
        "a permissions response that does not say whether the contract was read must not reach the view"
    );

    // --- Tools: role exposure drives both the role filter and the role chips,
    // --- and `availability` is what separates "Configured" from "Not observed".
    const toolRow = {
        name: "mcp__github__create_issue",
        source: "mcp",
        sourceAuthority: "rulesync-mcp",
        exposedRoles: ["orchestrator"],
        availability: "configured"
    };
    const toolsEnvelope = (tools: unknown[]) => ({
        schema: "autodev-control-tools-v2",
        source: "rulesync-mcp+execution-contract",
        readOnly: true,
        coverage: "complete",
        validity: "valid",
        executionContractObserved: true,
        totalTools: 1,
        usageLink: "/usage",
        tools
    });
    const toolsAccept = await fetchTools(config, serve(toolsEnvelope([toolRow])));
    assert.equal(toolsAccept.kind, "ok");
    for (const dropped of ["source", "sourceAuthority", "exposedRoles", "availability"]) {
        const incomplete = await fetchTools(config, serve(toolsEnvelope([{ ...toolRow, [dropped]: undefined }])));
        assert.equal(incomplete.kind, "invalid-response", `a tool row without "${dropped}" must not reach the view`);
    }

    // --- GitHub workflows: the catalog column and the scheduled count are both
    // --- derived from these lists, so a row without them cannot be rendered.
    const workflowRow = {
        id: "_scheduler.yml",
        name: "Scheduler",
        path: ".github/workflows/_scheduler.yml",
        events: ["schedule"],
        schedules: ["0 * * * *"]
    };
    const githubEnvelope = (workflows: unknown[]) => ({
        schema: "autodev-control-github-v2",
        source: ".github/workflows",
        readOnly: false,
        capabilities: {
            workflowEnablement: { supported: true, available: false, reason: "Actions runtime state is unavailable." },
            managedJobEnablement: { supported: true, available: false, reason: "Scheduler policy unavailable." },
            dispatch: false,
            cancel: false,
            rerun: false,
            scheduleMutation: false,
            definitionEdits: false
        },
        catalogStatus: "valid",
        totalWorkflows: 1,
        runtimeFactsAvailable: false,
        runtimeStatus: "unavailable",
        runtimeMessage: null,
        repository: null,
        stats: null,
        workflows,
        // The Actions read did not happen, so the runs are not observed rather
        // than empty.
        recentRuns: null,
        scheduling: {
            status: "unavailable",
            source: ".github/workflows/weights.json",
            revision: null,
            message: "Scheduler policy unavailable.",
            sharedScheduler: null,
            agents: [],
            repositories: [],
            managedJobs: []
        }
    });
    const serveGithub = (body: unknown) => ({
        fetchImpl: async () => Response.json({ ok: true, data: body, meta: { operation: "get-github-workflows" } })
    });
    const githubAccept = await fetchGithubWorkflows(config, serveGithub(githubEnvelope([workflowRow])));
    assert.equal(githubAccept.kind, "ok");
    // The runs are null when the Actions read did not happen and a list when it
    // did, so the guard answers both. A third shape is not a shape the contract
    // has, and a runs field the Console cannot read must fail closed.
    const invalidRecentRuns = await fetchGithubWorkflows(config, serveGithub({ ...githubEnvelope([workflowRow]), recentRuns: "none" }));
    assert.equal(invalidRecentRuns.kind, "invalid-response");
    // Stats were checked only as "a record", so an *empty* one reached the view:
    // `Math.round(stats.successRate * 100)` published `NaN%` and `totalRuns` drew
    // an empty stat card. An unreadable projection must fail closed instead.
    const statsRow = {
        totalRuns: 12,
        successfulRuns: 10,
        failedRuns: 1,
        inProgressRuns: 1,
        cancelledRuns: 0,
        successRate: 0.83
    };
    const completeStats = await fetchGithubWorkflows(config, serveGithub({ ...githubEnvelope([workflowRow]), stats: statsRow }));
    assert.equal(completeStats.kind, "ok", "a complete stats projection is accepted");
    for (const dropped of ["totalRuns", "successfulRuns", "failedRuns", "inProgressRuns", "cancelledRuns", "successRate"]) {
        const incomplete = await fetchGithubWorkflows(
            config,
            serveGithub({
                ...githubEnvelope([workflowRow]),
                stats: { ...statsRow, [dropped]: undefined }
            })
        );
        assert.equal(incomplete.kind, "invalid-response", `stats without "${dropped}" must not reach the view`);
    }
    // A null rate is an observed absence, not a missing one.
    const nullSuccessRate = await fetchGithubWorkflows(
        config,
        serveGithub({
            ...githubEnvelope([workflowRow]),
            stats: { ...statsRow, successRate: null }
        })
    );
    assert.equal(nullSuccessRate.kind, "ok", "a null success rate is a real reading");
    for (const dropped of ["name", "path", "events", "schedules"]) {
        const incomplete = await fetchGithubWorkflows(config, serveGithub(githubEnvelope([{ ...workflowRow, [dropped]: undefined }])));
        assert.equal(incomplete.kind, "invalid-response", `a workflow row without "${dropped}" must not reach the view`);
    }

    // --- Evaluations: `passed` is a three-state verdict (true/false/null). A
    // --- missing one compares as a failure, so an unreadable verdict would be
    // --- synthesized as "did not pass" rather than shown as unobserved.
    const evaluationRow = {
        id: "eval-1",
        agentRole: "orchestrator",
        model: "anthropic/claude",
        metrics: [],
        passed: null,
        timestamp: "2026-01-01T00:00:00.000Z"
    };
    const evaluationsEnvelope = (evaluations: unknown[]) => ({
        schema: "autodev-control-evaluations-v1",
        source: "clickhouse",
        readOnly: true,
        totalEvaluations: 1,
        truncated: false,
        evaluations
    });
    const evaluationsAccept = await fetchEvaluations(config, serve(evaluationsEnvelope([evaluationRow])));
    assert.equal(evaluationsAccept.kind, "ok");
    for (const dropped of ["agentRole", "model", "metrics", "passed", "timestamp"]) {
        const incomplete = await fetchEvaluations(config, serve(evaluationsEnvelope([{ ...evaluationRow, [dropped]: undefined }])));
        assert.equal(incomplete.kind, "invalid-response", `an evaluation row without "${dropped}" must not reach the view`);
    }

    // Finally: what the guards accept must actually render. This is the
    // assertion that would have caught the original crash.
    assert.match(
        renderToStaticMarkup(
            React.createElement(McpsView, {
                servers: [mcpRow as never],
                runtime: NO_MCP_OBSERVATIONS,
                sourceValidity: true,
                validationIssues: []
            })
        ),
        /github/
    );
    assert.match(
        renderToStaticMarkup(
            React.createElement(ToolsView, {
                tools: [toolRow as never],
                coverage: "complete",
                validity: "valid",
                executionContractObserved: true,
                usageLink: "/usage",
                filters: { source: "", role: "" }
            })
        ),
        /create_issue/
    );
    assert.match(renderToStaticMarkup(React.createElement(GithubView, { workflows: [workflowRow as never] })), /_scheduler\.yml/);
    // `passed: null` is the unobserved verdict, and it must survive the whole
    // round trip as "Not observed" rather than collapsing into a counted zero.
    const evaluationsMarkup = renderEvaluations({
        evaluations: [evaluationRow as never]
    });
    assert.match(evaluationsMarkup, /orchestrator/);
    assert.match(evaluationsMarkup, /data-evaluation-pass-rate-observed="false"/);
    assert.match(evaluationsMarkup, /Not observed/);
    assert.doesNotMatch(evaluationsMarkup, /Pass Rate<\/span>[\s\S]{0,200}?>100%/, "an unobserved verdict must not be reported as a percentage");
});

test("Evaluations Pass Rate over an empty history is a measured empty, not an unobserved rate", () => {
    const markup = renderEvaluations({ evaluations: [] });
    assert.match(markup, /Pass Rate<\/dt>[\s\S]{0,200}?>No results</);
});

test("BarChart keeps unobserved, empty and observed data three distinct things", () => {
    // The whole point of a chart on this surface is that it encodes a
    // measurement. An unobserved source must therefore never render as a chart
    // with no bars, because that reads as "measured, and the value is zero" —
    // which is exactly the synthesis the target state forbids.
    const base = {
        label: "Requests by role",
        barClass: "bg-chart-1",
        notObservedMessage: "Role telemetry not observed.",
        emptyMessage: "No requests in range."
    };

    const unobserved = renderToStaticMarkup(React.createElement(BarChart, { ...base, data: null }));
    assert.match(unobserved, /Role telemetry not observed\./);
    assert.doesNotMatch(unobserved, /<ul/);
    assert.doesNotMatch(unobserved, /rounded-sm/);

    const empty = renderToStaticMarkup(React.createElement(BarChart, { ...base, data: [] }));
    assert.match(empty, /No requests in range\./);
    assert.doesNotMatch(empty, /<ul/);

    const observed = renderToStaticMarkup(
        React.createElement(BarChart, {
            ...base,
            data: [
                { label: "orchestrator", value: 8, valueText: "8" },
                { label: "validator", value: 2, valueText: "2" }
            ]
        })
    );
    assert.match(observed, /aria-label="Requests by role"/);
    // Bars are scaled to the largest value in the set, not to an absolute total.
    assert.match(observed, /bg-chart-1" style="width:100%"/);
    assert.match(observed, /bg-chart-1" style="width:25%"/);
    // A value of zero is still a bar and still a number, never a missing row.
    const withZero = renderToStaticMarkup(
        React.createElement(BarChart, {
            ...base,
            data: [
                { label: "a", value: 0, valueText: "0" },
                { label: "b", value: 0, valueText: "0" }
            ]
        })
    );
    assert.match(withZero, /<li/);
    assert.match(withZero, />0<\/span>/);
});

test("BarChart keeps exact tiny proportions and marks small positive values separately", () => {
    const base = {
        label: "Requests by role",
        barClass: "bg-chart-1",
        notObservedMessage: "Role telemetry not observed.",
        emptyMessage: "No requests in range."
    };
    const ratios = renderToStaticMarkup(
        React.createElement(BarChart, {
            ...base,
            data: [
                { label: "one", value: 1, valueText: "1" },
                { label: "hundred", value: 100, valueText: "100" },
                { label: "maximum", value: 10_000, valueText: "10,000" }
            ]
        })
    );

    assert.match(ratios, /width:0\.01%/u);
    assert.match(ratios, /width:1%/u);
    assert.match(ratios, /width:100%/u);
    assert.equal(Array.from(ratios.matchAll(/data-bar-value-marker="below-scale"/gu)).length, 2);
    assert.equal(Array.from(ratios.matchAll(/below 1\.5% of chart maximum/gu)).length, 2);
    assert.match(ratios, />10,000<\/span>/u);

    const allZero = renderToStaticMarkup(
        React.createElement(BarChart, {
            ...base,
            data: [{ label: "zero", value: 0, valueText: "0" }]
        })
    );
    assert.match(allZero, /width:0%/u);
    assert.doesNotMatch(allZero, /data-bar-value-marker/u);

    const oneSeries = renderToStaticMarkup(
        React.createElement(BarChart, {
            ...base,
            data: [{ label: "only", value: 7, valueText: "7" }]
        })
    );
    assert.match(oneSeries, /width:100%/u);
    assert.doesNotMatch(oneSeries, /data-bar-value-marker/u);

    const signed = renderToStaticMarkup(
        React.createElement(BarChart, {
            ...base,
            data: [
                { label: "negative input", value: -1, valueText: "-1" },
                { label: "positive input", value: 10, valueText: "10" }
            ]
        })
    );
    assert.match(signed, /width:0%/u);
    assert.match(signed, /width:100%/u);
    assert.match(signed, />-1<\/span>/u);
    assert.doesNotMatch(signed, /data-bar-value-marker/u);
});

test("AutoSubmitSelectField is marked for the page-level submit and shows the server's value", () => {
    const markup = renderToStaticMarkup(
        React.createElement(AutoSubmitSelectField, {
            name: "workspaceId",
            label: "Workspace",
            defaultValue: "workspace-b",
            options: [
                { value: "workspace-a", label: "workspace-a" },
                { value: "workspace-b", label: "workspace-b" }
            ]
        })
    );
    // The page-level listener submits it, hydrated or not.
    assert.match(markup, /data-submit-on-change="true"/u);
    assert.match(markup, /<option value="workspace-b" selected="">/u);
    assert.doesNotMatch(markup, /<option value="workspace-a" selected/u);
});

/**
The submit listener as the browser runs it: the inline script, evaluated
against a document that records the listener it installs.
*/
function installedSubmitListener(): (event: { target: unknown }) => void {
    let listener: ((event: { target: unknown }) => void) | undefined;
    const document = {
        addEventListener: (type: string, handler: typeof listener) => {
            assert.equal(type, "change");
            listener = handler;
        }
    };
    new Function("document", SUBMIT_ON_CHANGE_SCRIPT)(document);
    assert.ok(listener, "the script installs a change listener");
    return listener;
}

function changedSelect(
    isMarked: boolean,
    options: { disabled?: boolean; tagName?: string; form?: boolean } = {}
): { target: unknown; submissions: () => number } {
    let submissions = 0;
    return {
        target: {
            tagName: options.tagName ?? "SELECT",
            disabled: options.disabled ?? false,
            getAttribute: (name: string) => (name === "data-submit-on-change" && isMarked ? "true" : null),
            form:
                options.form === false
                    ? null
                    : {
                          // `requestSubmit()` returns nothing in the DOM, and the count is
                          // read through `submissions()` rather than through the call.
                          requestSubmit: () => {
                              submissions += 1;
                          }
                      }
        },
        submissions: () => submissions
    };
}

test("the page-level listener submits only an enabled, marked select in a form", () => {
    const listener = installedSubmitListener();
    const marked = changedSelect(true);
    listener({ target: marked.target });
    assert.equal(marked.submissions(), 1);
    for (const ignored of [
        changedSelect(false),
        changedSelect(true, { disabled: true }),
        changedSelect(true, { tagName: "INPUT" }),
        changedSelect(true, { form: false })
    ]) {
        assert.doesNotThrow(() => listener({ target: ignored.target }));
        assert.equal(ignored.submissions(), 0);
    }
    assert.doesNotThrow(() => listener({ target: null }));
});

test("the root layout installs the submit listener before any control", () => {
    // The layout imports the global stylesheet, which Node cannot load, so its
    // source is read: the inline script must come before the page it serves.
    const source = readFileSync(new URL("../app/layout.tsx", import.meta.url), "utf8");
    const script = source.indexOf("__html: SUBMIT_ON_CHANGE_SCRIPT");
    assert.notEqual(script, -1, "the listener is inlined in the page");
    assert.ok(script < source.indexOf("React.Suspense"), "and comes before the page");
});

test("AutoSubmitSelectFieldProps rejects a multi-select at the type level", () => {
    // A multi-select commits one option at a time while the rest of the set
    // stays unconfirmed, so auto-submitting on every change would submit a
    // partial, unintended selection. The shared SelectField keeps "multiple"
    // (it has its own coverage); this component's props must not.
    const properties: AutoSubmitSelectFieldProperties = {
        name: "workspaceId",
        label: "Workspace",
        options: [{ value: "workspace-a", label: "workspace-a" }],
        // @ts-expect-error "multiple" is excluded from AutoSubmitSelectFieldProps.
        multiple: true
    };
    assert.ok(properties);
});

test("FilterBar omits its button for a single auto-submitting choice", () => {
    const markup = renderToStaticMarkup(
        React.createElement(
            FilterBar,
            { label: "Workspace scope", action: "/memory", submitMode: "on-change" },
            React.createElement(AutoSubmitSelectField, {
                name: "workspaceId",
                label: "Workspace",
                options: [{ value: "workspace-a", label: "workspace-a" }]
            })
        )
    );
    assert.match(markup, /data-submit-mode="on-change"/u);
    assert.match(markup, /data-submit-on-change="true"/u);
    assert.doesNotMatch(markup, /<button\b/u);
});

test("GET FilterBar submit cancels native document navigation", async () => {
    const filterForm = FilterBar({
        label: "Regression filters",
        action: "/usage",
        preserved: [{ name: "tab", value: "activity" }],
        children: React.createElement("input", {
            type: "search",
            name: "query",
            defaultValue: "agent"
        })
    });
    const markup = renderToStaticMarkup(filterForm);
    assert.match(markup, /<form[^>]*method="GET"/u);
    assert.match(markup, /action="\/usage"/u);

    const fields = React.Children.toArray(filterForm.props.children).flatMap((child): TestFormElement[] => {
        if (!React.isValidElement(child) || child.type !== "input") return [];
        const properties = child.props as React.InputHTMLAttributes<HTMLInputElement>;
        if (typeof properties.name !== "string") return [];
        return [
            {
                tagName: "INPUT",
                type: properties.type ?? "text",
                name: properties.name,
                value: String(properties.value ?? properties.defaultValue ?? ""),
                disabled: properties.disabled
            }
        ];
    });
    const form: TestForm = {
        action: "/usage",
        method: "GET",
        elements: fields
    };
    const nativeEvent = new Event("submit", { cancelable: true });
    const submitEvent: TestSubmissionEvent = {
        get defaultPrevented() {
            return nativeEvent.defaultPrevented;
        },
        preventDefault: () => nativeEvent.preventDefault(),
        target: form,
        submitter: null
    };
    const pushes: string[] = [];
    let refreshes = 0;
    const result = await submitThroughRegisteredOwner(submitEvent, {
        currentUrl: "http://console.test/usage?old=1",
        router: {
            prefetch: () => {},
            push: (href) => {
                pushes.push(href);
            },
            replace: () => assert.fail("a filter uses push, not replace"),
            refresh: () => refreshes++
        }
    });

    // The browser performs its native GET document navigation only when the
    // cancelable submit event is not prevented. Assert that platform event state
    // directly, rather than treating the handler's return value as proof.
    assert.equal(nativeEvent.defaultPrevented, true);
    assert.deepEqual(pushes, ["/usage?tab=activity&query=agent"]);
    assert.equal(refreshes, 0);
    assert.equal(result.defaultPrevented, true);
});

test("POST mutation submit cancels native navigation and preserves FormData", async () => {
    const form: TestForm = {
        action: "/api/skills/release-checklist",
        method: "POST",
        elements: [
            {
                tagName: "INPUT",
                type: "hidden",
                name: "expectedRevision",
                value: "revision-17"
            },
            {
                tagName: "INPUT",
                type: "checkbox",
                name: "roles",
                value: "orchestrator",
                checked: true
            },
            {
                tagName: "INPUT",
                type: "checkbox",
                name: "roles",
                value: "worker",
                checked: true
            },
            {
                tagName: "INPUT",
                type: "checkbox",
                name: "roles",
                value: "validator",
                checked: false
            },
            {
                tagName: "INPUT",
                type: "hidden",
                name: "returnTo",
                value: "/skills"
            }
        ]
    };
    const submitter: TestFormElement = {
        tagName: "BUTTON",
        type: "submit",
        name: "intent",
        value: "save-assignment"
    };
    const nativeEvent = new Event("submit", { cancelable: true });
    const submitEvent: TestSubmissionEvent = {
        get defaultPrevented() {
            return nativeEvent.defaultPrevented;
        },
        preventDefault: () => nativeEvent.preventDefault(),
        target: form,
        submitter
    };

    let submittedUrl = "";
    let submittedInit: RequestInit | undefined;
    const finalUrl = "http://console.test/skills?notice=saved";
    const fetchImpl: typeof fetch = async (input, init) => {
        submittedUrl = String(input);
        submittedInit = init;
        // Safe local response representing fetch-follow of the route's 303 return
        // URL; this test never posts to a live mutation service.
        return {
            ok: true,
            status: 200,
            redirected: true,
            url: finalUrl,
            headers: new Headers()
        } as Response;
    };
    const replacements: string[] = [];
    let refreshes = 0;
    const result = await submitThroughRegisteredOwner(submitEvent, {
        currentUrl: "http://console.test/skills",
        fetch: fetchImpl,
        router: {
            prefetch: () => {},
            push: () => assert.fail("a mutation return uses replace, not push"),
            replace: (href) => {
                replacements.push(href);
            },
            refresh: () => refreshes++
        }
    });

    // Cancellation is the browser-level guard against the POST's native
    // document navigation. FormData must still carry repeated checkbox names,
    // hidden state, and the activated submit button's name/value.
    assert.equal(nativeEvent.defaultPrevented, true);
    assert.equal(submittedUrl, "http://console.test/api/skills/release-checklist");
    assert.equal(submittedInit?.method, "POST");
    assert.equal(submittedInit?.redirect, "follow");
    assert.equal(submittedInit?.body, "expectedRevision=revision-17&roles=orchestrator&roles=worker&returnTo=%2Fskills&intent=save-assignment");
    assert.deepEqual(replacements, ["/skills?notice=saved"]);
    assert.equal(refreshes, 0, "the write's destination carries the result; a second round trip would race it");
    assert.equal(result.defaultPrevented, true);
});

test("ProviderRoleControls wires role priority and model dropdowns to auto-submit on change", () => {
    const provider = PROVIDERS_FIXTURE.providers[0]!;
    const controls = ProviderRoleControls({
        subagentLayout: "hierarchical",
        provider,
        modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
        returnTo: "/providers"
    });

    const [columnHeader, roleList] = React.Children.toArray(controls.props.children) as React.ReactElement<{ readonly children?: React.ReactNode }>[];
    assert.match(renderToStaticMarkup(columnHeader), />Role<.*>Priority<.*>Model<.*>Effort</u, "the strip names its columns on the page");
    const listItems = React.Children.toArray(roleList?.props.children) as React.ReactElement<{ readonly children?: React.ReactNode }>[];
    assert.equal(listItems.length, 2);

    for (const item of listItems) {
        // The row is the item's last child: the Subagent item puts its model
        // menu's forms before it, outside the row's own form.
        const roleRowElement = React.Children.toArray(item.props.children).at(-1) as React.ReactElement<{
            readonly action?: string;
            readonly method?: string;
            readonly children?: React.ReactNode;
        }>;
        const roleRow = (
            roleRowElement.type as (properties: typeof roleRowElement.props) => React.ReactElement<{
                readonly action?: string;
                readonly method?: string;
                readonly children?: React.ReactNode;
            }>
        )(roleRowElement.props);
        assert.equal(roleRow.type, "form");
        assert.equal(roleRow.props.method, "POST");
        assert.match(roleRow.props.action ?? "", /^\/api\/providers\/[^/]+\/roles\/[^/]+$/u);

        const formChildren = React.Children.toArray(roleRow.props.children) as React.ReactElement<{
            readonly name?: string;
            readonly role?: string;
        }>[];

        const prioritySelectElement = formChildren.find((child) => child.props?.name === "priority") as
            React.ReactElement<React.ComponentProps<typeof AutoSubmitSelectField>> | undefined;
        assert.ok(prioritySelectElement, "Role row must render priority select");
        assert.equal(prioritySelectElement.type, AutoSubmitSelectField);

        const priorityMarkup = renderToStaticMarkup(prioritySelectElement);
        assert.match(priorityMarkup, /data-submit-on-change="true"/u, "priority select must be marked for page-level auto-submit");

        const roleModelElement = formChildren.find((child) => typeof child.type === "function" && child.props?.role !== undefined) as
            React.ReactElement<{ readonly role?: string }> | undefined;
        // The Subagent model is a hierarchical menu of submit buttons, which
        // applies immediately without the page-level listener.
        if (roleRow.props.action?.endsWith("/roles/subagent")) {
            assert.ok(
                formChildren.some((child) => child.type === HierarchicalSelect),
                "the Subagent row's model is the hierarchical select"
            );
            continue;
        }
        assert.ok(roleModelElement, "Role row must render RoleModelSelect");
        const modelSelectFunction = roleModelElement.type as (
            properties: unknown
        ) => React.ReactElement<React.ComponentProps<typeof AutoSubmitSelectField>>;
        const modelSelectElement = modelSelectFunction(roleModelElement.props);
        assert.equal(modelSelectElement.type, AutoSubmitSelectField);

        const modelMarkup = renderToStaticMarkup(modelSelectElement);
        assert.match(modelMarkup, /data-submit-on-change="true"/u, "model select must be marked for page-level auto-submit");
    }

    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider,
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            returnTo: "/providers"
        })
    );
    assert.doesNotMatch(markup, />Apply<\/button>/u);
    assert.doesNotMatch(markup, /data-apply-role/u);
});

test("disabled role retains preserved model hidden input and disabled reasons without Apply button", () => {
    const codex = PROVIDERS_FIXTURE.providers.find((p) => p.id === "codex")!;
    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: codex,
            modelDiscovery: PROVIDER_MODEL_DISCOVERY_FIXTURE,
            returnTo: "/providers"
        })
    );
    assert.match(markup, /title="This provider is disabled\. Enable it to change its roles\."/u);
    assert.match(markup, /name="model"/u);
    assert.match(markup, /name="priority"/u);
    assert.match(markup, /name="provider" value="codex"/u);
    assert.match(markup, /name="returnTo" value="\/providers"/u);
    assert.doesNotMatch(markup, />Apply<\/button>/u);
    assert.doesNotMatch(markup, /data-apply-role/u);
});

test("FilterBar owns the form, the submit action and the state a filter must preserve", () => {
    const markup = renderToStaticMarkup(
        React.createElement(
            FilterBar,
            {
                label: "Record filters",
                action: "/memory",
                preserved: [
                    { name: "tab", value: "records" },
                    { name: "workspaceId", value: "SimulatorLife/AutoDev" }
                ],
                submitTestId: "memory-filter",
                summary: "3 of 12 records"
            },
            React.createElement(FilterSearchField, {
                name: "query",
                defaultValue: "deployment",
                label: "Search memory claims",
                placeholder: "Search memory claims..."
            })
        )
    );

    // A form is a landmark, so it has to be named. The two Memory bars used to
    // be anonymous, which left three filter regions indistinguishable.
    assert.match(markup, /<form[^>]*method="GET"/);
    assert.match(markup, /<form[^>]*action="\/memory"/);
    assert.match(markup, /<form[^>]*aria-label="Record filters"/);

    // The surface and the wrapping row come from the primitive, so four filter
    // bars cannot drift into four spellings of the same box.
    const formTag = markup.slice(markup.indexOf("<form"), markup.indexOf(">", markup.indexOf("<form")) + 1);
    for (const required of ["rounded-lg", "border", "bg-surface", "flex", "flex-wrap"]) {
        assert.ok(formTag.includes(required), `FilterBar form must carry ${required}, got: ${formTag}`);
    }

    // State that has no control on the bar survives the submission, or applying
    // a filter silently resets the tab and drops the list out of its workspace.
    assert.match(markup, /<input type="hidden" name="tab" value="records"/);
    assert.match(markup, /<input type="hidden" name="workspaceId" value="SimulatorLife\/AutoDev"/);
    // The submit control is the shared primary Button, not a hand-typed button:
    // PRIMARY_BUTTON_CLASS markers are asserted so a re-typed submit fails here.
    const submitTag = markup.slice(markup.lastIndexOf("<button"), markup.indexOf(">", markup.lastIndexOf("<button")) + 1);
    assert.match(submitTag, /type="submit"/);
    assert.match(submitTag, /data-button="memory-filter"/);
    for (const required of ["bg-accent", "border-transparent", "text-fg-inverse"]) {
        assert.ok(submitTag.includes(required), `FilterBar submit must use the shared primary chrome, got: ${submitTag}`);
    }
    assert.match(markup, />Apply filters<\/button>/);

    // The result count sits on the trailing edge.
    assert.match(markup, /ml-auto text-xs text-fg-muted">3 of 12 records</);
});

test("FilterSearchField keeps its accessible name when the placeholder is gone", () => {
    // A placeholder is not a label: it disappears the moment the field has a
    // value, and the Experience bar shipped with no other name at all. The
    // accessible name must come from a real <label>, so it survives typing.
    const markup = renderToStaticMarkup(
        React.createElement(FilterSearchField, {
            name: "query",
            defaultValue: "already typed",
            label: "Search experiences by task, run, role, or trajectory",
            placeholder: "Search experiences..."
        })
    );

    const labelFor = markup.match(/<label[^>]*for="([^"]+)"/)?.[1];
    assert.ok(labelFor, "FilterSearchField must render a real <label for>");
    assert.match(markup, new RegExp(`<input id="${labelFor}"[^>]*type="search"`, "u"));
    assert.match(markup, /Search experiences by task, run, role, or trajectory/);
    // The control matches the selects beside it instead of re-typing its chrome.
    assert.match(markup, /bg-input/);
    assert.match(markup, /border-border-strong/);
    assert.match(markup, /max-w-full/);
});

test("no feature view hand-types a GET form: filter state belongs to FilterBar", () => {
    // Every GET form in the Console is a filter bar, and every filter bar now
    // goes through the primitive. A hand-typed one is how four identical-looking
    // rows drifted into four different behaviours in the first place, so this
    // fails at the source rather than leaving it to a reviewer's eye.
    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const offenders: string[] = [];
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const file = join(featuresDirectory, relative.toString());
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        if (!/method:\s*"GET"/u.test(source) && !/method:\s*"get"/u.test(source)) {
            continue;
        }
        if (!source.includes("FilterBar")) {
            offenders.push(relative.toString());
        }
    }
    assert.deepEqual(offenders, [], `These views declare a GET form without the shared FilterBar primitive:\n${offenders.join("\n")}`);
});

test("no feature view hand-types a submit button: the Button vocabulary is shared", () => {
    // The governed-actions row on a memory record carried three submit buttons
    // with three arbitrary fills -- success, error, and a chart series colour
    // used as a button background -- and the prompt editor had a fourth
    // hand-typed "primary". One action per colour meant nothing was readable as
    // primary, secondary, or destructive.
    //
    // A raw <button> is still legitimate where it is a control rather than a
    // submission (the enablement toggle renders a status pill). This guard is
    // specifically about submit buttons, which the shared Button owns.
    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const offenders: string[] = [];
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const file = join(featuresDirectory, relative.toString());
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        // A hand-typed submit button always carries its own className, because a
        // bare <button type="submit"> would have no styling at all.
        const pattern = /createElement\(\s*"button",\s*\{[^}]*type:\s*"submit"[^}]*className/gsu;
        if (pattern.test(source)) offenders.push(relative.toString());
    }
    assert.deepEqual(offenders, [], `These views hand-type a submit button instead of using Button:\n${offenders.join("\n")}`);
});

test("DetailDrawer is the shared selected-item panel, not a per-feature copy", () => {
    // The two Memory selection panels shared four hand-copied class strings
    // between them, so the only thing keeping them identical was nobody editing
    // one of them. Both must now render the primitive's surface and header.
    const drawer = renderToStaticMarkup(
        React.createElement(
            DetailDrawer,
            {
                title: "mem-1",
                subtitle: "Scope: SimulatorLife/AutoDev",
                closeHref: "/memory?tab=records",
                badges: React.createElement("span", { className: TAG_SHAPE }, "procedural")
            },
            React.createElement("p", null, "Body")
        )
    );

    assert.ok(drawer.includes(DETAIL_DRAWER_CLASS));
    assert.ok(drawer.includes(DETAIL_DRAWER_HEADER_CLASS));
    assert.ok(drawer.includes(DETAIL_DRAWER_SUBTITLE_CLASS));
    // The title is the entity's own heading, so the drawer keeps one h1/h2
    // outline rather than inventing a heading level of its own.
    assert.match(drawer, /<h2 class="[^"]*break-words[^"]*"[^>]*>mem-1<\/h2>/);
    // Dismissal is a plain link to the list without the selection, so the drawer
    // works with no JavaScript and the selection stays URL-addressable.
    assert.match(drawer, /href="\/memory\?tab=records"/);
    assert.match(drawer, />Close<\/a>/);
    assert.doesNotMatch(drawer, /<dialog/);
    assert.doesNotMatch(drawer, /onClick/);

    // The anchor is opt-in, and a drawer no link opens has nothing to land on, so
    // a caller that does not ask for one must get exactly what it got before the
    // prop existed. Asserted as "no id at all" rather than "not this id", because
    // an id the caller did not ask for would put an unowned anchor in the document
    // that two panels could collide on.
    assert.doesNotMatch(drawer, /\sid="/);
    assert.doesNotMatch(drawer, /tabindex/);

    // Asked for, it is both halves: the id for the link to name and the focus the
    // browser gives it. `tabindex="-1"` rather than `0` so it takes focus without
    // joining the tab sequence.
    const anchored = renderToStaticMarkup(
        React.createElement(DetailDrawer, { title: "mem-1", closeHref: "/memory", anchorId: "memory-record" }, React.createElement("p", null, "Body"))
    );
    assert.match(anchored, /id="memory-record"/);
    assert.match(anchored, /tabindex="-1"/);
});

test("no feature view re-copies the selected-item drawer surface", () => {
    // bg-selected is the drawer's own surface. A feature that hand-writes it is
    // rebuilding the drawer instead of using it.
    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const offenders: string[] = [];
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const file = join(featuresDirectory, relative.toString());
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        if (source.includes("bg-selected") && !source.includes("DetailDrawer")) {
            offenders.push(relative.toString());
        }
    }
    assert.deepEqual(offenders, [], `These views hand-copy the drawer surface:\n${offenders.join("\n")}`);
});

test("CodeBlock and CodeEditor share one chrome instead of seven spellings", () => {
    const block = renderToStaticMarkup(
        React.createElement(CodeBlock, {
            content: "print('hi')",
            ariaLabel: "Example source",
            dataAttributes: { "data-example": "observed" }
        })
    );

    // Asserted by containment rather than by RegExp: these class strings contain
    // `[32rem]`-style arbitrary values, which a RegExp would read as a character
    // class instead of a literal.
    assert.ok(block.includes(CODE_BLOCK_CLASS));
    // The client enhancement adds a tab stop only after measuring real overflow.
    assert.doesNotMatch(block, /tabindex/);

    // The default cap is a named value from the closed set, not a literal the
    // caller appended -- Tailwind resolves same-property utilities by
    // stylesheet order, so a composed max-h would silently lose.
    assert.ok(block.includes(`${CODE_BLOCK_CLASS} ${CODE_BLOCK_HEIGHT_CLASS.secondary}`), `expected the secondary cap, got: ${block}`);
    assert.match(block, /aria-label="Example source"/);
    assert.match(block, /data-example="observed"/);
    // The block is quoted, not rendered, and it says so: a check that reads the
    // page's text has to be able to tell the Console's own words from the
    // author's, and it can only do that if the page marks the difference.
    assert.match(block, /data-verbatim="true"/);
    // Source is shown verbatim, never reformatted or truncated. React escapes
    // the apostrophe, so the entity form is what the markup carries.
    assert.match(block, />print\(&#x27;hi&#x27;\)<\/pre><\/div>$/);

    // The primary variant is a taller cap for the page's main document.
    const primary = renderToStaticMarkup(React.createElement(CodeBlock, { content: "x", height: "primary" }));
    assert.ok(primary.includes(CODE_BLOCK_HEIGHT_CLASS.primary));

    const snippet = renderToStaticMarkup(React.createElement("pre", { className: `${CODE_SNIPPET_CLASS} mb-3` }, "inline"));
    assert.ok(snippet.includes(`${CODE_SNIPPET_CLASS} mb-3`));

    const editor = renderToStaticMarkup(
        React.createElement(CodeEditor, {
            id: "prompt-content",
            name: "content",
            defaultValue: "# Command",
            ariaLabel: "Canonical Markdown source"
        })
    );
    assert.ok(editor.includes(CODE_EDITOR_CLASS));
    // A real form control: submits on its own, works without scripting, and is
    // announced with the name rather than a placeholder.
    assert.match(editor, /<textarea/);
    assert.match(editor, /aria-label="Canonical Markdown source"/);
    // The source being edited is the author's own words, quoted into the editor.
    assert.match(editor, /data-verbatim="true"/);
    assert.doesNotMatch(editor, /contenteditable/);
    assert.doesNotMatch(editor, /onChange|onInput/);
});

test("no feature view hand-types a code or config surface", () => {
    // A bordered monospace scrolling block is the primitive's job. This checks
    // each rendered <pre>/<textarea> individually rather than per file, so a
    // feature that uses CodeBlock in one place cannot hand-type another code
    // surface in the same file.
    //
    // A surface qualifies as hand-typed when font-mono appears in a literal
    // class string. Referencing CODE_BLOCK_CLASS or CODE_SNIPPET_CLASS carries
    // font-mono through the constant instead, so the preview's markdown `pre`
    // override stays legal.
    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const offenders: string[] = [];
    const surface = /createElement\(\s*"(?:pre|textarea)"\s*,\s*\{([^}]*)\}/gsu;
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const file = join(featuresDirectory, relative.toString());
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        for (const match of source.matchAll(surface)) {
            const properties = match[1] ?? "";
            if (!/className:\s*[`'"][^`'"]*font-mono/u.test(properties)) continue;
            offenders.push(`${relative.toString()}: ${properties.trim().replaceAll(/\s+/gu, " ").slice(0, 70)}`);
        }
    }
    assert.deepEqual(offenders, [], `These views hand-type a code surface instead of using CodeBlock/CodeEditor:\n${offenders.join("\n")}`);
});

test("EmptyState keeps box and inline distinct and never invents its message", () => {
    // An empty table is a region with nothing in it; an empty series is a slot
    // inside a region. They are not the same shape, so they are not the same
    // treatment -- but they are one vocabulary, not three hand-typed ones.
    const box = renderToStaticMarkup(
        React.createElement(EmptyState, {
            message: "No providers are configured.",
            testId: "table"
        })
    );
    assert.ok(box.includes(EMPTY_BOX_CLASS));
    assert.match(box, /data-empty-state="table"/);
    assert.match(box, /No providers are configured\./);
    // The mark is decorative: it sits directly above the sentence it repeats.
    assert.match(box, /aria-hidden="true"/);

    const inline = renderToStaticMarkup(
        React.createElement(EmptyState, {
            message: "No logical requests were observed in this time range.",
            variant: "inline"
        })
    );
    assert.ok(inline.includes(EMPTY_INLINE_CLASS));
    // The inline slot has no box and no icon: it fills a position inside a
    // panel, and a 24px mark inside a chart would read as a data point.
    assert.doesNotMatch(inline, /<svg/);
});

test("italic is the shared absent-state signal, not a style for real values", () => {
    // Hooks rendered an observed status message in muted italic, which is the
    // same idiom the Console uses for "nothing here", and had also lost the
    // text-xs every other muted note carries. Italic now means absent, so a
    // value that really was observed must not borrow it.
    const markup = readFileSync(join(import.meta.dirname, "..", "src", "features", "hooks", "HooksView.ts"), "utf8");
    assert.doesNotMatch(markup, /text-fg-muted italic/);
    assert.doesNotMatch(markup, /italic/);
});

test("no feature view hand-types an empty state", () => {
    // The Console's "nothing here" was written by hand in three places, one of
    // which had drifted to a different font size.
    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const offenders: string[] = [];
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const file = join(featuresDirectory, relative.toString());
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        if (/\bitalic\b/.test(source) && !source.includes("EmptyState")) {
            offenders.push(relative.toString());
        }
    }
    assert.deepEqual(offenders, [], `These views style an absent-state by hand instead of using EmptyState:\n${offenders.join("\n")}`);
});

test("one grid ladder: every card row and labelled-fact row resolves its columns through it", () => {
    // The row was hand-written at thirty-two sites with five spellings, and the
    // disagreement was visible rather than cosmetic: eleven took the two-column
    // step at `sm` (640px) and four at `md` (768px), so an operator moving
    // between Agents and Tools at a 700px window saw a two-column row on one page
    // and a single-column stack on another. Three Memory grids started at
    // `grid-cols-2` and never collapsed at all.
    //
    // A breakpoint only means something if it means the same thing everywhere, so
    // the ladder lives in one table and this guard fails the moment a view writes
    // its own `grid-cols-` steps again. The exemptions are deliberate and narrow:
    // three sites whose columns hold unstyled text rather than cards, which is a
    // different shape with a different budget.
    const EXEMPT: ReadonlySet<string> = new Set(["mcps/McpDetailView.ts", "prompts/PromptDetailView.ts"]);

    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const offenders: string[] = [];
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const name = relative.toString();
        if (EXEMPT.has(name)) continue;
        const file = join(featuresDirectory, name);
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        for (const m of source.matchAll(/className:\s*(["'`])([^"'`]*)\1/g)) {
            // `gridRowClass` and the two shared grids are the ladder itself. Anything
            // else carrying a `grid-cols-` step is a view choosing its own.
            if (!/(^|\s)grid-cols-[\d]/.test(m[2] ?? "") || source.includes("components/panels/DetailGrid")) continue;
            offenders.push(`${name}: ${m[2] ?? ""}`);
        }
    }
    assert.deepEqual(
        offenders,
        [],
        `These views hand-write their own grid columns instead of using StatGrid, DetailGrid or gridRowClass:\n${offenders.join("\n")}`
    );
});

test("every labelled fact has one implementation, and 'Not observed' has one spelling", () => {
    // Two duplication problems that a typecheck and a passing suite both miss,
    // because each copy is correct on its own.
    //
    // `DetailValue` existed four times -- in the agent detail, agents list,
    // provider detail and model detail views -- and three were byte-identical. Two
    // had drifted: the agent detail copy had dropped the wrapping rule on its
    // value, and the agents list copy had grown a `valueClassName: null` hatch.
    //
    // The guard is on the copied shape rather than on the element: a `<dt>` alone
    // is not a copy. `ProvidersView` builds a `<dl>` of routing tiers whose `dd`
    // holds a chip list laid out on a baseline, which is a different component
    // with a different budget, so the signal is a `<dd>` carrying the copied
    // `text-sm` value treatment.
    //
    // `NOT_OBSERVED_LABEL` was declared as a local const in eight feature files.
    // It is the one string the product must never reword: it is how the Console
    // says evidence is missing, and a view that says "Unknown" beside a badge
    // that says "Not observed" makes the page contradict itself about whether
    // evidence is absent or actively wrong.
    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const detailCopies: string[] = [];
    const labelCopies: string[] = [];
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const name = relative.toString();
        const file = join(featuresDirectory, name);
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        const isBuildsOwnFact =
            /createElement\(\s*"dt"/.test(source) && /createElement\(\s*"dd",\s*\{\s*className:\s*(["'`])[^"'`]*\btext-sm\b/.test(source);
        if (isBuildsOwnFact && !source.includes("DetailValue")) {
            detailCopies.push(name);
        }
        if (/const NOT_OBSERVED_LABEL\s*=/.test(source)) {
            labelCopies.push(name);
        }
    }
    assert.deepEqual(detailCopies, [], `These views build their own labelled fact instead of using DetailValue:\n${detailCopies.join("\n")}`);
    assert.deepEqual(
        labelCopies,
        [],
        `These views declare their own "Not observed" string instead of importing NOT_OBSERVED_LABEL:\n${labelCopies.join("\n")}`
    );
});

test("an unobserved routing counter is never rendered as a zero", () => {
    // The Runtime omits a concurrency field it has no evidence for. Printing `0`
    // there claims an observed idle state that was never measured -- and it is
    // the claim an operator acts on, because "0 active subagent threads" reads as
    // a healthy router. The sibling field on the same panel already said "Not
    // observed" for the same missing block, so the page contradicted itself
    // between two adjacent facts.
    const withoutRouting = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent: CONFIGURED_AGENT,
            reconciliation: AGENT_RECONCILIATION
        })
    );
    // `CONFIGURED_AGENT` carries no routing block at all.
    assert.ok(withoutRouting.includes("Active subagent threads"), `the panel must still render the fact, got: ${withoutRouting}`);
    assert.ok(withoutRouting.includes("Not observed"), `an absent routing block must read as not observed, got: ${withoutRouting}`);
    // The specific defect: the value cell said zero.
    const threadRow = withoutRouting.match(/Active subagent threads[\s\S]{0,400}?<\/dd>/);
    assert.ok(threadRow !== null, `expected a thread row, got: ${withoutRouting}`);
    assert.doesNotMatch(threadRow[0], />0</, `an unobserved thread count must not render as 0, got: ${threadRow[0]}`);
});

test("the failure notice adds a reason only when the route observed one", () => {
    // The notice's primary sentence is deliberately outcome-free -- the refreshed
    // value the redirect lands on is the authoritative answer, so it must not
    // invent an outcome. But "must not invent" is not "must withhold a known
    // fact": a purge refused because the box was unticked, and one the Runtime
    // turned down because durable memory still cites the envelope, are different
    // situations with different next moves. Told only "could not be confirmed",
    // the first operator retries the identical request.
    //
    // So the notice grows one line *when a reason is carried*, and the reason
    // travels as a code in the redirect rather than as a message the Console
    // chose -- a code cannot reflect text into the page and cannot drift from
    // what the route meant by it.

    // The shared default is unchanged: every other mutation surface renders
    // exactly the notice it always did.
    const plain = renderToStaticMarkup(React.createElement(ControlFailureNotice));
    assert.match(plain, /could not be confirmed/u, "the shared sentence must still be there");
    assert.doesNotMatch(plain, /data-control-refusal/u, "a mutation whose outcome is unknown must not name a cause");
    assert.doesNotMatch(plain, /data-control-refusal-detail/u, "the shared notice must not grow a detail line it has no reason for");

    for (const refusal of CONTROL_REFUSAL_REASONS) {
        const markup = renderToStaticMarkup(React.createElement(ControlFailureNotice, { refusal }));
        assert.match(markup, /could not be confirmed/u, `the shared sentence must survive for ${refusal}`);
        assert.match(markup, new RegExp(`data-control-refusal="${refusal}"`, "u"), `${refusal} must be recorded for assertions`);
        // The detail must say something, or the line is decoration.
        const detail = /data-control-refusal-detail[^>]*>([^<]+)</u.exec(markup)?.[1] ?? "";
        assert.ok(detail.length > 30, `${refusal} must render a real explanation, got: ${JSON.stringify(detail)}`);
    }

    // The two purge refusals must not read alike: the whole point is that
    // "tick the box" and "this cannot be done" are different instructions.
    const missing = renderToStaticMarkup(
        React.createElement(ControlFailureNotice, {
            refusal: "confirmation_missing"
        })
    );
    const refused = renderToStaticMarkup(React.createElement(ControlFailureNotice, { refusal: "runtime_refused" }));
    assert.notEqual(missing, refused);

    // An unrecognised code is treated as absent rather than rendered, so a link
    // or bookmark carrying something this build does not know still gets the
    // shared notice instead of an unexplained gap in it.
    const unknown = readControlRefusal("something_invented");
    assert.equal(unknown, undefined);
    assert.equal(readControlRefusal(undefined), undefined);
    assert.equal(readControlRefusal("runtime_refused"), "runtime_refused");
});
test("one page rhythm: every view body stacks its sections through the shared class", () => {
    // The target state asks for "a small number of consistent page templates",
    // and this is the page template: a column of bordered panels at one spacing.
    // It was written out by hand twenty-one times, which made the one spacing
    // decision most likely to be adjusted across the product also the one with
    // twenty-one chances to miss a site -- and a page whose sections sit closer
    // together than its neighbour's reads as a different product rather than as
    // a bug.
    //
    // This guard previously matched only the exact literal `flex flex-col gap-6`,
    // on the stated ground that "the shared constant and any other gap value are
    // fine". That ground is the defect: the two pages that had bypassed the
    // template were not on gap-6, they were on `gap-8` (Memory) and `gap-5` (the
    // prompt detail page), so the guard passed them. "Any other gap value" is
    // exactly the thing that must not be allowed.
    //
    // The reliable signal in source is not the gap but the *hook*: `data-feature`
    // is the page body's stable identity and only `PageBody` renders it. So a view
    // that writes `data-feature` beside its own className has hand-rolled a page
    // body, whatever gap it chose. Inner stacks -- a panel's own `gap-1`, a filter
    // group's `gap-2` -- carry no hook and are untouched, which is why this does
    // not need to guess from the gap value.
    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const offenders: string[] = [];
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const name = relative.toString();
        const file = join(featuresDirectory, name);
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        if (!source.includes('"data-feature"') || source.includes("PageBody")) continue;
        offenders.push(`${name}: writes data-feature without PageBody`);
    }
    assert.deepEqual(
        offenders,
        [],
        `These views hand-roll a page body instead of using PageBody, so their sections do not share the product's page rhythm:\n${offenders.join("\n")}`
    );

    // And the rhythm itself, asserted on the constant every page resolves to, so
    // the value is pinned as well as the routing.
    assert.equal(PAGE_SECTION_STACK_CLASS, "flex flex-col gap-6", "the shared page rhythm is the value every page is measured against");
});

test("Console source names values only through the theme", () => {
    // Two rules, one principle: a raw value cannot follow a token, so the theme
    // is the only place a size or a colour may be written down.
    //
    // The theme defines two label steps below `text-xs` and gives them names for
    // exactly this reason: `text-micro` (10px) and `text-meta` (11px). Seven call
    // sites used the names; two still wrote `text-[10px]`. Both rendered the same
    // size, so nothing looked wrong.
    //
    // And it requires colour utilities to be the semantic ones -- `bg-surface`,
    // `text-fg-muted`, `text-success` -- rather than a numbered palette shade.
    // Nothing in the Console did that when this was checked; the risk is that one
    // does later, because a raw shade looks correct against the dark canvas until
    // a token moves.
    //
    // Both match the *shape*, not a list of values, for the reason the page rhythm
    // guard above records: a guard naming the values it has seen today passes the
    // first value nobody thought of. An arbitrary font size is the defect whatever
    // number is in the brackets, and a numbered shade is the defect whatever hue.
    //
    // Deliberately not caught, because they are not bypasses of the theme:
    //   - `w-[180px]`, `h-[32rem]` -- a control's measurement, not a type step.
    //   - `bg-neutral/15` -- `neutral` is this theme's own `--color-neutral`, which
    //     is why it is usable bare. A sweep that flagged it would be wrong, not
    //     strict, so the rule requires the *numbered* shade the raw palettes use.
    //
    // And the third rule is the same idea on the other side: `text-classes.ts`
    // exists to be the one owner of these treatments, which it stops being the
    // moment a call site spells one out. Five did, each standing alone with
    // nothing composed on top -- there was no reason for any of them to be inline.
    const roles = [MUTED_TEXT_CLASS, MUTED_META_CLASS, MUTED_BODY_CLASS, SECTION_LABEL_CLASS, MONO_ID_CLASS, MONO_VALUE_CLASS, MONO_META_CLASS];
    const sourceDirectory = join(import.meta.dirname, "..", "src");
    const rawSizes: string[] = [];
    const rawShades: string[] = [];
    const inlineRoles: string[] = [];
    const numberedShade =
        /\b(?:bg|text|border|ring|outline|divide|from|to|via|fill|stroke|shadow|accent|caret|decoration|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)-[0-9]/gu;
    const sourceEntries = readdirSync(sourceDirectory, { recursive: true });
    for (const relative of sourceEntries) {
        const name = relative.toString();
        const file = join(sourceDirectory, name);
        if (!/\.tsx?$/u.test(file) || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        for (const match of source.matchAll(/text-\[([^\]]+)\]/gu)) {
            rawSizes.push(`${name}: text-[${match[1]}]`);
        }
        for (const match of source.matchAll(numberedShade)) {
            rawShades.push(`${name}: ${match[0]}`);
        }
        // The declarations themselves are the one place a role may be written out,
        // and `text-classes.ts` is where they live.
        if (name.endsWith("text-classes.ts")) continue;
        for (const role of roles) {
            if (source.includes(`"${role}"`)) inlineRoles.push(`${name}: "${role}"`);
        }
    }
    assert.deepEqual(rawSizes, [], `These call sites name a font size instead of using the theme's steps:\n${rawSizes.join("\n")}`);
    assert.deepEqual(rawShades, [], `These call sites use a numbered palette shade instead of a semantic colour:\n${rawShades.join("\n")}`);
    assert.deepEqual(inlineRoles, [], `These call sites spell a shared text treatment instead of importing it:\n${inlineRoles.join("\n")}`);
});

test("the monospace family has one spelling per role", () => {
    // Almost every value the Console shows is a canonical name rather than prose,
    // and those want a different treatment from muted copy. The family was
    // unowned while the non-monospace treatments were consolidated, so it
    // accumulated its own drift: one caption existed as both
    // `font-mono text-xs text-fg-muted` and `text-xs text-fg-muted font-mono`
    // across three views each.
    //
    // Token order does not change which rule wins -- Tailwind resolves
    // same-property utilities by stylesheet order, not attribute order -- so
    // neither spelling was wrong. That is exactly why it was invisible: a diff
    // between two pages should not turn on which token someone typed first.
    // A string is a re-spelling when its tokens are *exactly* one of the three
    // named treatments, in any order. Comparing sets rather than substrings is
    // what keeps this honest: a genuinely different treatment -- a mono link that
    // also hovers, an id at `text-sm` rather than the default -- is not a
    // misspelling of one of the three and is left alone. A bare `font-mono` is
    // likewise exempt, because it restyles a `Chip` or supplies only the family
    // where the size comes from `TAG_SHAPE` or from the element itself.
    const CANONICAL = new Set(
        [MONO_ID_CLASS, MONO_VALUE_CLASS, MONO_META_CLASS].map((c) => [...new Set(c.split(/\s+/))].sort(compareStrings).join(" "))
    );
    const FEATURES = join(import.meta.dirname, "..", "src", "features");
    const offenders: string[] = [];
    const featureEntries = readdirSync(FEATURES, { recursive: true });
    for (const relative of featureEntries) {
        const name = relative.toString();
        const file = join(FEATURES, name);
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        for (const m of source.matchAll(/className:\s*(["'`])((?:[^"'`\\]|\\.)*)\1/g)) {
            const value = (m[2] ?? "").trim();
            if (value.includes("${") || !CANONICAL.has([...new Set(value.split(/\s+/))].sort(compareStrings).join(" "))) continue;
            offenders.push(`${name}: ${value}`);
        }
    }
    assert.deepEqual(
        offenders,
        [],
        `These views re-spell a monospace treatment instead of using MONO_ID_CLASS, MONO_VALUE_CLASS or MONO_META_CLASS:\n${offenders.join("\n")}`
    );
});

test("a labelled-fact list is named only when its section does not already name it", () => {
    // `DetailGrid` carried a required `label`, and every site supplied one -- so
    // a `<dl>` inside a section whose `<h3>` already read "Role enablement" also
    // announced "Role enablement", and one under "Concurrency & Routing Limits"
    // announced "Runtime routing limits". Two problems in one: the region speaks
    // twice on the way in, and where the two wordings differed the page gives one
    // region two names, so a reader has to work out which is the heading.
    //
    // `label` is now optional, and the rule is that a grid inside a headed
    // section has none. The agent detail's configuration grid is the one place it
    // stands alone, directly under the page header with no section of its own, and
    // keeps its name.
    const detail = renderToStaticMarkup(
        React.createElement(AgentDetailView, {
            agent: CONFIGURED_AGENT,
            reconciliation: AGENT_RECONCILIATION
        })
    );
    const grids = Array.from(detail.matchAll(/<dl[^>]*>/g), (m) => m[0]);
    assert.ok(grids.length > 0, `expected labelled-fact lists, got: ${detail}`);

    const labelled = grids.filter((tag) => tag.includes("aria-label"));
    // Exactly one: the configuration grid, which stands alone under the page
    // header with no section of its own. Every other list sits inside a section
    // already named by its heading, so naming it again is the double announcement.
    assert.deepEqual(
        labelled.map((tag) => /aria-label="([^"]*)"/.exec(tag)?.[1]),
        ["Agent configuration"],
        `only the grid with no section heading of its own may be named, got: ${labelled.join(" | ")}`
    );

    // The routing grid sits under a heading that already names it, so the two
    // must not disagree: it is unnamed rather than renamed.
    const routing = detail.slice(detail.indexOf("Concurrency"), detail.indexOf("Concurrency") + 1200);
    assert.doesNotMatch(routing, /<dl[^>]*aria-label=/, `the routing grid repeats its section heading as a label, got: ${routing}`);
});

test("nothing truncates text it cannot give back", () => {
    // Truncation is not a display choice, it is a deletion: after `truncate`,
    // the first twenty pixels are the only copy of the value on the page unless
    // something else carries it. Ten elements did this and offered nothing --
    // the page `h1`, every skill name, the prompt path, the task and run ids,
    // the claim summary, the record scope.
    //
    // The rule is deliberately mechanical rather than a matter of taste, because
    // the failure is invisible in review: the markup looks right, the ellipsis
    // looks intentional, and only an operator on a narrow window discovers that
    // the identifier they needed is gone. Two shared components now own it
    // outright -- `Chip` titles itself, and `DataTable` titles a truncating cell
    // whose content is a plain string -- so this guard exists to catch the
    // one-off span in a feature view, which is exactly where the rest were.
    //
    // Scanned by brace-matching rather than by a shape regex: the props object
    // is arbitrary JavaScript, and a pattern that tries to describe it is either
    // ambiguous or rejected as unsafe.
    //
    // Two ways an element can cut its own text, and only the first used to be
    // caught. An explicit `truncate` is the obvious one. The other is a chip that
    // refuses to wrap (`whitespace-nowrap`) and caps its own width
    // (`max-w-full`): capped by its cell, it is cut by whatever contains it, and
    // because `inline-flex` blockifies to `flex` as a flex item, `text-overflow`
    // does not apply -- so the cut carries no ellipsis and no marker. That is how
    // `/github` shipped `workflow_dispatch` cut mid-identifier at 390px with
    // nothing on hover.
    //
    // And the second form is invisible to a scan of the element's own `className`,
    // because the utilities arrive through a shared shape constant: the chip's
    // className was `` `${TAG_SHAPE} border-border-strong …` ``, so reading the
    // literal found neither `max-w-full` nor `whitespace-nowrap`. That is the same
    // shape as the `NOT_OBSERVED_LABEL` defect, where composing the constant left
    // it decorative. So the shared shapes are resolved before matching.
    const roots = ["app", "src"].map((root) => join(import.meta.dirname, "..", root));
    // `StatusBadge` used to be exempt here, because its title was spread
    // conditionally (`{ title }`, not `title:`) and the scan reads the ordinary
    // form. It no longer needs to be: it titles itself with `title: title ?? …`,
    // so it is held by this rule like every other element. An exemption kept after
    // its reason has gone is a hole waiting for the next change to use it.
    // `Chips` titles from its own child, so it stays, and it is held by the
    // assertions on that component directly. `Tag` is deliberately *not* exempt --
    // it owns the shape and the title in the ordinary way, so it has to keep
    // passing this rule.
    const SHAPE_OWNERS = new Set([join("components", "tables", "Chips.ts")]);
    const offenders: string[] = [];
    // Every exported shape class list in the product, resolved before any call
    // site is read. Resolving them per module does not work: a call site writes
    // `${TAG_SHAPE}`, which is *imported* from another module, so the constant's
    // own file is the only place those utilities appear at all.
    const shapes = allSharedShapeClasses(roots);
    for (const root of roots) {
        const rootEntries = readdirSync(root, { recursive: true });
        for (const relative of rootEntries) {
            const file = join(root, relative.toString());
            if (!file.endsWith(".ts") || !statSync(file).isFile() || SHAPE_OWNERS.has(relative.toString())) continue;
            const truncatedLines = unrecoverableTruncations(readFileSync(file, "utf8"), shapes);
            for (const line of truncatedLines) {
                offenders.push(`${relative}:${line}`);
            }
        }
    }
    assert.deepEqual(
        offenders,
        [],
        `These elements truncate their text with nothing to give it back. Add a title, or use Chip/DataTable, which do it for you:\n${offenders.join("\n")}`
    );
});

/**
Line numbers of every `createElement` in one module that can cut its own text
and carries no `title`.

The element's own utilities are checked first, then whatever it composes in: a
`className` of `` `${TAG_SHAPE} …` `` writes none of the truncation itself, and
reading only the literal is how this defect shipped.
*/
function unrecoverableTruncations(source: string, shapes: ReadonlyMap<string, readonly string[]>): readonly number[] {
    const found: number[] = [];
    // The calls currently open around the scan point, outermost first, with the
    // props object each one opened with. Truncation is recoverable from anywhere
    // above it, so an enclosing element that carries the title covers its
    // descendants: `StatusBadge` titles itself once and puts the ellipsis on a
    // child label, and reading only the child's own props calls that a
    // truncation with nothing to give it back. That exemption is the whole reason
    // this is a stack rather than a flat loop -- a per-file exemption is a hole
    // the next `truncate` in that file walks straight through.
    const open: { props: string; end: number }[] = [];
    for (let at = source.indexOf("React.createElement("); at !== -1;) {
        const propertiesStart = source.indexOf("{", at + "React.createElement(".length);
        const propertiesEnd = matchingBrace(source, propertiesStart);
        if (propertiesStart === -1 || propertiesEnd === -1) break;
        while (open.length > 0 && (open.at(-1)?.end ?? -1) < at) open.pop();
        const properties = source.slice(propertiesStart, propertiesEnd + 1);
        const line = source.slice(0, at).split("\n").length;
        const written = writtenClassName(properties);
        const composed = [...shapes].filter(([name]) => written.includes(`\${${name}}`)).flatMap(([, values]) => values);
        const cuts = doesCutItsOwnText(written) || composed.some((v) => doesCutItsOwnText(v));
        const isTitled = /\btitle:/u.test(properties);
        const isTitledAbove = open.some((frame) => /\btitle:/u.test(frame.props));
        if (cuts && !isTitled && !isTitledAbove) {
            found.push(line);
        }
        // Resume at the *next* call, not one character past this props object.
        // Advancing by `propsEnd + 1` treats that position as if it were a
        // `createElement(` offset, so every following props object was read from
        // the wrong origin and attributed to the wrong line -- which is how a real
        // unrecoverable truncation passed a guard that was scanning all along.
        open.push({
            props: properties,
            end: matchingParen(source, at + "React.createElement(".length - 1)
        });
        at = source.indexOf("React.createElement(", propertiesEnd);
    }
    return found;
}

/**
Every exported `UPPER_SNAKE` shape constant across the product, mapped to the
class lists it can stand for.

Resolution has to happen across modules: a call site writes `${TAG_SHAPE}`,
which is imported from another file, so the constant's own module is the only
place those utilities appear. Every declaration of a name is kept, because
quietly preferring one of them is how a composed shape slips through again.
*/
function allSharedShapeClasses(roots: readonly string[]): ReadonlyMap<string, readonly string[]> {
    const shapes = new Map<string, string[]>();
    for (const root of roots) {
        const rootEntries = readdirSync(root, { recursive: true });
        for (const relative of rootEntries) {
            const file = join(root, relative.toString());
            if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
            // Comments are stripped first, because a shape constant is allowed to
            // explain itself between the `=` and the string -- and `TAG_SHAPE` does
            // exactly that, to say why `whitespace-nowrap` is spelled out beside a
            // shorthand that already implies it. Without this, the one constant whose
            // rationale most needs reading is the one the scan cannot resolve, and a
            // guard quietly stops covering every element that composes it in.
            const source = readFileSync(file, "utf8")
                .replaceAll(/\/\*[\s\S]*?\*\//gu, " ")
                .replaceAll(/\/\/[^\n]*/gu, " ");
            for (const [name, value] of sharedShapeClasses(source)) {
                const existing = shapes.get(name);
                if (existing === undefined) shapes.set(name, [value]);
                else existing.push(value);
            }
        }
    }
    return shapes;
}

/**
Whether a class list can cut its own text without a marker.

`truncate` is the obvious form. The other is a chip that refuses to wrap and
caps its own width: capped by its cell, it is cut by whatever contains it, and
because `inline-flex` blockifies to `flex` as a flex item, `text-overflow`
does not apply to it. Either utility inside a longer utility name is not the
utility this is about, so both are matched on word boundaries.
*/
function doesCutItsOwnText(classList: string): boolean {
    const bare = (utility: string): RegExp => new RegExp(String.raw`(^|\s)${utility}(\s|$)`, "u");
    if (bare("truncate").test(classList)) return true;
    return bare("whitespace-nowrap").test(classList) && (bare("max-w-full").test(classList) || bare("overflow-hidden").test(classList));
}

/**
The literal `className` value on one `createElement` props object.
*/
function writtenClassName(properties: string): string {
    return /className:\s*(["'`])([\s\S]*?)\1/u.exec(properties)?.[2] ?? "";
}

/**
Index of the `)` matching the `(` at `from`, or -1 within the bound.
*/
function matchingParen(source: string, from: number): number {
    let depth = 0;
    for (let index = from; index < source.length && index < from + 4000; index++) {
        const ch = source[index];
        if (ch === "(") depth++;
        else if (ch === ")") {
            depth--;
            if (depth === 0) return index;
        }
    }
    return -1;
}

/**
The class list of every exported `UPPER_SNAKE` shape constant in one module,
so a guard reading a call site's `className` can see utilities that the site
composes in from a shared shape rather than writes itself.
*/
function sharedShapeClasses(source: string): readonly (readonly [string, string])[] {
    const out: [string, string][] = Array.from(source.matchAll(/export const ([A-Z][A-Z0-9_]*)\s*=\s*["'`]([^"'`]*)["'`]/gu), (m) => [
        m[1] ?? "",
        m[2] ?? ""
    ]);
    return out;
}

/**
Index of the `}` matching the `{` at `from`, or -1 within the bound.
*/
function matchingBrace(source: string, from: number): number {
    let depth = 0;
    for (let index = from; index < source.length && index < from + 4000; index++) {
        const ch = source[index];
        if (ch === "{") depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0) return index;
        }
    }
    return -1;
}

/**
Every `Name({` or `Name<T>({` call where `Name` is capitalised and not
preceded by a dot, member access, or another identifier character.

Scanned rather than matched: a regex over this shape is either ambiguous or
flagged as unsafe, and the intent is simple enough to read directly.
*/
function findCapitalisedObjectCalls(source: string): { name: string; braceAt: number }[] {
    const found: { name: string; braceAt: number }[] = [];
    for (let index = 0; index < source.length; index++) {
        const ch = source[index] ?? "";
        if (!/[A-Z]/.test(ch)) continue;
        if (index > 0 && /[A-Za-z0-9_.$]/.test(source[index - 1] ?? "")) continue;
        let end = index;
        while (end < source.length && /[A-Za-z0-9]/.test(source[end] ?? "")) end++;
        const name = source.slice(index, end);
        let cursor = end;
        if (source[cursor] === "<") {
            cursor++;
            while (cursor < source.length && source[cursor] !== ">") cursor++;
            cursor++;
        }
        if (source[cursor] !== "(" || source[cursor + 1] !== "{") continue;
        found.push({ name, braceAt: cursor + 1 });
        index = end;
    }
    return found;
}

/**
Names this source imports. Read from the whole file rather than line by
line: most views import DataTable across several lines, and a line-based
scan silently missed exactly the case the caller below exists to catch.
*/
function importedNames(source: string): Set<string> {
    const names = new Set<string>();
    for (let index = 0; index < source.length; index++) {
        if (!source.startsWith("import", index)) continue;
        if (index > 0 && /[A-Za-z0-9_$]/.test(source[index - 1] ?? "")) continue;
        const open = source.indexOf("{", index);
        if (open === -1) continue;
        const close = matchingBrace(source, open);
        if (close === -1) continue;
        const parts = source.slice(open + 1, close).split(",");
        for (const part of parts) {
            const name = part.trim().replace(/^type\s+/u, "");
            if (name.length > 0) names.add(name);
        }
        index = close;
    }
    return names;
}

test("no feature view calls a shared component as a plain function", () => {
    // Fourteen call sites rendered DataTable as `DataTable({...})` rather than as
    // an element. That returns the component's *output* rather than an element of
    // the component, so React never sees DataTable as a component at all: it
    // loses its identity in the tree, it cannot be targeted by an error boundary
    // or found in devtools, and the moment DataTable uses a hook the call
    // registers that hook against the *parent*, corrupting the parent's hook
    // order. It only worked because DataTable happens to be hook-free today.
    //
    // Only names the file actually imports are considered, so a capitalised
    // platform global such as URLSearchParams is not mistaken for a component.
    const featuresDirectory = join(import.meta.dirname, "..", "src", "features");
    const offenders: string[] = [];
    const featureEntries = readdirSync(featuresDirectory, { recursive: true });
    for (const relative of featureEntries) {
        const file = join(featuresDirectory, relative.toString());
        if (!file.endsWith(".ts") || !statSync(file).isFile()) continue;
        const source = readFileSync(file, "utf8");
        const imported = importedNames(source);
        for (const call of findCapitalisedObjectCalls(source)) {
            if (!imported.has(call.name)) continue;
            const close = matchingBrace(source, call.braceAt);
            if (close === -1 || !source.slice(call.braceAt, close).includes("\n")) {
                continue;
            }
            offenders.push(`${relative.toString()}: ${call.name}({ ... })`);
        }
    }
    assert.deepEqual(offenders, [], `These views call a component as a plain function instead of rendering it:\n${offenders.join("\n")}`);
});

test("client behavior stays in explicitly approved interaction islands", () => {
    // Server components remain the default. A small client island is appropriate
    // when an interaction needs immediate browser state, but each one must be
    // registered here with its reason; tests must cover its real interaction.
    const consoleRoot = join(import.meta.dirname, "..");
    const roots = ["app", "src"];
    const files: string[] = [];
    const collect = (directory: string): void => {
        const directoryEntries = readdirSync(directory, { recursive: true });
        for (const relative of directoryEntries) {
            const file = join(directory, relative.toString());
            if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
            files.push(file);
        }
    };
    for (const root of roots) {
        collect(join(import.meta.dirname, "..", root));
    }

    const approvedClientModules = new Map<string, string>([
        [
            join("src", "components", "code", "SourceView.ts"),
            "Switches between the rendered reading of one already loaded canonical source and its raw text; it fetches nothing and writes nothing."
        ],
        [
            join("src", "components", "code", "CodeBlockScrollRegion.ts"),
            "Measures a code block's rendered overflow and adds keyboard focus only when it can scroll, with exact caller-authorized copy as an opt-in action."
        ],
        [
            join("src", "components", "tables", "ColumnHelp.ts"),
            "Gives ambiguous table headers a keyboard and touch disclosure whose portaled explanation stays readable and dismisses on Escape or outside interaction."
        ],
        [
            join("src", "components", "forms", "HierarchicalSelect.ts"),
            "Mounts the closed hierarchical model menu's option DOM only when the operator opens it; native server-rendered forms still own submissions."
        ],
        [
            join("src", "components", "forms", "AutoSubmitSelectField.ts"),
            "Submits a single-choice form on change while keeping filtering and mutations server-authoritative."
        ],
        [
            join("src", "components", "navigation", "FormNavigationOwner.ts"),
            "Owns same-origin form navigation so filters and mutations do not reload the document."
        ],
        [
            join("src", "components", "mcp-live", "McpLiveProjectionProvider.ts"),
            "Owns the shared five-second gateway-observation poll for MCP surfaces, keeping the last confirmed observation when a read fails."
        ],
        [
            join("src", "features", "mcps", "mcp-live-evidence.ts"),
            "Renders MCP live evidence from the shared gateway projection while keeping polling and endpoint reads in their shared owners."
        ],
        [join("src", "components", "navigation", "AppNav.ts"), "Persists the interactive sidebar preference without moving page data client-side."],
        [join("src", "components", "layout", "AppShell.ts"), "Keeps the shared Console frame and active section visible while route data streams."],
        [
            join("src", "components", "layout", "HydrationMarker.ts"),
            "Publishes the page's own marker for the client having taken the page over; it holds no page data, reads nothing, and moves nothing."
        ],
        [
            join("src", "components", "navigation", "NavigationLink.ts"),
            "Warms the destination it is about to route to with a full prefetch, on user intent only."
        ],
        [
            join("src", "components", "navigation", "CommandPalette.ts"),
            "Owns the command palette's trigger, global shortcut and open state, and loads the palette's dialog on first intent so every page does not download it up front."
        ],
        [
            join("src", "components", "navigation", "CommandPaletteDialog.ts"),
            "Mounts the Ariakit dialog and combobox that own the command palette's focus, dismissal and keyboard selection, and holds its search state so an operator can find a resource by name or by what it is for; the results navigate through the shared owner and no page data is fetched client-side."
        ],
        [
            join("src", "features", "providers", "ProviderResetDialog.ts"),
            "Opens the native modal that confirms a provider reset and focuses its controls; the reset itself posts through the same-origin server-owned route."
        ],
        [
            join("src", "features", "workspaces", "WorkspaceDetailView.ts"),
            "Applies Playtesting grant approval and revocation results in place, rendering only the server-confirmed grant."
        ],
        [
            join("src", "features", "workspaces", "WorkspaceConfigForm.ts"),
            "Holds the canonical configuration an operator is editing and submits it through the same-origin workspace configuration route; it never drives the router."
        ],
        [
            join("src", "features", "workspaces", "WorkspacePlaytestingGrantManager.ts"),
            "Keeps Playtesting grant approval and revocation in one accessible workspace-owned interaction island, then renders only Runtime-confirmed state."
        ],
        [
            join("src", "features", "mcps", "chatgpt-goals", "ChatgptGoalHistory.ts"),
            "Mounts a goal's retained history only after the operator opens the native disclosure; the history itself stays server-supplied and no page read moves to the browser."
        ],
        [
            join("src", "features", "mcps", "McpToolInventoryPanel.ts"),
            "Reads one MCP server's live tool inventory from the Console's own route on demand and holds only the loading, observed and unavailable states; the page's own catalog read stays server-owned."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingReadiness.tsx"),
            "Polls Data-owned schema readiness, and offers an operator-only retry, while every page read remains server-owned."
        ],
        [
            join("src", "features", "usage", "ChatgptVerificationAction.ts"),
            "Posts an operator-initiated diagnostics-only verification challenge through the same-origin proxy and displays the single-use copyable prompt in place; never reads telemetry or writes goal enrollments."
        ],
        [
            join("src", "features", "playtesting", "active-runs", "use-active-runs.ts"),
            "Polls the workspace-scoped active-runs read on an interval with backoff so live batch progress reflects the typed run owner without moving that read server-side."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingSessionsWorkspace.ts"),
            "Keeps selection on the session rows and in the shareable URL while one page owns inspection, filtering, and optional analysis."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingWorkspacePicker.ts"),
            "Changes workspace immediately while preserving the canonical Run route and clearing workspace-specific filters and selection."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingSelectionField.ts"),
            "Submits the sessions named in the address with a filter form, because choosing one changes the address without a server render."
        ],
        [
            join("src", "features", "playtesting", "use-chosen-address.ts"),
            "Reads the live address for the filter forms and view links, because the router publishes a choice made on the page only later."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingViewTabs.ts"),
            "Builds the view links from the sessions and layout named in the address, because choosing one changes the address without a server render."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingSelectedSessions.ts"),
            "Removes sessions from the review selection and keeps the keyboard in the list when a removed row takes its button with it."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingSelectionPanel.ts"),
            "Starts an optional bounded review for the sessions selected in the row list; eligibility, the critique cap and receipts come from the Runtime owner."
        ],
        [
            join("src", "features", "playtesting", "active-runs", "ActiveRunsPanel.ts"),
            "Shows one concise progress summary and disclosed owner counts; every status is server-read and stale reads are labelled."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingAssignmentResults.ts"),
            "Keeps per-assignment execution and game outcomes distinct and reveals large result sets progressively."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingLiveRuns.ts"),
            "Keeps the focused batch, the cancellation confirmation read and the manual refresh in one live client shell while every batch state it renders still comes from the server."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingLaunchDialog.tsx"),
            "Opens the browser's own modal for a launch and settles one whose answer was lost before another may start."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingLaunchForm.ts"),
            "Holds the source, player, focus and budgets an operator is choosing, offering only what the server-supplied capabilities allow; Runtime checks the request again."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingRunControls.ts"),
            "Starts one suggested typed run or customized batch; the shared run owner, not local form state, supplies status and cancellation."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingRunDashboard.tsx"),
            "Connects confirmed run starts to the live status reader without making client state authoritative."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingSessionLiveWatch.ts"),
            "Refreshes the selected session's workspace-scoped live trace window while keeping persisted episode data server-owned."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingReproduceActions.ts"),
            "Asks Runtime to replay a session against one of its recorded symptoms through the shared launch recovery, and to create the finding a reproduced symptom supports; Runtime admits both and renders only its confirmed result."
        ],
        [
            join("src", "features", "playtesting", "PlaytestingSpectatorAnalystButton.ts"),
            "Dispatches read-only analysis for the selected persisted session and renders the Runtime-confirmed packet receipt."
        ],
        [join("app", "error.ts"), "Next.js route-level error boundary rendering the shared dark-mode error view with in-place retry."],
        [
            join("src", "components", "ui", "InlineDisplayToggle.ts"),
            "The shared Inline Display Toggle: cycles one value through its server-supplied representations (measurements, relative and local time) as local display state in a small accessible client island."
        ],
        [
            join("src", "components", "ui", "InstantDisplay.ts"),
            "Renders every Console timestamp as relative and local time from the operator's own clock and zone, which only the browser has; the server render keeps the storage form until hydration."
        ],
        [
            join("src", "components", "ui", "CopyTextButton.ts"),
            "Copies exact caller-authorized text, confirms success briefly, and exposes a selectable fallback when clipboard access is unavailable."
        ],
        [
            join("src", "features", "usage", "use-usage-telemetry.ts"),
            "Owns the browser-side read of the Usage aggregation route, so the slowest read on a page is never held by the page's own render; the page's Control API reads stay server-owned."
        ],
        [
            join("src", "features", "usage", "UsageFreshnessControls.ts"),
            "Polls Usage refresh endpoints while visible with exponential backoff, displays observation/last-success timestamps, and retains the last confirmed snapshot marked stale when a refresh fails."
        ],
        [
            join("src", "features", "providers", "provider-usage", "ProviderUsagePanel.ts"),
            "Reads one provider's usage aggregation from the Console's own Usage route and renders only what that route confirmed; the provider page's own reads stay server-owned."
        ],
        [
            join("src", "features", "tools", "ToolUsagePanel.ts"),
            "Reads one tool's usage aggregation from the Console's own Usage route and renders only what that route confirmed; the tool page's own reads stay server-owned."
        ],
        [
            join("src", "features", "workspaces", "WorkspaceRequestTelemetry.ts"),
            "Reads the workspace request breakdown once for the whole table from the Console's own Usage route; the workspaces page's own reads stay server-owned."
        ],
        [
            join("src", "components", "runtime-live", "RuntimeLiveProjectionProvider.ts"),
            "Owns the shared five-second live-projection poll for one surface: it reads the Console's own live-projection endpoint while the page is visible, keeps the last observed projection when a read fails, and never drives the router."
        ],
        [
            join("src", "components", "status", "ReadRetryAction.ts"),
            "Lets an operator retry a repeatable route read in place; the shared route owner preserves the route and query, and the control reports pending and repeated failure."
        ],
        [
            join("src", "features", "runtime-live", "LiveAgentCount.ts"),
            "Shows one live agent count from the shared live projection, and marks a retained count stale rather than presenting it as current."
        ],
        [
            join("src", "features", "runtime-live", "LiveActiveAgentsStatCard.ts"),
            "Shows the Runtime's live agent-instance count from the shared live projection."
        ],
        [
            join("src", "features", "runtime-live", "LiveRuntimeValue.ts"),
            "Shows the Runtime's live concurrency counters and lifecycle from the shared live projection."
        ],
        [
            join("src", "features", "overview", "LiveActivitySignals.ts"),
            "Renders the Runtime's live activity from the shared live projection, so the Overview's live signals move without re-rendering the route that also carries the fleet scan and the twenty-four hour Usage read."
        ],
        [
            join("src", "features", "workspaces", "LiveWorkspaceAvailabilityBadge.ts"),
            "Shows one workspace's runtime availability from the shared live projection, so the badge moves without a route refresh."
        ]
    ]);
    const approvedEventHandlerHelpers = new Map<string, string>([
        [
            join("src", "components", "navigation", "navigation-intent.ts"),
            "Builds the debounced whole-page warm-up callbacks consumed by NavigationLink; the approved client island still owns browser event state."
        ]
    ]);
    const clientDirective: string[] = [];
    const hooks: string[] = [];
    const handlers: string[] = [];
    // Hooks that are illegal in a server component. The React use API is
    // deliberately absent: it is legal in RSC payloads and is not a client hook.
    const hookPattern = /\buse(State|Effect|Reducer|Ref|Context|SyncExternalStore)\b/u;
    for (const file of files) {
        const relative = file.slice(consoleRoot.length + 1);
        const source = readFileSync(file, "utf8");
        if (/^\s*(["'])use client\1/mu.test(source)) clientDirective.push(relative);
        if (hookPattern.test(source)) hooks.push(relative);
        // Event handlers stay in approved client islands or an explicitly
        // documented server-rendered exception.
        if (/\bon(Click|Change|Submit|Input|KeyDown|Blur|Focus):/u.test(source)) {
            handlers.push(relative);
        }
    }

    const approvedClientPaths = approvedClientModules.keys().toArray().sort(compareStrings);
    assert.deepEqual(
        clientDirective.sort(compareStrings),
        approvedClientPaths,
        "every client boundary must be registered, and every registration must exist"
    );
    assert.deepEqual(
        hooks.filter((file) => !approvedClientModules.has(file)),
        [],
        "React hooks must stay in an approved client module"
    );
    assert.deepEqual(
        handlers.filter((file) => !approvedClientModules.has(file) && !approvedEventHandlerHelpers.has(file)),
        [],
        "event handlers must stay in an approved client module or documented event-handler helper"
    );
    assert.ok(
        [...approvedClientModules.values(), ...approvedEventHandlerHelpers.values()].every((reason) => reason.trim().length > 0),
        "every client island and server handler exception needs a rationale"
    );
});

test("player debrief is sourced from the persisted episode report, never trace or assignment prose", () => {
    const view = readFileSync(join(import.meta.dirname, "../src/features/playtesting/PlaytestingSessionView.ts"), "utf8");
    const start = view.indexOf("function playerDebriefPanel(");
    const end = view.indexOf("export function PlaytestingSessionView(", start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    const panel = view.slice(start, end);
    assert.match(panel, /const report = episode\.playerDebrief/u);
    const reportStart = view.indexOf("function completePlayerReportContent(");
    const reportEnd = view.indexOf("function partialPlayerReportContent(", reportStart);
    assert.notEqual(reportStart, -1);
    assert.notEqual(reportEnd, -1);
    const reportRenderer = view.slice(reportStart, reportEnd);
    assert.doesNotMatch(reportRenderer, /traceStepFacts|window\.entries|launch\.areasOfFocus/u);
});

test("DataTable renders no row-level handler, and has no way to ask for one", () => {
    // `onRowClick` is gone, and this is why the absence is still asserted rather
    // than simply no longer interesting: a `<tr onClick>` is a mouse-only target.
    // It takes no focus, has no role, and offers no keyboard activation, so the
    // next view to pass such a prop would ship an interaction no keyboard user can
    // reach -- and the only test in the file would have asserted the hover
    // affordance and called it correct.
    //
    // The target state asks for no clickable rows, and no view passed one. The
    // spec's own rule stands: a resource is opened through its own link, not by
    // making its whole row an unlabelled control.
    const markup = renderToStaticMarkup(
        React.createElement<DataTableProperties<{ id: string }>>(DataTable, {
            data: [{ id: "a" }, { id: "b" }],
            columns: [
                {
                    id: "id",
                    header: "ID",
                    cell: ({ row: { original: r } }) => r.id,
                    meta: {
                        weight: 100
                    }
                }
            ],
            keyExtractor: (r) => r.id,
            emptyMessage: "No rows."
        })
    );
    assert.doesNotMatch(markup, /onclick|onClick|cursor-pointer/);
});

const SKILL_ASSIGNMENT_SKILL = {
    name: "release-checklist",
    description: "Steps for cutting a release.",
    path: ".rulesync/skills/release-checklist/SKILL.md",
    // Installed inside the repository, so its roles belong to one workspace and
    // the assignment says which one.
    scope: "repo" as const,
    scopeLocation: "/repo/.agents/skills/release-checklist",
    workspace: "SimulatorLife/AutoDev"
};

test("skill role assignments render observed and empty sets without mutation controls", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills: [SKILL_ASSIGNMENT_SKILL],
            eligibility: [{ skill: "release-checklist", roles: ["worker"], roleAssignment: "explicit" }],
            unresolvedAssignments: [],
            sourceValidity: true,
            validationIssues: [],
            assignmentRoles: ["orchestrator", "worker"],
            executionContractRevision: "d".repeat(64),
            telemetry: { observed: false, bySkill: new Map() }
        })
    );

    assert.match(markup, /data-chips="skill-roles"/);
    assert.doesNotMatch(markup, /action="\/api\/skills\/|type="checkbox"/);

    const cleared = renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills: [SKILL_ASSIGNMENT_SKILL],
            eligibility: [{ skill: "release-checklist", roles: [], roleAssignment: "explicit" }],
            unresolvedAssignments: [],
            sourceValidity: true,
            validationIssues: [],
            assignmentRoles: ["orchestrator", "worker"],
            executionContractRevision: "d".repeat(64),
            telemetry: { observed: false, bySkill: new Map() }
        })
    );
    assert.match(cleared, /No roles assigned/);
    assert.doesNotMatch(cleared, /action="\/api\/skills\/|type="checkbox"/);
});

test("an unassigned skill is reported without mutation controls", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills: [SKILL_ASSIGNMENT_SKILL],
            eligibility: [{ skill: "release-checklist", roles: [], roleAssignment: "explicit" }],
            unresolvedAssignments: [],
            sourceValidity: true,
            validationIssues: [],
            assignmentRoles: ["orchestrator"],
            executionContractRevision: "e".repeat(64),
            telemetry: { observed: false, bySkill: new Map() }
        })
    );
    assert.match(markup, /Not assigned/);
    assert.match(markup, /No roles assigned/);
    assert.doesNotMatch(markup, /action="\/api\/skills\/|type="checkbox"/);
});

test("no execution contract means no assignment form and a reason, not a broken control", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills: [SKILL_ASSIGNMENT_SKILL],
            eligibility: [],
            unresolvedAssignments: [],
            sourceValidity: true,
            validationIssues: [],
            assignmentRoles: ["orchestrator"],
            executionContractRevision: null,
            telemetry: { observed: false, bySkill: new Map() }
        })
    );
    assert.doesNotMatch(markup, /action="\/api\/skills\//, "a form with no revision would post an empty expectation and be refused every time");
    assert.match(markup, /data-skill-assignment-revision="none"/);
    assert.match(markup, /Not observed/);
    assert.doesNotMatch(markup, /Unassigned — no agent role can invoke this skill/);
});

test("the permissions page answers which tools a role may call, not only which servers it reaches", () => {
    const { policy, policyStatus, policyReason, revision, sourceText, applied, appliedSource, roleMatrices } = permissionsFromControlApi({
        schema: "autodev-control-permissions-v2",
        executionContractObserved: true,
        source: "test",
        readOnly: true,
        revision: "e".repeat(64),
        sourceText: PERMISSIONS_SOURCE_TEXT,
        policyStatus: "valid",
        policyReason: null,
        applied: null,
        appliedSource: "/tmp/codex/config.toml",
        policy: {
            approvalPolicy: "never",
            approvalsReviewer: "user",
            webSearch: true
        },
        rolePermissions: {
            worker: {
                readOnly: false,
                mcp: ["lsp"],
                mcpTools: { lsp: ["lsp_find_symbol", "lsp_goto_definition"] },
                skills: []
            },
            validator: {
                readOnly: false,
                // Reaches an MCP server with no tool grants. That is a real state, and
                // it must not read the same as a role whose grants were never reported.
                mcp: ["lsp"],
                mcpTools: { lsp: [] },
                skills: []
            },
            orchestrator: {
                readOnly: false,
                mcp: [],
                mcpTools: {},
                skills: []
            }
        }
    });

    const markup = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            executionContractObserved: true,
            policy,
            policyStatus,
            policyReason,
            revision,
            sourceText,
            applied,
            appliedSource,
            roleMatrices
        })
    );

    // The server list alone used to be the whole answer, and a role named
    // against `lsp` read as a role that may call all of it.
    assert.match(markup, /Role Grants/u);
    assert.match(markup, /data-role-grants="worker"/u);
    assert.match(markup, /lsp_find_symbol/u);
    assert.match(markup, /lsp_goto_definition/u);
    // A server named with an empty grant is shown as such, not omitted.
    assert.match(markup, /No tools on this server/u);
    // A role with no grants at all is absent from the section rather than listed
    // with nothing, and the section says so when no role has one.
    assert.doesNotMatch(markup, /data-role-grants="orchestrator"/u);
});

test("the permissions view says the execution contract was not read", () => {
    // The role matrices are the execution contract's roles, and an unread
    // contract falls back to an empty one. "No role has a matrix" and "nobody
    // read the contract" are different claims, and only the second one tells
    // the operator what to go and fix.
    const properties = {
        policy: {
            approvalPolicy: "on-request" as const,
            approvalsReviewer: "user",
            webSearch: true
        },
        policyStatus: "valid" as const,
        policyReason: null,
        revision: "a".repeat(64),
        sourceText: PERMISSIONS_SOURCE_TEXT,
        applied: null,
        appliedSource: "/tmp/codex/config.toml",
        roleMatrices: []
    };
    const unobserved = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            ...properties,
            executionContractObserved: false,
            sourceText: null
        })
    );
    assert.match(unobserved, /The execution contract was not read, so no role capability matrix is known\./u);
    assert.match(unobserved, /The execution contract was not read, so no role grants are known\./u);

    const observed = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            ...properties,
            executionContractObserved: true,
            sourceText: null
        })
    );
    assert.match(observed, /No role capability matrices were observed\./u);
    assert.match(observed, /No role has a grant recorded in the execution contract\./u);
});

test("a role that reaches a server with no recorded tool grant says so instead of hiding the server", () => {
    const { policy, policyStatus, policyReason, revision, applied, appliedSource, roleMatrices } = permissionsFromControlApi({
        schema: "autodev-control-permissions-v2",
        executionContractObserved: true,
        source: "test",
        readOnly: true,
        revision: "f".repeat(64),
        sourceText: PERMISSIONS_SOURCE_TEXT,
        policyStatus: "valid",
        policyReason: null,
        applied: null,
        appliedSource: "/tmp/codex/config.toml",
        policy: {
            approvalPolicy: "never",
            approvalsReviewer: "user",
            webSearch: true
        },
        rolePermissions: {
            default: {
                readOnly: false,
                mcp: ["lsp"],
                mcpTools: {},
                skills: []
            }
        }
    });

    const markup = renderToStaticMarkup(
        React.createElement(PermissionsView, {
            executionContractObserved: true,
            policy,
            policyStatus,
            policyReason,
            revision,
            applied,
            appliedSource,
            roleMatrices,
            sourceText: null
        })
    );
    assert.match(markup, /data-tool-server="lsp"/u);
    assert.match(markup, /No tool grant recorded/u);
});

test("a permissions payload whose tool grants are unreadable fails closed", async () => {
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "server-only"
    };
    const payload = {
        schema: "autodev-control-permissions-v2",
        executionContractObserved: true,
        source: "test",
        readOnly: true,
        revision: "0".repeat(64),
        sourceText: PERMISSIONS_SOURCE_TEXT,
        policyStatus: "valid",
        policyReason: null,
        applied: null,
        appliedSource: "/tmp/codex/config.toml",
        policy: {
            approvalPolicy: "never",
            approvalsReviewer: "user",
            webSearch: true
        },
        rolePermissions: {
            default: {
                readOnly: false,
                mcp: ["lsp"],
                mcpTools: {},
                skills: []
            }
        }
    };
    const rolePermissions = payload.rolePermissions.default;

    const ok = await fetchPermissions(config, {
        fetchImpl: async (input) => controlApiMockResponse(input, payload)
    });
    assert.equal(ok.kind, "ok");

    for (const mcpTools of [undefined, null, "lsp", { lsp: "find" }, { lsp: [7] }]) {
        const malformed = await fetchPermissions(config, {
            fetchImpl: async (input) =>
                controlApiMockResponse(input, {
                    ...payload,
                    rolePermissions: { default: { ...rolePermissions, mcpTools } }
                })
        });
        assert.equal(malformed.kind, "invalid-response", `mcpTools ${JSON.stringify(mcpTools)} must not be accepted`);
    }
});

test("an invalid MCP source names the declaration it could not apply, like every other RuleSync source", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [],
            runtime: NO_MCP_OBSERVATIONS,
            sourceValidity: false,
            validationIssues: [
                {
                    location: "codexcli.mcpServers.bad",
                    message: 'The override for "bad" under "codexcli" is not a usable MCP server declaration.'
                }
            ]
        })
    );
    // An empty server list is otherwise indistinguishable from "this file declares
    // none", and the stat card beside it said exactly that.
    assert.match(markup, /data-testid="mcp-validation-issues"/u);
    assert.match(markup, /data-validation-issue-count="1"/);
    assert.match(markup, /data-validation-issue="codexcli\.mcpServers\.bad"/u);
    assert.match(markup, /is not a usable MCP server declaration/u);
    // The heading names the source, so a page with both a hook and an MCP problem
    // does not show two identical "invalid" panels.
    assert.match(markup, /MCP source invalid — 1 problem</u);
});

test("a valid MCP source renders no validation panel", () => {
    const markup = renderToStaticMarkup(
        React.createElement(McpsView, {
            servers: [],
            runtime: NO_MCP_OBSERVATIONS,
            sourceValidity: true,
            validationIssues: []
        })
    );
    assert.doesNotMatch(markup, /data-testid="mcp-validation-issues"/u);
});

test("an invalid command source names the file it could not read, like every other RuleSync source", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PromptsView, {
            commands: [],
            commandSourceValidity: false,
            rolePromptsObserved: true,
            validationIssues: [
                {
                    location: ".rulesync/commands/dry.md",
                    message: '".rulesync/commands/dry.md" is a symbolic link, and canonical commands are read from the repository itself.'
                }
            ]
        })
    );
    // An empty command list is otherwise indistinguishable from "this directory
    // declares no commands", and the stat card beside it said exactly that.
    assert.match(markup, /data-testid="command-validation-issues"/u);
    assert.match(markup, /data-validation-issue-count="1"/);
    assert.match(markup, /data-validation-issue="\.rulesync\/commands\/dry\.md"/u);
    assert.match(markup, /is a symbolic link/u);
    // The heading names the source, so a page with both a command and an MCP
    // problem does not show two identical "invalid" panels.
    assert.match(markup, /Command catalog invalid — 1 problem</u);
});

test("a valid command source renders no validation panel", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PromptsView, {
            commands: [],
            commandSourceValidity: true,
            rolePromptsObserved: true,
            validationIssues: []
        })
    );
    assert.doesNotMatch(markup, /data-testid="command-validation-issues"/u);
});

test("an invalid skill catalog names the file it could not apply, like every other RuleSync source", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills: [],
            eligibility: [],
            unresolvedAssignments: [],
            sourceValidity: false,
            validationIssues: [
                {
                    location: ".rulesync/skills/release-checklist/SKILL.md",
                    message:
                        'The skill frontmatter declares "Release", but the directory is "release-checklist". A skill must be addressable by the name it declares.'
                }
            ],
            assignmentRoles: ["orchestrator"],
            executionContractRevision: "c".repeat(64),
            telemetry: { observed: false, bySkill: new Map() }
        })
    );
    // A skill dropped from the catalog is a skill no agent can be assigned, and
    // the count beside the panel reported the survivors as if it were the catalog.
    assert.match(markup, /data-testid="skill-catalog-validation-issues"/u);
    assert.match(markup, /data-validation-issue-count="1"/);
    assert.match(markup, /data-validation-issue="\.rulesync\/skills\/release-checklist\/SKILL\.md"/u);
    assert.match(markup, /addressable by the name it declares/u);
    assert.match(markup, /Skill catalog invalid — 1 problem</u);
});

test("a valid skill catalog renders no validation panel", () => {
    const markup = renderToStaticMarkup(
        React.createElement(SkillsView, {
            executionContractObserved: true,
            skills: [],
            eligibility: [],
            unresolvedAssignments: [],
            sourceValidity: true,
            validationIssues: [],
            assignmentRoles: ["orchestrator"],
            executionContractRevision: "c".repeat(64),
            telemetry: { observed: false, bySkill: new Map() }
        })
    );
    assert.doesNotMatch(markup, /data-testid="skill-catalog-validation-issues"/u);
});

test("a Runtime response with no concurrency limit is readable, and says so", async () => {
    // "Unlimited" is the Runtime's default: `/control/runtime` answers
    // `maxConcurrentThreadsPerSession: null` unless an operator configured one.
    // The guard read that as an unreadable number, so the whole Runtime response
    // failed closed on an ordinary deployment and the page reported an
    // incompatible contract precisely when nothing was wrong. No fixture covered
    // it -- every existing one passed a real limit.
    const config = {
        baseUrl: "http://127.0.0.1:4101",
        serviceToken: "server-only"
    };
    const serve = (payload: unknown) => ({
        fetchImpl: async () => Response.json({ ok: true, data: payload })
    });
    const runtime = {
        schema: "autodev-control-runtime-v3",
        routerInstanceId: "router-uuid-test",
        lifecycle: {
            state: "ready",
            draining: false,
            changedAt: "2026-10-05T15:00:00.000Z",
            activeResponseRequests: 0
        },
        concurrency: {
            maxConcurrentThreadsPerSession: null,
            effectivePerSessionLimit: null,
            activeSubagentThreads: 0,
            activeSessions: 0
        },
        inFlightRequestCount: 0,
        liveSessions: null,
        liveAgents: null
    } satisfies ControlApiRuntimeResponse;
    assert.equal(
        (await fetchRuntime(config, serve(runtime))).kind,
        "ok",
        "a router deliberately running without a limit must not read as unreadable"
    );

    // And a limit that is present but not a number is still not a limit.
    for (const broken of [
        {
            ...runtime,
            concurrency: { ...runtime.concurrency, effectivePerSessionLimit: "2" }
        },
        {
            ...runtime,
            concurrency: {
                ...runtime.concurrency,
                maxConcurrentThreadsPerSession: {}
            }
        }
    ]) {
        assert.equal((await fetchRuntime(config, serve(broken))).kind, "invalid-response", JSON.stringify(broken.concurrency));
    }

    // The three states stay distinct: a real limit, no limit, and not reported.
    // "Not reported" is the key being *absent*, not present-and-undefined: the
    // contract declares the field optional under `exactOptionalPropertyTypes`, so
    // spelling it `undefined` is a fourth state the producer can never emit.
    const { effectivePerSessionLimit: _unreported, ...observedConcurrency } = runtime.concurrency;
    const render = (effectivePerSessionLimit: number | null | undefined) =>
        renderToStaticMarkup(
            React.createElement(AgentsView, {
                executionContractObserved: true,
                agents: [CONFIGURED_AGENT],
                runtime: {
                    ...runtime,
                    concurrency: {
                        ...observedConcurrency,
                        ...(effectivePerSessionLimit !== undefined && {
                            effectivePerSessionLimit
                        })
                    }
                }
            })
        );
    assert.match(render(2), /Session Concurrency Limit[\s\S]*?2/u);
    assert.match(render(null), /Session Concurrency Limit[\s\S]*?Unlimited/u);
    assert.match(render(undefined), /Session Concurrency Limit[\s\S]*?Not observed/u);

    const renderDetail = (effectivePerSessionLimit: number | null | undefined) =>
        renderToStaticMarkup(
            React.createElement(AgentDetailView, {
                agent: CONFIGURED_AGENT,
                reconciliation: AGENT_RECONCILIATION,
                runtime: {
                    ...runtime,
                    concurrency: {
                        ...observedConcurrency,
                        ...(effectivePerSessionLimit !== undefined && {
                            effectivePerSessionLimit
                        })
                    }
                }
            })
        );
    assert.match(renderDetail(2), /Session concurrency limit[\s\S]*?2/u);
    assert.match(renderDetail(null), /Session concurrency limit[\s\S]*?Unlimited/u);
    assert.doesNotMatch(renderDetail(null), /Session concurrency limit[\s\S]{0,120}?null/u);
    assert.match(renderDetail(undefined), /Session concurrency limit[\s\S]*?Not observed/u);
});
test("the MCP declaration route writes the server's launch configuration through the Runtime", async () => {
    // The Console does not own the declaration, so the route is a pass-through:
    // it names the Runtime's own MCP path and hands over the revision the
    // catalog published. A route that addressed anything else would let the
    // Console answer for a declaration it does not hold.
    const requests: { url: string; method: string; body: string }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        requests.push({
            url: request.url,
            method: request.method,
            body: await request.text()
        });
        return incurOperationResponse({
            schema: "autodev-control-mcp-server-patch-v2",
            name: "openaiDeveloperDocs",
            target: "codexcli",
            revision: "b".repeat(64),
            changed: true,
            launch: {
                name: "openaiDeveloperDocs",
                command: null,
                args: [],
                cwd: null,
                url: "https://developers.openai.com/edited-mcp",
                bearerTokenEnvVar: null,
                httpHeaderNames: []
            },
            reconciliation: {
                status: {
                    convergence: "converged",
                    desiredGeneration: "c".repeat(64),
                    observedGeneration: "c".repeat(64),
                    lastApplyAt: "2026-10-22T12:00:00.000Z",
                    lastObservationAt: "2026-10-22T12:00:00.000Z",
                    lastError: null,
                    explanation: "The runtime has observed the latest desired generation."
                },
                history: []
            }
        });
    }) as typeof fetch;

    await withControlRouteEnvironment("mcp-declaration-token", fetchImpl, async () => {
        const response = await mcpServerRoute.POST(
            sameOriginFormRequest(
                "/api/mcps/openaiDeveloperDocs",
                new URLSearchParams({
                    expectedRevision: MCP_DECLARATION_REVISION,
                    command: "",
                    args: "",
                    cwd: "",
                    url: "https://developers.openai.com/edited-mcp",
                    bearerTokenEnvVar: ""
                }).toString()
            ),
            { params: Promise.resolve({ name: "openaiDeveloperDocs" }) }
        );
        // The route answers with a redirect, because the Console's navigation
        // owner moves the page and the page renders the outcome. A route that
        // answered with a body would leave the page holding the state it had
        // before the write.
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/mcps/openaiDeveloperDocs?tab=configuration");
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, "PATCH");
    assert.equal(requests[0]?.url, "http://127.0.0.1:4101/control/operations/update-mcp-server");
    const sent = JSON.parse(requests[0]?.body ?? "{}") as {
        name: string;
        expectedRevision: string;
        launch: {
            command: string | null;
            args: readonly string[] | null;
            url: string | null;
        };
    };
    assert.equal(sent.name, "openaiDeveloperDocs");
    assert.equal(sent.expectedRevision, "a".repeat(64));
    assert.equal(sent.launch.url, "https://developers.openai.com/edited-mcp");
    // A field the operator cleared removes that key from the declaration.
    assert.equal(sent.launch.command, null);
    assert.equal(sent.launch.args, null);
});

test("the MCP declaration route reports the Runtime's refusal as the outcome it was", async () => {
    // The Runtime's verdict is the answer the operator needs: a conflict means
    // the declaration moved, and a refusal means the actor is not an operator.
    // The redirect carries that verdict, so the page can say which one happened.
    for (const refusal of [
        {
            status: 409,
            code: "autodev_control_mcp_revision_conflict",
            outcome: "conflict"
        },
        {
            status: 403,
            code: "autodev_control_api_forbidden",
            outcome: "failed"
        }
    ]) {
        const fetchImpl = (async () =>
            Response.json(
                {
                    error: {
                        code: refusal.code,
                        message: "The Runtime refused the write.",
                        status: refusal.status
                    }
                },
                { status: refusal.status }
            )) as typeof fetch;
        await withControlRouteEnvironment("mcp-declaration-token", fetchImpl, async () => {
            const response = await mcpServerRoute.POST(
                sameOriginFormRequest(
                    "/api/mcps/openaiDeveloperDocs",
                    new URLSearchParams({
                        expectedRevision: MCP_DECLARATION_REVISION,
                        command: "",
                        args: "",
                        cwd: "",
                        url: "https://developers.openai.com/edited-mcp",
                        bearerTokenEnvVar: ""
                    }).toString()
                ),
                { params: Promise.resolve({ name: "openaiDeveloperDocs" }) }
            );
            assert.equal(response.status, 303);
            const location = new URL(response.headers.get("location") ?? "", "http://console.test");
            assert.equal(location.pathname, "/mcps/openaiDeveloperDocs");
            assert.equal(location.searchParams.get("tab"), "configuration");
            assert.equal(location.searchParams.get("save"), refusal.outcome);
            // A refused write leaves the browser holding the operator's edit, so
            // the page keeps the revision that edit was written for rather than
            // the revision the declaration has moved to.
            if (refusal.outcome === "conflict") {
                assert.equal(location.searchParams.get("based"), "a".repeat(64));
            }
        });
    }
});

test("the MCP declaration route refuses a request that is not same-origin before it reaches the Runtime", async () => {
    // The route writes the canonical declaration. A request that did not come
    // from this Console must not be able to make it write one, so the refusal
    // happens before the Runtime is asked anything.
    let asked = 0;
    const fetchImpl = (async () => {
        asked += 1;
        return Response.json({});
    }) as typeof fetch;
    await withControlRouteEnvironment("mcp-declaration-token", fetchImpl, async () => {
        const response = await mcpServerRoute.POST(
            sameOriginFormRequest(
                "/api/mcps/openaiDeveloperDocs",
                new URLSearchParams({
                    expectedRevision: MCP_DECLARATION_REVISION,
                    command: "",
                    args: "",
                    cwd: "",
                    url: "https://developers.openai.com/edited-mcp",
                    bearerTokenEnvVar: ""
                }).toString(),
                { fetchSite: "cross-site" }
            ),
            { params: Promise.resolve({ name: "openaiDeveloperDocs" }) }
        );
        assert.equal(response.status, 303);
        const location = new URL(response.headers.get("location") ?? "", "http://console.test");
        assert.equal(location.searchParams.get("save"), "failed");
    });
    assert.equal(asked, 0);
});

test("ChatgptTunnelPanel and fetchChatgptTunnel render status without leaking secrets", async () => {
    const validStatus: ChatgptTunnelStatus = {
        schema: "autodev-chatgpt-tunnel-v2",
        revision: "a".repeat(64),
        configured: true,
        enabled: true,
        ready: true,
        roles: ["orchestrator"],
        tunnelId: "tunnel_0123456789abcdef0123456789abcdef"
    };

    await withControlRouteEnvironment(
        "chatgpt-tunnel-fetch-token",
        async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            assert.equal(new URL(request.url).pathname, "/control/operations/" + CONTROL_API_CHATGPT_TUNNEL_STATUS_OPERATION_NAME);
            return incurOperationResponse(validStatus);
        },
        async () => {
            const config = readControlApiConfig();
            assert.ok(config);
            const fetched = await fetchChatgptTunnel(config);
            assert.equal(fetched.kind, "ok");
            if (fetched.kind === "ok") {
                assert.deepEqual(fetched.data, validStatus);
            }
        }
    );

    await withControlRouteEnvironment(
        "chatgpt-tunnel-invalid-token",
        async () =>
            incurOperationResponse({
                schema: "autodev-chatgpt-tunnel-v2",
                revision: "not-a-sha256"
            }),
        async () => {
            const config = readControlApiConfig();
            assert.ok(config);
            const invalid = await fetchChatgptTunnel(config);
            assert.equal(invalid.kind, "invalid-response");
        }
    );

    // The panel reads `roles` to list the published surfaces, so a status
    // without them is a contract break the Console must refuse rather than
    // render.
    await withControlRouteEnvironment(
        "chatgpt-tunnel-missing-roles",
        async () => {
            const { roles: _roles, ...withoutRoles } = validStatus;
            return incurOperationResponse(withoutRoles);
        },
        async () => {
            const config = readControlApiConfig();
            assert.ok(config);
            const invalid = await fetchChatgptTunnel(config);
            assert.equal(invalid.kind, "invalid-response");
        }
    );

    const unconfiguredMarkup = renderToStaticMarkup(
        React.createElement(ChatgptTunnelPanel, {
            status: {
                ...validStatus,
                configured: false,
                enabled: false,
                ready: false,
                tunnelId: null
            }
        })
    );
    assert.match(unconfiguredMarkup, /data-chatgpt-tunnel-status="Not configured"/u);
    assert.match(unconfiguredMarkup, /--enable-chatgpt-tunnel/u);
    assert.doesNotMatch(unconfiguredMarkup, /Disconnect and disable/u);

    const readyMarkup = renderToStaticMarkup(React.createElement(ChatgptTunnelPanel, { status: validStatus }));
    assert.match(readyMarkup, /data-chatgpt-tunnel-status="Ready"/u);
    assert.match(readyMarkup, /tunnel_0123456789abcdef0123456789abcdef/u);
    assert.match(readyMarkup, /data-chips="chatgpt-tunnel-channels"/u);
    assert.match(readyMarkup, /Disconnect and disable/u);
    // Grants, roles and workspace are repository-owned and shown read-only in
    // the gateway panel; the tunnel offers no control that changes them.
    for (const field of ["grant", "role", "roles", "workspace"]) assert.doesNotMatch(readyMarkup, new RegExp(`name="${field}"`, "u"));
    assert.doesNotMatch(readyMarkup, /value="configure"/u);
    const actions = Array.from(readyMarkup.matchAll(/name="action" value="([a-z]+)"/gu), (match) => {
        const action = match[1];
        if (action === undefined) {
            throw new Error("expected a captured tunnel action");
        }
        return action;
    }).sort(compareStrings);
    assert.deepEqual(actions, ["disable", "forget", "rotate"]);
});

test("ChatGPT tunnel Console route enforces same-origin and forwards valid mutations", async () => {
    const requests: Array<{
        url: string;
        method: string | undefined;
        body: unknown;
    }> = [];
    await withControlRouteEnvironment(
        "chatgpt-tunnel-route-token",
        async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            requests.push({
                url: request.url,
                method: request.method,
                body: JSON.parse(await request.text())
            });
            return incurOperationResponse({
                schema: "autodev-chatgpt-tunnel-v2",
                revision: "b".repeat(64),
                configured: true,
                enabled: false,
                ready: false,
                roles: ["orchestrator"],
                tunnelId: "tunnel_fixture"
            } satisfies ChatgptTunnelStatus);
        },
        async () => {
            const revision = "a".repeat(64);
            const crossOrigin = await chatgptTunnelRoute.POST(
                sameOriginFormRequest(
                    "/api/chatgpt-tunnel",
                    new URLSearchParams({
                        action: "disable",
                        expectedRevision: revision
                    }).toString(),
                    { fetchSite: "cross-site" }
                )
            );
            assert.equal(crossOrigin.status, 303);
            assert.equal(crossOrigin.headers.get("location"), "/mcps?tunnel=failed");
            assert.equal(requests.length, 0);

            const badRevision = await chatgptTunnelRoute.POST(
                sameOriginFormRequest(
                    "/api/chatgpt-tunnel",
                    new URLSearchParams({
                        action: "disable",
                        expectedRevision: "short"
                    }).toString()
                )
            );
            assert.equal(badRevision.headers.get("location"), "/mcps?tunnel=failed");
            assert.equal(requests.length, 0);

            // Grants and published roles are repository-owned, so the route
            // refuses a reconfiguration rather than forwarding it.
            const configureBody = new URLSearchParams({
                action: "configure",
                expectedRevision: revision,
                workspace: "/Users/test/project",
                role: "worker"
            });
            configureBody.append("grant", "filesystem:read_text_file");
            const configured = await chatgptTunnelRoute.POST(sameOriginFormRequest("/api/chatgpt-tunnel", configureBody.toString()));
            assert.equal(configured.status, 303);
            assert.equal(configured.headers.get("location"), "/mcps?tunnel=failed");
            assert.equal(requests.length, 0);

            const disabled = await chatgptTunnelRoute.POST(
                sameOriginFormRequest(
                    "/api/chatgpt-tunnel",
                    new URLSearchParams({
                        action: "disable",
                        expectedRevision: revision
                    }).toString()
                )
            );
            assert.equal(disabled.headers.get("location"), "/mcps?tunnel=ok");
            assert.equal(requests.length, 1);
            assert.equal(new URL(requests[0]!.url).pathname, "/control/operations/" + CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME);
            assert.equal(requests[0]!.method, "PATCH");
            assert.deepEqual(requests[0]!.body, {
                action: "disable",
                expectedRevision: revision
            });

            const rotated = await chatgptTunnelRoute.POST(
                sameOriginFormRequest(
                    "/api/chatgpt-tunnel",
                    new URLSearchParams({
                        action: "rotate",
                        expectedRevision: revision,
                        runtimeKey: "sk-runtime-fixture"
                    }).toString()
                )
            );
            assert.equal(rotated.headers.get("location"), "/mcps?tunnel=ok");
            assert.deepEqual(requests[1]!.body, {
                action: "rotate",
                expectedRevision: revision,
                runtimeKey: "sk-runtime-fixture"
            });
        }
    );
});

test("AppNav shows the root package version and hides the release link in rail mode", () => {
    const rootPackage = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    assert.equal(releaseVersion, rootPackage.version);

    const markup = renderToStaticMarkup(React.createElement(AppNav, { activeSection: "Agents" }));
    const releaseIndex = markup.indexOf('data-nav-release="true"');
    assert.notEqual(releaseIndex, -1, "AppNav must render the release link");
    const releaseTagStart = markup.lastIndexOf("<a", releaseIndex);
    const releaseTagEnd = markup.indexOf(">", releaseIndex);
    const releaseTag = markup.slice(releaseTagStart, releaseTagEnd + 1);
    assert.ok(releaseTag.includes('href="' + releaseUrl + '"'), "release link must target the matching GitHub release");
    assert.ok(
        releaseTag.includes('target="_blank"') && releaseTag.includes('rel="noopener noreferrer"'),
        "release link must open safely in a new tab"
    );
    assert.ok(releaseTag.includes('class="' + expandedOnlyClass(false) + " " + MUTED_META_CLASS), "release link must use the muted metadata class");
    assert.equal(expandedOnlyClass(true), "hidden", "release link visibility must switch off in rail mode");

    const brandIndex = markup.indexOf('data-nav-brand="autodev"');
    const brandClose = markup.indexOf("</a>", brandIndex);
    assert.ok(brandClose < releaseTagStart, "release link must be a sibling below the brand link");
    const releaseTextStart = releaseTagEnd + 1;
    const releaseTextEnd = markup.indexOf("</a>", releaseTextStart);
    assert.equal(markup.slice(releaseTextStart, releaseTextEnd), "v" + rootPackage.version);
});
