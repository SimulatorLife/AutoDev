import {
    CHATGPT_OBSERVED_PROVIDER,
    type ClientSurface,
    CODEX_NATIVE_SESSION_CLIENTS,
    CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT,
    isAntigravitySessionClient,
    isCodexNativeSessionClient,
    isCodexNativeThreadId,
    mergeNativeWorkspaceObservation,
    type ObservedTurn,
    resolveDurationMs,
    type RunningAgent,
    safeAutoDevelopmentSessionId
} from "@simulatorlife/autodev-core";
import { z } from "zod";

import {
    nativeSessionIdentity,
    type NativeSessionObservation,
    nativeSessionRole,
    OBSERVED_LABEL,
    OBSERVED_WORKSPACE
} from "../shared/native-session-observation.ts";
import { compareStrings } from "../shared/sorting.ts";

/**
Shared state machine for session/agent activity that spans request gaps.

A single HTTP request to the router only covers one model turn. What an
orchestrator or role subagent is actually doing lives in the *gaps*
between requests too: it can be waiting on a tool result the client has
not sent back yet, waiting on a human, or waiting on a subagent it just
spawned. None of that is visible to a naive "in-flight while the HTTP
request is open" counter, which is why the router previously had no way
to describe it. This module tracks that activity explicitly, keyed by a
caller-chosen `subject` (typically a session key, or a synthetic id for a
single ungrouped attempt), independent of any one HTTP request's lifetime.

States:
  active         a request is currently being served for this subject.
  tool_wait      the last response ended with a tool call; the router is
                 waiting for the continuation that carries the tool result.
  user_wait      the subject is explicitly waiting on user input or the
                 next turn (via lifecycle events or explicit input_required).
  subagent_wait  the subject is waiting on a spawned subagent to report back.
  resumed        a new request just arrived after a wait state; observable
                 until the next explicit transition (begin/end/lifecycle).
  finished       the activity ended successfully (normal final responses
                 with no tool calls transition here). Terminal.
  failed         the activity ended in failure. Terminal.
  stale          derived, not stored: a non-terminal record whose state has
                 not moved in longer than the TTL is reported as stale
                 rather than left to describe a wait that will never end
                 (a bridge crashed, a client disconnected without saying
                 so, and so on).

Every mutating method is idempotent against redelivery: applying the same
event twice (matched by requestId, or by an explicit eventId for events
that arrive over the network and may be retried) leaves the record exactly
where the first application left it. A terminal record (finished/failed)
never reopens.

Records are grouped by an optional `kind` (what this activity represents --
e.g. "session" for an orchestrator/role turn, "bridge_subagent" for a
bridge-reported child turn, "subagent_slot" for a held concurrency slot)
and an optional `tag` (a grouping key within that kind, e.g. a session
key), so a caller can count "how many subagent slots are live for this
session" without maintaining a parallel counter of its own.

`subagent_slot` records describe *admission accounting* (a held
concurrency slot), not an agent doing work that should show up in
agent-facing counts -- a session already accounts for the work its slots
gate. Every counting/aggregation method in this module (`countLive`,
`countByState`, `snapshot`) therefore defaults to only the agent kinds
(`AGENT_ACTIVITY_KINDS`: "session" and "bridge_subagent") unless a caller passes an
explicit `kind` filter, which is how concurrency accounting opts back in to
see its own `subagent_slot` records.
*/

export const AGENT_ACTIVITY_TTL_ENV = "CODEX_ROUTER_AGENT_ACTIVITY_TTL_MS";
export const DEFAULT_AGENT_ACTIVITY_TTL_MS = 300_000;

export const AGENT_ACTIVITY_STATES = Object.freeze(["active", "tool_wait", "user_wait", "subagent_wait", "resumed", "finished", "failed", "stale"]);

const TERMINAL_STATES = new Set(["finished", "failed"]);
const WAIT_STATES = new Set(["tool_wait", "user_wait", "subagent_wait"]);
// "Live" is every state that represents activity still in progress -- the
// complement of terminal (finished/failed) and stale (abandoned).
const LIVE_STATES = new Set(["active", "tool_wait", "user_wait", "subagent_wait", "resumed"]);

export type AgentActivityLiveState = "active" | "tool_wait" | "user_wait" | "subagent_wait" | "resumed";

// The kinds that represent an agent actually doing work, as opposed to
// bookkeeping records (e.g. `subagent_slot`, a held concurrency admission)
// that ride the same tracker for TTL/staleness reuse but must not inflate
// agent-facing live/usage/provider/top-level counts. See the module doc for
// how this interacts with `doesRecordMatch()` and `snapshot()`.
export const AGENT_ACTIVITY_KINDS = Object.freeze(["session", "bridge_subagent"]);

const LIFECYCLE_EVENT_STATES = new Set(["user_wait", "subagent_wait", "tool_wait", "resumed", "finished", "failed"]);

/**
Bound on retained per-record idempotency markers, so a long-lived subject cannot grow without bound.
*/
const MAX_TRACKED_EVENT_IDS = 64;
// Exact native turn receipts are retained through their admissible delivery
// horizon. Never evict one early just to admit another native observation.
const MAX_NATIVE_TURN_RECEIPTS = 1024;
const MAX_NATIVE_SESSION_RECORDS = 1024;

interface NativeTurnReceipt {
    readonly event: "prompt" | "stop";
    readonly retainUntil: number;
}
type NullableText = string | null | undefined;

/**
The tracker's internal, mutable per-subject record.
*/
interface ActivityRecord {
    subject: string;
    kind: string;
    tag: string | null;
    sessionId: string | null;
    parentRequestId: string | null;
    clientSurface?: ClientSurface;
    state: string;
    provider: string | null;
    model: string | null;
    role: string | null;
    origin: string | null;
    workspace: string | null;
    workspaceBindingObserved?: true;
    isManagedExecution?: boolean;
    nativeObservedAt?: number;
    /**
    The managed session this natively observed conversation is executing for.
    */
    managedSubject?: string;
    nativeTurnId?: string;
    nativeModelConflict?: true;
    nativeTurnReceipts?: Map<string, NativeTurnReceipt>;
    requestId: string | null;
    startedAt: number;
    updatedAt: number;
    ttlMs: number;
    openRequestId: string | null;
    settledRequestIds: Set<string>;
    lifecycleEventIds: Set<string>;
}
/**
The read-only view of a record handed to callers.
*/
interface AgentActivitySnapshot {
    subject: string;
    kind: string;
    tag: string | null;
    /**
  Present only when a source explicitly supplied a validated session ID.
  */
    sessionId?: string;
    clientSurface?: ClientSurface;
    state: string;
    provider: string | null;
    model: string | null;
    role: string | null;
    origin: string | null;
    workspace: string | null;
    requestId: string | null;
    startedAt: number;
    updatedAt: number;
}

/**
An agent executing now, whichever Router worker or host started it.
*/
export type ExecutingAgent = Pick<
    AgentActivitySnapshot,
    "subject" | "kind" | "tag" | "clientSurface" | "provider" | "model" | "role" | "origin" | "workspace"
>;

/**
Content-free projection of canonical ingress-owned native Codex activity.
No rollout path, turn ID, account identity or mutable receipt history crosses to
the worker. The worker mirrors only this projection, never owns its heartbeat.
*/
const nativeCodexActivitySchema = z.strictObject({
    subject: z.string().refine(isCodexNativeThreadId),
    clientSurface: z.enum(CODEX_NATIVE_SESSION_CLIENTS),
    provider: z.literal("codex").nullable(),
    model: z.string().regex(OBSERVED_LABEL).nullable().default(null),
    workspace: z.string().regex(OBSERVED_WORKSPACE).nullable(),
    state: z.enum(["active", "user_wait", "finished"]),
    startedAt: z.number().nonnegative(),
    updatedAt: z.number().nonnegative(),
    ttlMs: z.number().int().positive()
});
const nativeTurnReceiptSchema = z.strictObject({
    turnId: z.string().min(1).max(512),
    event: z.enum(["prompt", "stop"]),
    retainUntil: z.number().nonnegative()
});

/**
What only the ingress keeps about a native Codex session: the projection plus
the exact receipts that order its next event. It outlives one ingress in the
Router's private state file and never reaches a worker.
*/
const nativeCodexEvidenceSchema = nativeCodexActivitySchema.omit({ ttlMs: true }).extend({
    state: z.enum(["active", "user_wait", "finished", "stale"]),
    observedAt: z.number().nonnegative(),
    turnId: z.string().min(1).max(512).nullable(),
    modelConflict: z.boolean().default(false),
    receipts: z.array(nativeTurnReceiptSchema).max(MAX_NATIVE_TURN_RECEIPTS)
});
export const nativeCodexEvidenceListSchema = z.array(nativeCodexEvidenceSchema).max(MAX_NATIVE_SESSION_RECORDS);
export type NativeCodexEvidence = z.infer<typeof nativeCodexEvidenceSchema>;

export const nativeCodexActivityProjectionSchema = z.array(nativeCodexActivitySchema).max(MAX_NATIVE_SESSION_RECORDS);
export type NativeCodexActivityProjection = z.infer<typeof nativeCodexActivitySchema>;

export interface AgentActivityLiveSessionIdentity {
    readonly sessionId: string;
    /**
  State and timestamp of the newest live activity record for this ID.
  */
    readonly state: AgentActivityLiveState;
    readonly lastActivityAt: number;
    readonly provider: string | null;
    readonly model: string | null;
    readonly role: string | null;
    readonly clientSurface: ClientSurface | null;
}

export interface AgentActivityLiveSessionsProjection {
    /**
  Only source-confirmed IDs; this is not a completeness claim.
  */
    readonly identitiesObserved: readonly AgentActivityLiveSessionIdentity[];
    /**
  Exact number of unique validated live IDs before the list cap.
  */
    readonly identifiedSessionCount: number;
    /**
  True only when more than the tracker's fixed 100-ID limit was observed.
  */
    readonly partial: boolean;
    /**
  Count of live activity records without a validated ID, not a session
  count. A nonzero value means the overall live-session total is unknown.
  */
    readonly unattributedLiveActivityCount: number;
}

/**
Options accepted by the tracker's mutators and filters.
*/
interface AgentActivityOptions {
    isManagedExecution?: boolean | undefined;
    sessionId?: NullableText;
    requestId?: NullableText;
    provider?: NullableText;
    model?: NullableText;
    role?: NullableText;
    origin?: NullableText;
    workspace?: NullableText;
    kind?: string | undefined;
    tag?: NullableText;
    parentRequestId?: NullableText;
    timestamp?: number | undefined;
    outcome?: string | undefined;
    hasToolCalls?: boolean | undefined;
    inputRequired?: boolean | undefined;
    hasActiveSubagents?: boolean | undefined;
    /**
  The client surface the session was started from, when the source that
  observed it named one. First observed wins: a later turn never overwrites
  the surface the session was started with.
  */
    clientSurface?: ClientSurface | null;
}

const FILTER_FIELDS = ["tag", "provider", "model", "role", "origin", "workspace"] as const;

function hasTrackedEventId(set: Set<string>, eventId: unknown): boolean {
    if (!eventId) return false;
    const id = String(eventId);
    if (set.has(id)) return true;
    set.add(id);
    if (set.size > MAX_TRACKED_EVENT_IDS) {
        const oldest = set.values().next().value;
        if (oldest !== undefined) set.delete(oldest);
    }
    return false;
}

/**
Reads the TTL from the environment, using the documented default only when the value is unset or empty.
*/
export function resolveAgentActivityTtlMs(environment: Record<string, string | undefined> = process.env): number {
    return resolveDurationMs(environment[AGENT_ACTIVITY_TTL_ENV], {
        name: AGENT_ACTIVITY_TTL_ENV,
        fallback: DEFAULT_AGENT_ACTIVITY_TTL_MS,
        minimum: 1,
        maximum: 2_147_483_647
    });
}

function snapshotRecord(rec: ActivityRecord, at: number): AgentActivitySnapshot {
    return {
        subject: rec.subject,
        kind: rec.kind,
        tag: rec.tag,
        ...(rec.sessionId && { sessionId: rec.sessionId }),
        ...(rec.clientSurface && { clientSurface: rec.clientSurface }),
        state: isStale(rec, at) ? "stale" : rec.state,
        provider: rec.provider,
        model: rec.model,
        role: rec.role,
        origin: rec.origin,
        workspace: rec.workspace,
        requestId: rec.requestId,
        startedAt: rec.startedAt,
        updatedAt: rec.updatedAt
    };
}

function nativeActivityState({ client, event, turnBoundary }: NativeSessionObservation): string {
    if (event === "end") return "finished";
    // Between two model calls or tools an Antigravity turn is still running; it
    // is over at the stop that names no boundary.
    const isMidTurn = isAntigravitySessionClient(client) && (event === "tool_stop" || turnBoundary === "invocation_end");
    const isWorking = event === "prompt" || event === "tool_start" || isMidTurn;
    return isWorking ? "active" : "user_wait";
}

function isStale(rec: ActivityRecord, at: number): boolean {
    if (TERMINAL_STATES.has(rec.state)) return false;
    // An agent-kind record with an open request has a stronger liveness signal
    // than its last timestamp: the request/stream itself is still in flight.
    // It will settle through endRequest/finish, while admission-slot records
    // intentionally remain TTL-bound so an abandoned slot cannot leak forever.
    if (AGENT_ACTIVITY_KINDS.includes(rec.kind) && rec.openRequestId) return false;
    return at - rec.updatedAt > rec.ttlMs;
}

function isFiniteInstant(value: number | undefined): value is number {
    return Number.isFinite(value);
}

/**
Whether the agent is executing, rather than parked between turns. An open turn
is, whatever it waits for. Without one, only a host's report that it is working is.
*/
function isExecuting(rec: ActivityRecord): boolean {
    return LIVE_STATES.has(rec.state) && (rec.openRequestId !== null || (rec.state !== "user_wait" && rec.state !== "subagent_wait"));
}

function emptyStateCounts(): Record<string, number> {
    return Object.fromEntries(AGENT_ACTIVITY_STATES.map((state) => [state, 0]));
}

type StateCountsByKey = Record<string, Record<string, number>>;

function addStateCount(
    collection: StateCountsByKey,
    key: string | null,
    state: string,
    { skipMissing = false }: { skipMissing?: boolean } = {}
): void {
    if (skipMissing && (key === null || key === "")) return;
    const counts = (collection[key ?? "unattributed"] ??= emptyStateCounts());
    counts[state] = (counts[state] ?? 0) + 1;
}

type RecordAttribution = Pick<ActivityRecord, "provider" | "model" | "role" | "origin" | "workspace" | "tag" | "parentRequestId" | "sessionId">;

/**
An exact duplicate of the currently open attempt: not a new transition,
but proof the same request is still genuinely open, so it refreshes the
staleness clock exactly as an explicit touch() would -- the open leg stays
live until it actually settles rather than going stale out from under a
request the router knows perfectly well is still going.
*/
function refreshOpenAttempt(rec: ActivityRecord, at: number): AgentActivitySnapshot {
    if (isStale(rec, at)) {
        rec.state = "stale";
        return snapshotRecord(rec, at);
    }
    rec.updatedAt = at;
    return snapshotRecord(rec, at);
}

/**
Starts a new activity span on a terminal record for a later, different request.
*/
function reopenRecord(rec: ActivityRecord, requestId: string, attribution: RecordAttribution, at: number): void {
    rec.state = "active";
    rec.startedAt = at;
    rec.updatedAt = at;
    rec.provider = attribution.provider ?? rec.provider;
    rec.model = attribution.model ?? rec.model;
    rec.role = attribution.role ?? rec.role;
    rec.origin = attribution.origin ?? rec.origin;
    rec.workspace = attribution.workspace ?? rec.workspace;
    rec.tag = attribution.tag ?? rec.tag;
    rec.parentRequestId = attribution.parentRequestId ?? rec.parentRequestId;
    rec.sessionId = attribution.sessionId;
    rec.requestId = requestId;
    rec.openRequestId = requestId;
    rec.settledRequestIds.clear();
    rec.lifecycleEventIds.clear();
}

/**
Creates an independent tracker. Each caller (the router process, a test)
gets its own instance rather than reaching into shared module state, which
is what makes the TTL/stale behaviour testable with a fake clock.
*/
export function createAgentActivityTracker({
    ttlMs = resolveAgentActivityTtlMs(),
    now = () => Date.now()
}: { ttlMs?: number; now?: () => number } = {}) {
    const effectiveTtlMs = resolveDurationMs(ttlMs, {
        name: "agent activity TTL",
        fallback: DEFAULT_AGENT_ACTIVITY_TTL_MS,
        minimum: 1,
        maximum: 2_147_483_647
    });
    const subjects = new Map<string, ActivityRecord>();
    let runningAgentsSource: (() => readonly RunningAgent[]) | null = null;
    let observedTurnsListener: ((turns: readonly ObservedTurn[]) => void) | null = null;
    let shouldReportCodexTurns = true;

    function notifyObservedTurns(at: number): void {
        observedTurnsListener?.(listObservedTurns(at, shouldReportCodexTurns));
    }

    /**
  Session IDs are attribution metadata, never activity filters or metric dimensions.
  */
    type AgentActivityFilter = Omit<AgentActivityOptions, "sessionId" | "clientSurface">;

    /**
  A normalized untrusted lifecycle event; session identity is router-owned.
  */
    type AgentLifecycleEvent = Omit<AgentActivityOptions, "sessionId"> & {
        state?: string | undefined;
        eventId?: unknown;
    };

    /**
  A caller-supplied timestamp when it is a finite number, otherwise the tracker clock.
  */
    function instantOf(timestamp: number | undefined): number {
        return isFiniteInstant(timestamp) ? timestamp : now();
    }

    function ensure(
        subject: string,
        {
            kind = "session",
            tag = null,
            parentRequestId = null,
            sessionId
        }: {
            kind?: string;
            tag?: string | null;
            parentRequestId?: string | null;
            sessionId?: NullableText;
        } = {}
    ): ActivityRecord {
        let rec = subjects.get(subject);
        if (!rec) {
            rec = {
                subject,
                kind,
                tag,
                sessionId: safeAutoDevelopmentSessionId(sessionId),
                parentRequestId,
                state: "active",
                provider: null,
                model: null,
                role: null,
                origin: null,
                workspace: null,
                requestId: null,
                startedAt: now(),
                updatedAt: now(),
                ttlMs: effectiveTtlMs,
                // requestId this record's "active" leg was last opened for, so a
                // redelivered begin for the same attempt is a no-op rather than a
                // spurious active -> resumed -> active bounce.
                openRequestId: null,
                settledRequestIds: new Set(),
                lifecycleEventIds: new Set()
            };
            subjects.set(subject, rec);
        } else if (sessionId !== undefined) {
            rec.sessionId = safeAutoDevelopmentSessionId(sessionId);
        }
        return rec;
    }

    function transition(rec: ActivityRecord, state: string, at: number | undefined): void {
        rec.state = state;
        rec.updatedAt = instantOf(at);
    }

    /**
  A request just started being served for `subject`. Idempotent against a
  redelivered begin for the same (subject, requestId) attempt while it is
  still open. If the subject was waiting on something, the transition is
  recorded as "resumed" rather than silently folded back into "active" --
  that distinction is what "derive tool waits from ... continuations" asks
  for: a continuation is observable as a resume, not indistinguishable
  from any other turn.
  */
    function beginRequest(subject: string, options: AgentActivityOptions = {}): AgentActivitySnapshot | null {
        if (!subject) return null;
        const {
            requestId = null,
            provider = null,
            model = null,
            role = null,
            origin = null,
            workspace = null,
            kind = "session",
            tag = null,
            parentRequestId = null,
            sessionId,
            clientSurface = null,
            timestamp
        } = options;
        const safeSessionId = safeAutoDevelopmentSessionId(sessionId);
        const rec = ensure(subject, {
            kind,
            tag,
            parentRequestId,
            ...(Object.hasOwn(options, "sessionId") && { sessionId: safeSessionId })
        });
        if (tag !== null && tag !== undefined) rec.tag = tag;
        if (parentRequestId !== null && parentRequestId !== undefined) rec.parentRequestId = parentRequestId;
        // First observed wins: the surface a session was started from is not
        // rewritten by a later turn that arrives without one.
        if (clientSurface !== null && rec.clientSurface === undefined) {
            rec.clientSurface = clientSurface;
        }
        if (options.isManagedExecution !== undefined) rec.isManagedExecution = options.isManagedExecution;
        if (requestId && rec.openRequestId === requestId && !TERMINAL_STATES.has(rec.state)) {
            return refreshOpenAttempt(rec, instantOf(timestamp));
        }
        if (TERMINAL_STATES.has(rec.state)) {
            // A terminal record is closed for the request that settled it, but an
            // identified session can receive a later turn under the same subject.
            // A different requestId starts that new activity span; the same id
            // remains an idempotent duplicate and never reopens.
            if (requestId && requestId !== rec.requestId) {
                const at = instantOf(timestamp);
                reopenRecord(
                    rec,
                    requestId,
                    {
                        provider,
                        model,
                        role,
                        origin,
                        workspace,
                        tag,
                        parentRequestId,
                        sessionId: safeSessionId
                    },
                    at
                );
                return snapshotRecord(rec, at);
            }
            return snapshotRecord(rec, timestamp ?? now());
        }
        const wasWaiting = WAIT_STATES.has(rec.state);
        rec.provider = provider ?? rec.provider;
        rec.model = model ?? rec.model;
        rec.role = role ?? rec.role;
        rec.origin = origin ?? rec.origin;
        rec.workspace = workspace ?? rec.workspace;
        // A new request must carry its own source-confirmed identity. Do not let
        // a prior turn's session ID bleed onto this activity when a caller omits it.
        rec.sessionId = safeSessionId;
        rec.requestId = requestId ?? rec.requestId;
        rec.openRequestId = requestId ?? rec.openRequestId;
        transition(rec, wasWaiting ? "resumed" : "active", timestamp);
        return snapshotRecord(rec, timestamp ?? now());
    }

    /**
  A request can settle once per subject and request ID. A duplicate or a
  terminal record returns its current snapshot without changing the state.
  */
    function settleRequest(
        subject: string,
        { requestId = null, outcome = "success", timestamp }: AgentActivityOptions,
        successState?: (record: ActivityRecord) => string
    ): AgentActivitySnapshot | null {
        const rec = subjects.get(subject);
        if (!rec) return null;
        if (TERMINAL_STATES.has(rec.state) || hasTrackedEventId(rec.settledRequestIds, requestId)) {
            return snapshotRecord(rec, timestamp ?? now());
        }

        rec.openRequestId = null;
        const state = outcome === "success" ? (successState?.(rec) ?? "finished") : "failed";
        transition(rec, state, timestamp);
        return snapshotRecord(rec, timestamp ?? now());
    }

    /**
  The request just settled. `hasToolCalls` -- derived by the caller from
  the router-visible response body -- decides the gap state: a response
  that ended with a tool call is followed by tool_wait. A response that
  failed ends in failed (terminal). A successful response with an explicit
  inputRequired protocol marker enters user_wait. If the subject has active
  subagents or subagent slots, it enters subagent_wait. Normal final responses
  (no tool calls, no explicit input_required, no active subagents) transition
  to finished (terminal), so user_wait and subagent_wait are reserved for explicit waits.
  Idempotent per (subject, requestId): a redelivered or duplicate result
  for a request already settled is a no-op, and a terminal record is
  never reopened by a later result.
  */
    function endRequest(subject: string, options: AgentActivityOptions = {}): AgentActivitySnapshot | null {
        return settleRequest(subject, options, (rec) => {
            if (options.hasActiveSubagents || (rec.role === "orchestrator" && hasLiveChildren(subject))) {
                return "subagent_wait";
            }
            if (options.hasToolCalls) return "tool_wait";
            if (options.inputRequired) return "user_wait";
            return "finished";
        });
    }

    /**
  Ends the activity outright -- finished on success, failed otherwise --
  regardless of whether the last response carried a tool call. This is
  distinct from endRequest: endRequest describes "the request settled, and
  here is what the subject is waiting on next" (a gap state), while finish
  describes "there is no next wait, this activity is over" (e.g. a held
  concurrency slot being released, or an explicit close). Idempotent per
  (subject, requestId) and never reopens a terminal record.
  */
    function finish(subject: string, options: AgentActivityOptions = {}): AgentActivitySnapshot | null {
        return settleRequest(subject, options);
    }

    /**
  A heartbeat: `subject` is confirmed still genuinely in progress, so its
  staleness clock is postponed without otherwise changing anything. This is
  distinct from every other mutator here, which all describe *something
  happened* (a request began, ended, a lifecycle event arrived); `touch`
  describes *nothing happened, and that is expected* -- a long single
  upstream turn whose only signal is still-open bytes on the wire, or a
  held concurrency slot whose owning session was just observed to still be
  making requests. Without it, the TTL has no way to distinguish "legitimately
  still running" from "abandoned" for activity that can outlast the TTL, and
  either the TTL has to be weakened for everyone or genuine long-running
  work gets misreported as stale. A no-op for an unknown subject and never
  reopens or otherwise touches a terminal record -- a terminal record's
  staleness is moot, and touching it would misreport when it actually ended.
  */
    function touch(subject: string, { timestamp }: AgentActivityOptions = {}): AgentActivitySnapshot | null {
        const rec = subjects.get(subject);
        if (!rec) return null;
        const at = timestamp ?? now();
        if (TERMINAL_STATES.has(rec.state)) return snapshotRecord(rec, at);
        if (isStale(rec, at)) {
            rec.state = "stale";
            return snapshotRecord(rec, at);
        }
        rec.updatedAt = Math.max(rec.updatedAt, isFiniteInstant(timestamp) ? timestamp : at);
        if (rec.origin === "native_session") notifyObservedTurns(at);
        return snapshotRecord(rec, at);
    }

    function hasLiveChildren(tag: string): boolean {
        if (!tag) return false;
        for (const rec of subjects.values()) {
            if (
                (rec.tag === tag || rec.parentRequestId === tag) &&
                LIVE_STATES.has(rec.state) &&
                (rec.origin === "subagent" ||
                    rec.kind === "subagent_slot" ||
                    rec.kind === "bridge_subagent" ||
                    String(rec.subject).startsWith("bridge-parent:"))
            ) {
                return true;
            }
        }
        return false;
    }

    /**
  The subject just spawned a subagent it is now waiting on. Idempotent (re-applying while already waiting is a no-op).
  */
    function noteSubagentWait(
        subject: string,
        {
            timestamp,
            kind = "session",
            tag = null,
            provider = null,
            model = null,
            role = null,
            workspace = null,
            sessionId
        }: AgentActivityOptions = {}
    ): AgentActivitySnapshot | null {
        if (!subject) return null;
        const rec = ensure(subject, { kind, tag, sessionId });
        if (provider !== null && provider !== undefined) rec.provider = provider;
        if (model !== null && model !== undefined) rec.model = model;
        if (role !== null && role !== undefined) rec.role = role;
        if (workspace !== null && workspace !== undefined) rec.workspace = workspace;
        if (sessionId !== undefined) rec.sessionId = safeAutoDevelopmentSessionId(sessionId);
        const at = instantOf(timestamp);
        if (rec.state === "subagent_wait") {
            rec.updatedAt = at;
            return snapshotRecord(rec, at);
        }
        transition(rec, "subagent_wait", at);
        return snapshotRecord(rec, at);
    }

    /**
  The subagent the subject was waiting on reported back. A no-op unless the subject was actually in subagent_wait.
  */
    function noteSubagentResolved(subject: string, { timestamp }: AgentActivityOptions = {}): AgentActivitySnapshot | null {
        const rec = subjects.get(subject);
        if (!rec) return null;
        if (TERMINAL_STATES.has(rec.state) || rec.state !== "subagent_wait") return rec ? snapshotRecord(rec, timestamp ?? now()) : null;
        const at = instantOf(timestamp);
        if (hasLiveChildren(subject)) {
            rec.updatedAt = at;
            return snapshotRecord(rec, at);
        }
        transition(rec, "resumed", at);
        return snapshotRecord(rec, at);
    }

    /**
  Applies a normalized lifecycle event: `{ state, eventId?, timestamp? }`
  where `state`
  is one of user_wait/subagent_wait/tool_wait/resumed/finished/failed.
  Unknown states are rejected (returns null) rather than silently ignored,
  so a caller can tell a malformed event from a legitimate no-op.
  Idempotent by eventId when the caller supplies one; a terminal record
  never reopens, including via a duplicated terminal event.
  */
    function applyLifecycleEvent(subject: string, event: AgentLifecycleEvent): AgentActivitySnapshot | null {
        if (!subject || !event || typeof event !== "object") return null;
        const state = event.state;
        if (state === undefined || !LIFECYCLE_EVENT_STATES.has(state)) return null;
        const rec = ensure(subject, {
            kind: event.kind ?? "session",
            tag: event.tag ?? null
        });
        if (event.provider !== undefined) rec.provider = event.provider;
        if (event.model !== undefined) rec.model = event.model;
        if (event.role !== undefined) rec.role = event.role;
        if (event.origin !== undefined) rec.origin = event.origin;
        if (event.workspace !== undefined) rec.workspace = event.workspace;
        if (event.clientSurface && rec.clientSurface === undefined) {
            rec.clientSurface = event.clientSurface;
        }
        if (TERMINAL_STATES.has(rec.state)) return snapshotRecord(rec, event.timestamp ?? now());
        const eventId = typeof event.eventId === "string" && event.eventId.trim() ? event.eventId.trim() : null;
        if (eventId && hasTrackedEventId(rec.lifecycleEventIds, eventId)) return snapshotRecord(rec, event.timestamp ?? now());
        transition(rec, state, event.timestamp);
        return snapshotRecord(rec, event.timestamp ?? now());
    }

    /**
  Native lifecycle signals describe a host session, not a router request.
  Keep them TTL-bound (never fabricate an open request) and independent of
  managed execution subjects, even if native IDs happen to match.
  */
    function pruneCodexReceipts(rec: ActivityRecord, at: number): void {
        const receipts = rec.nativeTurnReceipts;
        if (!receipts) return;
        for (const [id, receipt] of receipts) {
            if (receipt.retainUntil < at && (id !== rec.nativeTurnId || rec.state !== "active" || isStale(rec, at))) receipts.delete(id);
        }
    }

    function hasCodexReceiptCapacity(rec: ActivityRecord, turnId: string, at: number): boolean {
        pruneCodexReceipts(rec, at);
        const receipts = rec.nativeTurnReceipts;
        return !receipts || receipts.has(turnId) || receipts.size < MAX_NATIVE_TURN_RECEIPTS;
    }

    function rememberCodexTurn(rec: ActivityRecord, turnId: string, event: "prompt" | "stop", observedAt: number): void {
        rec.nativeTurnReceipts ??= new Map();
        const known = rec.nativeTurnReceipts.get(turnId);
        rec.nativeTurnReceipts.set(turnId, { event, retainUntil: Math.max(known?.retainUntil ?? 0, observedAt + effectiveTtlMs) });
    }

    function acceptCodexTurnReceipt(
        rec: ActivityRecord,
        event: NativeSessionObservation["event"],
        turnId: string,
        observedAt: number,
        at: number
    ): "continue" | "refused" | "current_stop" {
        if (!hasCodexReceiptCapacity(rec, turnId, at)) return "refused";
        const receipt = rec.nativeTurnReceipts?.get(turnId);
        // A stop can arrive before its prompt, even across a worker handoff.
        // Record it without clearing a different currently active turn.
        if (receipt?.event === "stop" || (event === "prompt" && receipt !== undefined)) return "refused";
        if (event !== "stop") return "continue";
        rememberCodexTurn(rec, turnId, event, observedAt);
        if (rec.nativeTurnId !== undefined && turnId !== rec.nativeTurnId) return "refused";
        // The exact current turn's terminal receipt is stronger than hook
        // delivery/capture order. A different ID never ends it.
        return turnId === rec.nativeTurnId && rec.state === "active" ? "current_stop" : "continue";
    }

    function isCodexObservationAccepted(rec: ActivityRecord | undefined, observation: NativeSessionObservation, at: number): boolean {
        const observedAt = observation.observedAt;
        if (observedAt === undefined || observedAt > at || at - observedAt > effectiveTtlMs) return false;
        if (!rec) return true;
        const { event, turnId } = observation;
        if (turnId !== undefined) {
            const decision = acceptCodexTurnReceipt(rec, event, turnId, observedAt, at);
            if (decision !== "continue") return decision === "current_stop";
        }
        if (rec.nativeObservedAt !== undefined && observedAt < rec.nativeObservedAt) return false;
        if (event === "start" && rec.state === "active") return false;
        return !TERMINAL_STATES.has(rec.state) || event === "start" || event === "prompt";
    }

    function isReclaimableNativeRecord(rec: ActivityRecord, at: number): boolean {
        if (!TERMINAL_STATES.has(rec.state) && !isStale(rec, at)) return false;
        if (!isCodexNativeSessionClient(rec.clientSurface)) return true;
        pruneCodexReceipts(rec, at);
        return (rec.nativeTurnReceipts?.size ?? 0) === 0 && (rec.nativeObservedAt ?? 0) + effectiveTtlMs < at;
    }

    function applyNativeObservationMetadata(
        rec: ActivityRecord,
        observation: NativeSessionObservation,
        observedAt: number,
        role: string | null
    ): void {
        rec.nativeObservedAt = observedAt;
        rec.origin = "native_session";
        rec.clientSurface = observation.client;
        rec.role = role ?? rec.role;
        if (isCodexNativeSessionClient(observation.client)) {
            if (observation.event === "prompt" || observation.turnId !== rec.nativeTurnId || observation.provider !== rec.provider) {
                rec.model = null;
                delete rec.nativeModelConflict;
            }
            rec.provider = observation.provider;
            if (observation.turnId === undefined) {
                delete rec.nativeTurnId;
            } else {
                rec.nativeTurnId = observation.turnId;
                if (observation.event === "prompt" || observation.event === "stop") {
                    rememberCodexTurn(rec, observation.turnId, observation.event, observedAt);
                }
            }
        } else {
            if (observation.client === "chatgpt") rec.provider = CHATGPT_OBSERVED_PROVIDER;
            rec.provider = observation.provider ?? rec.provider;
            rec.model = observation.model ?? rec.model;
        }
        const workspace = mergeNativeWorkspaceObservation(rec, {
            workspace: observation.workspace,
            ...(observation.workspaceBinding && { workspaceBindingObserved: true })
        });
        rec.workspace = workspace.workspace;
        if (workspace.workspaceBindingObserved) rec.workspaceBindingObserved = true;
    }

    function observeNativeSession(
        observation: NativeSessionObservation,
        managedSubject: string | null = null,
        role: string | null = nativeSessionRole(observation)
    ): AgentActivitySnapshot | null {
        const sessionId = nativeSessionIdentity(observation);
        if (!sessionId) return null;
        const at = now();
        let rec = subjects.get(sessionId);
        if (rec && rec.origin !== "native_session") return null;
        const isCodex = isCodexNativeSessionClient(observation.client);
        if (isCodex && !isCodexObservationAccepted(rec, observation, at)) return null;
        if (!rec) {
            const native = subjects
                .values()
                .filter((record) => record.origin === "native_session")
                .toArray();
            // Bound this independently supplied activity source; do not evict a
            // known-live session or any managed agent activity to admit one.
            if (native.length >= MAX_NATIVE_SESSION_RECORDS) {
                const reclaimable = native.filter((record) => isReclaimableNativeRecord(record, at)).sort((a, b) => a.updatedAt - b.updatedAt)[0];
                if (!reclaimable) return null;
                subjects.delete(reclaimable.subject);
            }
            rec = ensure(sessionId, { sessionId });
        }
        if (TERMINAL_STATES.has(rec.state)) {
            if (observation.event !== "start" && observation.event !== "prompt") {
                return snapshotRecord(rec, at);
            }
            rec.startedAt = at;
        }
        const observedAt = isCodex ? observation.observedAt! : at;
        const orderedAt = Math.max(isCodex ? (rec.nativeObservedAt ?? 0) : 0, observedAt);
        applyNativeObservationMetadata(rec, observation, orderedAt, role);
        if (managedSubject !== null) rec.managedSubject = managedSubject;
        transition(rec, nativeActivityState(observation), orderedAt);
        notifyObservedTurns(at);
        return snapshotRecord(rec, at);
    }

    /**
    Record model evidence from the ingress's verified exact native rollout, never
    the client hook, configured model, a mirrored worker record or another turn.
    Null denotes conflicting exact evidence, not merely an absent context. A
    conflict stays unknown until a new prompt; attribution does not renew TTL.
    */
    function didRecordNativeCodexTurnModel(subject: string, turnId: string, model: string | null): boolean {
        const rec = subjects.get(subject);
        const at = now();
        if (
            !rec ||
            rec.origin !== "native_session" ||
            !isCodexNativeSessionClient(rec.clientSurface) ||
            rec.provider !== "codex" ||
            rec.state !== "active" ||
            isStale(rec, at) ||
            rec.nativeTurnId !== turnId ||
            rec.nativeTurnReceipts?.get(turnId)?.event !== "prompt" ||
            rec.nativeModelConflict ||
            (model !== null && !OBSERVED_LABEL.test(model))
        )
            return false;
        if (model === null || (rec.model !== null && rec.model !== model)) {
            rec.model = null;
            rec.nativeModelConflict = true;
        } else {
            if (rec.model === model) return true;
            rec.model = model;
        }
        notifyObservedTurns(at);
        return true;
    }

    /**
    The turns hosts report on their own, active or stopped, under the identity
    of the work they carry out: a conversation a managed session opened is that
    session's turn, not a second one.
    */
    function listObservedTurns(at = now(), shouldIncludeCodex = true): ObservedTurn[] {
        return subjects
            .values()
            .filter(
                (rec) =>
                    rec.origin === "native_session" &&
                    (shouldIncludeCodex || !isCodexNativeSessionClient(rec.clientSurface)) &&
                    at - rec.updatedAt < rec.ttlMs
            )
            .flatMap((rec) =>
                rec.provider === null || rec.nativeObservedAt === undefined
                    ? []
                    : [
                          {
                              subject: rec.managedSubject ?? rec.subject,
                              provider: rec.provider,
                              isActive: rec.state === "active",
                              observedAt: rec.nativeObservedAt,
                              expiresAt: rec.updatedAt + rec.ttlMs
                          }
                      ]
            )
            .toArray();
    }

    function setObservedTurnsListener(listener: ((turns: readonly ObservedTurn[]) => void) | null, shouldIncludeCodex = true): void {
        observedTurnsListener = listener;
        shouldReportCodexTurns = shouldIncludeCodex;
    }

    function nativeCodexActivityProjection(at = now()): NativeCodexActivityProjection[] {
        return subjects
            .values()
            .flatMap((rec): NativeCodexActivityProjection[] => {
                const state = nativeCodexActivitySchema.shape.state.safeParse(rec.state);
                if (
                    rec.origin !== "native_session" ||
                    !isCodexNativeSessionClient(rec.clientSurface) ||
                    (rec.provider !== "codex" && rec.provider !== null) ||
                    !state.success ||
                    at - rec.updatedAt >= rec.ttlMs
                )
                    return [];
                return [
                    {
                        subject: rec.subject,
                        clientSurface: rec.clientSurface,
                        provider: rec.provider,
                        model: rec.provider === "codex" ? rec.model : null,
                        workspace: rec.workspace,
                        state: state.data,
                        startedAt: rec.startedAt,
                        updatedAt: rec.updatedAt,
                        ttlMs: rec.ttlMs
                    }
                ];
            })
            .toArray();
    }

    function nativeCodexEvidence(at = now()): NativeCodexEvidence[] {
        const records = subjects.values().filter((rec) => rec.origin === "native_session" && isCodexNativeSessionClient(rec.clientSurface));
        return records.toArray().flatMap((rec) => {
            const evidence = nativeCodexEvidenceSchema.safeParse({
                subject: rec.subject,
                clientSurface: rec.clientSurface,
                provider: rec.provider,
                model: rec.provider === "codex" ? rec.model : null,
                workspace: rec.workspace,
                state: rec.state,
                startedAt: rec.startedAt,
                updatedAt: rec.updatedAt,
                observedAt: rec.nativeObservedAt,
                turnId: rec.nativeTurnId ?? null,
                modelConflict: rec.nativeModelConflict === true,
                receipts: Array.from(rec.nativeTurnReceipts ?? [], ([turnId, receipt]) => ({ turnId, ...receipt }))
            });
            return evidence.success && !isReclaimableNativeRecord(rec, at) ? [evidence.data] : [];
        });
    }

    /**
    Take over a predecessor's evidence before any receipt of our own. Each
    record keeps its original times, so it expires exactly when it would have.
    */
    function restoreNativeCodexEvidence(evidence: readonly NativeCodexEvidence[], at = now()): void {
        for (const { subject, turnId, observedAt, receipts, modelConflict, ...activity } of evidence) {
            if (activity.updatedAt > at || observedAt > at) continue;
            const rec = Object.assign(ensure(subject, { sessionId: subject }), activity, {
                origin: "native_session",
                role: "orchestrator",
                nativeObservedAt: observedAt,
                nativeTurnReceipts: new Map(receipts.map(({ turnId: id, ...receipt }) => [id, receipt]))
            });
            if (turnId === null) delete rec.nativeTurnId;
            else rec.nativeTurnId = turnId;
            if (modelConflict) rec.nativeModelConflict = true;
            else delete rec.nativeModelConflict;
            if (modelConflict || turnId === null || rec.provider !== "codex") rec.model = null;
            if (isReclaimableNativeRecord(rec, at)) subjects.delete(subject);
        }
    }

    /**
    A managed worker's native Codex records are a projection, not an event or
    ownership source. Replace them atomically, leaving managed and other host
    activity untouched. Applying a shared snapshot never re-publishes it.
    */
    function replaceNativeCodexActivity(projection: readonly NativeCodexActivityProjection[]): void {
        for (const [subject, rec] of subjects) {
            if (rec.origin === "native_session" && isCodexNativeSessionClient(rec.clientSurface)) subjects.delete(subject);
        }
        for (const activity of projection) {
            if (subjects.has(activity.subject)) continue;
            const rec = ensure(activity.subject, { sessionId: activity.subject });
            rec.origin = "native_session";
            rec.role = "orchestrator";
            rec.clientSurface = activity.clientSurface;
            rec.provider = activity.provider;
            rec.model = activity.provider === "codex" ? (activity.model ?? null) : null;
            rec.workspace = activity.workspace;
            rec.state = activity.state;
            rec.startedAt = activity.startedAt;
            rec.updatedAt = activity.updatedAt;
            rec.ttlMs = activity.ttlMs;
        }
    }

    function getState(subject: string, at = now()): string | null {
        const rec = subjects.get(subject);
        if (!rec) return null;
        return isStale(rec, at) ? "stale" : rec.state;
    }

    function getRecord(subject: string, at = now()): AgentActivitySnapshot | null {
        const rec = subjects.get(subject);
        return rec ? snapshotRecord(rec, at) : null;
    }

    /**
  Marks every matured non-terminal record stale as of `at`. Idempotent; returns the count actually swept.
  */
    function sweep(at = now()): number {
        let swept = 0;
        for (const rec of subjects.values()) {
            if (!isStale(rec, at)) {
                continue;
            }

            if (rec.role === "orchestrator" && hasLiveChildren(rec.subject)) {
                rec.updatedAt = at;
                rec.state = "subagent_wait";
                continue;
            }
            rec.state = "stale";
            swept += 1;
        }
        return swept;
    }

    function doesRecordMatch(rec: ActivityRecord, filter: AgentActivityFilter = {}): boolean {
        if (Object.hasOwn(filter, "kind")) {
            if (rec.kind !== filter.kind) return false;
        } else if (!AGENT_ACTIVITY_KINDS.includes(rec.kind)) {
            // No explicit kind requested: default every count to agent kinds only,
            // so a held `subagent_slot` never inflates a provider/usage/top-level
            // count. A caller that actually wants slot accounting passes `kind`
            // explicitly (see activeSubagentThreads() and friends in the router).
            return false;
        }
        for (const field of FILTER_FIELDS) {
            if (!Object.hasOwn(filter, field)) continue;
            if (rec[field] !== filter[field]) return false;
        }
        return true;
    }

    /**
  Count of subjects currently in a live (non-terminal, non-stale) state, optionally filtered. Never negative by construction: it is a fresh count over records, not a running counter.
  */
    function countLive(filter: AgentActivityFilter = {}, at = now()): number {
        sweep(at);
        let count = 0;
        for (const rec of subjects.values()) {
            if (!LIVE_STATES.has(rec.state) || !doesRecordMatch(rec, filter)) continue;
            count += 1;
        }
        return Math.max(0, count);
    }

    /**
  List of subjects currently in a live (non-terminal, non-stale) state, optionally filtered. Excludes bookkeeping kinds (e.g. subagent_slot) unless kind is explicitly filtered.
  */
    function listLive(filter: AgentActivityFilter = {}, at = now()): AgentActivitySnapshot[] {
        sweep(at);
        const live = [];
        for (const rec of subjects.values()) {
            if (!LIVE_STATES.has(rec.state) || !doesRecordMatch(rec, filter)) continue;
            live.push(snapshotRecord(rec, at));
        }
        return live;
    }

    /**
    Every agent executing now, each once: the ones this tracker observes, plus
    the ones the admission authority knows and this tracker does not (another
    worker's, or a turn admitted a moment ago). A conversation observed for a
    managed session is that session's execution, not a second one. The count of
    active agents is the length of this list and nothing else.
    */
    function listExecuting(at = now()): ExecutingAgent[] {
        sweep(at);
        const executing = new Map<string, ExecutingAgent>();
        const observed = subjects
            .values()
            .filter((rec) => AGENT_ACTIVITY_KINDS.includes(rec.kind) && isExecuting(rec) && !rec.isManagedExecution)
            .toArray();
        for (const rec of observed) if (rec.managedSubject === undefined) executing.set(rec.subject, rec);
        const admitted = runningAgentsSource?.() ?? [];
        for (const running of admitted) {
            const counted = executing.get(running.subject);
            const isOtherProvider = counted !== undefined && counted.provider !== null && counted.provider !== running.provider;
            if (counted && !isOtherProvider) continue;
            const known = isOtherProvider ? undefined : subjects.get(running.subject);
            executing.set(isOtherProvider ? JSON.stringify([running.provider, running.subject]) : running.subject, {
                subject: running.subject,
                kind: known?.kind ?? "session",
                tag: known?.tag ?? null,
                ...(known?.clientSurface && { clientSurface: known.clientSurface }),
                provider: running.provider,
                model: running.model ?? known?.model ?? null,
                role: running.role ?? known?.role ?? null,
                origin: known?.origin ?? null,
                workspace: known?.workspace ?? null
            });
        }
        for (const rec of observed) {
            if (rec.managedSubject !== undefined && !executing.has(rec.managedSubject)) executing.set(rec.managedSubject, rec);
        }
        return executing
            .values()
            .map(({ subject, kind, tag, clientSurface, provider, model, role, origin, workspace }) => ({
                subject,
                kind,
                tag,
                ...(clientSurface && { clientSurface }),
                provider,
                model,
                role,
                origin,
                workspace
            }))
            .toArray();
    }

    function setRunningAgentsSource(source: (() => readonly RunningAgent[]) | null): void {
        runningAgentsSource = source;
    }

    /**
  Distinct session identities explicitly attached to live agent activity.
  It uses listLive's default agent kinds and excludes subagent-slot
  admission bookkeeping, whose tag is not a session identity.
  `identitiesObserved` contains only validated IDs; it does not claim that
  every live conversation has an ID. `unattributedLiveActivityCount` counts
  live activity records without one, not guessed or deduplicated sessions.
  `partial` is reserved for truncation of the identified list.
  */
    function listLiveSessions(at = now()): AgentActivityLiveSessionsProjection {
        type MutableIdentity = {
            sessionId: string;
            state: AgentActivityLiveState;
            lastActivityAt: number;
            provider: string | null;
            model: string | null;
            role: string | null;
            clientSurface: ClientSurface | null;
        };
        const grouped = new Map<string, MutableIdentity>();
        const attributionTimes = new Map<string, { provider: number; model: number; role: number }>();
        let unattributedLiveActivityCount = 0;
        const liveActivities = listLive({}, at);
        // An execution only the admission authority reports is live, but this
        // tracker holds no session record to describe it with.
        const described = new Set(liveActivities.map(({ subject }) => subjects.get(subject)?.managedSubject ?? subject));
        unattributedLiveActivityCount += listExecuting(at).filter(({ subject }) => !described.has(subject)).length;
        for (const activity of liveActivities) {
            const sessionId = safeAutoDevelopmentSessionId(activity.sessionId);
            if (!sessionId) {
                unattributedLiveActivityCount += 1;
                continue;
            }
            const current = grouped.get(sessionId);
            // Use the newest activity for the state summary. If records share a
            // timestamp, lexical state order makes the result independent of map
            // insertion order.
            if (
                !current ||
                activity.updatedAt > current.lastActivityAt ||
                (activity.updatedAt === current.lastActivityAt && activity.state < current.state)
            ) {
                grouped.set(sessionId, {
                    sessionId,
                    // listLive only returns LIVE_STATES. This summary deliberately does
                    // not widen to terminal/stale states which the source excludes.
                    state: activity.state as AgentActivityLiveState,
                    lastActivityAt: activity.updatedAt,
                    provider: current?.provider ?? null,
                    model: current?.model ?? null,
                    role: current?.role ?? null,
                    clientSurface: current?.clientSurface ?? activity.clientSurface ?? null
                });
            }
            const identity = grouped.get(sessionId)!;
            identity.clientSurface ??= activity.clientSurface ?? null;
            const times = attributionTimes.get(sessionId) ?? {
                provider: -1,
                model: -1,
                role: -1
            };
            const update = (field: "provider" | "model" | "role") => {
                const value = activity[field];
                if (value === null) return;
                if (
                    activity.updatedAt <= times[field] &&
                    (activity.updatedAt !== times[field] || (identity[field] !== null && value >= identity[field]!))
                ) {
                    return;
                }

                identity[field] = value;
                times[field] = activity.updatedAt;
            };
            update("provider");
            update("model");
            update("role");
            attributionTimes.set(sessionId, times);
        }
        const sorted: AgentActivityLiveSessionIdentity[] = Array.from(grouped.values()).sort((a, b) => compareStrings(a.sessionId, b.sessionId));
        return {
            identitiesObserved: sorted.slice(0, CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT),
            identifiedSessionCount: sorted.length,
            partial: sorted.length > CONTROL_API_LIVE_SESSION_IDENTITY_LIMIT,
            unattributedLiveActivityCount
        };
    }

    /**
  Count of subjects grouped by state, optionally filtered.
  */
    function countByState(filter: AgentActivityFilter = {}, at = now()): Record<string, number> {
        sweep(at);
        const counts = emptyStateCounts();
        for (const rec of subjects.values()) {
            if (!doesRecordMatch(rec, filter)) continue;
            counts[rec.state] = (counts[rec.state] ?? 0) + 1;
        }
        return counts;
    }

    /**
  Distinct `tag` values with at least one live record of `kind`.
  */
    function distinctTags({ kind }: { kind?: string } = {}, at = now()): string[] {
        sweep(at);
        const tags = new Set<string>();
        for (const rec of subjects.values()) {
            if (kind !== undefined && rec.kind !== kind) continue;
            if (!LIVE_STATES.has(rec.state)) continue;
            if (rec.tag !== null) tags.add(rec.tag);
        }
        return [...tags];
    }

    /**
  A status-shaped snapshot: totals, live count, and per-provider/per-model state breakdowns, for surfacing on /status.
  */
    function snapshot(at = now()) {
        sweep(at);
        const byProvider: StateCountsByKey = {};
        const byModel: StateCountsByKey = {};
        const byRole: StateCountsByKey = {};
        const byOrigin: StateCountsByKey = {};
        const byWorkspace: StateCountsByKey = {};
        for (const rec of subjects.values()) {
            // A held `subagent_slot` has no provider/model/role of its own -- it
            // would otherwise fall into the "unattributed" bucket of byRole/
            // byOrigin/byWorkspace and inflate them with bookkeeping, not agents.
            if (!AGENT_ACTIVITY_KINDS.includes(rec.kind)) continue;
            addStateCount(byProvider, rec.provider, rec.state, {
                skipMissing: true
            });
            addStateCount(byModel, rec.provider && rec.model ? `${rec.provider}/${rec.model}` : null, rec.state, { skipMissing: true });
            addStateCount(byRole, rec.role, rec.state);
            addStateCount(byOrigin, rec.origin, rec.state);
            addStateCount(byWorkspace, rec.workspace, rec.state);
        }
        const byState = countByState({}, at);
        return {
            ttlMs: effectiveTtlMs,
            // Agent-kind subjects only (see AGENT_ACTIVITY_KINDS); a held
            // subagent_slot is admission bookkeeping, not an agent, and must not
            // inflate this top-level total.
            total: Object.values(byState).reduce((sum, count) => sum + count, 0),
            live: listExecuting(at).length,
            byState,
            byProvider,
            byModel,
            byRole,
            byOrigin,
            byWorkspace
        };
    }

    function reset() {
        subjects.clear();
    }

    return {
        beginRequest,
        endRequest,
        finish,
        touch,
        noteSubagentWait,
        noteSubagentResolved,
        applyLifecycleEvent,
        observeNativeSession,
        didRecordNativeCodexTurnModel,
        listObservedTurns,
        nativeCodexActivityProjection,
        replaceNativeCodexActivity,
        nativeCodexEvidence,
        restoreNativeCodexEvidence,
        setObservedTurnsListener,
        getState,
        getRecord,
        sweep,
        hasLiveChildren,
        countLive,
        listLive,
        listExecuting,
        setRunningAgentsSource,
        listLiveSessions,
        countByState,
        distinctTags,
        snapshot,
        reset
    };
}

export type AgentActivityTracker = ReturnType<typeof createAgentActivityTracker>;

/**
The Runtime's one live-session authority.

Every observer of a live session writes into this tracker: the Router's
native-session intake records the sessions a host runs on its own, and the
XACPX session manager records the sessions AutoDev runs through ACP or an
opencli site. They share one tracker so the Control API's `liveSessions`
projection -- and with it the Console's live-session table -- cannot disagree
about which sessions are running.

The tracker is a process-wide instance on purpose: a session is live for as
long as any part of the Runtime is still serving it, and a per-caller tracker
would report a session that one observer knows about as absent from the
other.
*/
export const AGENT_ACTIVITY_TTL_MS = resolveAgentActivityTtlMs();

export const agentActivity = createAgentActivityTracker({
    ttlMs: AGENT_ACTIVITY_TTL_MS
});
