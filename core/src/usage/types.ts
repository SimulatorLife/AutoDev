import type { ControlApiLiveSessionIdentity } from "../control-api/types.ts";
import type { ObservationSignalId } from "./observation-signals.ts";

/**
Canonical, bounded filter axes shared by Console and Data adapters.
*/
export const USAGE_VARIABLE_IDS = ["workspace", "provider", "model", "agent", "skill"] as const;

export type UsageVariableId = (typeof USAGE_VARIABLE_IDS)[number];

export interface UsageVariable {
    readonly id: UsageVariableId;
    readonly label: string;
    readonly signal: "traces" | "metrics";
    readonly scope: "resource" | "span" | "metric";
    readonly key: string;
    readonly multi: boolean;
    readonly supportsAll: boolean;
    readonly defaultValues?: readonly string[];
}

export type UsageWidgetId =
    | "logical-requests"
    | "requests-by-agent"
    | "requests-by-model"
    | "requests-by-workspace"
    | "input-tokens"
    | "output-tokens"
    | "cache-rate"
    | "p95-latency"
    | "p95-provider-queue"
    | "p95-provider-site"
    | "attempts-by-provider"
    | "attempts-by-model"
    | "mcp-calls"
    | "mcp-duration"
    | "mcp-errors"
    | "mcp-by-server"
    | "mcp-tool-calls-by-server-and-tool"
    | "mcp-tool-errors-by-server-and-tool"
    | "attempt-errors-by-provider"
    | "context-compactions"
    | "context-compactions-over-time"
    | "context-compactions-by-workspace"
    | "context-compactions-by-model"
    | "context-compactions-by-agent"
    | "context-compactions-by-provider"
    | "git-commits"
    | "git-commits-over-time"
    | "git-files-changed"
    | "git-files-added"
    | "git-files-deleted"
    | "git-lines-added"
    | "git-lines-removed"
    | "git-partial-commits"
    | "git-commits-by-workspace"
    | "git-commits-by-provider"
    | "git-commits-by-agent"
    | "provider-hops"
    | "provider-hops-over-time"
    | "provider-hops-by-route"
    | "provider-hops-by-provider"
    | "provider-hops-by-role"
    | "provider-hops-by-workspace"
    | "provider-hops-by-reason"
    | "agent-launches-root-stages"
    | "agent-launches-child-stages"
    | "agent-launches-root-rejections"
    | "agent-launches-child-rejections"
    | "agent-launches-failed-before-start-by-provider"
    | "agent-launches-by-role"
    | "skill-events-by-event"
    | "estimated-cost";

/**
The fixed number of bounded buckets in the Git commit time series.
*/
export const USAGE_GIT_COMMIT_TIME_BUCKET_COUNT = 12;

/**
One bounded time bucket from an observed Usage time-series widget.
*/
export interface UsageTimeBucketCount {
    readonly bucket: string;
    readonly count: number;
}

/**
One bounded category row from an observed Usage breakdown widget.
*/
export interface UsageBreakdownCount {
    readonly name: string;
    readonly count: number;
}

/**
One workspace bucket of the logical-request breakdown.

`workspace` is the workspace the requests were attributed to, or `null` when
the request carried no workspace attribution at all. The two are different
facts: an unattributed request belongs to no workspace, so a consumer must
not fold it into the nearest workspace it can see.
*/
export interface UsageWorkspaceRequestCount {
    readonly workspace: string | null;
    readonly count: number;
}

/**
The logical routed requests grouped by workspace.

`partial` is true when the source's own row limit truncated the breakdown.
It decides what an *absent* workspace means: a workspace missing from a
complete breakdown made no requests, while a workspace missing from a
truncated one is simply not reported, and rendering the second as the first
would report a measured zero the source never measured.
*/
export interface UsageWorkspaceRequestBreakdown {
    readonly rows: readonly UsageWorkspaceRequestCount[];
    readonly partial: boolean;
}

/**
One MCP server's observed tool calls, attributed to the role that made them.

`server` is the MCP server the shared gateway routed the call to, and
`role` is the AutoDev role the call was admitted under. `role` is null
when the observation carried no verified role: the gateway serves many
roles from one process, so the role is a fact about the call, and a call
without one belongs to no role that can be named.
*/
export interface UsageMcpServerCallCount {
    readonly server: string;
    readonly role: string | null;
    readonly count: number;
}

/**
One MCP tool's source-owned calls and gateway round-trip P95, joined by the
server and tool identities verified at admission. The percentile is null
when the source had calls but no duration measurement.
*/
export interface UsageMcpToolCallCount {
    readonly server: string;
    readonly tool: string;
    readonly calls: number;
    readonly p95DurationMs: number | null;
}

/**
One MCP tool's source-owned failures, joined by the same server/tool pair.
*/
export interface UsageMcpToolErrorCount {
    readonly server: string;
    readonly tool: string;
    readonly errors: number;
}

/**
Axes that do not have source-confirmed semantics for logical compaction spans.
*/
export type UsageCompactionUnsupportedFilter = "provider" | "skill";

/**
Filters the source does not record on a commit itself.
*/
export type UsageGitChangeUnsupportedFilter = "model" | "skill";

/**
Filters the source does not record on a provider hop.

A hop is a change of the provider serving an agent/role, and it is recorded
on the logical request that observed it. The workspace and the role are
recorded there, so a selection on them describes hops. The provider is not:
the logical request span never carries one provider for a route that may
touch several, so the hop names its own two providers instead. The requested
model and the skill are not recorded on a hop at all.
*/
export type UsageProviderHopUnsupportedFilter = "provider" | "model" | "skill";

export type UsageGitChangeStatus = "observed" | "not-observed" | "unavailable" | "not-applicable";

export type UsageGitChangeNotApplicableReason = "active-sessions" | "unsupported-filter";

/**
Filters `autodev.agent.launches` never carry on any stage.
*/
export type UsageAgentLaunchUnsupportedFilter = "skill";

/**
Filters omitted on pre-selection `attempted` and `rejected` stages because
the launch was evaluated before provider/model selection.
*/
export type UsageAgentLaunchPreSelectionFilter = "provider" | "model";

export type UsageAgentLaunchStatus = UsageGitChangeStatus;

export type UsageAgentLaunchNotApplicableReason = UsageGitChangeNotApplicableReason;

/**
Stage and outcome counters for one launch kind (`root` or `child`).
Pre-selection counters (`attempted`, `rejected`, `resolved`, `unresolvedInRange`,
`launchSuccessRatePercent`, `rejectionReasons`) become `null` when Usage is
filtered by `provider` or `model`.
*/
export interface UsageAgentLaunchSummary {
    readonly attempted: number | null;
    readonly admitted: number | null;
    readonly rejected: number | null;
    readonly started: number | null;
    readonly failedBeforeStart: number | null;
    readonly resolved: number | null;
    /**
    In-window stage difference; this is not a live active-pending count.
    */
    readonly unresolvedInRange: number | null;
    readonly launchSuccessRatePercent: number | null;
    readonly succeeded: number | null;
    readonly failed: number | null;
    readonly cancelled: number | null;
    readonly rejectionReasons: readonly UsageBreakdownCount[] | null;
}

/**
Bounded launch attempt, admission, pre-start failure, and work outcome
counters from `autodev.agent.launches` (`root` and `child` kept separate).
*/
export interface UsageAgentLaunchMetrics {
    readonly status: UsageAgentLaunchStatus;
    readonly notApplicableReason: UsageAgentLaunchNotApplicableReason | null;
    readonly unsupportedFilters: readonly UsageAgentLaunchUnsupportedFilter[];
    readonly preSelectionApplicable: boolean;
    readonly preSelectionUnsupportedFilters: readonly UsageAgentLaunchPreSelectionFilter[];
    readonly breakdownsPartial: boolean;
    readonly root: UsageAgentLaunchSummary;
    readonly child: UsageAgentLaunchSummary;
    readonly failedBeforeStartByProvider: readonly UsageBreakdownCount[] | null;
    readonly attemptsByRole: readonly UsageBreakdownCount[] | null;
}

/**
Bounded Git output measurements from commit-owned Runtime metric counters.
*/
export interface UsageGitChangeMetrics {
    readonly status: UsageGitChangeStatus;
    readonly notApplicableReason: UsageGitChangeNotApplicableReason | null;
    readonly unsupportedFilters: readonly UsageGitChangeUnsupportedFilter[];
    /**
  Whether the window contains partial diff measurements; null if unknown.
  */
    readonly partial: boolean | null;
    /**
  True when one or more bounded category queries may be truncated.
  */
    readonly breakdownsPartial: boolean;
    /**
    Source-confirmed commit counter deltas grouped into the selected range's time buckets.
    */
    readonly commitsOverTime: readonly UsageTimeBucketCount[] | null;
    /**
    True when the bucket query was partial or did not reconcile with the range total.
    */
    readonly commitsOverTimePartial: boolean;
    readonly commits: number | null;
    readonly filesChanged: number | null;
    readonly filesAdded: number | null;
    readonly filesDeleted: number | null;
    /**
  Exact range totals; unavailable when any observed commit has a partial diff.
  */
    readonly linesAdded: number | null;
    readonly linesRemoved: number | null;
    readonly partialCommits: number | null;
    readonly commitsByWorkspace: readonly UsageBreakdownCount[] | null;
    readonly commitsByProvider: readonly UsageBreakdownCount[] | null;
    readonly commitsByAgent: readonly UsageBreakdownCount[] | null;
}

export interface UsageWidgetConfig {
    readonly id: UsageWidgetId;
    readonly title: string;
    readonly description?: string;
    readonly optInVariables: readonly UsageVariableId[];
    readonly variableScopeOverrides?: Partial<Record<UsageVariableId, "resource" | "span" | "metric">>;
}

/**
The Usage scope selector's value.

`ACTIVE_SESSIONS` is deliberately a member of this union even though it is not
a time range: the selector presents historical ranges and the live-session
scope in one control, and modelling the live scope outside the union would
force every consumer to carry a second "or is this live?" flag beside a
`range` it cannot honour. What the member means is not "another range" — see
`UsageActiveSessions` below for the evidence it actually carries, and note
that it must never be turned into a derived window.
*/
export type UsageTimeRange = "24H" | "7D" | "1M" | "3M" | "CUSTOM" | "ACTIVE_SESSIONS";

/**
Ranges that map to a bounded historical Usage telemetry query.
*/
export type UsageHistoricalTimeRange = Exclude<UsageTimeRange, "ACTIVE_SESSIONS">;

/**
Live runtime state for the `ACTIVE_SESSIONS` scope.

Every counter is `number | null` where `null` means the Runtime did not
report it — not zero. Collapsing that distinction here would make an
unreachable counter indistinguishable from an idle Runtime, which is the one
reading the Console must never synthesize.
*/
export interface UsageActiveSessions {
    readonly schema: "autodev-usage-active-sessions-v3";
    readonly lifecycle: "ready" | "draining" | null;
    readonly lifecycleChangedAt: string | null;
    /**
  The Runtime concurrency active-session scalar; `null` when not observed.
  */
    readonly activeSessions: number | null;
    /**
  Exact number of distinct source-confirmed IDs, even if the row list truncates.
  */
    readonly identifiedSessionCount: number | null;
    /**
  Runtime-reported live subagent thread count; `null` when not observed.
  */
    readonly activeSubagentThreads: number | null;
    /**
  Runtime-reported in-flight provider requests; `null` when not observed.
  */
    readonly inFlightRequests: number | null;
    /**
  `null` means no Runtime identity source; `[]` is an observed empty list.
  */
    readonly sessionIdentities: readonly ControlApiLiveSessionIdentity[] | null;
    /**
  True only when the Runtime capped the returned identity list.
  */
    readonly sessionIdentitiesPartial: boolean | null;
    /**
  Live activity records without a validated session ID; not a session count.
  */
    readonly unattributedLiveActivityCount: number | null;
}

export interface UsageCustomRange {
    /**
  ISO calendar dates (YYYY-MM-DD), interpreted as full UTC days.
  */
    readonly startDate: string;
    readonly endDate: string;
}

export type UsageFilterValues = Partial<Record<UsageVariableId, readonly string[]>>;

export type UsageFilterSelection =
    | {
          readonly range: "CUSTOM";
          readonly values: UsageFilterValues;
          readonly customRange: UsageCustomRange;
      }
    | {
          /**
      The live-session scope carries no custom bounds: there is no interval
      for them to bound, so they are absent rather than defaulted to a
      window that would silently mean nothing.
      */
          readonly range: Exclude<UsageHistoricalTimeRange, "CUSTOM"> | "ACTIVE_SESSIONS";
          readonly values: UsageFilterValues;
          readonly customRange?: UsageCustomRange;
      };

/**
The historical range for one explicitly supplied session identity.
Session identity is a view scope, never a Usage filter variable.
*/
export type UsageSessionQuerySelection =
    | { readonly range: "CUSTOM"; readonly customRange: UsageCustomRange }
    | {
          readonly range: Exclude<UsageHistoricalTimeRange, "CUSTOM">;
          readonly customRange?: never;
      };

export type UsageFilterOptions = Readonly<Record<UsageVariableId, readonly string[] | null>>;

/**
Whether a selection queries the historical Usage telemetry store.

The Usage page needs this as a *function of the selection* rather than as a
second field carried beside it: `ACTIVE_SESSIONS` has no interval, so passing
it to the OpenLIT client would ask for a window that does not exist, and the
endpoint would either error or apply a default window and render the result
as though it were the live scope. Callers route on this before they query.
*/
export function isHistoricalUsageSelection(
    selection: Pick<UsageFilterSelection, "range">
): selection is Extract<UsageFilterSelection, { readonly range: UsageHistoricalTimeRange }> {
    return selection.range !== "ACTIVE_SESSIONS";
}

/**
One observation signal the Runtime does not publish, and why.

The reason is part of the evidence: "not observed" alone does not say
whether the signal is unsupported in this architecture, absent from the
window, or failed to be collected.
*/
export interface UsageUnobservedSignal {
    readonly signal: ObservationSignalId;
    readonly reason: string;
}

/**
Historical request, pricing, reliability, skill, and MCP Usage evidence.
*/
export interface UsageProviderHopMetrics {
    /**
  Provider hops: changes of the provider serving an agent/role.
  
  A hop is counted once per change and carries both providers and the reason
  for the change, so the count answers "how often" and the breakdowns answer
  "which way" and "why". Every value is null when the source did not observe
  it: an empty aggregate is not a measured zero.
  */
    readonly providerHops: number | null;
    /**
  Source-confirmed provider hops per logical routed request, as a percent.
  */
    readonly providerHopRatePercent: number | null;
    /**
  Provider hops per time bucket.
  */
    readonly providerHopsOverTime: readonly UsageTimeBucketCount[] | null;
    /**
  Provider hops grouped by the provider pair the agent moved between.
  */
    readonly providerHopsByRoute: readonly UsageBreakdownCount[] | null;
    /**
  Provider hops grouped by the provider that now serves the agent.
  */
    readonly providerHopsByProvider: readonly UsageBreakdownCount[] | null;
    /**
  Provider hops grouped by the agent role that changed provider.
  */
    readonly providerHopsByRole: readonly UsageBreakdownCount[] | null;
    /**
  Provider hops grouped by workspace.
  */
    readonly providerHopsByWorkspace: readonly UsageBreakdownCount[] | null;
    /**
  Provider hops grouped by why the provider changed.
  */
    readonly providerHopsByReason: readonly UsageBreakdownCount[] | null;
    /**
  Filters the source does not record on a provider hop.
  */
    readonly providerHopsUnsupportedFilters: readonly UsageProviderHopUnsupportedFilter[];
    /**
  True when one or more bounded provider-hop breakdowns may be truncated.
  */
    readonly providerHopsBreakdownsPartial: boolean;
}

export interface UsageMetricsData extends UsageProviderHopMetrics {
    readonly logicalRequests: number | null;
    /**
  The observation signals the Runtime declares as unpublished, with the
  reason each one is unobservable.

  A panel that counts one of these signals reports it as not observed. The
  zero an empty aggregate would carry is not a measurement: it says "none
  happened" where the truth is "nobody looked", and the reason is what tells
  the operator which of the two it is.
  */
    readonly unobservedSignals: readonly UsageUnobservedSignal[];
    readonly totalInputTokens: number | null;
    readonly totalOutputTokens: number | null;
    readonly cacheReadRate: number | null;
    readonly p95LatencyMs: number | null;
    /**
  P95 time an attempt waited for its provider to take it (a web-chat
  bridge's wait for a free tab), over the attempts that report it.
  */
    readonly p95ProviderQueueMs: number | null;
    /**
  P95 time the provider spent on an attempt once it had it.
  */
    readonly p95ProviderSiteMs: number | null;
    /**
  OpenLIT's pricing-catalog estimate; not a provider billing statement.
  */
    readonly estimatedCostUsd: number | null;
    readonly physicalAttempts: number | null;
    readonly mcpCalls: number | null;
    readonly p95McpDurationMs: number | null;
    readonly mcpErrors: number | null;
    /**
    MCP tool calls grouped by the server that served them and the role
    that called them, over the selected range.

    This is the durable per-server evidence: it survives the restart of
    the gateway process whose live ledger the Runtime publishes, so a
    server that was used before that restart is still reported as used.

    It is null when the source did not answer with the breakdown. That is
    not the same as an empty list: an empty list is a measured zero and a
    null is an absence of evidence.
    */
    readonly mcpCallsByServer: readonly UsageMcpServerCallCount[] | null;
    /**
    True when the grouped breakdown is truncated, has malformed or missing
    server/role identity, or does not reconcile with the global MCP call total.

    It decides what an *absent* server means and whether shown values are
    lower bounds: a server missing from a complete breakdown made no calls,
    while a server missing from an incomplete one is simply not reported.
    */
    readonly mcpCallsByServerPartial: boolean;
    /**
    MCP calls grouped by the gateway-verified server and backend tool.
    */
    readonly mcpToolCallsByServerAndTool: readonly UsageMcpToolCallCount[] | null;
    /**
    True when canonical tool identity is missing or the grouped result truncates.
    */
    readonly mcpToolCallsByServerAndToolPartial: boolean;
    /**
    MCP call failures grouped by the gateway-verified server and backend tool.
    */
    readonly mcpToolErrorsByServerAndTool: readonly UsageMcpToolErrorCount[] | null;
    /**
    True when error identity is missing or the grouped result truncates.
    */
    readonly mcpToolErrorsByServerAndToolPartial: boolean;
    readonly failedAttempts: number | null;
    readonly attemptErrorsByProvider: readonly { readonly provider: string; readonly count: number }[] | null;
    readonly contextCompactions: number | null;
    /**
  Source-confirmed compactions per logical routed request, as a percent.
  */
    readonly contextCompactionRatePercent: number | null;
    readonly contextCompactionsOverTime: readonly UsageTimeBucketCount[] | null;
    readonly contextCompactionsByWorkspace: readonly UsageBreakdownCount[] | null;
    readonly contextCompactionsByModel: readonly UsageBreakdownCount[] | null;
    readonly contextCompactionsByAgent: readonly UsageBreakdownCount[] | null;
    /**
  Compactions grouped by the provider that served them.
  
  A compaction is served by exactly one provider, and the router publishes
  that provider on the compaction's own span. A compaction served before
  that provider was published is grouped under an empty name, which means
  "not observed" rather than "no provider served it".
  */
    readonly contextCompactionsByProvider: readonly UsageBreakdownCount[] | null;
    /**
  Provider/skill scopes are unsupported for this logical-request signal.
  */
    readonly contextCompactionsUnsupportedFilters: readonly UsageCompactionUnsupportedFilter[];
    /**
  True when one or more bounded compaction breakdowns may be truncated.
  */
    readonly contextCompactionsBreakdownsPartial: boolean;
    readonly gitChanges: UsageGitChangeMetrics;

    readonly skillEventsByEvent: readonly { readonly event: string; readonly count: number }[] | null;
    readonly requestsByRole: readonly { readonly role: string; readonly count: number }[] | null;
    /**
  Logical routed requests grouped by requested model (`autodev.requested_model`).
  */
    readonly requestsByModel: readonly { readonly model: string; readonly count: number }[] | null;
    /**
  Logical routed requests grouped by workspace; null when not observed.
  */
    readonly requestsByWorkspace: UsageWorkspaceRequestBreakdown | null;
    readonly agentLaunches: UsageAgentLaunchMetrics;
    readonly attemptsByProvider: readonly { readonly provider: string; readonly count: number }[] | null;
    /**
  Physical provider attempts grouped by served model (`gen_ai.response.model`).
  
  Only attempts whose provider reported a served model are counted; absent
  `gen_ai.response.model` never falls back to `gen_ai.request.model`.
  */
    readonly attemptsByModel: readonly { readonly model: string; readonly count: number }[] | null;
}

export interface UsageSnapshot {
    readonly metrics: UsageMetricsData;
    readonly filterOptions: UsageFilterOptions;
    readonly traceList: UsageTraceList;
}
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/iu;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/iu;
const ZERO_ID_PATTERN = /^0+$/u;

/**
Validate a W3C/OpenTelemetry trace id before it becomes a trace lookup.
*/
export function isOpenTelemetryTraceId(value: unknown): value is string {
    return typeof value === "string" && TRACE_ID_PATTERN.test(value) && !ZERO_ID_PATTERN.test(value);
}

/**
Validate a W3C/OpenTelemetry span id before it becomes a trace lookup.
*/
export function isOpenTelemetrySpanId(value: unknown): value is string {
    return typeof value === "string" && SPAN_ID_PATTERN.test(value) && !ZERO_ID_PATTERN.test(value);
}

export type UsageTraceStatus = "OK" | "ERROR" | "UNSET" | "UNKNOWN";

/**
Whitelisted event-level facts for one exact, explicitly selected session.
*/
export interface UsageSessionSpanSummary {
    readonly spanId: string;
    readonly traceId: string;
    readonly parentSpanId: string | null;
    readonly operationName: string;
    /**
    Optional, source-observed MCP tool identity; older producers omit it.
    */
    readonly toolName?: string;
    /**
    Trace-only identity of the authenticated goal incarnation.
    */
    readonly goalId?: string;
    readonly timestamp: string;
    readonly durationNs: number;
    readonly statusCode: UsageTraceStatus;
    readonly provider: string | null;
    /**
  Source-confirmed GenAI conversation/thread identity; absent evidence is null.
  */
    readonly conversationId: string | null;
    readonly requestedModel: string | null;
    readonly role: string | null;
    readonly workspace: string | null;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly cacheReadInputTokens: number | null;
    readonly costUsd: number | null;
    readonly compactionProvider: string | null;
    readonly hopRoute: string | null;
    readonly hopFrom: string | null;
    readonly hopTo: string | null;
    readonly hopReason: string | null;
}

/**
The order a session's spans are returned in.
*/
export type UsageSessionSpanSortDirection = "desc" | "asc";

/**
Which page of one session's spans to read.

The page is a window onto the session's full span list, not the list
itself: `total` is the exact number of spans the session has, and `hasMore`
says whether anything follows this page.
*/
export interface UsageSessionSpanPagination {
    readonly limit: number;
    readonly offset: number;
    readonly sortDirection?: UsageSessionSpanSortDirection;
}

/**
A bounded, privacy-filtered trace view for one exact session, not a metric series.
*/
/**
One MCP tool's calls in a session, as the shared gateway served them.
*/
export interface UsageSessionToolCallRow {
    /**
    The MCP server that served the calls, or null when the call carried no
    server attribution.
    */
    readonly server: string | null;
    /**
    The tool's own name, without the gateway's scope prefix.
    */
    readonly tool: string;
    readonly calls: number;
    readonly errors: number;
}

/**
One skill's observed `SKILL.md` reads in a session: delivered, and failed.
*/
export interface UsageSessionSkillReadRow {
    readonly skill: string;
    readonly reads: number;
    readonly errors: number;
}

/**
A session-wide breakdown, read over every matching span rather than one page.

`unavailable` is a breakdown the source did not answer; an observed breakdown
with `partial` set carries lower bounds.
*/
export type UsageSessionBreakdown<Row> =
    { readonly status: "unavailable" } | { readonly status: "observed"; readonly partial: boolean; readonly rows: readonly Row[] };

export interface UsageSessionEvidence {
    /**
  The exact number of spans the session has, or null when the source did not report one.
  */
    readonly total: number | null;
    readonly limit: number;
    readonly offset: number;
    readonly hasMore: boolean;
    readonly partial: boolean;
    /**
  The full-session cost estimate, over every span rather than this page.
  */
    readonly estimatedCostUsd: number | null;
    readonly spans: readonly UsageSessionSpanSummary[];
    /**
    Every MCP tool call the shared gateway served for the session, by server
    and tool, whichever producer the span page reads.
    */
    readonly toolCalls: UsageSessionBreakdown<UsageSessionToolCallRow>;
    /**
    Every skill read the Runtime recorded for the session.
    */
    readonly skillReads: UsageSessionBreakdown<UsageSessionSkillReadRow>;
}

/**
A fixed summary of MCP calls the gateway correlated with one goal incarnation, optionally narrowed to one session.

These are tool invocations, not proof of committed goal transitions or native
message delivery. Unclassified calls retain older spans that had a goal ID
but predate diagnostic/operation classification.
*/
export type UsageGoalMcpCallEvidence =
    | { readonly status: "unavailable" }
    | {
          readonly status: "observed";
          readonly partial: boolean;
          readonly calls: number;
          readonly diagnosticCalls: number;
          readonly operationCalls: number;
          readonly unclassifiedCalls: number;
          readonly errors: number;
      };

/**
Safe, bounded trace activity for the Usage history table.
*/
export interface UsageTraceAttempt {
    readonly spanId: string;
    readonly timestamp: string;
    readonly durationNs: number;
    readonly statusCode: UsageTraceStatus;
    readonly provider: string | null;
    readonly model: string | null;
    readonly role: string | null;
}

export type UsageTraceList =
    | { readonly kind: "unavailable" }
    | {
          readonly kind: "not-applicable";
          readonly reason: "skill-filter" | "unsupported-filter";
      }
    | {
          readonly kind: "observed";
          readonly attempts: readonly UsageTraceAttempt[];
          readonly partial: boolean;
      };

/**
Privacy-filtered span metadata returned by the fixed Usage trace reader.
*/
export interface UsageTraceSpan {
    readonly spanId: string;
    readonly parentSpanId: string | null;
    readonly spanName: string;
    readonly serviceName: string;
    readonly timestamp: string;
    readonly durationNs: number;
    readonly statusCode: UsageTraceStatus;
}

/**
Bounded in-Console trace context for one explicitly selected span.
*/
export interface UsageTraceDetail {
    readonly schema: "autodev-openlit-trace-detail-v1";
    readonly traceId: string;
    readonly selectedSpanId: string;
    readonly spans: readonly UsageTraceSpan[];
    readonly partial: boolean;
}
