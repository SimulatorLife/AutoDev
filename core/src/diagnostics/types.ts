/**
The unified session diagnostics contract.

One session's evidence is read from several authoritative places: the
Codex rollouts, the router's rotated logs, the hook log, and (inside the
running Runtime) the live router. The Console's `/usage` page, the Runtime
CLI, and the repository-only AutoDev MCP expose that evidence through this
shared contract; the `autodev-session-diagnostics` skill uses the MCP surface.
These consumers used to have different shapes, so a fact could be true in one
surface and missing from another.

This module is the single shape they all speak. It is pure: no filesystem,
no network, no clock. The engine that fills it lives in
`@simulatorlife/autodev-data/diagnostics`, and the text rendering lives
beside these types so a CLI and an HTTP response cannot drift apart.
*/

import { z } from "zod";

import type { AllocationCandidateVerdict } from "../routing/types.ts";
import { type AcpPinRecord, acpPinRecordSchema } from "./acp-pins.ts";
import { type SessionChangeAttributionReport, sessionChangeAttributionReportSchema } from "./change-attribution.ts";
import { CLIENT_SURFACES, CLIENT_VERSION_SOURCES, type ClientSurface, isClientVersion, type ObservedClientVersion } from "./client-surface.ts";
import {
    type FleetNativeUsageTotals,
    fleetNativeUsageTotalsSchema,
    type NativeInvocationEvidence,
    nativeInvocationEvidenceSchema,
    type NativeTranscriptEvidence,
    nativeTranscriptEvidenceSchema,
    type NativeTranscriptTurnsEvidence,
    type SessionNativeUsageAggregate,
    sessionNativeUsageAggregateSchema,
    standaloneNativeTranscriptTurnsEvidenceSchema
} from "./native-transcript.ts";
import { TASK_FAILURE_KINDS, type TaskFailureKind } from "./task-diagnostics.ts";

/**
The Codex `model_provider` id of AutoDev's router. A Codex root no longer
routes through it, but older rollouts name it: a thread with this provider
was routed, so missing router events for it are a gap, not a direct call.
*/
export const CODEX_ROUTER_MODEL_PROVIDER = "local_model_router";

/**
The schema of one session's full diagnostics report.

Version 2 dropped the `bridgeAlerts` field. The field counted the problems
in the tail of every bridge log on the machine, so every session's report
carried the machine's bridge failures as if they were the session's own. The
router's event log already records a session's provider failures against that
session, so the report's failure evidence is `router`; the bridge log tails
are gone with the field.

Version 3 dropped the `matchedByThreadId` field. The field reported how the
requested id had been resolved, which is a receipt of the lookup rather than
evidence about the session: a report names the session it is about, and the
resolution that reached it is the reader's own business. The report still
carries `requestedId` (the id the read was asked for) and `rootSessionId`
(the session the report is about); what the id matched is left to the
consumer that asked.
*/
export const SESSION_DIAGNOSTICS_SCHEMA = "autodev-session-diagnostics-v3";

/**
The schema of the recent-sessions listing.
*/
export const SESSION_RECENT_LIST_SCHEMA = "autodev-session-recent-v1";

/**
The schema of the cross-session fleet scan.
*/
export const SESSION_FLEET_SCAN_SCHEMA = "autodev-session-fleet-scan-v2";

/**
The schema of the hook-denial summary.
*/
export const SESSION_HOOK_DENIALS_SCHEMA = "autodev-session-hook-denials-v2";

/**
Reasons a hook-denial summary could not observe the full log.
*/
export const HOOK_DENIAL_PARTIAL_REASONS = [
    "byte_budget",
    "line_budget",
    "oversized_line",
    "aggregate_cardinality_budget",
    "file_changed_during_read",
    "unreadable"
] as const;

export type HookDenialPartialReason = (typeof HOOK_DENIAL_PARTIAL_REASONS)[number];

/**
The categories a tool failure can fall into.
*/
export const TOOL_FAILURE_CATEGORIES = [
    "pretooluse-hook",
    "json-wrap-syntax",
    "syntax-error",
    "apply-patch",
    "spawn-limit",
    "delegation-unavailable",
    "missing-tool",
    "transport-closed",
    "aborted",
    "other"
] as const;

export type ToolFailureCategory = (typeof TOOL_FAILURE_CATEGORIES)[number];

/**
The closed set of categories, for allowlisting a filter value.
*/
export function isToolFailureCategory(value: unknown): value is ToolFailureCategory {
    return typeof value === "string" && (TOOL_FAILURE_CATEGORIES as readonly string[]).includes(value);
}

/**
The bounded page sizes the diagnostics API accepts.
*/
export const SESSION_EVENTS_PAGE_LIMIT = 200;
export const SESSION_EVENTS_PAGE_DEFAULT = 50;
export const SESSION_ITEMS_PAGE_LIMIT = 200;
export const SESSION_ITEMS_PAGE_DEFAULT = 50;
export const SESSION_FLEET_SCAN_LIMIT = 50;
export const SESSION_RECENT_LIMIT = 50;
export const SESSION_HOOK_DENIAL_WINDOW_DAYS = 30;

/**
One tool call that did not do its job.
*/
export interface SessionToolFailure {
    readonly at: string;
    readonly tool: string;
    readonly callId: string;
    readonly detail: string;
    readonly category?: ToolFailureCategory;
    readonly input?: string;
}

/**
Assistant messages that carried only a tag pair and no content.
*/
export interface SessionThreadAnomalies {
    readonly tagOnlyMessages: number;
    readonly samples: readonly string[];
}

/**
One thread's token usage, accumulated across compaction resets.
*/
export interface SessionThreadTokenUsage {
    readonly observed: boolean;
    readonly samples: number;
    readonly inputTokens: number;
    readonly cachedInputTokens: number;
    readonly outputTokens: number;
    readonly reasoningOutputTokens: number;
    readonly totalTokens: number;
    readonly cacheHitPct: number | null;
    readonly reasoningPct: number | null;
    readonly peakInputTokens: number;
    readonly cacheDrops: number;
}

/**
One thread's context compaction evidence.
*/
export interface SessionThreadCompactionSummary {
    readonly count: number;
    readonly contextCompactedEvents: number;
    readonly maxReplacementItems: number;
    readonly maxReplacementBytes: number;
    readonly maxReplacementImages: number;
    readonly responseImageItems: number;
}

/**
One thread's prompt and skill-catalog overhead.
*/
export interface SessionThreadPromptOverhead {
    /**
  The initial developer prompt's size in UTF-8 bytes. The initial developer
  prompt is the text of every developer message the thread received before
  its first agent output, each message's text parts joined with a newline.
  */
    readonly initialDeveloperBytes: number;
    /**
  The same text's length in Unicode code points: a character outside the
  Basic Multilingual Plane (a surrogate pair) counts once, an unpaired
  surrogate counts once, and combining marks count separately (this is not a
  grapheme count).
  */
    readonly initialDeveloperChars: number;
    /**
  The same text's length in tokens, or null when no tokenizer for the
  thread's provider model is available to count it. A rollout records token
  usage only per request, never per message, so the engine reports null
  rather than an estimate.
  */
    readonly initialDeveloperTokens: number | null;
    readonly skillsCatalogBytes: number;
    readonly skillsLoaded: number;
    readonly skillsByRoot: Readonly<Record<string, number>>;
    /**
  The distinct skills whose SKILL.md this thread read, sorted by name.
  */
    readonly skillsRead: readonly string[];
    /**
  How many tool calls of this thread read each skill's SKILL.md, keyed by
  exactly the names in skillsRead. A call that names the same SKILL.md more
  than once is one read; each further call is another.
  */
    readonly skillReadCounts: Readonly<Record<string, number>>;
}

/**
One thread's efficiency evidence.
*/
export interface SessionThreadEfficiency {
    readonly tokens: SessionThreadTokenUsage;
    readonly compaction: SessionThreadCompactionSummary;
    readonly prompt: SessionThreadPromptOverhead;
}

/**
One turn of one thread.
*/
export interface SessionThreadTurn {
    readonly turnId: string;
    readonly started: string | null;
    readonly ended: string | null;
    readonly outcome: string;
    readonly detail: string | null;
}

/**
A silence of a minute or more inside one thread.
*/
export interface SessionThreadGap {
    readonly seconds: number;
    readonly after: string;
    readonly before: string;
    readonly at: string;
}

/**
One truncated rollout item, with the thread it came from.
*/
export interface SessionThreadItem {
    readonly at: string;
    readonly kind: string;
    readonly detail: string;
    readonly threadId: string;
}

/**
How much a thread investigated before it first changed a file.

`observed` is false when the rollout carries no `item_completed` records: the
counts are then unknown, not zero.
*/
export interface SessionInvestigation {
    readonly observed: boolean;
    readonly firstEditAt: string | null;
    readonly toolCalls: number;
    readonly tokens: number | null;
    readonly filesRead: number;
    readonly repeatedReads: number;
    readonly searches: number;
    readonly repeatedSearches: number;
    readonly context: {
        readonly ccc: number;
        readonly graph: number;
        readonly lsp: number;
    };
}

/**
One thread of a session: the root turn and every subagent under it.
*/
/**
The XACPX delegation tools that hand work to another agent.
*/
export const XACPX_DELEGATION_TOOLS = ["delegate_request", "delegate_batch", "peer_delegate"] as const;

export type XacpxDelegationTool = (typeof XACPX_DELEGATION_TOOLS)[number];

/**
What a delegated unit of work is: a coordinator task or a peer request.
*/
export type SessionDelegationKind = "task" | "peer";

/**
One XACPX task or peer request a thread's MCP calls named, as the calls'
own results recorded it. `status` is the last state a result reported.
*/
export interface SessionObservedDelegation {
    readonly id: string;
    readonly kind: SessionDelegationKind;
    readonly role: string | null;
    readonly status: string | null;
}

export interface SessionThreadTrace {
    readonly id: string;
    readonly sessionId: string | null;
    readonly parentId: string | null;
    readonly nickname: string | null;
    readonly role: string | null;
    readonly model: string | null;
    /**
    The Codex `model_provider`; `CODEX_ROUTER_MODEL_PROVIDER` means the router served it.
    */
    readonly modelProvider: string | null;
    readonly cliVersion: string | null;
    readonly clientSurface: ClientSurface | null;
    readonly cwd: string | null;
    readonly file: string;
    readonly start: string | null;
    readonly end: string | null;
    readonly counts: Readonly<Record<string, number>>;
    readonly turns: readonly SessionThreadTurn[];
    readonly gaps: readonly SessionThreadGap[];
    /**
  Calls by tool; MCP tools are keyed `mcp__<server>__<tool>`.
  */
    readonly tools: Readonly<Record<string, number>>;
    /**
  The XACPX tasks and peer requests the thread's own MCP calls created or
  watched, as their results recorded them. Absent when it observed none.
  */
    readonly observedDelegations?: readonly SessionObservedDelegation[];
    readonly toolFailures: readonly SessionToolFailure[];
    readonly anomalies?: SessionThreadAnomalies;
    readonly efficiency?: SessionThreadEfficiency;
    readonly investigation: SessionInvestigation;
    readonly turnEvidence?: NativeTranscriptTurnsEvidence;
    readonly items?: readonly SessionThreadItem[];
}

/**
One router event row, as the router recorded it.
*/
export interface SessionRouterEventRow {
    readonly at: string;
    readonly requestId: string;
    readonly thread: string | null;
    readonly phase: string;
    readonly role: string | null;
    readonly requestedModel: string | null;
    readonly provider: string | null;
    readonly model: string | null;
    readonly outcome: string | null;
    readonly status: number | null;
    readonly failureClass: string | null;
    readonly reason?: string | null;
    readonly spawnFailureReason: string | null;
    readonly denialReason: string | null;
    readonly elapsedMs: number | null;
    readonly toolCalls: number | null;
    readonly selection: string | null;
    readonly errorName?: string | null;
    readonly errorCode?: string | null;
    /**
  The client surface the router observed on the request, when it did.
  */
    readonly clientSurface?: ClientSurface;
    /**
  The exact client product version the request's `User-Agent` reported for
  the observed client surface, when it named one.
  */
    readonly clientVersion?: string;
    /**
  The candidates the routing policy walked for this request: every provider
  it refused before the one it chose, each with the reason it was refused.

  The row is the request's own record, so it carries the decision that
  produced it. A reader who sees which provider served the request can also
  see which providers were refused and why.
  */
    readonly allocation?: readonly AllocationCandidateVerdict[];
}

/**
One request the router skipped, with the reason it gave.
*/
export interface SessionRouterSkippedEvent {
    readonly at: string;
    readonly requestId: string;
    readonly provider: string | null;
    readonly reason: string;
    readonly elapsedMs: number | null;
}

/**
One router request that failed.
*/
export interface SessionRouterFailure {
    readonly at: string;
    readonly requestId: string;
    readonly provider: string | null;
    readonly status: number | null;
    readonly failureClass: string | null;
    readonly spawnFailureReason?: string | null;
    readonly elapsedMs: number | null;
}

/**
One provider's share of a thread's requests.
*/
export interface SessionRouterProviderStats {
    readonly requests: number;
    readonly failures: number;
    readonly elapsedMs: number;
    readonly toolCalls: number;
}

/**
One thread's router requests, summarised.
*/
export interface SessionRouterSummary {
    readonly thread: string;
    readonly model: string | null;
    /**
  `acp-pin`: attributed by an authoritative Runtime/ACP session pin.
  `thread`: every matched router event names the thread. `model-window`: some are
  older events matched by model and time, so same-model threads interleave.
  */
    readonly matchedBy: "acp-pin" | "thread" | "model-window";
    readonly pinSessionId?: string;
    readonly pinRole?: string;
    readonly pinTransport?: "acp" | "opencli";
    readonly requests: number;
    readonly byProvider: Readonly<Record<string, SessionRouterProviderStats>>;
    readonly failures: readonly SessionRouterFailure[];
    /**
  Providers in request order, collapsed: a turn that hops shows more.
  */
    readonly providerSequence: readonly string[];
    /**
  Upstream models the router sent the thread's requests to, in request
  order and collapsed. These are provider model ids (`claude-opus-5-5`),
  not the AutoDev role alias Codex asked for (`autodev/orchestrator`).
  */
    readonly modelSequence: readonly string[];
    readonly skipped?: readonly SessionRouterSkippedEvent[];
    readonly retries?: number;
    readonly exhaustionWaits?: {
        readonly count: number;
        readonly totalMs: number;
    };
    readonly transportErrors?: number;
    readonly events?: readonly SessionRouterEventRow[];
}

/**
One log file the diagnostics read, with how fresh it is.
*/
export interface SessionLogFileSummary {
    readonly file: string;
    readonly modified: string;
    readonly bytes: number;
}

/**
What the live runtime looked like while the session ran.
*/
export interface SessionLiveReport {
    readonly router: {
        readonly reachable: boolean;
        readonly canonicalLiveCount: number | null;
        readonly byState: Readonly<Record<string, number>> | null;
        readonly liveByRole: Readonly<Record<string, number>> | null;
        readonly startedAt: string | null;
    };
    /**
  Recently written threads whose latest turn has not ended.
  */
    readonly openThreads: readonly {
        readonly id: string;
        readonly modified: string;
    }[];
    readonly processes: readonly string[];
    readonly services: readonly {
        readonly pid: string;
        readonly started: string;
        readonly script: string;
    }[];
    readonly drift: {
        readonly checked: number;
        readonly differing: readonly string[];
        readonly missing: readonly string[];
    } | null;
}

/**
The persisted router state, read beside the live one.
*/
export interface SessionEfficiencySummary {
    readonly disabledProviders: readonly string[];
    readonly nullRoleModels: readonly string[];
    readonly providerLastFailures?: readonly {
        readonly provider: string;
        readonly status: string | null;
        readonly cooldownKind: string | null;
        readonly lastFailureClass: string | null;
        readonly lastFailureStatus: number | null;
    }[];
}

/**
One bounded page of a longer list.
*/
export interface SessionPagedSlice<T> {
    readonly items: readonly T[];
    readonly total: number;
    readonly limit: number;
    readonly offset: number;
    readonly hasMore: boolean;
}

/**
Whether an evidence source covers a measurement. `not_covered` means no
source recorded it, which is not the same as recording zero.
*/
export type SessionEvidenceCoverage = "observed" | "not_covered";

/**
One task or peer request the orchestrator delegated, with where its state
came from: the coordinator's own record when it is reachable, otherwise the
last state the orchestrator's MCP call results reported.
*/
export interface SessionDelegationTask {
    readonly id: string;
    readonly kind: SessionDelegationKind;
    readonly role: string | null;
    readonly status: string | null;
    /**
  Whether `status` is a state the task cannot leave.
  */
    readonly terminal: boolean;
    readonly statusSource: "coordinator" | "rollout";
    /**
  Why a failed task failed, from its coordinator record; `null` otherwise.
  */
    readonly failureKind: TaskFailureKind | null;
}

/**
Whether an orchestrator delegated, and how much of its work it did inline.

The counts are read from the orchestrator's root threads only: a subagent's
own MCP calls are not the orchestrator's. They are null when no rollout
covers the session.
*/
export interface SessionDelegationSummary {
    readonly coverage: SessionEvidenceCoverage;
    /**
  Calls of `delegate_request`, `delegate_batch` and `peer_delegate`.
  */
    readonly delegationCalls: number | null;
    readonly delegationCallsByTool: Readonly<Record<string, number>>;
    readonly taskWatchCalls: number | null;
    /**
  Every MCP call the orchestrator made, delegation included.
  */
    readonly orchestratorMcpCalls: number | null;
    /**
  The orchestrator's MCP calls outside the `xacpx` server: work it did itself.
  */
    readonly inlineMcpCalls: number | null;
    readonly tasks: readonly SessionDelegationTask[];
}

/**
The session-wide rollups every surface shows first.
*/
export interface SessionDiagnosticsAggregates {
    readonly threadCount: number;
    readonly totalTokens: number;
    readonly inputTokens: number;
    readonly cachedInputTokens: number;
    readonly outputTokens: number;
    readonly reasoningOutputTokens: number;
    readonly cacheHitPct: number | null;
    readonly reasoningPct: number | null;
    readonly peakInputTokens: number;
    readonly cacheDrops: number;
    readonly compactions: number;
    readonly contextCompactedEvents: number;
    readonly maxReplacementItems: number;
    readonly maxReplacementBytes: number;
    readonly maxReplacementImages: number;
    readonly responseImageItems: number;
    readonly maxInitialDeveloperBytes: number;
    /**
  The largest thread initial developer prompt, in code points.
  */
    readonly maxInitialDeveloperChars: number;
    /**
  The largest counted thread prompt in tokens; null when none was counted.
  */
    readonly maxInitialDeveloperTokens: number | null;
    readonly maxSkillsCatalogBytes: number;
    readonly maxSkillsLoaded: number;
    readonly skillsByRoot: Readonly<Record<string, number>>;
    /**
  The number of keys of skillReadCounts.
  */
    readonly uniqueSkillsRead: number;
    /**
  SKILL.md reads per skill, summed over every thread of the session.
  */
    readonly skillReadCounts: Readonly<Record<string, number>>;
    readonly turnsTotal: number;
    readonly turnsByOutcome: Readonly<Record<string, number>>;
    readonly gapsCount: number;
    /**
  Whether a rollout covers the session's tool calls. A session observed only
  through native lifecycle evidence (ChatGPT, MiniMax Code) has no per-call
  record, so its tool calls are not covered rather than zero.
  */
    readonly toolCallsCoverage: SessionEvidenceCoverage;
    /**
  Null when `toolCallsCoverage` is `not_covered`.
  */
    readonly toolCallsTotal: number | null;
    readonly toolCallsByName: Readonly<Record<string, number>>;
    readonly toolFailuresTotal: number;
    readonly toolFailuresByCategory: Readonly<Record<string, number>>;
    readonly preToolUseBlocks: number;
    readonly routerRequests: number;
    readonly routerFailures: number;
    readonly routerSkippedTotal: number;
    readonly routerSkippedByReason: Readonly<Record<string, number>>;
    readonly routerRetries: number;
    readonly exhaustionWaits: number;
    readonly transportErrors: number;
    readonly providerHops: number;
    readonly byProvider: Readonly<Record<string, SessionRouterProviderStats>>;
    /**
    Coverage-aware observed native token usage (e.g. Claude Desktop project transcript),
    kept separate from Codex rollout thread totals and managed Router accounting.
    */
    readonly nativeUsage?: SessionNativeUsageAggregate;
}

/**
Content-free native ChatGPT turn observed through an explicitly enrolled browser
tab's OpenCLI turn journal. Never fabricated from MCP tool calls or idle gaps.
*/
export interface NativeObservedTurn {
    readonly turnKey: string;
    readonly startedAt: string;
    readonly endedAt: string;
    readonly durationMs: number | null;
    readonly interTurnMs: number | null;
    readonly outcome: "completed" | "cancelled";
    readonly goalId: string | null;
    readonly continuationDispatchId: string | null;
    readonly observedAt: string;
}

export type NativeObservedTurnsStatus = "observed" | "partial" | "unavailable";

/**
Bounded lifecycle evidence and separately qualified native observation sources.
*/
export interface NativeSessionEvidence {
    readonly firstObservedAt?: string | null;
    readonly startedAt: string | null;
    readonly lastObservedAt: string;
    readonly endedAt: string | null;
    readonly lastEvent?: string | null;
    /**
    Provider last reported by the native host, never inferred from its model or client.
    */
    readonly provider?: string | null;
    readonly model: string | null;
    /**
    The role recorded when the session was observed; absent when none was.
    */
    readonly role?: string;
    readonly workspace: string | null;
    /**
    A current verified hosted binding was observed, including a null project identity.
    */
    readonly workspaceBindingObserved?: true;
    readonly workspaceHistory?: readonly string[];
    readonly observedTurnsStatus?: NativeObservedTurnsStatus;
    readonly observedTurns?: readonly NativeObservedTurn[];
    readonly transcript?: NativeTranscriptEvidence;
    /**
    Host model invocations and session-level operation categories when the
    native hook contract cannot safely join operations to invocations.
    */
    readonly invocationEvidence?: NativeInvocationEvidence;
}

/**
Redacted XACPX delegated task metadata joined via authoritative coordinator
handle or immutable admission provenance. Never carries prompts or output.
*/
export interface SessionDelegatedTaskEvidence {
    readonly taskId: string;
    readonly coordinatorSession: string;
    readonly groupId: string | null;
    readonly role: string;
    readonly agent: string | null;
    readonly status: string;
    readonly workspace: string | null;
    readonly workerSession: string | null;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly goalId: string | null;
    /**
    The task recorded its provenance, so a null `goalId` means it ran under no goal.
    */
    readonly provenanceRecorded?: boolean;
    readonly allocationUnavailable?: boolean;
    readonly allocationLimited?: boolean;
    readonly failureKind?: TaskFailureKind;
}

/**
Redacted XACPX peer request metadata joined via authoritative coordinator
handle or immutable admission provenance. Never carries prompts or output.
*/
export interface SessionPeerRequestEvidence {
    readonly requestId: string;
    readonly coordinatorSession: string;
    readonly originatorAlias: string;
    readonly targetAlias: string;
    readonly status: string;
    readonly targetTransportSession: string | null;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly goalId: string | null;
}

/**
Read-only summary of a ChatGPT goal linked to this conversation via its
authoritative conversation digest. Never carries tokens or private receipts.
*/
export type SessionLinkedGoalsStatus = "observed" | "partial" | "unavailable";

export interface SessionLinkedGoalBudgetEvidence {
    readonly continuationsDispatched: number | null;
    readonly maxContinuations: number | null;
    readonly activeElapsedMs: number | null;
    readonly maxWallTimeMinutes: number | null;
    readonly consecutiveNoProgress: number | null;
    readonly maxNoProgressContinuations: number | null;
}

export interface SessionLinkedGoalAttemptEvidence {
    readonly status: string | null;
    readonly mode: string | null;
    readonly requestedAt: string | null;
    readonly claimedAt: string | null;
    readonly settledAt: string | null;
    readonly deliveryEvidence: string | null;
}

export interface SessionLinkedGoalVerificationChecks {
    readonly total: number | null;
    readonly passed: number | null;
    readonly failed: number | null;
    readonly pending: number | null;
    readonly interrupted: number | null;
    readonly unavailable: number | null;
    readonly unknown: number | null;
    readonly blocked: number | null;
    readonly stale: number | null;
}

/**
Redacted continuation liveness retained on this goal incarnation. No request,
turn, enrollment or private human-readable wait details are included.
*/
export const sessionLinkedGoalLivenessSchema = z.strictObject({
    waitReason: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,79}$/u)
        .nullable(),
    nextRecoveryAction: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,79}$/u)
        .nullable(),
    pendingSince: z.iso.datetime().nullable(),
    lastObservedAt: z.iso.datetime().nullable(),
    lastSettlementAt: z.iso.datetime().nullable(),
    overdue: z.boolean()
});
export type SessionLinkedGoalLiveness = z.infer<typeof sessionLinkedGoalLivenessSchema>;

export interface SessionLinkedGoalEvidence {
    readonly goalId: string;
    readonly status: string | null;
    readonly workspace: string | null;
    readonly progressPercent: number | null;
    readonly stopCode: string | null;
    readonly createdAt: string | null;
    readonly updatedAt: string | null;
    readonly budget: SessionLinkedGoalBudgetEvidence;
    readonly latestAttemptObserved: boolean | null;
    readonly latestAttempt: SessionLinkedGoalAttemptEvidence | null;
    readonly liveness?: SessionLinkedGoalLiveness | null;
    readonly verificationChecks: SessionLinkedGoalVerificationChecks | null;
}

/**
What a diagnostics report is scoped to.

A report read for a session answers for that session. A report read for a
delegated task answers for the task and the work attributable to it, and it
carries the task's own window so that a reused worker session's earlier work
is not reported as the task's.
*/
export type SessionDiagnosticsScope =
    | {
          readonly kind: "session";
          readonly id: string;
      }
    | {
          readonly kind: "task";
          readonly id: string;
          /**
    The session that delegated the task.
    */
          readonly parentSessionId: string;
          /**
    The session the task ran in.
    */
          readonly workerSession: string;
          /**
    When the task started, as the coordinator recorded it.
    */
          readonly startedAt: string | null;
          /**
    When the task reached a terminal state, when it has.
    */
          readonly endedAt: string | null;
          /**
    True when the worker session also carried another retained task, so the
    report's contents are the task's window of that session rather than the
    whole of it.
    */
          readonly sharedWorker: boolean;
      };

/**
One session's full diagnostics report.
*/
export interface SessionDiagnosticsReport {
    readonly schema: typeof SESSION_DIAGNOSTICS_SCHEMA;
    /**
  False when neither a rollout nor a native lifecycle observation matched.
  */
    readonly found: boolean;
    readonly requestedId: string;
    /**
  The session the id resolved to, when it resolved to one.
  */
    readonly rootSessionId: string | null;
    /**
  The client surface observed on the session's root thread, if any.
  */
    readonly clientSurface: ClientSurface | null;
    /**
  The exact version the originating client reported, present only when the
  session's own request evidence named it. Absent means not observed; it is
  never filled from the engine's `cliVersion` or a locally installed build.
  */
    readonly clientVersion?: ObservedClientVersion;
    /**
  What the report answers for. Absent when the report was read for a session
  with no narrower scope.
  */
    readonly scope?: SessionDiagnosticsScope;
    readonly nativeSession?: NativeSessionEvidence;
    readonly acpPins?: readonly AcpPinRecord[];
    readonly delegatedTasks?: readonly SessionDelegatedTaskEvidence[];
    readonly peerRequests?: readonly SessionPeerRequestEvidence[];
    readonly linkedGoals?: readonly SessionLinkedGoalEvidence[];
    /**
  Coverage of the private goal store read for an identified ChatGPT session.
  */
    readonly linkedGoalsStatus?: SessionLinkedGoalsStatus;
    readonly changeAttribution?: SessionChangeAttributionReport;
    readonly delegation: SessionDelegationSummary;
    readonly threads: readonly SessionThreadTrace[];
    readonly router: readonly SessionRouterSummary[];
    readonly logs: readonly SessionLogFileSummary[];
    readonly live: SessionLiveReport | null;
    readonly efficiency: SessionEfficiencySummary | null;
    readonly aggregates: SessionDiagnosticsAggregates;
    readonly eventsPage: SessionPagedSlice<SessionRouterEventRow>;
    readonly itemsPage: SessionPagedSlice<SessionThreadItem>;
}

/**
One session in the recent-sessions listing.
*/
export interface RecentSessionSummary {
    readonly id: string;
    readonly started: string;
    readonly lastWrite: string;
    readonly threads: number;
    readonly cwd: string | null;
    readonly clientSurface: ClientSurface | null;
}

/**
The recent-sessions listing.
*/
export interface SessionRecentListResponse {
    readonly schema: typeof SESSION_RECENT_LIST_SCHEMA;
    readonly limit: number;
    readonly sessions: readonly RecentSessionSummary[];
}

/**
One session's row in the fleet scan.
*/
export interface FleetSessionRow {
    readonly id: string;
    readonly started: string;
    readonly lastWrite: string;
    readonly cwd: string | null;
    readonly clientSurface: ClientSurface | null;
    readonly rolloutCoverage: SessionEvidenceCoverage;
    readonly threads: number | null;
    readonly totalTokens: number | null;
    readonly inputTokens: number | null;
    readonly cachedInputTokens: number | null;
    readonly cacheHitPct: number | null;
    readonly cacheDrops: number | null;
    readonly compactions: number | null;
    readonly maxSkillsLoaded: number | null;
    readonly toolFailures: number | null;
    readonly preToolUseBlocks: number | null;
    readonly topFailureCategory: ToolFailureCategory | null;
    readonly routerRequests: number | null;
    readonly routerFailures: number | null;
    readonly routerSkipped: Readonly<Record<string, number>> | null;
    readonly providers: Readonly<Record<string, number>> | null;
    readonly delegation: SessionDelegationSummary;
    /**
    Coverage-aware observed native token usage for unmanaged native roots.
    Kept separate from rollout token counters and managed Router accounting.
    */
    readonly nativeUsage?: SessionNativeUsageAggregate;
}

/**
Delegation across the cohort. Call counts cover only observed root rollouts.
Recorded coordinator tasks are counted independently and deduplicated by identity.
*/
export interface FleetDelegationTotals {
    readonly sessionsObserved: number;
    readonly sessionsDelegating: number | null;
    readonly delegationCalls: number | null;
    readonly taskWatchCalls: number | null;
    readonly orchestratorMcpCalls: number | null;
    readonly inlineMcpCalls: number | null;
    readonly delegatedTasks: number;
    readonly tasksByStatus: Readonly<Record<string, number>>;
    /**
  Failed tasks by their failure kind; `unknown` counts a failure no
  coordinator record classified.
  */
    readonly failedTasksByKind: Readonly<Record<string, number>>;
}

/**
The fleet-wide totals of the fleet scan.
*/
export interface FleetScanTotals {
    readonly sessions: number;
    readonly rolloutSessionsObserved: number;
    readonly tokenSessionsObserved: number;
    readonly routerSessionsObserved: number;
    readonly threads: number | null;
    readonly totalTokens: number | null;
    readonly inputTokens: number | null;
    readonly cachedInputTokens: number | null;
    readonly cacheHitPct: number | null;
    readonly cacheDrops: number | null;
    readonly compactions: number | null;
    readonly toolFailuresByCategory: Readonly<Record<string, number>> | null;
    readonly preToolUseReasons:
        | readonly {
              readonly reason: string;
              readonly count: number;
          }[]
        | null;
    readonly routerSkippedByReason:
        | readonly {
              readonly key: string;
              readonly count: number;
          }[]
        | null;
    readonly delegation: FleetDelegationTotals;
    /**
    Coverage-aware observed native token usage across selected cohort sessions.
    Kept separate from rollout token counters and managed Router accounting.
    */
    readonly nativeUsage?: FleetNativeUsageTotals;
}

/**
The fleet scan across the newest sessions.
*/
export interface SessionFleetScanResponse {
    readonly schema: typeof SESSION_FLEET_SCAN_SCHEMA;
    readonly limit: number;
    /**
  The same ordered, bounded identity cohort as the recent session listing.
  Null metrics have no observed evidence, including lifecycle-only native sessions.
  */
    readonly sessions: readonly FleetSessionRow[];
    /**
  Totals describe this cohort only; each measurement has its observed subset size.
  */
    readonly totals: FleetScanTotals;
}

/**
Observed byte window and completeness for a hook-denial summary.
*/
export interface HookDenialCoverage {
    readonly status: "complete" | "partial" | "missing";
    readonly fileBytes: number;
    readonly startOffset: number;
    readonly endOffset: number;
    readonly scannedBytes: number;
    readonly oversizedLines: number;
    readonly reasons: readonly HookDenialPartialReason[];
}

/**
The `PreToolUse` denials recorded in the hook log.
*/
export interface HookDenialSummary {
    readonly logFile: string;
    readonly sinceDays: number;
    readonly cutoff: string;
    readonly totalLines: number;
    readonly preToolUseDenials: number;
    readonly byPolicy: Readonly<Record<string, number>>;
    readonly byRole: Readonly<Record<string, number>>;
    readonly byReason: readonly {
        readonly reason: string;
        readonly count: number;
    }[];
    readonly topCommands: readonly {
        readonly commandHead: string;
        readonly policy: string;
        readonly count: number;
    }[];
    readonly coverage: HookDenialCoverage;
}

/**
The hook-denial summary response.
*/
export interface SessionHookDenialsResponse {
    readonly schema: typeof SESSION_HOOK_DENIALS_SCHEMA;
    readonly summary: HookDenialSummary;
}

/**
The failure categories, in the order they are tried.

A failure is categorized by the first rule that matches, so the order is the
contract: a `SyntaxError` inside a JSON-wrapped argument is a
`json-wrap-syntax` failure, not a plain `syntax-error`.
*/
const FAILURE_CATEGORY_RULES: ReadonlyArray<readonly [ToolFailureCategory, RegExp]> = [
    ["pretooluse-hook", /Command blocked by PreToolUse hook:/i],
    ["delegation-unavailable", /Delegation is unavailable/i],
    ["spawn-limit", /agent thread limit reached|collab spawn failed/i],
    ["apply-patch", /apply_patch verification failed/i],
    ["syntax-error", /SyntaxError:/i],
    ["missing-tool", /is not a function|No such tool|not found in ALL_TOOLS/i],
    ["transport-closed", /Transport closed/i],
    ["aborted", /^aborted/i]
];

const SYNTAX_COLON_REGEX = /SyntaxError: Unexpected token ':'/i;

/**
The category a tool failure falls into.

A caller that already knows the category passes it through; a caller that
only has the excerpt derives it here, so the Console, the CLI and the fleet
scan agree on what "a hook block" is.
*/
export function classifyToolFailure(detail: string, input?: string | undefined): ToolFailureCategory {
    if (SYNTAX_COLON_REGEX.test(detail)) {
        return input?.trimStart().startsWith("{") ? "json-wrap-syntax" : "syntax-error";
    }
    for (const [category, pattern] of FAILURE_CATEGORY_RULES) {
        if (pattern.test(detail)) return category;
    }
    return "other";
}

/*
------------------------------------------------------------------
Runtime Zod schemas and response guards.

The Console reads these payloads over HTTP from a service it does
not control, so a malformed body must fail closed rather than be
rendered as though it were evidence.
------------------------------------------------------------------
*/

const finiteNumberSchema = z.number().finite();
const nullableFiniteNumberSchema = finiteNumberSchema.nullable();
const countSchema = z
    .number()
    .int()
    .min(0)
    .refine((value) => Number.isSafeInteger(value));
const nullableCountSchema = countSchema.nullable();
const nullableStringSchema = z.string().nullable();
const countMapSchema = z.record(z.string(), finiteNumberSchema);
const nullableCountMapSchema = countMapSchema.nullable();
const stringListSchema = z.array(z.string());
export const stringRecordSchema = z.record(z.string(), z.string());
const nullableClientSurfaceSchema = z.enum(CLIENT_SURFACES).nullable();
const clientVersionSchema = z.string().refine(isClientVersion);
const observedClientVersionSchema = z.object({ version: clientVersionSchema, source: z.enum(CLIENT_VERSION_SOURCES) });
const toolFailureCategorySchema = z.enum(TOOL_FAILURE_CATEGORIES);

const sessionToolFailureSchema = z.object({
    at: z.string(),
    tool: z.string(),
    callId: z.string(),
    detail: z.string(),
    category: toolFailureCategorySchema.optional(),
    input: z.string().optional()
});

const sessionThreadTurnSchema = z.object({
    turnId: z.string(),
    started: nullableStringSchema,
    ended: nullableStringSchema,
    outcome: z.string(),
    detail: nullableStringSchema
});

const sessionThreadGapSchema = z.object({
    seconds: finiteNumberSchema,
    after: z.string(),
    before: z.string(),
    at: z.string()
});

const sessionInvestigationSchema = z.object({
    observed: z.boolean(),
    firstEditAt: nullableStringSchema,
    toolCalls: finiteNumberSchema,
    tokens: nullableFiniteNumberSchema,
    filesRead: finiteNumberSchema,
    repeatedReads: finiteNumberSchema,
    searches: finiteNumberSchema,
    repeatedSearches: finiteNumberSchema,
    context: z.object({
        ccc: finiteNumberSchema,
        graph: finiteNumberSchema,
        lsp: finiteNumberSchema
    })
});

const sessionThreadTokenUsageSchema = z.object({
    observed: z.boolean(),
    samples: finiteNumberSchema,
    inputTokens: finiteNumberSchema,
    cachedInputTokens: finiteNumberSchema,
    outputTokens: finiteNumberSchema,
    reasoningOutputTokens: finiteNumberSchema,
    totalTokens: finiteNumberSchema,
    cacheHitPct: nullableFiniteNumberSchema,
    reasoningPct: nullableFiniteNumberSchema,
    peakInputTokens: finiteNumberSchema,
    cacheDrops: finiteNumberSchema
});

const sessionThreadCompactionSummarySchema = z.object({
    count: finiteNumberSchema,
    contextCompactedEvents: finiteNumberSchema,
    maxReplacementItems: finiteNumberSchema,
    maxReplacementBytes: finiteNumberSchema,
    maxReplacementImages: finiteNumberSchema,
    responseImageItems: finiteNumberSchema
});

function validateSkillReadCounts(
    prompt: {
        readonly skillsRead: readonly string[];
        readonly skillReadCounts: Readonly<Record<string, number>>;
    },
    context: z.RefinementCtx
): void {
    const listed = new Set(prompt.skillsRead);
    const keys = Object.keys(prompt.skillReadCounts);
    if (listed.size !== prompt.skillsRead.length || keys.length !== listed.size) {
        context.addIssue({
            code: "custom",
            message: "skillReadCounts must match skillsRead exactly"
        });
        return;
    }
    for (const skill of prompt.skillsRead) {
        const count = prompt.skillReadCounts[skill];
        if (count === undefined || !Number.isSafeInteger(count) || count < 1) {
            context.addIssue({
                code: "custom",
                message: `skillReadCounts entry '${skill}' must be an integer >= 1`
            });
        }
    }
}

const sessionThreadPromptOverheadSchema = z
    .object({
        initialDeveloperBytes: finiteNumberSchema,
        initialDeveloperChars: countSchema,
        initialDeveloperTokens: nullableCountSchema,
        skillsCatalogBytes: finiteNumberSchema,
        skillsLoaded: finiteNumberSchema,
        skillsByRoot: countMapSchema,
        skillsRead: stringListSchema,
        skillReadCounts: countMapSchema
    })
    .superRefine(validateSkillReadCounts);

const sessionThreadEfficiencySchema = z.object({
    tokens: sessionThreadTokenUsageSchema,
    compaction: sessionThreadCompactionSummarySchema,
    prompt: sessionThreadPromptOverheadSchema
});

const sessionThreadAnomaliesSchema = z.object({
    tagOnlyMessages: finiteNumberSchema,
    samples: stringListSchema
});

const sessionThreadItemSchema = z.object({
    at: z.string(),
    kind: z.string(),
    detail: z.string(),
    threadId: z.string()
});

const sessionEvidenceCoverageSchema = z.enum(["observed", "not_covered"]);
const sessionDelegationKindSchema = z.enum(["task", "peer"]);

const sessionObservedDelegationSchema = z.object({
    id: z.string(),
    kind: sessionDelegationKindSchema,
    role: nullableStringSchema,
    status: nullableStringSchema
});

const sessionDelegationTaskSchema = z.object({
    id: z.string(),
    kind: sessionDelegationKindSchema,
    role: nullableStringSchema,
    status: nullableStringSchema,
    terminal: z.boolean(),
    statusSource: z.enum(["coordinator", "rollout"]),
    failureKind: z.enum(TASK_FAILURE_KINDS).nullable()
});

const sessionDelegationSummarySchema = z
    .object({
        coverage: sessionEvidenceCoverageSchema,
        delegationCalls: nullableCountSchema,
        delegationCallsByTool: countMapSchema,
        taskWatchCalls: nullableCountSchema,
        orchestratorMcpCalls: nullableCountSchema,
        inlineMcpCalls: nullableCountSchema,
        tasks: z.array(sessionDelegationTaskSchema)
    })
    .superRefine((summary, context) => {
        const counts = [summary.delegationCalls, summary.taskWatchCalls, summary.orchestratorMcpCalls, summary.inlineMcpCalls];
        const isCovered = summary.coverage === "observed";
        if (counts.some((count) => (count === null) === isCovered)) {
            context.addIssue({ code: "custom", message: "delegation counts must be null exactly when coverage is not_covered" });
        }
    });

const sessionThreadTraceSchema = z.object({
    id: z.string(),
    sessionId: nullableStringSchema,
    parentId: nullableStringSchema,
    nickname: nullableStringSchema,
    role: nullableStringSchema,
    model: nullableStringSchema,
    modelProvider: nullableStringSchema,
    cliVersion: nullableStringSchema,
    clientSurface: nullableClientSurfaceSchema,
    cwd: nullableStringSchema,
    file: z.string(),
    start: nullableStringSchema,
    end: nullableStringSchema,
    counts: countMapSchema,
    turns: z.array(sessionThreadTurnSchema),
    gaps: z.array(sessionThreadGapSchema),
    tools: countMapSchema,
    observedDelegations: z.array(sessionObservedDelegationSchema).optional(),
    toolFailures: z.array(sessionToolFailureSchema),
    anomalies: sessionThreadAnomaliesSchema.optional(),
    efficiency: sessionThreadEfficiencySchema.optional(),
    investigation: sessionInvestigationSchema,
    turnEvidence: standaloneNativeTranscriptTurnsEvidenceSchema.optional(),
    items: z.array(sessionThreadItemSchema).optional()
});

const sessionRouterEventRowSchema = z.object({
    at: z.string(),
    requestId: z.string(),
    thread: nullableStringSchema,
    phase: z.string(),
    role: nullableStringSchema,
    requestedModel: nullableStringSchema,
    provider: nullableStringSchema,
    model: nullableStringSchema,
    outcome: nullableStringSchema,
    status: nullableFiniteNumberSchema,
    failureClass: nullableStringSchema,
    reason: nullableStringSchema.optional(),
    spawnFailureReason: nullableStringSchema,
    denialReason: nullableStringSchema,
    elapsedMs: nullableFiniteNumberSchema,
    toolCalls: nullableFiniteNumberSchema,
    selection: nullableStringSchema,
    errorName: nullableStringSchema.optional(),
    errorCode: nullableStringSchema.optional(),
    clientSurface: z.enum(CLIENT_SURFACES).optional(),
    clientVersion: clientVersionSchema.optional()
});

const sessionRouterProviderStatsSchema = z.object({
    requests: finiteNumberSchema,
    failures: finiteNumberSchema,
    elapsedMs: finiteNumberSchema,
    toolCalls: finiteNumberSchema
});

const providerStatsMapSchema = z.record(z.string(), sessionRouterProviderStatsSchema);

const sessionRouterFailureSchema = z.object({
    at: z.string(),
    requestId: z.string(),
    provider: nullableStringSchema,
    status: nullableFiniteNumberSchema,
    failureClass: nullableStringSchema,
    spawnFailureReason: nullableStringSchema.optional(),
    elapsedMs: nullableFiniteNumberSchema
});

const sessionRouterSkippedEventSchema = z.object({
    at: z.string(),
    requestId: z.string(),
    provider: nullableStringSchema,
    reason: z.string(),
    elapsedMs: nullableFiniteNumberSchema
});

const sessionRouterSummarySchema = z.object({
    thread: z.string(),
    model: nullableStringSchema,
    matchedBy: z.enum(["acp-pin", "thread", "model-window"]),
    pinSessionId: z.string().optional(),
    pinRole: z.string().optional(),
    pinTransport: z.enum(["acp", "opencli"]).optional(),
    requests: finiteNumberSchema,
    byProvider: providerStatsMapSchema,
    failures: z.array(sessionRouterFailureSchema),
    providerSequence: stringListSchema,
    modelSequence: stringListSchema,
    skipped: z.array(sessionRouterSkippedEventSchema).optional(),
    retries: finiteNumberSchema.optional(),
    exhaustionWaits: z
        .object({
            count: finiteNumberSchema,
            totalMs: finiteNumberSchema
        })
        .optional(),
    transportErrors: finiteNumberSchema.optional(),
    events: z.array(sessionRouterEventRowSchema).optional()
});

const liveRouterSchema = z.object({
    reachable: z.boolean(),
    canonicalLiveCount: nullableFiniteNumberSchema,
    byState: nullableCountMapSchema,
    liveByRole: nullableCountMapSchema,
    startedAt: nullableStringSchema
});

const liveOpenThreadSchema = z.object({
    id: z.string(),
    modified: z.string()
});

const liveServiceSchema = z.object({
    pid: z.string(),
    started: z.string(),
    script: z.string()
});

const liveDriftSchema = z.object({
    checked: finiteNumberSchema,
    differing: stringListSchema,
    missing: stringListSchema
});

const sessionLiveReportSchema = z.object({
    router: liveRouterSchema,
    openThreads: z.array(liveOpenThreadSchema),
    processes: stringListSchema,
    services: z.array(liveServiceSchema),
    drift: liveDriftSchema.nullable()
});

const providerLastFailureSchema = z.object({
    provider: z.string(),
    status: nullableStringSchema,
    cooldownKind: nullableStringSchema,
    lastFailureClass: nullableStringSchema,
    lastFailureStatus: nullableFiniteNumberSchema
});

const sessionEfficiencySummarySchema = z.object({
    disabledProviders: stringListSchema,
    nullRoleModels: stringListSchema,
    providerLastFailures: z.array(providerLastFailureSchema).optional()
});

function sessionPagedSliceSchema<Item extends z.ZodTypeAny>(itemSchema: Item) {
    return z.object({
        items: z.array(itemSchema),
        total: finiteNumberSchema,
        limit: finiteNumberSchema,
        offset: finiteNumberSchema,
        hasMore: z.boolean()
    });
}

const sessionDiagnosticsAggregatesSchema = z
    .object({
        threadCount: finiteNumberSchema,
        totalTokens: finiteNumberSchema,
        inputTokens: finiteNumberSchema,
        cachedInputTokens: finiteNumberSchema,
        outputTokens: finiteNumberSchema,
        reasoningOutputTokens: finiteNumberSchema,
        cacheHitPct: nullableFiniteNumberSchema,
        reasoningPct: nullableFiniteNumberSchema,
        peakInputTokens: finiteNumberSchema,
        cacheDrops: finiteNumberSchema,
        compactions: finiteNumberSchema,
        contextCompactedEvents: finiteNumberSchema,
        maxReplacementItems: finiteNumberSchema,
        maxReplacementBytes: finiteNumberSchema,
        maxReplacementImages: finiteNumberSchema,
        responseImageItems: finiteNumberSchema,
        maxInitialDeveloperBytes: finiteNumberSchema,
        maxInitialDeveloperChars: finiteNumberSchema,
        maxInitialDeveloperTokens: nullableFiniteNumberSchema,
        maxSkillsCatalogBytes: finiteNumberSchema,
        maxSkillsLoaded: finiteNumberSchema,
        skillsByRoot: countMapSchema,
        uniqueSkillsRead: finiteNumberSchema,
        skillReadCounts: countMapSchema,
        turnsTotal: finiteNumberSchema,
        turnsByOutcome: countMapSchema,
        gapsCount: finiteNumberSchema,
        toolCallsCoverage: sessionEvidenceCoverageSchema,
        toolCallsTotal: nullableFiniteNumberSchema,
        toolCallsByName: countMapSchema,
        toolFailuresTotal: finiteNumberSchema,
        toolFailuresByCategory: countMapSchema,
        preToolUseBlocks: finiteNumberSchema,
        routerRequests: finiteNumberSchema,
        routerFailures: finiteNumberSchema,
        routerSkippedTotal: finiteNumberSchema,
        routerSkippedByReason: countMapSchema,
        routerRetries: finiteNumberSchema,
        exhaustionWaits: finiteNumberSchema,
        transportErrors: finiteNumberSchema,
        providerHops: finiteNumberSchema,
        byProvider: providerStatsMapSchema,
        nativeUsage: sessionNativeUsageAggregateSchema.optional()
    })
    .superRefine((aggregates, context) => {
        if ((aggregates.toolCallsTotal === null) !== (aggregates.toolCallsCoverage === "not_covered")) {
            context.addIssue({
                code: "custom",
                message: "toolCallsTotal must be null exactly when toolCallsCoverage is not_covered"
            });
        }
        if (Object.keys(aggregates.skillReadCounts).length !== aggregates.uniqueSkillsRead) {
            context.addIssue({
                code: "custom",
                message: "uniqueSkillsRead must equal the number of keys in skillReadCounts"
            });
        }
    });

const sessionLogFileSummarySchema = z.object({
    file: z.string(),
    modified: z.string(),
    bytes: finiteNumberSchema
});

const nativeObservedTurnSchema = z.object({
    turnKey: z.string(),
    startedAt: z.string(),
    endedAt: z.string(),
    durationMs: nullableFiniteNumberSchema,
    interTurnMs: nullableFiniteNumberSchema,
    outcome: z.enum(["completed", "cancelled"]),
    goalId: nullableStringSchema,
    continuationDispatchId: nullableStringSchema,
    observedAt: z.string()
});

const nativeSessionEvidenceSchema = z.object({
    firstObservedAt: nullableStringSchema.optional(),
    startedAt: nullableStringSchema,
    lastObservedAt: z.string(),
    endedAt: nullableStringSchema,
    lastEvent: nullableStringSchema.optional(),
    provider: nullableStringSchema.optional(),
    model: nullableStringSchema,
    role: z.string().optional(),
    workspace: nullableStringSchema,
    workspaceBindingObserved: z.literal(true).optional(),
    workspaceHistory: stringListSchema.optional(),
    observedTurnsStatus: z.enum(["observed", "partial", "unavailable"]).optional(),
    observedTurns: z.array(nativeObservedTurnSchema).optional(),
    transcript: nativeTranscriptEvidenceSchema.optional(),
    invocationEvidence: nativeInvocationEvidenceSchema.optional()
});

const sessionDelegatedTaskEvidenceSchema = z.object({
    taskId: z.string(),
    coordinatorSession: z.string(),
    groupId: nullableStringSchema,
    role: z.string(),
    agent: nullableStringSchema,
    status: z.string(),
    workspace: nullableStringSchema,
    workerSession: nullableStringSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
    goalId: nullableStringSchema,
    provenanceRecorded: z.boolean().optional(),
    allocationUnavailable: z.boolean().optional(),
    allocationLimited: z.boolean().optional(),
    failureKind: z.enum(TASK_FAILURE_KINDS).optional()
});

const sessionPeerRequestEvidenceSchema = z.object({
    requestId: z.string(),
    coordinatorSession: z.string(),
    originatorAlias: z.string(),
    targetAlias: z.string(),
    status: z.string(),
    targetTransportSession: nullableStringSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
    goalId: nullableStringSchema
});

const sessionLinkedGoalsStatusSchema = z.enum(["observed", "partial", "unavailable"]);

const sessionLinkedGoalBudgetEvidenceSchema = z
    .object({
        continuationsDispatched: nullableFiniteNumberSchema,
        maxContinuations: nullableFiniteNumberSchema,
        activeElapsedMs: nullableFiniteNumberSchema,
        maxWallTimeMinutes: nullableFiniteNumberSchema,
        consecutiveNoProgress: nullableFiniteNumberSchema,
        maxNoProgressContinuations: nullableFiniteNumberSchema
    })
    .strict();

const sessionLinkedGoalAttemptEvidenceSchema = z
    .object({
        status: nullableStringSchema,
        mode: nullableStringSchema,
        requestedAt: nullableStringSchema,
        claimedAt: nullableStringSchema,
        settledAt: nullableStringSchema,
        deliveryEvidence: nullableStringSchema
    })
    .strict();

const sessionLinkedGoalVerificationChecksSchema = z
    .object({
        total: nullableFiniteNumberSchema,
        passed: nullableFiniteNumberSchema,
        failed: nullableFiniteNumberSchema,
        pending: nullableFiniteNumberSchema,
        interrupted: nullableFiniteNumberSchema,
        unavailable: nullableFiniteNumberSchema,
        unknown: nullableFiniteNumberSchema,
        blocked: nullableFiniteNumberSchema,
        stale: nullableFiniteNumberSchema
    })
    .strict();

const sessionLinkedGoalEvidenceSchema = z
    .object({
        goalId: z.string(),
        status: nullableStringSchema,
        workspace: nullableStringSchema,
        progressPercent: nullableFiniteNumberSchema,
        stopCode: nullableStringSchema,
        createdAt: nullableStringSchema,
        updatedAt: nullableStringSchema,
        budget: sessionLinkedGoalBudgetEvidenceSchema,
        latestAttemptObserved: z.boolean().nullable(),
        latestAttempt: sessionLinkedGoalAttemptEvidenceSchema.nullable(),
        liveness: sessionLinkedGoalLivenessSchema.nullable().optional(),
        verificationChecks: sessionLinkedGoalVerificationChecksSchema.nullable()
    })
    .strict();

const sessionDiagnosticsScopeSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("session"), id: z.string() }).strict(),
    z
        .object({
            kind: z.literal("task"),
            id: z.string(),
            parentSessionId: z.string(),
            workerSession: z.string(),
            startedAt: nullableStringSchema,
            endedAt: nullableStringSchema,
            sharedWorker: z.boolean()
        })
        .strict()
]);

/**
Zod schema for one session's full diagnostics report.
*/
export const sessionDiagnosticsReportSchema = z.object({
    schema: z.literal(SESSION_DIAGNOSTICS_SCHEMA),
    found: z.boolean(),
    requestedId: z.string(),
    rootSessionId: nullableStringSchema,
    clientSurface: nullableClientSurfaceSchema,
    clientVersion: observedClientVersionSchema.optional(),
    scope: sessionDiagnosticsScopeSchema.optional(),
    nativeSession: nativeSessionEvidenceSchema.optional(),
    acpPins: z.array(acpPinRecordSchema).optional(),
    delegatedTasks: z.array(sessionDelegatedTaskEvidenceSchema).optional(),
    peerRequests: z.array(sessionPeerRequestEvidenceSchema).optional(),
    linkedGoals: z.array(sessionLinkedGoalEvidenceSchema).optional(),
    linkedGoalsStatus: sessionLinkedGoalsStatusSchema.optional(),
    changeAttribution: sessionChangeAttributionReportSchema.optional(),
    delegation: sessionDelegationSummarySchema,
    threads: z.array(sessionThreadTraceSchema),
    router: z.array(sessionRouterSummarySchema),
    logs: z.array(sessionLogFileSummarySchema),
    live: sessionLiveReportSchema.nullable(),
    efficiency: sessionEfficiencySummarySchema.nullable(),
    aggregates: sessionDiagnosticsAggregatesSchema,
    eventsPage: sessionPagedSliceSchema(sessionRouterEventRowSchema),
    itemsPage: sessionPagedSliceSchema(sessionThreadItemSchema)
});

/**
Whether a payload is a usable session diagnostics report.
*/
export function isSessionDiagnosticsReport(value: unknown): value is SessionDiagnosticsReport {
    return sessionDiagnosticsReportSchema.safeParse(value).success;
}

const recentSessionSummarySchema = z.object({
    id: z.string(),
    started: z.string(),
    lastWrite: z.string(),
    threads: finiteNumberSchema,
    cwd: nullableStringSchema,
    clientSurface: nullableClientSurfaceSchema
});

/**
Zod schema for the recent-sessions listing.
*/
export const sessionRecentListResponseSchema = z.object({
    schema: z.literal(SESSION_RECENT_LIST_SCHEMA),
    limit: finiteNumberSchema,
    sessions: z.array(recentSessionSummarySchema)
});

/**
Whether a payload is a usable recent-sessions listing.
*/
export function isSessionRecentListResponse(value: unknown): value is SessionRecentListResponse {
    return sessionRecentListResponseSchema.safeParse(value).success;
}

const reasonCountSchema = z.object({
    reason: z.string(),
    count: finiteNumberSchema
});

const keyCountSchema = z.object({
    key: z.string(),
    count: finiteNumberSchema
});

const fleetSessionRowSchema = z
    .object({
        id: z.string(),
        started: z.string(),
        lastWrite: z.string(),
        cwd: nullableStringSchema,
        clientSurface: nullableClientSurfaceSchema,
        rolloutCoverage: sessionEvidenceCoverageSchema,
        threads: nullableFiniteNumberSchema,
        totalTokens: nullableFiniteNumberSchema,
        inputTokens: nullableFiniteNumberSchema,
        cachedInputTokens: nullableFiniteNumberSchema,
        cacheHitPct: nullableFiniteNumberSchema,
        cacheDrops: nullableFiniteNumberSchema,
        compactions: nullableFiniteNumberSchema,
        maxSkillsLoaded: nullableFiniteNumberSchema,
        toolFailures: nullableFiniteNumberSchema,
        preToolUseBlocks: nullableFiniteNumberSchema,
        topFailureCategory: toolFailureCategorySchema.nullable(),
        routerRequests: nullableFiniteNumberSchema,
        routerFailures: nullableFiniteNumberSchema,
        routerSkipped: countMapSchema.nullable(),
        providers: countMapSchema.nullable(),
        delegation: sessionDelegationSummarySchema,
        nativeUsage: sessionNativeUsageAggregateSchema.optional()
    })
    .superRefine((row, context) => {
        const hasRollout = row.rolloutCoverage === "observed";
        const rolloutCounts = [row.threads, row.compactions, row.maxSkillsLoaded, row.toolFailures, row.preToolUseBlocks];
        const hasTokens = row.totalTokens !== null;
        const hasRouter = row.routerRequests !== null;
        if (rolloutCounts.some((value) => (value !== null) !== hasRollout) || (!hasRollout && (hasTokens || row.topFailureCategory !== null))) {
            context.addIssue({ code: "custom", message: "rollout counters require observed rollout evidence" });
        }
        if (
            [row.inputTokens, row.cachedInputTokens, row.cacheDrops].some((value) => (value !== null) !== hasTokens) ||
            (!hasTokens && row.cacheHitPct !== null)
        ) {
            context.addIssue({ code: "custom", message: "token counters require observed token evidence" });
        }
        if ([row.routerFailures, row.routerSkipped, row.providers].some((value) => (value !== null) !== hasRouter)) {
            context.addIssue({ code: "custom", message: "Router counters require observed Router evidence" });
        }
    });

const fleetDelegationTotalsSchema = z
    .object({
        sessionsObserved: countSchema,
        sessionsDelegating: nullableCountSchema,
        delegationCalls: nullableCountSchema,
        taskWatchCalls: nullableCountSchema,
        orchestratorMcpCalls: nullableCountSchema,
        inlineMcpCalls: nullableCountSchema,
        delegatedTasks: countSchema,
        tasksByStatus: countMapSchema,
        failedTasksByKind: countMapSchema
    })
    .superRefine((totals, context) => {
        const hasObserved = totals.sessionsObserved > 0;
        if (
            [totals.sessionsDelegating, totals.delegationCalls, totals.taskWatchCalls, totals.orchestratorMcpCalls, totals.inlineMcpCalls].some(
                (value) => (value !== null) !== hasObserved
            )
        ) {
            context.addIssue({ code: "custom", message: "delegation calls require observed root rollouts" });
        }
    });

const fleetScanTotalsSchema = z
    .object({
        sessions: finiteNumberSchema,
        rolloutSessionsObserved: countSchema,
        tokenSessionsObserved: countSchema,
        routerSessionsObserved: countSchema,
        threads: nullableFiniteNumberSchema,
        totalTokens: nullableFiniteNumberSchema,
        inputTokens: nullableFiniteNumberSchema,
        cachedInputTokens: nullableFiniteNumberSchema,
        cacheHitPct: nullableFiniteNumberSchema,
        cacheDrops: nullableFiniteNumberSchema,
        compactions: nullableFiniteNumberSchema,
        toolFailuresByCategory: countMapSchema.nullable(),
        preToolUseReasons: z.array(reasonCountSchema).nullable(),
        routerSkippedByReason: z.array(keyCountSchema).nullable(),
        delegation: fleetDelegationTotalsSchema,
        nativeUsage: fleetNativeUsageTotalsSchema.optional()
    })
    .superRefine((totals, context) => {
        const hasRollout = totals.rolloutSessionsObserved > 0;
        const hasTokens = totals.tokenSessionsObserved > 0;
        if (
            totals.rolloutSessionsObserved > totals.sessions ||
            totals.tokenSessionsObserved > totals.rolloutSessionsObserved ||
            totals.routerSessionsObserved > totals.sessions ||
            totals.delegation.sessionsObserved > totals.rolloutSessionsObserved ||
            (totals.nativeUsage !== undefined && totals.nativeUsage.sessionsObserved + totals.nativeUsage.sessionsPartial > totals.sessions)
        ) {
            context.addIssue({ code: "custom", message: "observed counts must belong to the selected session cohort" });
        }
        if (
            [totals.threads, totals.compactions, totals.toolFailuresByCategory, totals.preToolUseReasons].some(
                (value) => (value !== null) !== hasRollout
            ) ||
            [totals.totalTokens, totals.inputTokens, totals.cachedInputTokens, totals.cacheDrops].some((value) => (value !== null) !== hasTokens) ||
            (!hasTokens && totals.cacheHitPct !== null) ||
            (totals.routerSkippedByReason !== null) !== totals.routerSessionsObserved > 0
        ) {
            context.addIssue({ code: "custom", message: "totals require corresponding observed session coverage" });
        }
    });

/**
Zod schema for the cross-session fleet scan.
*/
export const sessionFleetScanResponseSchema = z
    .object({
        schema: z.literal(SESSION_FLEET_SCAN_SCHEMA),
        limit: finiteNumberSchema,
        sessions: z.array(fleetSessionRowSchema),
        totals: fleetScanTotalsSchema
    })
    .strict()
    .superRefine(({ limit, sessions, totals }, context) => {
        const nativeObserved = sessions.filter((row) => row.nativeUsage?.coverage === "observed").length;
        const nativePartial = sessions.filter((row) => row.nativeUsage?.coverage === "partial").length;
        const hasNativeMismatch =
            totals.nativeUsage === undefined
                ? nativeObserved !== 0 || nativePartial !== 0
                : totals.nativeUsage.sessionsObserved !== nativeObserved || totals.nativeUsage.sessionsPartial !== nativePartial;
        if (
            hasNativeMismatch ||
            sessions.length !== totals.sessions ||
            sessions.length > limit ||
            new Set(sessions.map((row) => row.id)).size !== sessions.length ||
            sessions.filter((row) => row.rolloutCoverage === "observed").length !== totals.rolloutSessionsObserved ||
            sessions.filter((row) => row.totalTokens !== null).length !== totals.tokenSessionsObserved ||
            sessions.filter((row) => row.routerRequests !== null).length !== totals.routerSessionsObserved ||
            sessions.filter((row) => row.delegation.coverage === "observed").length !== totals.delegation.sessionsObserved
        ) {
            context.addIssue({ code: "custom", message: "fleet rows and totals must describe the same bounded identity cohort" });
        }
    });

/**
Whether a payload is a usable fleet scan.
*/
export function isSessionFleetScanResponse(value: unknown): value is SessionFleetScanResponse {
    return sessionFleetScanResponseSchema.safeParse(value).success;
}

const topCommandSchema = z.object({
    commandHead: z.string(),
    policy: z.string(),
    count: finiteNumberSchema
});

const hookDenialPartialReasonSchema = z.enum(HOOK_DENIAL_PARTIAL_REASONS);

const hookDenialCoverageSchema = z
    .object({
        status: z.enum(["complete", "partial", "missing"]),
        fileBytes: finiteNumberSchema,
        startOffset: finiteNumberSchema,
        endOffset: finiteNumberSchema,
        scannedBytes: finiteNumberSchema,
        oversizedLines: finiteNumberSchema,
        reasons: z.array(hookDenialPartialReasonSchema)
    })
    .superRefine((coverage, context) => {
        if ((coverage.status === "complete" || coverage.status === "missing") && coverage.reasons.length > 0) {
            context.addIssue({
                code: "custom",
                path: ["reasons"],
                message: "complete or missing hook-denial coverage cannot list partial reasons"
            });
        }
        if (
            coverage.status === "missing" &&
            (coverage.fileBytes !== 0 ||
                coverage.startOffset !== 0 ||
                coverage.endOffset !== 0 ||
                coverage.scannedBytes !== 0 ||
                coverage.oversizedLines !== 0)
        ) {
            context.addIssue({
                code: "custom",
                path: ["fileBytes"],
                message: "missing hook-denial coverage must report zero bytes and zero oversized lines"
            });
        }
        if (coverage.status === "partial" && coverage.reasons.length === 0) {
            context.addIssue({
                code: "custom",
                path: ["reasons"],
                message: "partial hook-denial coverage must list at least one reason"
            });
        }
        if (
            coverage.startOffset < 0 ||
            coverage.endOffset < coverage.startOffset ||
            coverage.fileBytes < coverage.endOffset ||
            coverage.scannedBytes !== coverage.endOffset - coverage.startOffset ||
            coverage.oversizedLines < 0
        ) {
            context.addIssue({
                code: "custom",
                path: ["scannedBytes"],
                message: "hook-denial coverage offsets must form a valid byte window"
            });
        }
    });

const hookDenialsSummarySchema = z.object({
    logFile: z.string(),
    sinceDays: finiteNumberSchema,
    cutoff: z.string(),
    totalLines: finiteNumberSchema,
    preToolUseDenials: finiteNumberSchema,
    byPolicy: countMapSchema,
    byRole: countMapSchema,
    byReason: z.array(reasonCountSchema),
    topCommands: z.array(topCommandSchema),
    coverage: hookDenialCoverageSchema
});

/**
Zod schema for the hook-denial summary response.
*/
export const sessionHookDenialsResponseSchema = z.object({
    schema: z.literal(SESSION_HOOK_DENIALS_SCHEMA),
    summary: hookDenialsSummarySchema
});

/**
Whether a payload is a usable hook-denial summary.
*/
export function isSessionHookDenialsResponse(value: unknown): value is SessionHookDenialsResponse {
    return sessionHookDenialsResponseSchema.safeParse(value).success;
}

/**
Whether a payload is a plain map of strings, used by the Console's checks.
*/
export function isStringRecord(value: unknown): value is Record<string, string> {
    return stringRecordSchema.safeParse(value).success;
}
