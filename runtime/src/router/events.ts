import {
    type AllocationCandidateVerdict,
    type ClientSurface,
    isClientOwnBuild,
    isClientSurface,
    isClientVersion,
    type NativeInvocationMarker,
    nativeInvocationMarkerSchema,
    type NativeOperationCategory,
    nativeOperationCategorySchema,
    SIGN_IN_REQUIRED_FAILURE_CLASS
} from "@simulatorlife/autodev-core";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import {
    isProviderRequestUnsupported,
    isProviderToolChannelUnavailable,
    providerSignInRequiredMessage
} from "@simulatorlife/autodev-runtime/shared/provider-http";

export type ProviderFailureClass =
    | "session_limit"
    | "quota_exhausted"
    | "throttled"
    | "capacity"
    | "timeout"
    | "unavailable"
    | "invalid_model"
    | "model_unavailable"
    | "authentication"
    | typeof SIGN_IN_REQUIRED_FAILURE_CLASS
    | "unsupported_request"
    | "tool_channel_unavailable"
    | "upstream_error"
    | "request_error";

export interface WorkspaceInput {
    key?: string | null | undefined;
    cwd?: string | null | undefined;
    [key: string]: unknown;
}

export interface RouterEvent {
    schema: "autodev-router-event-v1";
    timestamp: string;
    routerInstanceId: string;
    requestId: string | null;
    /**
  The Codex thread the request came from, when the caller named one.
  */
    thread: string | null;
    /**
  Canonical live-agent identity; differs from thread for delegated threads.
  */
    activitySubject?: string | null;
    /**
  The Codex client surface that originated the request, when observed.
  */
    clientSurface?: ClientSurface | null;
    /**
  The exact client version observed for `clientSurface`, when the build
  identifies the client itself. The raw header is never kept.
  */
    clientVersion?: string;
    phase: string;
    role: string | null;
    /**
  Where the request came from: the root thread ("orchestrator"), a child
  thread ("subagent") or an unidentified caller ("direct"). Persisted so a
  replay after a restart attributes a roleless child-thread request the same
  way the live event did.
  */
    origin: string | null;
    requestedModel: string | null | undefined;
    provider: string | null | undefined;
    model: string | null | undefined;
    workspace: string | null;
    workspaceBindingObserved?: true;
    turnBoundary?: NativeInvocationMarker;
    operationCategory?: NativeOperationCategory;
    cwd: string | null;
    outcome: string | null;
    status: number | null;
    failureClass: string | null;
    denialReason: string | null;
    spawnFailureReason: string | null;
    elapsedMs: number | null;
    toolCalls: number;
    errorName: string | null;
    errorCode: string | null;
    syscall: string | null;
    selection: string | null;
    /**
  The candidates the routing policy walked for this request: every provider
  it refused before the one it chose, each with the reason it was refused.

  The event is the request's own record, so it carries the decision that
  produced it: a reader who sees which provider served the request can also
  see which providers were refused and why, without reading the allocation
  telemetry or asking the Control API.
  */
    allocation: readonly AllocationCandidateVerdict[];
    normalizedItemIds: number;
    droppedReasoningItems: number;
}

export interface RecordRouterEventInput {
    phase: string;
    requestId?: string | null | undefined;
    thread?: string | null | undefined;
    /**
  Canonical live-agent identity used for active-session joins.
  */
    activitySubject?: string | null | undefined;
    /**
  Observed Codex client surface for this request, if any.
  */
    clientSurface?: ClientSurface | null | undefined;
    /**
  Observed client version for `clientSurface`, if the request reported one.
  */
    clientVersion?: string | null | undefined;
    role?: string | null | undefined;
    requestedModel?: string | null | undefined;
    provider?: string | null | undefined;
    model?: string | null | undefined;
    workspace?: string | WorkspaceInput | null | undefined;
    workspaceBindingObserved?: true;
    turnBoundary?: NativeInvocationMarker | null | undefined;
    operationCategory?: NativeOperationCategory | null | undefined;
    cwd?: string | null | undefined;
    outcome?: string | null | undefined;
    status?: number | null | undefined;
    failureClass?: string | null | undefined;
    denialReason?: string | null | undefined;
    spawnFailureReason?: string | null | undefined;
    elapsedMs?: number | null | undefined;
    toolCalls?: number | undefined;
    errorName?: string | null | undefined;
    errorCode?: string | null | undefined;
    syscall?: string | null | undefined;
    origin?: string | null | undefined;
    selection?: string | null | undefined;
    allocation?: readonly AllocationCandidateVerdict[] | undefined;
    normalizedItemIds?: number | undefined;
    droppedReasoningItems?: number | undefined;
}

const SESSION_LIMIT_PATTERN = /session.?limit|session.*(?:exhaust|capacity)|concurrent session/i;
const QUOTA_EXHAUSTED_PATTERN = /quota|credit|billing|usage.?limit|usage exhausted|insufficient.*(?:fund|quota)/i;
const THROTTLED_PATTERN = /rate.?limit|weekly.?limit|throttl|too many requests/i;
const CAPACITY_PATTERN = /high.?demand|overloaded|capacity/i;
const TIMEOUT_PATTERN = /timeout|timed.?out/i;
const UNAVAILABLE_PATTERN = /temporarily unavailable|unavailable/i;
// Also matches the bridges' structured `"code":"invalid_model"`.
export const INVALID_MODEL_PATTERN = /invalid[ _]model|model name.*(?:invalid|not found)|unknown model/i;

export function isRequestRefusalClass(failureClass: string | null | undefined): boolean {
    return failureClass != null && ["unsupported_request", "invalid_model", "model_unavailable"].includes(failureClass);
}

/**
The statuses of an upstream that did not answer: the standard gateway ones, and
the ones Cloudflare answers with for an origin it could not reach.
*/
const UNREACHABLE_UPSTREAM_STATUSES: ReadonlySet<number> = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);

export function classifyProviderFailure(status: number, body: unknown = ""): ProviderFailureClass {
    const text = String(body ?? "");
    // A route whose tool channel could not carry out the turn is its own case: it
    // is neither a refusal of the request nor a broken provider, and the chain
    // moves on while the provider cools down briefly.
    if (isProviderToolChannelUnavailable(text)) return "tool_channel_unavailable";
    // A route that cannot serve this request is not a broken provider: the
    // router moves to the next candidate and leaves the provider healthy.
    if (isProviderRequestUnsupported(text)) return "unsupported_request";
    // A provider whose account must be signed in again waits for the operator;
    // its message may mention availability, so it is read before the patterns.
    if (providerSignInRequiredMessage(text) !== null) return SIGN_IN_REQUIRED_FAILURE_CLASS;
    // A model the provider rejects is the most specific diagnosis: its message
    // may still mention quotas or availability in passing.
    if (INVALID_MODEL_PATTERN.test(text)) return "invalid_model";
    if (SESSION_LIMIT_PATTERN.test(text)) return "session_limit";
    if (QUOTA_EXHAUSTED_PATTERN.test(text)) return "quota_exhausted";
    if (status === 429 || THROTTLED_PATTERN.test(text)) return "throttled";
    if (CAPACITY_PATTERN.test(text)) return "capacity";
    if (status === 408 || TIMEOUT_PATTERN.test(text)) return "timeout";
    if (UNREACHABLE_UPSTREAM_STATUSES.has(status) || UNAVAILABLE_PATTERN.test(text)) return "unavailable";
    if ([401, 403].includes(status)) return "authentication";
    if (typeof status === "number" && status >= 500) return "upstream_error";
    return "request_error";
}

export interface RouterEventRecorderOptions {
    maxRecentEvents?: number | undefined;
    routerInstanceId?: string | undefined;
    logger?: ((event: RouterEvent) => void) | null | undefined;
    resolveOrigin?: ((role: string | null | undefined) => string | null | undefined) | undefined;
    onEvent?: ((event: RouterEvent, input: RecordRouterEventInput) => void) | undefined;
}

/**
A client version is recorded only beside its surface, only when bounded, and
only when the build identifies the client itself: an app that embeds the
Codex core reports the core's build, which is engine evidence.
*/
function observedClientVersion(clientSurface: ClientSurface | null, version: string | null | undefined): string | null {
    return isClientOwnBuild(clientSurface, "http_user_agent") && isClientVersion(version) ? version : null;
}

function observedTurnBoundary(value: NativeInvocationMarker | null | undefined): NativeInvocationMarker | null {
    return value != null && nativeInvocationMarkerSchema.safeParse(value).success ? value : null;
}

function observedOperationCategory(value: NativeOperationCategory | null | undefined): NativeOperationCategory | null {
    return value != null && nativeOperationCategorySchema.safeParse(value).success ? value : null;
}

export class RouterEventRecorder {
    private readonly recentEvents: Array<RouterEvent | undefined> = [];
    private readonly ring = { head: 0, count: 0 };
    // Router identity for each in-flight request. Event call sites know the
    // request id, while the entry point knows both the raw Codex thread and its
    // canonical activity subject. Bounded, oldest first.
    private readonly requestIdentities = new Map<
        string,
        {
            thread: string | null;
            activitySubject: string | null;
            clientSurface: ClientSurface | null;
        }
    >();
    private readonly maxRecentEvents: number;
    private readonly routerInstanceId: string;
    private readonly logger: ((event: RouterEvent) => void) | null;
    private readonly resolveOrigin?: ((role: string | null | undefined) => string | null | undefined) | undefined;
    private readonly onEventListener?: ((event: RouterEvent, input: RecordRouterEventInput) => void) | undefined;

    constructor(options: RouterEventRecorderOptions = {}) {
        const rawMaxEvents = process.env.CODEX_ROUTER_MAX_RECENT_EVENTS ?? "100";
        const rawMax = options.maxRecentEvents ?? (rawMaxEvents ? Math.trunc(Number(rawMaxEvents)) : NaN);
        this.maxRecentEvents = Math.max(1, Number.isFinite(rawMax) ? rawMax : 100);
        this.routerInstanceId = options.routerInstanceId ?? "router-event-recorder";
        this.logger = options.logger === undefined ? (event) => writeErrorLine(JSON.stringify(event)) : options.logger;
        this.resolveOrigin = options.resolveOrigin;
        this.onEventListener = options.onEvent;
    }

    get length(): number {
        return this.ring.count;
    }

    getRecentEvents(isReversed = false): RouterEvent[] {
        const result: RouterEvent[] = [];
        if (this.ring.count === 0) return result;
        const firstCount = Math.min(this.ring.count, this.maxRecentEvents - this.ring.head);
        const secondCount = this.ring.count - firstCount;
        if (isReversed) {
            for (let index = secondCount - 1; index >= 0; index -= 1) {
                result.push(this.recentEvents[index]!);
            }
            for (let index = this.ring.head + firstCount - 1; index >= this.ring.head; index -= 1) {
                result.push(this.recentEvents[index]!);
            }
        } else {
            for (let index = this.ring.head; index < this.ring.head + firstCount; index += 1) {
                result.push(this.recentEvents[index]!);
            }
            for (let index = 0; index < secondCount; index += 1) {
                result.push(this.recentEvents[index]!);
            }
        }
        return result;
    }

    clear(): void {
        this.recentEvents.length = 0;
        this.ring.head = 0;
        this.ring.count = 0;
        this.requestIdentities.clear();
    }

    restore(events: unknown[]): void {
        this.clear();
        if (!Array.isArray(events)) return;
        const valid = events
            .filter((event): event is RouterEvent => event !== null && typeof event === "object")
            .map((event) => {
                if (!Object.hasOwn(event, "clientSurface") && !Object.hasOwn(event, "clientVersion")) return event;
                if (isClientSurface(event.clientSurface)) {
                    if (event.clientVersion === undefined) return event;
                    if (isClientOwnBuild(event.clientSurface, "http_user_agent") && isClientVersion(event.clientVersion)) return event;
                    const { clientVersion: _discardedVersion, ...rest } = event;
                    return rest as RouterEvent;
                }
                const { clientSurface: _discardedSurface, clientVersion: _discardedVersion, ...rest } = event;
                return rest as RouterEvent;
            });
        const kept = valid.slice(-this.maxRecentEvents);
        this.recentEvents.push(...kept);
        this.ring.count = kept.length;
    }

    noteRequestIdentity(requestId: string, thread: string | null, activitySubject: string, clientSurface: ClientSurface | null = null): void {
        const validSurface = isClientSurface(clientSurface) ? clientSurface : null;
        if (!thread && !activitySubject && !validSurface) return;
        this.requestIdentities.delete(requestId);
        this.requestIdentities.set(requestId, {
            thread,
            activitySubject,
            clientSurface: validSurface
        });
        while (this.requestIdentities.size > 4096) {
            const oldest = this.requestIdentities.keys().next().value;
            if (oldest === undefined) break;
            this.requestIdentities.delete(oldest);
        }
    }

    record(input: RecordRouterEventInput): RouterEvent {
        const timestamp = new Date().toISOString();
        const requestIdentity = input.requestId ? this.requestIdentities.get(input.requestId) : undefined;
        const activitySubject = input.activitySubject ?? requestIdentity?.activitySubject ?? null;
        const rawClientSurface = input.clientSurface === undefined ? (requestIdentity?.clientSurface ?? null) : input.clientSurface;
        const clientSurface = isClientSurface(rawClientSurface) ? rawClientSurface : null;
        const clientVersion = observedClientVersion(clientSurface, input.clientVersion);
        const rawWorkspace = input.workspace;
        let workspaceKey: string | null = null;
        let cwd: string | null = input.cwd ?? null;

        if (typeof rawWorkspace === "string") {
            workspaceKey = rawWorkspace;
        } else if (rawWorkspace && typeof rawWorkspace === "object") {
            workspaceKey = rawWorkspace.key ?? null;
            cwd = (rawWorkspace.cwd as string | undefined) ?? cwd;
        }

        const effectiveOrigin = input.origin ?? (this.resolveOrigin ? this.resolveOrigin(input.role) : null) ?? null;
        const effectiveRole = input.role ?? (effectiveOrigin === "orchestrator" ? "orchestrator" : null);
        const turnBoundary = observedTurnBoundary(input.turnBoundary);
        const operationCategory = observedOperationCategory(input.operationCategory);

        const event: RouterEvent = {
            schema: "autodev-router-event-v1",
            timestamp,
            routerInstanceId: this.routerInstanceId,
            requestId: input.requestId ?? null,
            ...(activitySubject && { activitySubject }),
            ...(clientSurface && { clientSurface }),
            ...(clientVersion && { clientVersion }),
            thread: input.thread ?? requestIdentity?.thread ?? null,
            phase: input.phase,
            role: effectiveRole,
            origin: effectiveOrigin,
            requestedModel: input.requestedModel,
            provider: input.provider,
            model: input.model,
            workspace: workspaceKey,
            ...(input.workspaceBindingObserved && { workspaceBindingObserved: true }),
            ...(turnBoundary && { turnBoundary }),
            ...(operationCategory && { operationCategory }),
            cwd,
            outcome: input.outcome ?? null,
            status: input.status ?? null,
            failureClass: input.failureClass ?? null,
            denialReason: input.denialReason ?? null,
            spawnFailureReason: input.spawnFailureReason ?? null,
            elapsedMs: input.elapsedMs ?? null,
            toolCalls: input.toolCalls ?? 0,
            errorName: input.errorName ?? null,
            errorCode: input.errorCode ?? null,
            syscall: input.syscall ?? null,
            selection: input.selection ?? null,
            allocation: input.allocation ?? [],
            normalizedItemIds: input.normalizedItemIds ?? 0,
            droppedReasoningItems: input.droppedReasoningItems ?? 0
        };

        pushRecentEvent(this.recentEvents, this.maxRecentEvents, event, this.ring);

        if (this.onEventListener) {
            try {
                this.onEventListener(event, input);
            } catch (error) {
                writeErrorLine("Error in onEvent listener:", error);
            }
        }

        if (this.logger) {
            try {
                this.logger(event);
            } catch {
                /*
        best effort logging
        */
            }
        }

        return event;
    }
}

function pushRecentEvent(
    recentEvents: Array<RouterEvent | undefined>,
    maxRecentEvents: number,
    event: RouterEvent,
    state: { head: number; count: number }
): void {
    if (state.count < maxRecentEvents) {
        let slot = state.head + state.count;
        if (slot >= maxRecentEvents) slot -= maxRecentEvents;
        recentEvents[slot] = event;
        state.count += 1;
    } else {
        recentEvents[state.head] = event;
        state.head = state.head + 1 < maxRecentEvents ? state.head + 1 : 0;
    }
}

const routerEventRecorderHolder: { recorder: RouterEventRecorder | null } = { recorder: null };

export function getDefaultRouterEventRecorder(): RouterEventRecorder {
    if (!routerEventRecorderHolder.recorder) {
        routerEventRecorderHolder.recorder = new RouterEventRecorder();
    }
    return routerEventRecorderHolder.recorder;
}

export function setDefaultRouterEventRecorder(recorder: RouterEventRecorder | null): void {
    routerEventRecorderHolder.recorder = recorder;
}

export function recordRouterEvent(input: RecordRouterEventInput): RouterEvent {
    return getDefaultRouterEventRecorder().record(input);
}

/**
Attribute later request events to both the raw thread and canonical subject.
*/
export function noteRequestIdentity(
    requestId: string,
    thread: string | null,
    activitySubject: string,
    clientSurface: ClientSurface | null = null
): void {
    getDefaultRouterEventRecorder().noteRequestIdentity(requestId, thread, activitySubject, clientSurface);
}

export function getRecentRouterEvents(isReversed = false): RouterEvent[] {
    return getDefaultRouterEventRecorder().getRecentEvents(isReversed);
}

export function resetRouterEvents(): void {
    getDefaultRouterEventRecorder().clear();
}

export function restoreRecentRouterEvents(events: unknown[]): void {
    getDefaultRouterEventRecorder().restore(events);
}
