/**
AutoDev's `xacpx` / ACP orchestration and session-pinning layer.

AutoDev Router retains sole authority for role -> tier -> provider/model/effort
allocation, concurrency admission, and request-outcome cooldowns. Each session
pins strictly to one provider at creation (no mid-session cross-provider hops),
letting each autonomous CLI manage its own context window and native compaction.

Every turn the manager executes is reported through one `XacpxTurnEventSink`
(started, then completed or failed), so the Runtime observes agent turns --
their telemetry and the commits they made -- without `/responses` proxying.
*/

import { randomUUID } from "node:crypto";
import { closeSync } from "node:fs";
import path from "node:path";

import { type ActiveSession, AGENT_METHODS } from "@agentclientprotocol/sdk";
import {
    type ClientSurface,
    clientSurfaceFromCoordinatorSession,
    isClientVersion,
    persistedClientVersionForSurface,
    type ProviderRoutingIntent
} from "@simulatorlife/autodev-core";
import { buildAcpProviderLaunchSpec } from "@simulatorlife/autodev-runtime/acp/provider-profiles";
import { agentActivity, type AgentActivityTracker } from "@simulatorlife/autodev-runtime/agents";
import { COOLDOWNS } from "@simulatorlife/autodev-runtime/router/cooldown";
import {
    AllocationAttemptRejected,
    type Candidate,
    type ExcludedCandidates,
    type ManagedExecutorBinding,
    ManagedTurnAdmissionDenied,
    type ManagedTurnLease,
    NO_EXCLUDED_CANDIDATES,
    providerAllocationLimitReason,
    providerModelKey,
    type RoutingPolicy
} from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { type AgentLaunchStage, recordAgentLaunchStage } from "@simulatorlife/autodev-runtime/router/telemetry";
import type { AcpProviderId } from "@simulatorlife/autodev-runtime/shared/acp-executors";
import { hasRoleContract } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { classifyCliLimit, LIMIT_SOURCE_REPORTED } from "@simulatorlife/autodev-runtime/shared/provider-limits";
import { roleSystemPrompt } from "@simulatorlife/autodev-runtime/shared/role-skills";

import { opencliRefusalFailureClass } from "../providers/opencli-readiness.ts";
import {
    cancelOpencliRoleTurn,
    isOpencliProvider,
    type OpencliExecutionLookupResult,
    OpencliRoleTurnRejected,
    type OpencliRunner,
    queryOpencliRoleTurn,
    runOpencliRoleTurn
} from "../providers/opencli-role.ts";
import { OpencliCommandError } from "../providers/opencli-turn.ts";
import { writeAndSyncPrivateRecord } from "../shared/private-record.ts";
import {
    ACP_CANCEL_GRACE_MS,
    acpErrorDetail,
    acpPlanExecutor,
    acpPromptFailure,
    AcpSessionCleanupFailure,
    AcpStartupRejected,
    type AcpTransportFactory,
    AcpTurnFailure,
    classifyAcpError,
    isAntigravityQuotaBanner,
    type LiveAcpSessionHandle,
    type LiveOpencliSessionHandle,
    managedTurnAllocationFailure,
    NON_COOLDOWN_FAILURE_CLASSES,
    type PinnedSessionRecord,
    type PlanSessionRequest,
    PROGRESS_REPORT_INTERVAL_MS,
    type SessionDispatchPlan,
    type SessionTurnResult,
    turnFailureClass,
    type TurnProgressObserver,
    verifyAcpTurnCompletion,
    XACPX_STUCK_AFTER_MS,
    type XacpxTurnEvent,
    type XacpxTurnEventSink,
    type XacpxTurnProgress,
    type XacpxTurnUsage
} from "./acp-errors.ts";
import { delegatedWorkspaceRoot, validateDelegatedRole, validateDelegatedWorkspace } from "./acp-permissions.ts";
import { closeLiveAcpSession, connectLiveAcpSession, defaultAcpTransportFactory, disposeAcpClient } from "./acp-session-connect.ts";
import type { AcpCompactionUpdate } from "./compaction.ts";
import {
    ACP_EXECUTOR_SETTLED,
    appendExecutorDiagnostic,
    type ExecutorAttribution,
    ExecutorStartFailure,
    type ExecutorTicket
} from "./executor-supervisor.ts";
import { FRESH_CODEX_TURN_ORIGIN } from "./native-codex-origin.ts";
import {
    buildOpencliDispatchPlan,
    executeOpencliAdmittedTurn,
    type OpencliTurnExecutionState,
    withdrawUnpresentedRoleBinding
} from "./opencli-session-runner.ts";
import type { AcpPinLedgerPublisher } from "./pin-ledger.ts";
import type { AcpToolActivityCollector, TurnToolProgress } from "./tool-activity.ts";

export type {
    AcpTransportConnection,
    AcpTransportFactory,
    PinnedSessionRecord,
    PlanSessionRequest,
    SessionDispatchPlan,
    SessionTurnResult,
    XacpxBinaries,
    XacpxTurnEvent,
    XacpxTurnEventSink,
    XacpxTurnProgress,
    XacpxTurnUsage
} from "./acp-errors.ts";

interface ActiveTurn {
    readonly controller: AbortController;
    readonly settled: Promise<void>;
    readonly onProgress: TurnProgressObserver | undefined;
    readonly onAdmission: (() => void) | undefined;
    progress: XacpxTurnProgress | null;
    lastReportedAt: number;
    observedProviderUpdate: boolean;
    toolProgress: () => TurnToolProgress | null;
}

type TurnEventMetadata = Pick<
    XacpxTurnEvent,
    | "turnId"
    | "sessionId"
    | "parentSessionId"
    | "provider"
    | "model"
    | "role"
    | "cwd"
    | "transport"
    | "clientSurface"
    | "clientVersion"
    | "allocation"
>;

type AcpTurnUpdateMessage = Awaited<ReturnType<ActiveSession["nextUpdate"]>>;

/**
The text an agent sent during one turn.

The model's messages carry a message id. Text without one is the CLI's own
notice (a sign-in reminder, a configuration warning), so it is no part of the
answer once the model has one. An agent that identifies no message sends its
answer that way.
*/
class AcpTurnText {
    private identified = "";
    /**
    Everything the agent sent, notices included: what a failure is diagnosed from.
    */
    all = "";

    add(text: string, isIdentified: boolean): void {
        this.all += text;
        if (isIdentified) this.identified += text;
    }

    get answer(): string {
        return this.identified || this.all;
    }
}

type TurnToolObserver = Pick<ReturnType<AcpToolActivityCollector["startTurn"]>, "observe" | "observeOutput">;

function acpTurnUpdates(session: ActiveSession): AsyncIterable<AcpTurnUpdateMessage> {
    return {
        [Symbol.asyncIterator]() {
            return {
                async next(): Promise<IteratorResult<AcpTurnUpdateMessage, undefined>> {
                    const message = await session.nextUpdate();
                    if (message.kind === "stop") return { done: true, value: undefined };
                    return { done: false, value: message };
                }
            };
        }
    };
}

/** Keep the SDK's single update consumer: collect the turn's text and project
only bounded, content-free execution milestones. */
function observeAcpTurnUpdate(
    message: AcpTurnUpdateMessage,
    observe: (summary: string) => void,
    onCompaction: (update: AcpCompactionUpdate) => void,
    tools: TurnToolObserver,
    turnText: AcpTurnText
): void {
    if (message.kind === "stop") return;
    const update = message.update;
    switch (update.sessionUpdate) {
        case "agent_message_chunk": {
            const isIdentified = Boolean(update.messageId);
            tools.observeOutput(isIdentified ? "identified" : "unidentified");
            observe("Provider producing response");
            if (update.content.type === "text") turnText.add(update.content.text, isIdentified);
            return;
        }
        case "agent_thought_chunk": {
            tools.observeOutput("reasoning");
            observe("Provider reasoning");
            return;
        }
        case "tool_call": {
            tools.observe(update);
            observe("Provider reported a tool call");
            return;
        }
        case "tool_call_update": {
            tools.observe(update);
            observe("Provider reported a tool update");
            return;
        }
        case "plan": {
            observe("Provider updated its plan");
            return;
        }
        case "compaction_update":
        case "compaction_summary_chunk": {
            // The agent owns the context it compacts and reports the
            // compaction through its session. The report is the evidence the
            // Runtime publishes; it is not the agent's work, so it adds
            // nothing to the turn's text.
            onCompaction(update);
            break;
        }
        default:
        // Configuration and presentation notifications are not evidence of work.
    }
}

async function readAcpTurnText(
    session: ActiveSession,
    observe: (summary: string) => void,
    onCompaction: (update: AcpCompactionUpdate) => void,
    tools: TurnToolObserver,
    turnText: AcpTurnText
): Promise<void> {
    for await (const message of acpTurnUpdates(session)) {
        observeAcpTurnUpdate(message, observe, onCompaction, tools, turnText);
    }
}

function reportedTokenCount(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
The prompt's total tokens, as the agent's own numbers describe them.

An ACP agent reports its prompt as a partition: the uncached input, the
cache reads and the cache writes are separate counts, and the total it
reports is the sum of every token type it counted. The Runtime publishes
the prompt's total as the input tokens, because a cache read is a subset
of the prompt: a count that is not a subset of anything is not a cache
read.

Which reading applies is the agent's own arithmetic, not an assumption
about the provider. An agent whose total equals its input plus its output
reported an input that already includes the cache. An agent whose total
also counts the cache reported the parts of its prompt separately, and
its prompt is their sum. An agent that reported no total is read by its
parts: cache counts that fit inside the input it reported are already
inside it.
*/
function reportedPromptTokens(
    input: number | null,
    cacheRead: number | null,
    cacheWrite: number | null,
    output: number | null,
    total: number | null
): number | null {
    if (input === null) {
        const cachedOnly = (cacheRead ?? 0) + (cacheWrite ?? 0);
        return cachedOnly > 0 ? cachedOnly : null;
    }
    const cached = (cacheRead ?? 0) + (cacheWrite ?? 0);
    const parts = input + cached;
    if (total !== null && output !== null) {
        if (total <= input + output) return input;
        if (total >= input + output + cached) return parts;
    }
    return cached <= input ? input : parts;
}

/**
The turn usage an ACP agent reported in its prompt response (an unstable
ACP field many agents omit), or null when it reported none.

The input tokens are the prompt's total and the cache reads and the cache
writes are the parts of that prompt the provider served from its cache and
wrote to it, which is the shape the Usage surface reads: a cache-read rate
is the cached share of the prompt.

A submitted prompt is never empty, so a prompt of zero tokens is not a
measurement. It is how an agent fills in the field when its model API sent
no usage (MiniMax Code hosting a model API) or when the turn ended before
any model call settled. Its prompt counts are therefore unreported, and so
is a zero output beside them.
*/
function reportedTurnUsage(response: object): XacpxTurnUsage | null {
    const usage: unknown = "usage" in response ? response.usage : null;
    if (!usage || typeof usage !== "object") return null;
    const fields = usage as Record<string, unknown>;
    const cacheRead = reportedTokenCount(fields.cachedReadTokens);
    const cacheWrite = reportedTokenCount(fields.cachedWriteTokens);
    const output = reportedTokenCount(fields.outputTokens);
    const input = reportedPromptTokens(reportedTokenCount(fields.inputTokens), cacheRead, cacheWrite, output, reportedTokenCount(fields.totalTokens));
    const reported: XacpxTurnUsage =
        input === 0
            ? { input: null, output: output === 0 ? null : output, cacheRead: null, cacheWrite: null }
            : { input, output, cacheRead, cacheWrite };
    return reported.input === null && reported.output === null && reported.cacheRead === null && reported.cacheWrite === null ? null : reported;
}

/**
Report only typed admission denials; an unconfirmed reservation is not a denial or a launch.
*/
function describeProviderAdmissionFailure(candidate: string, error: unknown): { isDenied: boolean; summary: string } {
    if (error instanceof ManagedTurnAdmissionDenied || error instanceof AllocationAttemptRejected) {
        return { isDenied: true, summary: `Provider admission denied: ${candidate} (${error.reason})` };
    }
    return { isDenied: false, summary: `Provider admission unconfirmed: ${candidate}` };
}

/**
In-memory registry pinning each session to its chosen provider and enforcing
role/provider eligibility boundaries.

Eligibility is a capability question, never a transport question: a provider
serves a role when its transport can reach that role's MCP surface, and the
orchestrator tier additionally requires the canonical XACPX delegation path.
*/
export class XacpxSessionManager {
    private readonly pins = new Map<string, PinnedSessionRecord>();
    private readonly liveSessions = new Map<string, LiveAcpSessionHandle>();
    private readonly opencliSessions = new Map<string, LiveOpencliSessionHandle>();
    private readonly policy: RoutingPolicy;
    private readonly eventSink: XacpxTurnEventSink | null;
    private readonly acpTransportFactory: AcpTransportFactory;
    private readonly opencliRunner: OpencliRunner;
    private readonly opencliReconciler: (executionId: string, options?: { readonly cancel?: boolean }) => Promise<OpencliExecutionLookupResult>;
    private readonly pinLedger: AcpPinLedgerPublisher | null;
    private readonly closingSessions = new Map<string, Promise<boolean>>();
    private readonly activeTurns = new Map<string, ActiveTurn>();
    private readonly uncertainCoordinatorCleanup = new Set<string>();
    private readonly uncertainWorkerCleanup = new Map<string, string>();
    private readonly recoveryTicketFactories = new Map<
        string,
        (attribution: Omit<ExecutorAttribution, "taskId">, executionId?: string) => ExecutorTicket
    >();

    /**
  The client surface each session was started from, kept for the life of the
  session so a delegated child inherits the surface of the session that
  delegated it.
  */
    private readonly clientSurfaces = new Map<string, ClientSurface>();

    /**
  The build each session's client reported about itself, kept for the life
  of the session so a delegated child inherits the build of the session that
  delegated it.
  */
    private readonly clientVersions = new Map<string, string>();

    private readonly activityTracker: AgentActivityTracker;

    constructor(options?: {
        readonly policy?: RoutingPolicy;
        readonly eventSink?: XacpxTurnEventSink | null;
        readonly acpTransportFactory?: AcpTransportFactory;
        readonly opencliRunner?: OpencliRunner;
        readonly opencliReconciler?: (executionId: string, options?: { readonly cancel?: boolean }) => Promise<OpencliExecutionLookupResult>;
        readonly pinLedger?: AcpPinLedgerPublisher | null;
        readonly activityTracker?: AgentActivityTracker;
    }) {
        this.policy = options?.policy ?? ROUTING_POLICY;
        this.eventSink = options?.eventSink ?? null;
        this.acpTransportFactory = options?.acpTransportFactory ?? defaultAcpTransportFactory;
        this.opencliRunner = options?.opencliRunner ?? runOpencliRoleTurn;
        this.opencliReconciler =
            options?.opencliReconciler ??
            ((executionId, reconcileOptions) => (reconcileOptions?.cancel ? cancelOpencliRoleTurn(executionId) : queryOpencliRoleTurn(executionId)));
        this.pinLedger = options?.pinLedger ?? null;
        this.activityTracker = options?.activityTracker ?? agentActivity;
    }

    private recoveryTicket(
        session: PinnedSessionRecord,
        transport: ExecutorAttribution["transport"],
        executionId?: string
    ): ExecutorTicket | undefined {
        return session.parentSessionId
            ? this.recoveryTicketFactories.get(session.parentSessionId)?.(
                  {
                      workerSession: session.sessionId,
                      role: session.role,
                      provider: session.provider,
                      model: session.model,
                      transport
                  },
                  executionId
              )
            : undefined;
    }

    private settleRecoveryTicket(ticket: ExecutorTicket | undefined, source?: "acp" | "opencli", reason?: string): void {
        if (!ticket) return;
        writeAndSyncPrivateRecord(ticket.receipt, ACP_EXECUTOR_SETTLED);
        appendExecutorDiagnostic(ticket.diagnostics, {
            event: "settlement",
            at: new Date().toISOString(),
            outcome: "settled",
            ...(source !== undefined && { source }),
            ...(reason !== undefined && { reason })
        });
    }

    private closeRecoveryTicket(ticket: ExecutorTicket | undefined): void {
        if (!ticket) return;
        try {
            closeSync(ticket.receipt);
        } finally {
            if (ticket.diagnostics !== undefined) closeSync(ticket.diagnostics);
        }
    }

    private reportTurnProgress(sessionId: string, summary: string, isProviderUpdate = false): void {
        const turn = this.activeTurns.get(sessionId);
        if (!turn) return;
        const now = Date.now();
        const progress = { at: new Date(now).toISOString(), summary, tools: turn.toolProgress() };
        turn.progress = progress;
        const firstProviderUpdate = isProviderUpdate && !turn.observedProviderUpdate;
        turn.observedProviderUpdate = isProviderUpdate;
        if (isProviderUpdate) this.activityTracker.touch(sessionId, { timestamp: now });
        // Stream chunks can be numerous: keep latest evidence in memory but
        // checkpoint only bounded samples; phase transitions are always recorded.
        if (isProviderUpdate && !firstProviderUpdate && now - turn.lastReportedAt < PROGRESS_REPORT_INTERVAL_MS) return;
        turn.lastReportedAt = now;
        turn.onProgress?.(progress);
    }

    /**
  Whether a turn on this session has to start its executor: no live ACP
  session holds it and no OpenCLI conversation continues it.
  */
    private startsExecutor(sessionId: string): boolean {
        return !this.liveSessions.has(sessionId) && !this.opencliSessions.get(sessionId)?.conversationId;
    }

    /**
  The client surface a session was started from.

  A session keeps the surface it was first observed with: the caller's own
  ingress observation, else the surface of the session that delegated it,
  else the client namespace AutoDev gave the coordinator that owns it. A
  session with no source-confirmed surface stays unobserved; the provider
  that serves it never names the client.
  */
    private resolveClientSurface(sessionId: string, parentSessionId: string | null, observed: ClientSurface | null): ClientSurface | null {
        const persisted = this.pinLedger?.clientOrigin(sessionId)?.clientSurface;
        const known = this.clientSurfaces.get(sessionId) ?? persisted;
        if (known) {
            this.clientSurfaces.set(sessionId, known);
            return known;
        }
        const parentSurface = parentSessionId ? this.pinLedger?.clientOrigin(parentSessionId)?.clientSurface : undefined;
        const inherited = parentSessionId
            ? (this.clientSurfaces.get(parentSessionId) ?? parentSurface ?? clientSurfaceFromCoordinatorSession(parentSessionId))
            : null;
        const surface = observed ?? inherited;
        if (surface) this.clientSurfaces.set(sessionId, surface);
        return surface ?? null;
    }

    /**
  A session keeps the build its client reported: the caller's own ingress
  observation, else the build of the session that delegated it. A build
  that is not the client's own never enters this map, so a delegated
  child inherits the host that started the delegation and nothing else.

  A build the canonical pin ledger kept is evidence only for the surface
  that reported it: a pin can pair one client's build with another
  client's surface, and such a pair never lends its build to a session.
  */
    private resolveClientVersion(
        sessionId: string,
        parentSessionId: string | null,
        observed: Pick<PlanSessionRequest, "clientSurface" | "clientVersion">,
        surface: ClientSurface | null
    ): string | null {
        const persisted = persistedClientVersionForSurface(this.pinLedger?.clientOrigin(sessionId)?.clientVersion, surface)?.version ?? null;
        const known = this.clientVersions.get(sessionId) ?? persisted;
        if (known && surface) {
            this.clientVersions.set(sessionId, known);
            return known;
        }
        const parentOrigin = parentSessionId ? this.pinLedger?.clientOrigin(parentSessionId) : null;
        const parentSurface = parentSessionId
            ? (this.clientSurfaces.get(parentSessionId) ?? parentOrigin?.clientSurface ?? clientSurfaceFromCoordinatorSession(parentSessionId))
            : null;
        const parentVersion = parentSessionId
            ? (this.clientVersions.get(parentSessionId) ??
              persistedClientVersionForSurface(parentOrigin?.clientVersion, parentSurface)?.version ??
              null)
            : null;
        const inherited = surface !== null && parentSurface === surface ? parentVersion : null;
        const observedVersion =
            surface !== null && observed.clientSurface === surface && isClientVersion(observed.clientVersion) ? observed.clientVersion : null;
        const version = observedVersion ?? inherited;
        if (version) this.clientVersions.set(sessionId, version);
        return version ?? null;
    }

    /**
  The activity record's attribution for one session turn.

  A delegated child is tagged with the session that delegated it, so the
  parent can be seen waiting for its children, and its origin names the
  delegation rather than the transport: a child serves the session that
  spawned it whichever transport runs the turn.
  */
    private sessionAttribution(
        session: PinnedSessionRecord,
        transport: "acp" | "opencli",
        clientSurface: ClientSurface | null
    ): {
        readonly kind: string;
        readonly tag: string | null;
        readonly origin: string;
        readonly workspace: string;
        readonly sessionId: string;
        readonly provider: string;
        readonly model: string;
        readonly role: string;
        readonly clientSurface: ClientSurface | null;
    } {
        return {
            kind: "session",
            tag: session.parentSessionId,
            origin: session.parentSessionId ? "subagent" : transport,
            workspace: path.basename(session.cwd),
            sessionId: session.sessionId,
            provider: session.provider,
            model: session.model,
            role: session.role,
            clientSurface
        };
    }

    /**
  The turn started: the session is serving work now.
  */
    private beginSessionActivity(
        session: PinnedSessionRecord,
        transport: "acp" | "opencli",
        turnId: string,
        clientSurface: ClientSurface | null
    ): void {
        this.activityTracker.beginRequest(session.sessionId, {
            ...this.sessionAttribution(session, transport, clientSurface),
            requestId: turnId,
            isManagedExecution: true
        });
    }

    /**
  The turn ended. A session that stays pinned waits for the next turn of the
  client that started it, and a session whose children are still running waits
  for them instead; a failed turn ends the session's activity.
  */
    private endSessionActivity(session: PinnedSessionRecord, turnId: string, outcome: "success" | "failure"): void {
        if (outcome === "failure") {
            this.activityTracker.endRequest(session.sessionId, {
                requestId: turnId,
                outcome: "failure"
            });
            return;
        }
        const waitingForChildren = this.activityTracker.hasLiveChildren(session.sessionId);
        this.activityTracker.endRequest(session.sessionId, {
            requestId: turnId,
            // The session is pinned and alive: it waits for the next turn of the
            // client that started it, or for the children it delegated to.
            inputRequired: !waitingForChildren,
            hasActiveSubagents: waitingForChildren
        });
    }

    /**
  The session is closed: it is no longer live.
  */
    private finishSessionActivity(sessionId: string): void {
        this.activityTracker.finish(sessionId, {
            requestId: `closed:${sessionId}`
        });
    }

    private async executeTurnOnce(
        request: PlanSessionRequest,
        environment: NodeJS.ProcessEnv,
        signal: AbortSignal | undefined,
        excluded: ExcludedCandidates,
        isProvisional: boolean
    ): Promise<SessionTurnResult> {
        if (signal?.aborted) {
            throw new Error("Session turn cancelled before dispatch.");
        }
        // A turn that must start the session's executor is a launch attempt:
        // the first turn of a session, or one whose executor is gone.
        const launchKind = this.startsExecutor(request.sessionId) ? (request.parentSessionId ? "child" : "root") : null;
        const recordLaunch = (stage: AgentLaunchStage, session?: PinnedSessionRecord): void => {
            if (!launchKind) return;
            recordAgentLaunchStage({
                kind: launchKind,
                stage,
                role: session?.role ?? request.role,
                workspace: path.basename(session?.cwd ?? request.cwd),
                provider: session?.provider,
                model: session?.model,
                ...(stage === "rejected" && { reason: "dispatch_refused" })
            });
        };
        recordLaunch("attempted");
        let plan: SessionDispatchPlan;
        try {
            await this.policy.refreshManagedTransportReadiness(
                this.pins.get(request.sessionId)?.provider ?? request.routingConstraint?.provider ?? request.rootRoutingIntent?.provider
            );
            if (signal?.aborted) throw new Error("Session turn cancelled before dispatch.");
            plan = this.planDispatch(request, environment, excluded);
        } catch (error) {
            if (isProvisional) this.clearPinnedSession(request.sessionId);
            recordLaunch("rejected");
            throw error;
        }
        // Candidate selection is not provider dispatch: only the shared authority can admit it.
        const candidate = providerModelKey(plan.session.provider, plan.session.model);
        this.reportTurnProgress(request.sessionId, `Checking provider admission: ${candidate}`);
        let lease: ManagedTurnLease;
        const markAdmitted = () => this.activeTurns.get(request.sessionId)?.onAdmission?.();
        try {
            lease = await this.policy.reserveManagedTurn(
                plan.session,
                plan.session.role,
                plan.session.sessionId,
                plan.session.parentSessionId ?? plan.session.sessionId,
                plan.kind
            );
            markAdmitted();
        } catch (error) {
            // The capacity owner's own refusal reserved nothing. Any other
            // failure, such as a lost reply, may have left a reservation.
            const failure = describeProviderAdmissionFailure(candidate, error);
            if (!failure.isDenied) markAdmitted();
            if (isProvisional) this.clearPinnedSession(request.sessionId);
            recordLaunch("rejected", plan.session);
            // The turn never reached the site, so no conversation can present
            // the challenge this plan issued.
            withdrawUnpresentedRoleBinding(plan, environment);
            this.reportTurnProgress(request.sessionId, failure.summary);
            throw managedTurnAllocationFailure(plan.session, error, isProvisional);
        }
        let isSettled = true;
        let isSuccessful = false;
        try {
            if (signal?.aborted || this.pins.get(request.sessionId) !== plan.session || this.closingSessions.has(request.sessionId)) {
                if (isProvisional) this.clearPinnedSession(request.sessionId);
                throw new Error("Session turn cancelled or closed before dispatch.");
            }
            const result = await this.executeAdmittedTurn(request, plan, signal, isProvisional, recordLaunch, lease);
            isSuccessful = true;
            return result;
        } catch (error) {
            isSettled = !(error instanceof AcpSessionCleanupFailure) && !this.opencliSessions.get(request.sessionId)?.cleanupUncertain;
            throw error;
        } finally {
            // A challenge no conversation presented is a grant nobody used: a
            // turn that was refused, cancelled or served by another provider
            // leaves it behind, and a later conversation could still present
            // it. The turn that issued it withdraws it when it settles.
            withdrawUnpresentedRoleBinding(plan, environment);
            // Unknown cleanup retains the reservation, including after
            // generation retirement. A lost release response is not a retry.
            try {
                await lease.release(isSettled, isSuccessful);
            } catch {
                writeErrorLine("Managed turn admission release failed.");
            }
        }
    }

    private async acquireLiveAcpSession(
        request: PlanSessionRequest,
        plan: Extract<SessionDispatchPlan, { kind: "acp" }>,
        signal: AbortSignal | undefined,
        lease: ManagedTurnLease
    ): Promise<LiveAcpSessionHandle> {
        const existing = this.liveSessions.get(request.sessionId);
        if (existing && !existing.executorId && lease.bindExecutor) {
            throw new Error("Persistent ACP executor has no managed settlement identity.");
        }
        let binding: ManagedExecutorBinding | undefined;
        try {
            binding = await lease.bindExecutor?.(existing?.executorId);
        } catch (error) {
            // No executor runs before its settlement identity is bound, so a
            // failed bind is a turn that never started.
            throw new ExecutorStartFailure("Managed executor binding failed before the executor started.", { cause: error });
        }
        if (existing) return existing;

        this.reportTurnProgress(request.sessionId, "Starting ACP executor and negotiating session");
        const ticket = this.recoveryTicket(plan.session, "acp", binding?.id);
        let handle: LiveAcpSessionHandle;
        try {
            handle = await connectLiveAcpSession(
                request,
                plan.launch,
                this.acpTransportFactory,
                ticket,
                signal,
                (summary) => this.reportTurnProgress(request.sessionId, summary),
                binding
            );
        } finally {
            this.closeRecoveryTicket(ticket);
        }
        if (signal?.aborted) {
            try {
                await closeLiveAcpSession(handle);
            } catch (error) {
                throw new AcpSessionCleanupFailure(error);
            }
            signal.throwIfAborted();
        }
        this.liveSessions.set(request.sessionId, handle);
        this.pinLedger?.recordAcpSession(request.sessionId, handle.acpSessionId, handle.servedModel);
        return handle;
    }

    private async executeAcpAdmittedTurn(context: {
        readonly request: PlanSessionRequest;
        readonly plan: Extract<SessionDispatchPlan, { kind: "acp" }>;
        readonly signal: AbortSignal | undefined;
        readonly recordLaunch: (stage: AgentLaunchStage, session?: PinnedSessionRecord) => void;
        readonly lease: ManagedTurnLease;
        readonly turn: TurnEventMetadata;
        readonly markStarted: () => void;
        readonly recordUsage: (usage: XacpxTurnUsage | null) => void;
    }): Promise<SessionTurnResult> {
        const { request, plan, signal, recordLaunch, lease, turn, markStarted, recordUsage } = context;
        const handle = await this.acquireLiveAcpSession(request, plan, signal, lease);
        markStarted();
        lease.reportLifecycle("started");
        recordLaunch("started", plan.session);

        signal?.throwIfAborted();
        let cancelDeadline: NodeJS.Timeout | undefined;
        const onAbort = (): void => {
            this.reportTurnProgress(request.sessionId, "Cancellation requested; awaiting executor settlement");
            void this.cancelTransport(request.sessionId).catch(() => undefined);
            // Cooperative ACP cancellation is preferred. If the provider never
            // acknowledges it, close the SDK connection to reject pending reads
            // and let the existing supervised cleanup verify executor settlement.
            cancelDeadline = setTimeout(() => {
                handle.connection.close(new Error("ACP cancellation acknowledgement deadline elapsed."));
            }, ACP_CANCEL_GRACE_MS);
            cancelDeadline.unref();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        let promptResponse: Awaited<ReturnType<ActiveSession["prompt"]>>;
        const turnText = new AcpTurnText();
        const freshNativeOrigin = handle.promptSent ? undefined : handle.nativeCodexOrigin;
        const turnPrompt =
            !handle.promptSent && handle.injectSystemPromptOnFirstTurn && handle.systemPrompt.trim().length > 0
                ? `<system_instructions>\n${handle.systemPrompt.trim()}\n</system_instructions>\n\n${request.promptOrTask}`
                : request.promptOrTask;
        handle.promptSent = true;
        const toolActivity = handle.toolActivity.startTurn();
        const activeTurn = this.activeTurns.get(request.sessionId);
        if (activeTurn) activeTurn.toolProgress = toolActivity.progress;
        let isToolObservationComplete = false;
        try {
            this.reportTurnProgress(request.sessionId, "ACP prompt submitted; awaiting provider");
            const response = handle.activeSession.prompt(turnPrompt);
            const reading = readAcpTurnText(
                handle.activeSession,
                (summary) => {
                    if (!signal?.aborted) this.reportTurnProgress(request.sessionId, summary, true);
                },
                (update) => {
                    const observation = handle.compactions.observe(update);
                    if (!observation) return;
                    this.eventSink?.emit({
                        ...turn,
                        type: "turn_compaction",
                        compaction: observation
                    });
                },
                toolActivity,
                turnText
            );
            // The session queues a failed prompt's error behind the updates it
            // already sent, so reading to the end receives all of them.
            await Promise.allSettled([response, reading]);
            promptResponse = await response;
            await reading;
            isToolObservationComplete = true;
            this.reportTurnProgress(request.sessionId, "ACP response received; settling turn");
        } catch (error) {
            throw acpPromptFailure(acpPlanExecutor(plan), error, turnText.all, plan.session.provider);
        } finally {
            clearTimeout(cancelDeadline);
            signal?.removeEventListener("abort", onAbort);
            const firstOutputMs = toolActivity.firstOutputMs();
            if (firstOutputMs !== null) this.eventSink?.emit({ ...turn, type: "turn_first_output", elapsedMs: firstOutputMs });
            const activity = toolActivity.evidence(isToolObservationComplete);
            if (activity) this.eventSink?.emit({ ...turn, type: "turn_tool_activity", activity });
        }
        // The agent spent what it reported whether or not the turn then counts
        // as completed, so the usage is recorded before that is decided.
        const usage = reportedTurnUsage(promptResponse);
        recordUsage(usage);
        verifyAcpTurnCompletion(acpPlanExecutor(plan), promptResponse.stopReason, turnText.all, signal, plan.session.provider);
        recordLaunch("succeeded", plan.session);
        this.endSessionActivity(plan.session, turn.turnId, "success");
        this.eventSink?.emit({
            ...turn,
            type: "turn_completed",
            stopReason: promptResponse.stopReason,
            usage,
            phases: null,
            servedModel: handle.servedModel
        });
        return {
            session: plan.session,
            kind: "acp",
            outputText: turnText.answer,
            stopReason: promptResponse.stopReason,
            acpSessionId: handle.acpSessionId,
            ...(freshNativeOrigin && { [FRESH_CODEX_TURN_ORIGIN]: freshNativeOrigin })
        };
    }

    private recordFailureCooldown(
        plan: SessionDispatchPlan,
        effectiveFailureClass: string | null,
        limit: ReturnType<typeof classifyCliLimit>,
        detail: string
    ): void {
        if (effectiveFailureClass === null || NON_COOLDOWN_FAILURE_CLASSES.has(effectiveFailureClass)) return;
        COOLDOWNS.cooldownProvider(plan.session.provider, {
            failureClass: effectiveFailureClass,
            ...(limit && {
                resetsAt: limit.resetsAt ?? null,
                structured:
                    limit.source === LIMIT_SOURCE_REPORTED ||
                    (acpPlanExecutor(plan) === "antigravity" && isAntigravityQuotaBanner(detail.trim()) && limit.resetsAt !== null)
            }),
            detail,
            model: plan.session.model
        });
    }

    private async retireFailedAcpSessionIfNeeded(
        plan: SessionDispatchPlan,
        sessionId: string,
        isCancelled: boolean,
        failureClass: string | null,
        effectiveFailureClass: string | null,
        limit: ReturnType<typeof classifyCliLimit>,
        detail: string,
        error: unknown
    ): Promise<void> {
        if (plan.kind !== "acp") return;
        const isAbortedLiveConnection = isCancelled && this.liveSessions.get(sessionId)?.connection.signal.aborted;
        const hasProviderFailure = !isCancelled && Boolean(failureClass || limit);
        if (!hasProviderFailure && !isAbortedLiveConnection) return;
        try {
            // Internal failure cleanup must not wait for its own turn to settle.
            await this.closeSessionOnce(plan.session.sessionId);
        } catch (cleanupError) {
            throw new AcpSessionCleanupFailure(cleanupError, undefined, {
                message: detail,
                failureClass: effectiveFailureClass,
                partialOutput: error instanceof AcpTurnFailure ? error.partialOutput : ""
            });
        }
    }

    private recordFailureDiagnostics(
        plan: SessionDispatchPlan,
        error: unknown,
        sessionId: string,
        isCancelled: boolean,
        isCleanupFailure: boolean,
        isExecutorStarted: boolean,
        usage: XacpxTurnUsage | null,
        turn: TurnEventMetadata,
        recordLaunch: (stage: AgentLaunchStage, session?: PinnedSessionRecord) => void
    ): {
        readonly detail: string;
        readonly failureClass: string | null;
        readonly limit: ReturnType<typeof classifyCliLimit>;
        readonly effectiveFailureClass: string | null;
    } {
        const detail = acpErrorDetail(error);
        const diagnostic = isCleanupFailure ? null : classifyAcpError(acpPlanExecutor(plan), error, plan.session.provider);
        const refusalClass = !isExecutorStarted && plan.kind === "opencli" ? opencliRefusalFailureClass(error) : null;
        const limit = isCleanupFailure || refusalClass ? null : diagnostic ? diagnostic.limit : classifyCliLimit(detail);
        const failureClass = isCleanupFailure ? null : (refusalClass ?? (diagnostic ? diagnostic.failureClass : "upstream_error"));
        const effectiveFailureClass = isCancelled || isCleanupFailure ? null : turnFailureClass(failureClass, limit);
        this.recordFailureCooldown(plan, effectiveFailureClass, limit, detail);
        recordLaunch(isExecutorStarted ? (isCancelled ? "cancelled" : "failed") : "failed_before_start", plan.session);
        this.endSessionActivity(plan.session, turn.turnId, "failure");
        this.eventSink?.emit({
            ...turn,
            type: "turn_failed",
            cancelled: isCancelled,
            usage,
            phases: plan.kind === "opencli" && error instanceof OpencliCommandError ? error.phases : null,
            started: isExecutorStarted,
            detail,
            failureClass: effectiveFailureClass,
            status: diagnostic?.status ?? null,
            servedModel: this.liveSessions.get(sessionId)?.servedModel ?? null
        });
        return { detail, failureClass, limit, effectiveFailureClass };
    }

    private async handleAdmittedTurnFailure(context: {
        readonly error: unknown;
        readonly request: PlanSessionRequest;
        readonly plan: SessionDispatchPlan;
        readonly signal: AbortSignal | undefined;
        readonly isProvisional: boolean;
        readonly isExecutorStarted: boolean;
        readonly isOpencliCancelled: boolean;
        readonly usage: XacpxTurnUsage | null;
        readonly opencli: LiveOpencliSessionHandle | undefined;
        readonly turn: TurnEventMetadata;
        readonly recordLaunch: (stage: AgentLaunchStage, session?: PinnedSessionRecord) => void;
    }): Promise<never> {
        const { error, request, plan, signal, isProvisional, isExecutorStarted, isOpencliCancelled, usage, opencli, turn, recordLaunch } = context;
        if ((error instanceof AcpSessionCleanupFailure || opencli?.cleanupUncertain) && plan.session.parentSessionId) {
            this.uncertainWorkerCleanup.set(plan.session.sessionId, plan.session.parentSessionId);
            this.uncertainCoordinatorCleanup.add(plan.session.parentSessionId);
        }
        const isCancelled = signal?.aborted === true || isOpencliCancelled;
        const isCleanupFailure = error instanceof AcpSessionCleanupFailure;
        const { detail, failureClass, limit, effectiveFailureClass } = this.recordFailureDiagnostics(
            plan,
            error,
            request.sessionId,
            isCancelled,
            isCleanupFailure,
            isExecutorStarted,
            usage,
            turn,
            recordLaunch
        );
        // Retire a provider-failed ACP executor at the transport owner, not
        // only at delegate.request: peer and direct ACP turns share this path.
        if (!isCleanupFailure) {
            await this.retireFailedAcpSessionIfNeeded(
                plan,
                request.sessionId,
                isCancelled,
                failureClass,
                effectiveFailureClass,
                limit,
                detail,
                error
            );
        }
        // Only the execution owner can attest that no prompt was submitted.
        // A failure classification or settled subprocess alone cannot prove
        // that an accepted turn performed no work.
        const isRefusedWithoutWork = !isExecutorStarted && (error instanceof AcpStartupRejected || error instanceof OpencliRoleTurnRejected);
        if (isProvisional && !isCancelled && isRefusedWithoutWork && !this.pins.has(request.sessionId)) {
            throw new AllocationAttemptRejected(plan.session, error, providerAllocationLimitReason(effectiveFailureClass) ?? "safe_rejection");
        }
        throw error;
    }

    private async executeAdmittedTurn(
        request: PlanSessionRequest,
        plan: SessionDispatchPlan,
        signal: AbortSignal | undefined,
        isProvisional: boolean,
        recordLaunch: (stage: AgentLaunchStage, session?: PinnedSessionRecord) => void,
        lease: ManagedTurnLease
    ): Promise<SessionTurnResult> {
        recordLaunch("admitted", plan.session);
        this.reportTurnProgress(
            request.sessionId,
            `Turn admitted: ${providerModelKey(plan.session.provider, plan.session.model)}; preparing executor`
        );
        const clientSurface = this.resolveClientSurface(plan.session.sessionId, plan.session.parentSessionId, request.clientSurface ?? null);
        const clientVersion = this.resolveClientVersion(plan.session.sessionId, plan.session.parentSessionId, request, clientSurface);
        const turn: TurnEventMetadata = {
            turnId: randomUUID(),
            sessionId: plan.session.sessionId,
            parentSessionId: plan.session.parentSessionId,
            provider: plan.session.provider,
            model: plan.session.model,
            role: plan.session.role,
            cwd: plan.session.cwd,
            transport: plan.kind,
            clientSurface,
            clientVersion,
            allocation: plan.allocation
        };
        this.beginSessionActivity(plan.session, plan.kind, turn.turnId, clientSurface);
        this.eventSink?.emit({ ...turn, type: "turn_started", reasoningEffort: plan.session.reasoningEffort });
        const opencliState: OpencliTurnExecutionState = {
            isExecutorStarted: false,
            isOpencliCancelled: false
        };
        const reported: { usage: XacpxTurnUsage | null } = { usage: null };
        let opencli: LiveOpencliSessionHandle | undefined;
        if (plan.kind === "opencli") {
            opencli = this.opencliSessions.get(request.sessionId) ?? {
                repository: plan.task.repository ?? "",
                conversationId: null,
                active: null,
                uncertain: false,
                cleanupUncertain: false
            };
            this.opencliSessions.set(request.sessionId, opencli);
        }
        try {
            signal?.throwIfAborted();
            if (opencli && plan.kind === "opencli") {
                return await executeOpencliAdmittedTurn({
                    request,
                    plan,
                    opencli,
                    signal,
                    isProvisional,
                    lease,
                    turnId: turn.turnId,
                    state: opencliState,
                    opencliRunner: this.opencliRunner,
                    opencliReconciler: (executionId) => this.opencliReconciler(executionId),
                    pinLedger: this.pinLedger,
                    recordLaunch,
                    reportTurnProgress: (sessionId, summary) => this.reportTurnProgress(sessionId, summary),
                    recoveryTicket: () => this.recoveryTicket(plan.session, "opencli", lease.id),
                    settleRecoveryTicket: (ticket, reason) => this.settleRecoveryTicket(ticket, "opencli", reason),
                    closeRecoveryTicket: (ticket) => this.closeRecoveryTicket(ticket),
                    clearPinnedSession: (sessionId) => {
                        this.clearPinnedSession(sessionId);
                    },
                    endSessionActivity: (session, turnId, outcome) => this.endSessionActivity(session, turnId, outcome),
                    emitCompleted: (phases) => {
                        this.eventSink?.emit({
                            ...turn,
                            type: "turn_completed",
                            stopReason: "end_turn",
                            usage: null,
                            phases,
                            // The browser-backed transport confirms no model: it runs
                            // the conversation the operator's own session carries.
                            servedModel: null
                        });
                    }
                });
            }
            if (plan.kind !== "acp") throw new Error("Missing OpenCLI session state.");
            return await this.executeAcpAdmittedTurn({
                request,
                plan,
                signal,
                recordLaunch,
                lease,
                turn,
                markStarted: () => {
                    opencliState.isExecutorStarted = true;
                },
                recordUsage: (usage) => {
                    reported.usage = usage;
                }
            });
        } catch (error) {
            return this.handleAdmittedTurnFailure({
                error,
                request,
                plan,
                signal,
                isProvisional,
                isExecutorStarted: opencliState.isExecutorStarted,
                isOpencliCancelled: opencliState.isOpencliCancelled,
                usage: reported.usage,
                opencli,
                turn,
                recordLaunch
            });
        }
    }

    private async cancelTransport(sessionId: string): Promise<boolean> {
        const opencli = this.opencliSessions.get(sessionId);
        if (opencli?.active) {
            opencli.active.controller.abort();
            return true;
        }
        const live = this.liveSessions.get(sessionId);
        if (!live) return false;
        await live.connection.agent.notify(AGENT_METHODS.session_cancel, {
            sessionId: live.acpSessionId
        });
        return true;
    }

    private async closeSessionOnce(sessionId: string): Promise<boolean> {
        const parent = this.pins.get(sessionId)?.parentSessionId;
        const opencli = this.opencliSessions.get(sessionId);
        try {
            if (opencli?.active) {
                opencli.active.controller.abort();
                await opencli.active.settled;
            }
            if (parent && opencli?.cleanupUncertain) {
                this.uncertainWorkerCleanup.set(sessionId, parent);
                this.uncertainCoordinatorCleanup.add(parent);
            }
            const live = this.liveSessions.get(sessionId);
            if (live) {
                await closeLiveAcpSession(live);
                this.liveSessions.delete(sessionId);
            }
            if (!opencli?.cleanupUncertain) {
                this.uncertainWorkerCleanup.delete(sessionId);
            }
            const hadPin = this.clearPinnedSession(sessionId);
            this.finishSessionActivity(sessionId);
            return live !== undefined || hadPin;
        } catch (error) {
            if (parent) {
                this.uncertainWorkerCleanup.set(sessionId, parent);
                this.uncertainCoordinatorCleanup.add(parent);
            }
            throw error;
        }
    }

    private validatePlanDispatchInputs(request: PlanSessionRequest): {
        readonly role: string;
        readonly cwd: string;
        readonly authorizedWorkspace: string;
        readonly systemPrompt: string;
        readonly existing: PinnedSessionRecord | undefined;
        readonly opencli: LiveOpencliSessionHandle | undefined;
    } {
        if (this.closingSessions.has(request.sessionId)) throw new Error("XACPX session is closing.");
        if (request.routingConstraint && !request.parentSessionId) {
            throw new Error("Exact delegated routing constraints require an authorized child request.");
        }
        if (request.rootRoutingIntent && (request.parentSessionId || request.role !== "orchestrator" || request.routingConstraint)) {
            throw new Error("Root routing intent requires a root orchestrator request, without delegated constraints.");
        }
        const role = request.parentSessionId ? validateDelegatedRole(request.role) : request.role.trim().toLowerCase();
        if (!hasRoleContract(role)) {
            throw new Error(`Unknown agent role '${request.role}'.`);
        }
        const cwd = request.authorizedWorkspaceRoot ? validateDelegatedWorkspace(request.cwd, request.authorizedWorkspaceRoot) : request.cwd;
        const authorizedWorkspace = delegatedWorkspaceRoot(request, cwd);
        const systemPrompt = request.systemPrompt.trim() || roleSystemPrompt(role, authorizedWorkspace);
        const existing = this.pins.get(request.sessionId);
        if (existing && (existing.cwd !== cwd || existing.parentSessionId !== (request.parentSessionId ?? null))) {
            throw new Error("Pinned session workspace or parent identity cannot change.");
        }
        const opencli = this.opencliSessions.get(request.sessionId);
        if (opencli?.active) {
            throw new Error("An OpenCLI turn is already active for this session.");
        }
        if (opencli?.uncertain) {
            throw new Error("Previous OpenCLI turn outcome is uncertain; reconcile it before starting another session.");
        }
        if (opencli && request.repository && request.repository !== opencli.repository) {
            throw new Error("Pinned OpenCLI session repository cannot change.");
        }
        return { role, cwd, authorizedWorkspace, systemPrompt, existing, opencli };
    }

    registerCoordinatorRecovery(
        session: string,
        createTicket: (attribution: Omit<ExecutorAttribution, "taskId">, executionId?: string) => ExecutorTicket
    ): void {
        this.recoveryTicketFactories.set(session, createTicket);
    }

    unregisterCoordinatorRecovery(session: string): void {
        this.recoveryTicketFactories.delete(session);
    }

    reconcileOpencliExecution(executionId: string, options?: { readonly cancel?: boolean }): Promise<OpencliExecutionLookupResult> {
        return this.opencliReconciler(executionId, options);
    }

    getPinnedSession(sessionId: string): PinnedSessionRecord | null {
        return this.pins.get(sessionId) ?? null;
    }

    /**
    `isInherited` answers which coordinators' uncertain cleanup is already held
    by final durable evidence, so that it survives this process unchanged.
    */
    hasOutstandingOperations(isInherited: (coordinatorSession: string) => boolean = () => false): boolean {
        return (
            this.activeTurns.size > 0 ||
            this.closingSessions.size > 0 ||
            [...this.uncertainCoordinatorCleanup, ...this.uncertainWorkerCleanup.values()].some((session) => !isInherited(session)) ||
            this.opencliSessions.values().some((session) => session.active !== null || session.uncertain || session.cleanupUncertain)
        );
    }

    listPinnedSessions(): PinnedSessionRecord[] {
        return this.pins.values().toArray();
    }

    hasLiveAcpSession(sessionId: string): boolean {
        return this.liveSessions.has(sessionId);
    }

    getSessionProgress(sessionId: string): XacpxTurnProgress | null {
        return this.activeTurns.get(sessionId)?.progress ?? null;
    }

    /**
  Wire-compatible XACPX activity view. Outstanding work is not liveness.
  */
    describeSessionActivity(sessionId: string): {
        state: "idle" | "running" | "unreachable";
        activity: { status: "idle" | "working" | "waiting"; summary?: string };
    } {
        const turn = this.activeTurns.get(sessionId);
        const live = this.liveSessions.get(sessionId);
        if (live && (live.connection.signal.aborted || live.transport.isAlive?.() === false)) {
            return {
                state: "unreachable",
                activity: {
                    status: "waiting",
                    summary: "ACP transport is closed or its executor has exited"
                }
            };
        }
        if (!turn) return { state: "idle", activity: { status: "idle" } };
        const progress = turn.progress;
        const age = progress ? Date.now() - Date.parse(progress.at) : Infinity;
        const working = turn.observedProviderUpdate && age < XACPX_STUCK_AFTER_MS;
        return {
            state: "running",
            activity: {
                status: working ? "working" : "waiting",
                summary: progress
                    ? `${progress.summary}; last observed ${progress.at}${age >= XACPX_STUCK_AFTER_MS ? " (no recent progress)" : ""}`
                    : "Turn outstanding; no progress observed"
            }
        };
    }

    /**
  A new delegation may continue an existing idle executor only while its
  provider/model pin is still eligible. A pin without an executor is not a
  reusable conversation. This never changes an existing session's pin.
  */
    canReuseIdleSession(sessionId: string, routingConstraint?: ProviderRoutingIntent): boolean {
        const pinned = this.pins.get(sessionId);
        const opencli = this.opencliSessions.get(sessionId);
        if (
            !pinned ||
            this.closingSessions.has(sessionId) ||
            this.activeTurns.has(sessionId) ||
            this.startsExecutor(sessionId) ||
            opencli?.active ||
            opencli?.uncertain ||
            this.liveSessions.get(sessionId)?.transport.isAlive?.() === false ||
            this.liveSessions.get(sessionId)?.connection.signal.aborted === true
        )
            return false;
        try {
            this.selectCandidateForSession(sessionId, pinned.role, NO_EXCLUDED_CANDIDATES, routingConstraint);
            return true;
        } catch {
            return false;
        }
    }

    clearPinnedSession(sessionId: string): boolean {
        if (this.opencliSessions.get(sessionId)?.active) return false;
        this.opencliSessions.delete(sessionId);
        this.clientSurfaces.delete(sessionId);
        this.clientVersions.delete(sessionId);
        this.pinLedger?.markClosed(sessionId);
        return this.pins.delete(sessionId);
    }

    /**
    Read-only eligibility for a fresh delegated allocation; not a reservation.
    */
    hasEligibleProviderForRole(role: string, coordinatorSession: string): Promise<boolean> {
        return this.policy.hasEligibleRoleCapacity(validateDelegatedRole(role), coordinatorSession);
    }

    selectCandidateForSession(
        sessionId: string,
        role: string,
        excluded: ExcludedCandidates = NO_EXCLUDED_CANDIDATES,
        routingConstraint?: ProviderRoutingIntent
    ): Candidate {
        return this.policy.selectSessionCandidate(role, {
            pinned: this.pins.get(sessionId) ?? null,
            excluded,
            ...(routingConstraint && { constraints: routingConstraint })
        });
    }

    /**
    Advisory fresh-child allocation verdict for an authorized coordinator.
    Capacity is observed at ingress, never reserved by this lookup.
    */
    delegatedProviderEligibility(role: string, coordinatorSession: string) {
        return this.policy.inspectRoleEligibility(validateDelegatedRole(role), coordinatorSession);
    }

    /**
    Every provider as the Router would treat it for a new turn of this role. A
    full provider is refused here as admission refuses it. The session decides
    the per-session limits; a reader without one is a session of its own.
    */
    async providerInventory(role: string, sessionId: string = randomUUID()) {
        const normalizedRole = role.trim().toLowerCase();
        if (!hasRoleContract(normalizedRole)) throw new Error(`Unknown agent role '${role}'.`);
        const scope = this.policy.scopeForRole(normalizedRole);
        if (!scope) throw new Error(`Unknown agent role '${role}'.`);
        const allocation = await this.policy.inspectRoleEligibility(normalizedRole, sessionId);
        const candidates =
            scope === "orchestrator" ? this.policy.orchestratorCandidates(() => 0) : this.policy.roleCandidates(normalizedRole, () => 0);
        const candidateFor = (provider: string, model: string | null) =>
            candidates.find((candidate) => candidate.provider === provider && candidate.model === model);
        const allDiscoveredModels = this.policy.discoveredModels();

        return {
            observedAt: new Date().toISOString(),
            role: normalizedRole,
            scope,
            roleEnabled: this.policy.isAgentEnabled(normalizedRole) !== false,
            providers: this.policy.providerIds().map((provider) => {
                const priorityGroups = this.policy.providerScopePriorities(provider);
                const priority = (tier: "orchestrator" | "subagent") => ({
                    configured: this.policy.assignmentFor(provider, tier)?.priority ?? null,
                    effectiveGroup: priorityGroups.find((entry) => entry.tier === tier)?.group ?? null
                });
                const assignment = this.policy.assignmentFor(provider, scope);
                const namedRoleModel = normalizedRole === "orchestrator" ? undefined : this.policy.agentModelFor(provider, normalizedRole);
                const decision = allocation.candidates.find((candidate) => candidate.provider === provider);
                const effectiveCandidate = decision && decision.status !== "excluded" ? candidateFor(provider, decision.model) : undefined;
                const modelApiHost = this.policy.modelApiHostFor(provider);
                const discoveredModels = allDiscoveredModels
                    .filter((model) => model.provider === provider)
                    .map((model) => ({
                        ...model,
                        enabled: this.policy.isModelEnabled(provider, model.id)
                    }));
                return {
                    id: provider,
                    enabled: this.policy.isProviderEnabled(provider),
                    enabledForScope: this.policy.isProviderEnabledForRole(provider, scope),
                    priorities: {
                        orchestrator: priority("orchestrator"),
                        subagent: priority("subagent")
                    },
                    assigned: {
                        model: namedRoleModel ?? assignment?.model ?? null,
                        modelSource: namedRoleModel ? "named_role" : assignment?.model ? "scope" : "automatic",
                        reasoningEffort: assignment?.reasoningEffort ?? null
                    },
                    effective: effectiveCandidate
                        ? {
                              model: effectiveCandidate.model,
                              reasoningEffort: effectiveCandidate.reasoningEffort ?? null
                          }
                        : null,
                    eligibility: decision
                        ? {
                              status: decision.status,
                              reason: decision.reason,
                              detail: decision.detail,
                              ...(decision.cooldown && { cooldown: decision.cooldown })
                          }
                        : { status: "excluded", reason: "candidate_unavailable", detail: "No Router verdict is available for this role." },
                    discovery: {
                        status: this.policy.providerDiscoveryStatus(provider),
                        models: discoveredModels
                    },
                    capacity: {
                        maxConcurrentRequests: this.policy.providerRoute(provider)?.maxConcurrentRequests ?? null,
                        limits: this.policy.limitsFor(provider) ?? null
                    },
                    modelApi: this.policy.modelApiFor(provider)
                        ? {
                              configuredHost: this.policy.chosenModelApiHost(provider),
                              effectiveHost: modelApiHost
                                  ? { id: modelApiHost.id, label: modelApiHost.label, executor: modelApiHost.executor }
                                  : null,
                              executor: this.policy.acpExecutorFor(provider)
                          }
                        : null
                };
            })
        };
    }

    /**
  Plan a session dispatch, pinning newly created sessions.

  The transport follows the provider the routing policy chose: an ACP
  provider runs the role's contracted MCP servers itself, and an opencli
  provider drives the site with the role's MCP app selected.
  */
    planDispatch(
        request: PlanSessionRequest,
        environment: NodeJS.ProcessEnv = process.env,
        excluded: ExcludedCandidates = NO_EXCLUDED_CANDIDATES
    ): SessionDispatchPlan {
        const { role, cwd, authorizedWorkspace, systemPrompt, existing, opencli } = this.validatePlanDispatchInputs(request);
        // The request's own record of the decision: every candidate the tier
        // names, each with the reason it was refused, and the candidate this
        // request used marked as the one that was chosen. The request's
        // diagnostics trail carries it, so an operator can read why a request
        // went where it went without reading the allocation telemetry.
        const routingIntent = request.rootRoutingIntent ?? request.routingConstraint;
        const chosen = this.selectCandidateForSession(request.sessionId, role, excluded, routingIntent);
        const allocation = this.policy.allocationTrail(role, chosen, routingIntent ?? {}, excluded);

        const session: PinnedSessionRecord = existing ?? {
            sessionId: request.sessionId,
            role,
            provider: chosen.provider,
            model: chosen.model,
            reasoningEffort: chosen.reasoningEffort ?? null,
            cwd,
            parentSessionId: request.parentSessionId ?? null,
            createdAt: new Date().toISOString()
        };
        const transport = isOpencliProvider(chosen.provider) ? "opencli" : "acp";
        if (!existing) {
            const clientSurface = this.resolveClientSurface(session.sessionId, session.parentSessionId, request.clientSurface ?? null);
            const clientVersion = this.resolveClientVersion(session.sessionId, session.parentSessionId, request, clientSurface);
            this.pins.set(request.sessionId, session);
            this.pinLedger?.recordPin({
                ...session,
                transport,
                ...(clientSurface && { clientSurface }),
                // The pin keeps the surface that reported the build beside the
                // build itself, so a later reader can tell whose version it is.
                ...(clientVersion &&
                    clientSurface && {
                        clientVersion: { version: clientVersion, source: "http_user_agent", surface: clientSurface }
                    })
            });
        }

        if (isOpencliProvider(chosen.provider)) {
            return buildOpencliDispatchPlan({
                request,
                role,
                cwd,
                authorizedWorkspace,
                systemPrompt,
                chosen,
                provider: chosen.provider,
                session,
                allocation,
                opencli,
                environment
            });
        }

        const acpProvider: AcpProviderId | null = this.policy.acpExecutorFor(chosen.provider);
        if (!acpProvider) {
            throw new Error(`Provider '${chosen.provider}' does not map to a supported execution transport.`);
        }
        const route = this.policy.providerRoute(chosen.provider);
        return {
            kind: "acp",
            session,
            allocation,
            launch: buildAcpProviderLaunchSpec({
                provider: acpProvider,
                routingProvider: chosen.provider,
                ...(route?.modelApi &&
                    route.envKey && {
                        modelApi: { spec: route.modelApi, envKey: route.envKey }
                    }),
                role,
                model: chosen.model,
                cwd,
                systemPrompt,
                sessionId: request.sessionId,
                ...(request.authorizedWorkspaceRoot &&
                    session.parentSessionId && {
                        parentCoordinator: session.parentSessionId
                    }),
                reasoningEffort: chosen.reasoningEffort ?? null,
                env: environment
            })
        };
    }

    /**
  Dispatch and execute one turn for a session via native ACP or an opencli
  site, reusing pinned live sessions across follow-up turns. `onAdmission` runs
  once a provider attempt holds capacity, or may hold it, and before anything
  reaches a provider, so a turn that fails without it left nothing behind.
  */
    async executeTurn(
        request: PlanSessionRequest,
        environment: NodeJS.ProcessEnv = process.env,
        signal?: AbortSignal,
        onProgress?: TurnProgressObserver,
        onAdmission?: () => void
    ): Promise<SessionTurnResult> {
        if (this.closingSessions.has(request.sessionId)) throw new Error("XACPX session is closing.");
        if (this.activeTurns.has(request.sessionId)) throw new ManagedTurnAdmissionDenied("session_turn_in_progress");
        const controller = new AbortController();
        const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
        this.activeTurns.set(request.sessionId, {
            controller,
            settled,
            onProgress,
            onAdmission,
            progress: null,
            lastReportedAt: 0,
            observedProviderUpdate: false,
            toolProgress: () => null
        });
        const turnSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        try {
            this.reportTurnProgress(request.sessionId, "Selecting provider and admitting turn");
            if (this.pins.has(request.sessionId)) return await this.executeTurnOnce(request, environment, turnSignal, NO_EXCLUDED_CANDIDATES, false);
            return await this.policy.executeWithAllocationFallback(
                request.role,
                (excluded) => this.executeTurnOnce(request, environment, turnSignal, excluded, true),
                { signal: turnSignal }
            );
        } finally {
            this.activeTurns.delete(request.sessionId);
            settle();
        }
    }

    /**
  Send a prompt turn on an already-pinned session without re-specifying routing inputs.
  */
    promptSession(
        sessionId: string,
        promptText: string,
        environment: NodeJS.ProcessEnv = process.env,
        signal?: AbortSignal
    ): Promise<SessionTurnResult> {
        const pinned = this.pins.get(sessionId);
        if (!pinned) {
            throw new Error(`No pinned session found for '${sessionId}'.`);
        }
        const live = this.liveSessions.get(sessionId);
        return this.executeTurn(
            {
                sessionId: pinned.sessionId,
                role: pinned.role,
                cwd: pinned.cwd,
                systemPrompt: live?.systemPrompt ?? "",
                promptOrTask: promptText,
                ...(pinned.parentSessionId && {
                    parentSessionId: pinned.parentSessionId
                })
            },
            environment,
            signal
        );
    }

    /**
  Request cancellation of the active ACP or OpenCLI turn for `sessionId`.
  */
    cancelSession(sessionId: string): Promise<boolean> {
        const active = this.activeTurns.get(sessionId);
        if (active) {
            active.controller.abort();
            return Promise.resolve(true);
        }
        return this.cancelTransport(sessionId);
    }

    /**
  Close live transport, settle any cancelled OpenCLI turn, and clear session pin state.
  */
    closeSession(sessionId: string): Promise<boolean> {
        const existing = this.closingSessions.get(sessionId);
        if (existing) return existing;
        const active = this.activeTurns.get(sessionId);
        active?.controller.abort();
        const operation = (async () => {
            try {
                if (active) await active.settled;
                return await this.closeSessionOnce(sessionId);
            } finally {
                this.closingSessions.delete(sessionId);
            }
        })();
        this.closingSessions.set(sessionId, operation);
        return operation;
    }

    hasUncertainCoordinatorCleanup(coordinatorSession: string): boolean {
        if (this.uncertainCoordinatorCleanup.has(coordinatorSession)) return true;
        for (const owner of this.uncertainWorkerCleanup.values()) {
            if (owner === coordinatorSession) return true;
        }
        return false;
    }

    listUncertainWorkers(coordinatorSession: string): string[] {
        const workers: string[] = [];
        for (const [workerSession, owner] of this.uncertainWorkerCleanup) {
            if (owner === coordinatorSession) workers.push(workerSession);
        }
        return workers;
    }

    /**
  Retire one specific worker whose durable settlement has been verified,
  without disturbing unrelated healthy persistent workers on the same
  coordinator.
  */
    retireVerifiedSettledWorker(coordinatorSession: string, workerSession: string): boolean {
        const pinned = this.pins.get(workerSession);
        if (pinned && pinned.parentSessionId !== coordinatorSession) {
            return false;
        }
        if (this.activeTurns.has(workerSession) || this.closingSessions.has(workerSession) || this.opencliSessions.get(workerSession)?.active) {
            return false;
        }
        const live = this.liveSessions.get(workerSession);
        if (live) {
            disposeAcpClient(live.connection, live.activeSession);
            this.liveSessions.delete(workerSession);
        }
        this.uncertainWorkerCleanup.delete(workerSession);
        this.clearPinnedSession(workerSession);
        this.finishSessionActivity(workerSession);
        if (this.listUncertainWorkers(coordinatorSession).length === 0) {
            this.uncertainCoordinatorCleanup.delete(coordinatorSession);
        }
        return true;
    }

    /**
  Only the exclusive journal owner calls this after verifying every admitted
  executor's settlement. A timed-out close can leave an otherwise dead
  transport and its pin in memory. Drop those local resources without sending
  another provider request or waiting on a previously rejected close.
  */
    retireVerifiedSettledWorkers(coordinatorSession: string, workerSessions: readonly string[]): boolean {
        if (!this.hasUncertainCoordinatorCleanup(coordinatorSession)) return false;
        const owned = this.listPinnedSessions().filter((session) => session.parentSessionId === coordinatorSession);
        const requested = new Set(workerSessions);
        if (
            owned.length !== requested.size ||
            owned.some((session) => !requested.has(session.sessionId)) ||
            workerSessions.some((id) => this.activeTurns.has(id) || this.closingSessions.has(id) || this.opencliSessions.get(id)?.active)
        ) {
            return false;
        }
        for (const id of workerSessions) {
            const live = this.liveSessions.get(id);
            if (live) {
                disposeAcpClient(live.connection, live.activeSession);
                this.liveSessions.delete(id);
            }
            this.uncertainWorkerCleanup.delete(id);
            this.clearPinnedSession(id);
            this.finishSessionActivity(id);
        }
        return true;
    }

    /**
  The exclusive journal owner may clear this in-memory guard only after
  durable proof of every admitted executor's settlement and publication of
  a clean checkpoint. This does not close, resume or replay any session.
  */
    acknowledgeCoordinatorSettlement(coordinatorSession: string): void {
        this.uncertainCoordinatorCleanup.delete(coordinatorSession);
        for (const [worker, owner] of this.uncertainWorkerCleanup) {
            if (owner === coordinatorSession) this.uncertainWorkerCleanup.delete(worker);
        }
    }

    async closeAllSessions(): Promise<void> {
        const ids = [...new Set([...this.activeTurns.keys(), ...this.liveSessions.keys(), ...this.pins.keys()])];
        await Promise.all(ids.map((id) => this.closeSession(id)));
    }
}
