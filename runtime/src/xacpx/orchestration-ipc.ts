/**
Canonical AutoDev XACPX Orchestration IPC server.

Speaks `@ganglion/xacpx`'s JSON-lines RPC protocol over Unix-domain sockets on
macOS/Linux so the official `xacpx mcp-stdio` frontend (reached through
Supergateway by ChatGPT, Codex, Claude, Antigravity, Copilot, and any other
authorized orchestrator) delegates through AutoDev's single
`XacpxSessionManager` authority. An explicitly supplied Windows named-pipe
endpoint can be used for functional fixtures, but Node's public API does not
establish restrictive pipe ACLs; do not treat it as a production transport.

Security invariants enforced at this boundary:
- Role validation: unknown roles and orchestrator escalation (`role: "orchestrator"`)
  are denied fail-closed.
- Workspace confinement: delegated working directories must reside inside the
  coordinator's authorized workspace (resolved with realpath).
- Child ownership: every coordinator session can inspect, watch, message, approve,
  or cancel only tasks and child sessions it owns.
- Concurrency limits: active child turns per coordinator are bounded without
  leaking slots on rejection, failure, or cancellation.
- Delegated permissions: every child runs with its own canonical role contract,
  role-specific prompt, and ACP permission enforcement.
*/

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";

import {
    controlApiRoutingResponseSchema,
    controlApiRuntimeResponseSchema,
    type DelegationRecovery,
    isRecord,
    providerRoutingIntentSchema
} from "@simulatorlife/autodev-core";
import { isPathWithin, resolveExistingPhysicalDirectory, resolvePathWithExistingAncestor } from "@simulatorlife/autodev-data/files";
import { verifiedOpencliSettlement } from "@simulatorlife/autodev-runtime/providers/opencli-role";
import { AllocationUnavailableError } from "@simulatorlife/autodev-runtime/router/routing";
import { type AgentLaunchRejection, recordAgentLaunchStage, recordXacpxRecoveryEvent } from "@simulatorlife/autodev-runtime/router/telemetry";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { roleSystemPrompt } from "@simulatorlife/autodev-runtime/shared/role-skills";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import type { z } from "zod";

import { operatorCodexHome } from "../shared/codex-login.ts";
import { MAX_DELEGATION_OPERATION_TASKS, verifyDelegationContext, type XacpxTaskProvenance } from "../shared/execution-context.ts";
import { hasRoleContract, roleContract } from "../shared/execution-contract.ts";
import { readLocalAdmission } from "../shared/local-admission.ts";
import {
    PROVIDER_CONTROL_CATALOG_RPC_METHOD,
    providerControlCatalogRpcRequestSchema,
    providerControlCatalogRpcResponseSchema
} from "../shared/provider-catalog-rpc.ts";
import {
    type ProviderRoutingUpdateRequest,
    providerRoutingUpdateRpcSchema,
    requiresOperator,
    ROUTER_SETTINGS_UPDATE_RPC_METHOD,
    RouterSettingsMutationError,
    type RouterSettingsUpdate,
    routerSettingsUpdateRpcSchema
} from "../shared/router-settings-contract.ts";
import { PROVIDER_ROUTING_VIEW_RPC_METHOD, routerViewRpcRequestSchema, RUNTIME_STATUS_RPC_METHOD } from "../shared/router-view-rpc.ts";
import { createKeyedSerialQueue } from "../shared/serial-queue.ts";
import {
    isReadOnlyXacpxRpc,
    isSameXacpxCoordinatorSession,
    orchestrationCoordinatorSession,
    orchestrationPeerRequestId,
    stableXacpxCoordinatorSession,
    XACPX_WORKSPACE_RETIRE_METHOD
} from "../shared/xacpx-coordinator-session.ts";
import type { XacpxOperatorRecoveryRequest } from "../shared/xacpx-recovery-contract.ts";
import { isWindowsNamedPipePath } from "../shared/xacpx-socket-path.ts";
import {
    AcpSessionCleanupFailure,
    AcpTurnFailure,
    type PinnedSessionRecord,
    type SessionTurnResult,
    XACPX_STUCK_AFTER_MS,
    type XacpxTurnProgress
} from "./acp-errors.ts";
import { validateDelegatedRole, validateDelegatedWorkspace } from "./acp-permissions.ts";
import {
    AgentMessageConflictError,
    type AgentMessageTargetIntent,
    AgentMessagingController,
    parseAgentMessageCompletion,
    parseAgentMessageRequestedMode,
    renderAgentMessagePrompt
} from "./agent-messaging.ts";
import {
    type ExecutorReceiptEvidence,
    type ExecutorTicketMetadata,
    inspectCoordinatorCheckpoint,
    openXacpxCoordinatorJournal,
    readXacpxCheckpointSuccession,
    reconcileCoordinatorCheckpoint,
    reconcileUnleasedCoordinatorJournals,
    XACPX_COORDINATOR_JOURNAL_ENV,
    type XacpxCoordinatorCheckpoint
} from "./coordinator-journal.ts";
import type { XacpxSessionManager } from "./manager.ts";
import { FRESH_CODEX_TURN_ORIGIN } from "./native-codex-origin.ts";
import {
    parseValidatorVerdict,
    TERMINAL_XACPX_AGENT_MESSAGE_STATES,
    TERMINAL_XACPX_TASK_STATES as TERMINAL_STATUSES,
    type XacpxAgentMessageMode,
    type XacpxAgentMessageReceipt,
    type XacpxAgentMessageRecord,
    type XacpxGroupRecord,
    xacpxRpcRequestSchema,
    type XacpxRpcResponse,
    type XacpxTaskEventRecord,
    type XacpxTaskOutcome,
    type XacpxTaskRecord,
    type XacpxTaskStatus
} from "./orchestration-contracts.ts";
import { DISCOVERY_ALLOWED_PEER_RPC_METHODS, PEER_RPC_METHODS, PeerDelegationController } from "./peer-delegation.ts";
import { delegatedFailureKind } from "./task-failure-kind.ts";

export type {
    XacpxAgentMessageReceipt,
    XacpxAgentMessageRecord,
    XacpxPeerRequestRecord,
    XacpxPeerWatchResult,
    XacpxTaskEventRecord,
    XacpxTaskRecord,
    XacpxTaskStatus
} from "./orchestration-contracts.ts";

interface DelegatedExecution {
    readonly controller: AbortController;
    readonly finished: Promise<void>;
    cancellation?: Promise<{ readonly error: unknown } | undefined>;
    cancellationOrigin?: DelegatedCancellationOrigin;
    interruptedForMessage?: boolean;
    isFinishing: boolean;
}

type DelegatedCancellationOrigin = "by coordinator request" | "by peer interrupt" | "during orchestration shutdown";

interface RegisteredCoordinator {
    readonly coordinatorSession: string;
    readonly workspace?: string;
    readonly workspaceRoot?: string;
    readonly createdAt: string;
    updatedAt: string;
}

class OrchestrationRpcError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.code = code;
    }
}

export interface XacpxOrchestrationIpcOptions {
    readonly socketPath: string;
    readonly manager: XacpxSessionManager;
    readonly readProviderCatalogSnapshot?: () => unknown;
    readonly readModelCatalog?: () => unknown;
    readonly readRoutingView?: () => Promise<unknown>;
    readonly readRuntimeStatus?: () => Promise<unknown>;
    readonly updateProviderRouting?: (request: ProviderRoutingUpdateRequest) => Promise<unknown>;
    readonly updateRouterSettings?: (update: RouterSettingsUpdate, actor: string) => Promise<unknown>;
    /**
  Catalogue startup may register an identity, but cannot launch agents.
  */
    readonly discoveryOnly?: boolean;
    readonly authorizedWorkspaceRoot?: string | null;
    readonly maxConcurrentChildrenPerCoordinator?: number;
    readonly repositoryRoot?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly coordinatorJournalDirectory?: string;
    /**
  Called with the number of running worker operations (delegated turns,
  follow-up prompts and peer executions) whenever it changes. A managed
  Router worker forwards it so its generation is not retired under them.
  */
    readonly onActiveOperationsChanged?: (count: number) => void;
    /**
    The managed worker's authoritative shared-state readiness, not process liveness.
    */
    readonly isAuthorityReady?: () => boolean;
    readonly isAdmissionClosed?: () => boolean;
    /**
  The gateway admission secret delegation execution contexts are verified
  with; defaults to the installation's local admission secret, read per
  delegation so a gateway installed after the Router started is honoured.
  */
    readonly executionContextSecret?: () => string | null;
}

export interface XacpxOrchestrationIpcHandle {
    readonly socketPath: string;
    readonly server: Server;
    /**
  Invoked only by the authenticated ingress management channel, never MCP RPC.
  */
    operatorRecovery(request: XacpxOperatorRecoveryRequest): unknown;
    hasOutstandingOperations(): boolean;
    /**
    Whether this coordinator's unresolved recovery rests on final durable
    evidence alone, so that a successor holds exactly what this owner holds.
    */
    isRecoveryInherited(coordinatorSession: string): boolean;
    /**
    Close the idle workers of every coordinator that has nothing left to do,
    and record it as settled. Coordinators with any other work are untouched.
    */
    settleIdleCoordinators(): Promise<void>;
    close(): Promise<void>;
}

const ACTIVE_STATUSES = new Set<XacpxTaskStatus>(["queued", "running", "blocked", "waiting_for_human"]);
const MAX_WATCH_TIMEOUT_MS = 45_000;
const DEFAULT_WATCH_TIMEOUT_MS = 25_000;
function agentMessageReceipt(record: XacpxAgentMessageRecord, isDeduplicated: boolean): XacpxAgentMessageReceipt {
    return {
        messageId: record.messageId,
        status: record.status,
        modeUsed: record.mode,
        route: "local",
        targetState: record.targetStateAtAdmission ?? "unknown",
        completion: record.completion,
        admittedAt: record.createdAt,
        ...(isDeduplicated && { deduplicated: true })
    };
}

const DEFAULT_MAX_CONCURRENT_CHILDREN = 4;
/**
The peer messages one worker reports to its coordinator. The tail is the
part that explains the worker's current state.
*/
const MAX_AGENT_MESSAGE_VIEWS = 20;
/**
The unresolved executions one eligibility read lists; the count covers the rest.
*/
const MAX_RECOVERY_BLOCKER_VIEWS = 20;
const PROGRESS_CHECKPOINT_INTERVAL_MS = 60_000;
const RECOVERY_RECHECK_INITIAL_MS = 1000;
const RECOVERY_RECHECK_MAX_INTERVAL_MS = 4000;
const RECOVERY_RECHECK_BUDGET_MS = 30_000;
const COORDINATOR_SESSION_REQUIRED_MESSAGE = "coordinatorSession is required";
const COORDINATOR_TASK_REQUIRED_MESSAGE = "coordinatorSession and taskId are required";
const RECOVERY_RETRY_NOTICE = " Automatic recovery is retrying.";
const RECOVERY_RECONCILE_HINT = " Run `autodev xacpx inspect` to reconcile.";
const TASK_LIST_COLLATOR = new Intl.Collator();

/**
The methods a discovery-only coordinator may serve. It never launches an
agent; it only answers what a frontend needs to discover the runtime.
*/
const DISCOVERY_ALLOWED_ORCHESTRATION_METHODS = new Set([
    "coordinator.register_external",
    "coordinator.close",
    "coordinator.unregister_external",
    "task.list",
    "task.get",
    "agent.list",
    "agent.message.get",
    "provider.list",
    "provider.model-catalog",
    PROVIDER_CONTROL_CATALOG_RPC_METHOD,
    PROVIDER_ROUTING_VIEW_RPC_METHOD,
    RUNTIME_STATUS_RPC_METHOD
]);

/**
The display name a pinned worker session is published under: the role it
plays and the provider and model that serve it.
*/
function formatAgentDisplayName(session: PinnedSessionRecord): string {
    return `${session.role} (${session.provider}/${session.model})`;
}

/**
The state and reason one executor ticket reports, as the suffix every
refusal message carries.
*/
function ticketStateSuffix(receipt: ExecutorReceiptEvidence): string {
    return receipt.reason ? `, reason=${receipt.reason}` : "";
}

/**
The notice a refusal carries: recovery is still retrying, or the action the
operator still has to take.
*/
function recoveryNotice(isRechecking: boolean, alternative: string): string {
    return isRechecking ? RECOVERY_RETRY_NOTICE : alternative;
}

interface RecoveryScopeCheck {
    readonly kind: "coordinator" | "delegate" | "worker" | "peer";
    readonly workerSession?: string;
    readonly role?: string;
    readonly cwd?: string;
    readonly readOnly?: boolean;
}

/**
Why unresolved recovery refuses a scope of new work.
*/
interface RecoveryDenial {
    readonly state: string;
    readonly message: string;
    readonly transport?: "acp" | "opencli";
}

function recoveryDenial(state: string, message: string, transport?: "acp" | "opencli"): RecoveryDenial {
    return { state, message, ...(transport !== undefined && { transport }) };
}

interface RecoveryAttemptState {
    attempts: number;
    lastAttemptAt: string | null;
    nextAttemptAt: string | null;
}

function isRoleReadOnly(role: string | undefined): boolean {
    return role !== undefined && hasRoleContract(role) && roleContract(role).readOnly === true;
}

function arePathsOverlapping(leftPath: string, rightPath: string): boolean {
    try {
        const left = resolvePathWithExistingAncestor(leftPath);
        const right = resolvePathWithExistingAncestor(rightPath);
        return isPathWithin(left, right) || isPathWithin(right, left);
    } catch {
        return true; // Fail closed when paths cannot be resolved.
    }
}

function nonEmptyString(value: unknown): string | null {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseProviderRoutingUpdate(parameters: Record<string, unknown>): ProviderRoutingUpdateRequest | null {
    const parsed = providerRoutingUpdateRpcSchema.safeParse(parameters);
    if (!parsed.success) return null;

    const { provider, scope, agentRole, enabled, priority, model, reasoningEffort } = parsed.data;
    const normalizedAgentRole = agentRole?.toLowerCase();
    if (normalizedAgentRole === "orchestrator") return null;
    if (normalizedAgentRole && !hasRoleContract(normalizedAgentRole)) return null;

    const normalizedScope = scope ?? (normalizedAgentRole ? "subagent" : undefined);
    const update = {
        ...(enabled !== undefined && { enabled }),
        ...(scope && { scope }),
        ...(normalizedAgentRole && { agentRole: normalizedAgentRole }),
        ...(priority !== undefined && { priority }),
        ...(model !== undefined && { model: model as string | null }),
        ...(reasoningEffort !== undefined && { reasoningEffort: reasoningEffort as string | null })
    };
    return {
        provider,
        update,
        inventoryRole: normalizedAgentRole ?? (normalizedScope === "orchestrator" ? "orchestrator" : "default"),
        operatorActor: parsed.data.operatorActor ?? null
    };
}

function isTerminal(status: XacpxTaskStatus): boolean {
    return TERMINAL_STATUSES.has(status);
}

/**
Start AutoDev's canonical XACPX orchestration IPC server backed by
`XacpxSessionManager`. Unix-domain sockets are the qualified production
transport. Windows named pipes are exercised in isolated fixtures, but Node's
public API does not establish restrictive pipe ACLs.
*/
function ignoreOrchestrationServerError(): void {
    // Post-listen socket errors are absorbed so transient accept failures do not
    // crash the orchestration IPC server.
}

export async function startXacpxOrchestrationIpcServer(options: XacpxOrchestrationIpcOptions): Promise<XacpxOrchestrationIpcHandle> {
    type DelegatedTurnOutcome = { readonly result: SessionTurnResult } | { readonly error: unknown };
    const { socketPath, manager } = options;
    const maxConcurrent = options.maxConcurrentChildrenPerCoordinator ?? DEFAULT_MAX_CONCURRENT_CHILDREN;
    const repositoryRoot = options.repositoryRoot ?? resolveRuntimeSourceRoot(import.meta.dirname, options.env?.AUTODEV_REPO_ROOT);
    const environment = options.env ?? process.env;
    const executionContextSecret = options.executionContextSecret ?? (() => readLocalAdmission(operatorCodexHome(environment))?.secret ?? null);
    const globalWorkspaceRoot = options.authorizedWorkspaceRoot?.trim() || null;

    const coordinators = new Map<string, RegisteredCoordinator>();
    const tasks = new Map<string, XacpxTaskRecord>();
    const latestTaskByWorker = new Map<string, XacpxTaskRecord>();
    const groups = new Map<string, XacpxGroupRecord>();
    const executions = new Map<string, DelegatedExecution>();
    const waiters = new Map<string, Set<() => void>>();
    const workerOperations = new Map<string, Set<Promise<void>>>();
    let activeOperationCount = 0;
    const reportActiveOperations = (delta: 1 | -1): void => {
        activeOperationCount += delta;
        try {
            options.onActiveOperationsChanged?.(activeOperationCount);
        } catch {
            // Reporting must never change an operation's outcome.
        }
    };
    const enqueueWorkerTurn = createKeyedSerialQueue();
    const agentMessages = new AgentMessagingController();
    const workerToCoordinator = new Map<string, string>();
    const sockets = new Set<Socket>();
    const activeRpcRequests = new Map<Promise<void>, string | null>();
    const journalRoot = options.discoveryOnly ? undefined : (options.coordinatorJournalDirectory ?? environment[XACPX_COORDINATOR_JOURNAL_ENV]);
    const journals = new Map<string, ReturnType<typeof openXacpxCoordinatorJournal>>();
    const mayHaveExecuted = new Set<string>();
    const quarantined = new Set<string>();
    const recoveryTickets = new Map<string, string[]>();
    const ticketMetadata = new Map<string, Record<string, ExecutorTicketMetadata>>();
    const receiptRecovery = new Set<string>();
    const recoveryRechecks = new Map<string, ReturnType<typeof setTimeout>>();
    const recoveryInFlight = new Map<string, Promise<void>>();
    const recoveryAttempts = new Map<string, RecoveryAttemptState>();
    const closingCoordinators = new Set<string>();
    const persistenceFailures = new Set<string>();
    let isClosing = false;

    const persistCoordinator = (identity: string, isRequired = true): void => {
        const session = stableXacpxCoordinatorSession(identity);
        const journal = journals.get(session);
        if (!journal) return;
        const coordinator = coordinators.get(session);
        if (!coordinator?.workspaceRoot) throw new Error("XACPX coordinator has no journal workspace.");
        try {
            const metadata = ticketMetadata.get(session);
            const checkpoint: XacpxCoordinatorCheckpoint = {
                version: 1,
                coordinatorSession: session,
                workspaceRoot: coordinator.workspaceRoot,
                createdAt: coordinator.createdAt,
                mayHaveExecuted: mayHaveExecuted.has(session),
                ...(recoveryTickets.has(session) && {
                    recoveryTickets: recoveryTickets.get(session)!
                }),
                ...(metadata &&
                    Object.keys(metadata).length > 0 && {
                        ticketMetadata: metadata
                    }),
                tasks: tasks
                    .values()
                    .filter((task) => task.coordinatorSession === session)
                    .toArray(),
                groups: groups
                    .values()
                    .filter((group) => group.coordinatorSession === session)
                    .toArray(),
                peers: peerController.snapshot(session),
                messages: agentMessages.snapshot(session)
            };
            journal.save(checkpoint);
            persistenceFailures.delete(session);
        } catch {
            persistenceFailures.add(session);
            if (isRequired)
                throw new OrchestrationRpcError(
                    "ORCHESTRATION_CHECKPOINT_UNAVAILABLE",
                    "The XACPX coordinator could not durably record its operation."
                );
        }
    };

    function publishCleanCheckpoint(session: string): void {
        const journal = journals.get(session);
        if (!journal) return;
        const tickets = recoveryTickets.get(session);
        const previousMetadata = ticketMetadata.get(session);
        mayHaveExecuted.delete(session);
        recoveryTickets.set(session, []);
        ticketMetadata.delete(session);
        try {
            persistCoordinator(session);
        } catch (error) {
            mayHaveExecuted.add(session);
            if (tickets) recoveryTickets.set(session, tickets);
            else recoveryTickets.delete(session);
            if (previousMetadata) ticketMetadata.set(session, previousMetadata);
            throw error;
        }
        journal.discardTickets(tickets ?? []);
    }

    function pruneSettledTickets(session: string): string[] {
        const journal = journals.get(session);
        const tickets = recoveryTickets.get(session);
        if (!journal || !tickets || tickets.length === 0) return [];
        const receipts = journal.inspectTickets(tickets);
        if (!receipts) return [];
        const metadata = ticketMetadata.get(session);
        const settledIds: string[] = [];
        const remaining: string[] = [];
        for (const receipt of receipts) {
            const meta = metadata?.[receipt.ticketId];
            const isWorkerBusy = meta !== undefined && workerOperations.has(meta.workerSession);
            if (!isWorkerBusy && receipt.state === "settled") {
                settledIds.push(receipt.ticketId);
            } else {
                remaining.push(receipt.ticketId);
            }
        }
        if (settledIds.length === 0) return [];
        const previousTickets = [...tickets];
        const previousMetadata = metadata ? { ...metadata } : undefined;
        recoveryTickets.set(session, remaining);
        if (metadata) {
            for (const id of settledIds) delete metadata[id];
            if (Object.keys(metadata).length === 0) ticketMetadata.delete(session);
        }
        try {
            persistCoordinator(session);
        } catch {
            recoveryTickets.set(session, previousTickets);
            if (previousMetadata) ticketMetadata.set(session, previousMetadata);
            return [];
        }
        journal.discardTickets(settledIds);
        return settledIds;
    }

    function doesCoordinatorHaveActiveWork(session: string): boolean {
        return (
            workerOperations.keys().some((worker) => workerToCoordinator.get(worker) === session) ||
            tasks.values().some((task) => task.coordinatorSession === session && !isTerminal(task.status)) ||
            peerController.hasActiveExecutions(session) ||
            peerController.snapshot(session).some((peer) => peer.status === "running") ||
            agentMessages.hasPending(session)
        );
    }

    function doesCoordinatorHaveOutstandingWork(session: string): boolean {
        return listCoordinatorWorkers(session).length > 0 || doesCoordinatorHaveActiveWork(session);
    }

    function workspaceScopeActivity(session: string, workspace: unknown) {
        if (typeof workspace !== "string" || coordinators.get(session)?.workspaceRoot !== validateDelegatedWorkspace(workspace)) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Scope activity requires the matching coordinator and workspace.");
        }
        if (closingCoordinators.has(session) || hasUnresolvedRecoveryState(session)) {
            return "unavailable";
        }
        if (peerController.snapshot(session).some((peer) => peer.status === "needs_confirmation")) {
            return "approval_required";
        }
        return doesCoordinatorHaveActiveWork(session) ||
            listCoordinatorWorkers(session).some((worker) => manager.describeSessionActivity(worker.sessionId).state !== "idle")
            ? "busy"
            : "idle";
    }

    function cancelRecoveryRecheck(session: string): void {
        clearTimeout(recoveryRechecks.get(session));
        recoveryRechecks.delete(session);
        const state = recoveryAttempts.get(session);
        if (state) state.nextAttemptAt = null;
    }

    function hasUnresolvedRecoveryState(session: string): boolean {
        return (
            quarantined.has(session) ||
            receiptRecovery.has(session) ||
            persistenceFailures.has(session) ||
            manager.hasUncertainCoordinatorCleanup(session)
        );
    }

    /**
    Whether an execution was read-only, as the refusal messages name it.
    */
    function executionKind(meta: ExecutorTicketMetadata): string {
        return meta.readOnly ? "read-only" : "mutating";
    }

    /**
    The executor tickets of one coordinator that no receipt has settled and
    that no healthy live worker still owns.
    */
    function unresolvedRecoveryReceipts(session: string, receipts: readonly ExecutorReceiptEvidence[]): readonly ExecutorReceiptEvidence[] {
        const metadataMap = ticketMetadata.get(session);
        const uncertainWorkers = new Set(manager.listUncertainWorkers(session));
        const isHealthyLiveWorkerTicket = (ticketId: string, state: string): boolean => {
            if (state !== "unrecorded" || receiptRecovery.has(session)) return false;
            const meta = metadataMap?.[ticketId];
            if (!meta) return false;
            return (
                !uncertainWorkers.has(meta.workerSession) &&
                (manager.getPinnedSession(meta.workerSession) !== null || workerOperations.has(meta.workerSession))
            );
        };
        return receipts.filter((receipt) => receipt.state !== "settled" && !isHealthyLiveWorkerTicket(receipt.ticketId, receipt.state));
    }

    /**
    Why one unresolved executor ticket refuses a coordinator or worker scope,
    or any scope at all when the ticket does not say what it covered.
    */
    function coordinatorScopeDenial(
        scope: RecoveryScopeCheck,
        receipt: ExecutorReceiptEvidence,
        meta: ExecutorTicketMetadata | undefined,
        isRechecking: boolean
    ): RecoveryDenial | null {
        if (receipt.state === "invalid" || receipt.state === "unreadable") {
            return recoveryDenial(
                "missing_evidence",
                `Executor receipt '${receipt.ticketId}' is ${receipt.state}. New work is blocked until operator inspection and reconciliation.`
            );
        }
        if (!meta) {
            // Tickets from older checkpoints without scope metadata remain
            // conservatively coordinator-wide blocked.
            return recoveryDenial(
                receipt.reason ?? receipt.state,
                `XACPX coordinator has unresolved prior execution (ticket ${receipt.ticketId}, state=${receipt.state}${ticketStateSuffix(receipt)}).${recoveryNotice(isRechecking, RECOVERY_RECONCILE_HINT)}`
            );
        }
        if (scope.kind === "coordinator") {
            return recoveryDenial(
                receipt.reason ?? receipt.state,
                `Coordinator cannot close or retire while ticket ${receipt.ticketId} (${meta.role}/${meta.provider}, state=${receipt.state}${ticketStateSuffix(receipt)}) is unresolved.`,
                meta.transport
            );
        }
        if (scope.workerSession && scope.workerSession === meta.workerSession) {
            return recoveryDenial(
                receipt.reason ?? receipt.state,
                `Worker '${meta.workerSession}' has unresolved prior cleanup (ticket ${receipt.ticketId}, state=${receipt.state}${ticketStateSuffix(receipt)}) is unresolved.${recoveryNotice(isRechecking, "")}`,
                meta.transport
            );
        }
        return null;
    }

    /**
    Why one unresolved executor ticket conflicts with the scope's own delegated
    or peer operation, or null when it does not. A disjoint read-only scope stays available.
    */
    function delegationScopeDenial(
        scope: RecoveryScopeCheck,
        receipt: ExecutorReceiptEvidence,
        meta: ExecutorTicketMetadata,
        isRechecking: boolean
    ): RecoveryDenial | null {
        if (scope.kind === "peer") {
            // Peer requests without explicit disjoint paths remain fail-closed when
            // any mutating ticket or matching worker is unresolved.
            if (!meta.readOnly || !scope.cwd || arePathsOverlapping(meta.cwd, scope.cwd)) {
                return recoveryDenial(
                    receipt.reason ?? receipt.state,
                    `Peer delegation conflicts with unresolved ${meta.role} execution (ticket ${receipt.ticketId}, cwd=${meta.cwd}, state=${receipt.state}${ticketStateSuffix(receipt)}).`,
                    meta.transport
                );
            }
            return null;
        }
        if (!scope.cwd) {
            return recoveryDenial(
                receipt.reason ?? receipt.state,
                `Operation conflicts with unresolved ${meta.role} execution (ticket ${receipt.ticketId}, state=${receipt.state}${ticketStateSuffix(receipt)}).`,
                meta.transport
            );
        }
        if (!arePathsOverlapping(meta.cwd, scope.cwd)) {
            // Disjoint directory subtree: demonstrably independent scope.
            return null;
        }
        if (!meta.readOnly || !scope.readOnly) {
            return recoveryDenial(
                receipt.reason ?? receipt.state,
                `Delegation in '${scope.cwd}' conflicts with unresolved ${executionKind(meta)} ${meta.role} execution in '${meta.cwd}' (ticket ${receipt.ticketId}, provider=${meta.provider}, state=${receipt.state}${ticketStateSuffix(receipt)}).${recoveryNotice(isRechecking, " Disjoint workspaces remain available; inspect with `autodev xacpx inspect`.")}`,
                meta.transport
            );
        }
        if (scope.kind === "delegate" && scope.role === meta.role) {
            return recoveryDenial(
                receipt.reason ?? receipt.state,
                `Duplicate ${meta.role} delegation in '${scope.cwd}' is blocked while prior execution (ticket ${receipt.ticketId}, provider=${meta.provider}, state=${receipt.state}${ticketStateSuffix(receipt)}) is unresolved.${recoveryNotice(isRechecking, " Inspect with `autodev xacpx inspect`.")}`,
                meta.transport
            );
        }
        return null;
    }

    /**
    Why unresolved recovery refuses one scope of new work, or null when it does
    not. The gate and the agent's own inspection both read this one answer.
    */
    function recoveryScopeDenial(session: string, scope: RecoveryScopeCheck): RecoveryDenial | null {
        if (isClosing || closingCoordinators.has(session)) {
            return recoveryDenial("shutting_down", "XACPX coordinator is shutting down; retry after ownership settles.");
        }
        if (persistenceFailures.has(session)) {
            return recoveryDenial(
                "checkpoint_unavailable",
                "XACPX coordinator checkpoint persistence failed. New work is blocked until storage is healthy."
            );
        }
        const isQuarantined = quarantined.has(session);
        const isReceiptRecovery = receiptRecovery.has(session);
        const hasUncertainCleanup = manager.hasUncertainCoordinatorCleanup(session);
        if (!isQuarantined && !isReceiptRecovery && !hasUncertainCleanup) {
            return null;
        }
        // Legacy dirty checkpoints or explicit unverifiable quarantine have no
        // machine ticket scope and must remain coordinator-wide fail-closed.
        if (isQuarantined && !isReceiptRecovery && !hasUncertainCleanup) {
            return recoveryDenial(
                "legacy_recovery_state",
                "XACPX coordinator history was recovered without machine settlement tickets (legacy or unverifiable checkpoint). Run `autodev xacpx inspect` and reconcile before dispatching new work."
            );
        }
        const journal = journals.get(session);
        const tickets = recoveryTickets.get(session);
        const receipts = journal && tickets ? journal.inspectTickets(tickets) : null;
        if (!receipts || !journal || !tickets || tickets.length === 0) {
            return recoveryDenial(
                "missing_evidence",
                "XACPX coordinator has unresolved prior execution without verifiable ticket evidence. New work is blocked until reconciliation."
            );
        }
        const unresolved = unresolvedRecoveryReceipts(session, receipts);
        if (unresolved.length === 0) {
            // Every uncertain receipt is settled, yet manager still holds an uncertain worker
            // (for example, an active worker that has not yet been retired).
            if (scope.kind === "coordinator") {
                return recoveryDenial("active_cleanup", "XACPX coordinator cleanup is still settling.");
            }
            const uncertainWorkers = new Set(manager.listUncertainWorkers(session));
            if (scope.workerSession && uncertainWorkers.has(scope.workerSession)) {
                return recoveryDenial("active_cleanup", `Worker '${scope.workerSession}' is still settling prior cleanup.`);
            }
            return null;
        }
        const isRechecking = recoveryRechecks.has(session);
        const metadataMap = ticketMetadata.get(session);
        for (const receipt of unresolved) {
            const meta = metadataMap?.[receipt.ticketId];
            const denial =
                coordinatorScopeDenial(scope, receipt, meta, isRechecking) ??
                (meta ? delegationScopeDenial(scope, receipt, meta, isRechecking) : null);
            if (denial) return denial;
        }
        return null;
    }

    function assertRecoveryScopeAllowed(session: string, scope: RecoveryScopeCheck): void {
        const denial = recoveryScopeDenial(session, scope);
        if (!denial) return;
        recordXacpxRecoveryEvent({
            phase: "blocked",
            scope: scope.kind,
            state: denial.state,
            ...(denial.transport !== undefined && { transport: denial.transport }),
            attempts: recoveryAttempts.get(session)?.attempts ?? 0
        });
        throw new OrchestrationRpcError("ORCHESTRATION_RECOVERY_REQUIRED", denial.message);
    }

    /**
    What unresolved recovery means for a new delegation of `role` in this
    coordinator's own workspace, or null when nothing is unresolved. It reads
    the coordinator's own journal only, and changes nothing.
    */
    function delegationRecovery(session: string, role: string, workspaceRoot: string): DelegationRecovery | null {
        if (!hasUnresolvedRecoveryState(session)) return null;
        const denial = recoveryScopeDenial(session, { kind: "delegate", role, cwd: workspaceRoot, readOnly: isRoleReadOnly(role) });
        const journal = journals.get(session);
        const snapshot = journal?.readCurrent();
        const receipts = journal && snapshot ? journal.inspectTickets(snapshot.recoveryTickets) : null;
        const unresolved = new Set(unresolvedRecoveryReceipts(session, receipts ?? []).map((receipt) => receipt.ticketId));
        const report = snapshot ? inspectCoordinatorCheckpoint(snapshot, receipts, true) : null;
        const blockers = report?.blockingScopes.filter((blocker) => blocker.ticketId === undefined || unresolved.has(blocker.ticketId)) ?? [];
        if (!denial && blockers.length === 0) return null;
        const isRetrying = recoveryRechecks.has(session);
        const isScoped =
            !persistenceFailures.has(session) &&
            blockers.length > 0 &&
            blockers.every((blocker) => blocker.scope === "worker_and_path" && !["invalid", "unreadable"].includes(blocker.settlementState));
        return {
            delegation: denial ? "blocked" : "available",
            disposition: isRetrying ? "retrying" : isScoped ? "independent_work" : "operator_required",
            reason: denial?.message ?? null,
            requiredEvidence: report?.recommendedAction ?? null,
            nextAttemptAt: recoveryAttempts.get(session)?.nextAttemptAt ?? null,
            blockerCount: blockers.length,
            blockers: blockers.slice(0, MAX_RECOVERY_BLOCKER_VIEWS)
        };
    }

    /**
  A late supervisor receipt or OpenCLI settlement must unblock its coordinator
  without requiring another delegation or an operator action. Bound the
  observation window with capped backoff; subsequent authorized requests still
  re-evaluate durable evidence.
  */
    function scheduleRecoveryRecheck(session: string): void {
        if (
            isClosing ||
            closingCoordinators.has(session) ||
            !journals.has(session) ||
            persistenceFailures.has(session) ||
            recoveryRechecks.has(session) ||
            !recoveryTickets.get(session)?.length
        )
            return;
        const deadline = performance.now() + RECOVERY_RECHECK_BUDGET_MS;
        let delayMs = RECOVERY_RECHECK_INITIAL_MS;
        const attemptState = recoveryAttempts.get(session) ?? {
            attempts: 0,
            lastAttemptAt: null,
            nextAttemptAt: null
        };
        recoveryAttempts.set(session, attemptState);
        const armNext = (): void => {
            attemptState.nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
            recoveryRechecks.set(
                session,
                setTimeout(() => {
                    void recheck();
                }, delayMs).unref()
            );
        };
        const recheck = async (): Promise<void> => {
            if (isClosing || closingCoordinators.has(session) || !journals.has(session)) {
                cancelRecoveryRecheck(session);
                return;
            }
            try {
                await reconcileRecoveredCoordinator(session);
            } catch {
                persistenceFailures.add(session);
            }
            if (
                persistenceFailures.has(session) ||
                (!receiptRecovery.has(session) && !manager.hasUncertainCoordinatorCleanup(session)) ||
                performance.now() >= deadline
            ) {
                cancelRecoveryRecheck(session);
                return;
            }
            delayMs = Math.min(RECOVERY_RECHECK_MAX_INTERVAL_MS, attemptState.attempts < 2 ? RECOVERY_RECHECK_INITIAL_MS : delayMs * 2);
            armNext();
        };
        armNext();
    }

    function reconcileRecoveredCoordinator(session: string): Promise<void> {
        const existing = recoveryInFlight.get(session);
        if (existing) return existing;
        const settle = async (): Promise<void> => {
            try {
                await reconcileRecoveredCoordinatorOnce(session);
            } finally {
                if (recoveryInFlight.get(session) === run) {
                    recoveryInFlight.delete(session);
                }
            }
        };
        const run = settle();
        recoveryInFlight.set(session, run);
        return run;
    }

    /**
    The authoritative OpenCLI execution state of one unrecorded ticket, or
    null when the lookup cannot be made.
    */
    async function lookupOpencliExecution(
        executionId: string
    ): Promise<Awaited<ReturnType<XacpxSessionManager["reconcileOpencliExecution"]>> | null> {
        try {
            return await manager.reconcileOpencliExecution(executionId, { cancel: true });
        } catch {
            // A lookup that cannot be made leaves no settlement to record.
            return null;
        }
    }

    /**
    Settle one unrecorded OpenCLI ticket against the authoritative execution
    state, so a lost response or a service restart self-heals.
    */
    async function settleOpencliReceipt(
        journal: ReturnType<typeof openXacpxCoordinatorJournal>,
        receipt: ExecutorReceiptEvidence,
        meta: ExecutorTicketMetadata | undefined,
        attemptState: RecoveryAttemptState
    ): Promise<void> {
        const admitted = receipt.diagnostics?.find((d) => d.event === "admitted");
        const transport = meta?.transport ?? admitted?.attribution.transport;
        if (transport !== "opencli") return;
        const workerSession = meta?.workerSession ?? admitted?.attribution.workerSession;
        if (workerSession && workerOperations.has(workerSession)) return;
        const executionId = meta?.executionId ?? receipt.ticketId;
        const lookup = await lookupOpencliExecution(executionId);
        const provider = meta?.provider ?? admitted?.attribution.provider;
        const model = meta?.model ?? admitted?.attribution.model;
        const settlement = verifiedOpencliSettlement(lookup, { executionId, ...(provider && { provider }), ...(model && { model }) });
        if (!settlement) return;

        journal.recordAuthoritativeSettlement(receipt.ticketId, "opencli", settlement.settlementReason ?? "completed");
        recordXacpxRecoveryEvent({
            phase: "opencli_reconciled",
            transport: "opencli",
            state: settlement.settlementReason ?? "completed",
            attempts: attemptState.attempts
        });
    }

    /**
    Settle the unrecorded OpenCLI tickets of one coordinator, one ticket at a
    time, so every settlement is recorded before the next ticket is queried.
    */
    async function settleOpencliReceipts(
        journal: ReturnType<typeof openXacpxCoordinatorJournal>,
        receipts: readonly ExecutorReceiptEvidence[],
        metadataMap: Record<string, ExecutorTicketMetadata> | undefined,
        attemptState: RecoveryAttemptState,
        index = 0
    ): Promise<void> {
        const receipt = receipts[index];
        if (!receipt) return;
        if (receipt.state === "unrecorded") {
            await settleOpencliReceipt(journal, receipt, metadataMap?.[receipt.ticketId], attemptState);
        }
        await settleOpencliReceipts(journal, receipts, metadataMap, attemptState, index + 1);
    }

    /**
    Retire the workers whose receipts have now settled, preserving unrelated
    healthy persistent workers on the same coordinator. The workers that
    remain uncertain are returned.
    */
    function retireSettledWorkers(
        session: string,
        receipts: readonly ExecutorReceiptEvidence[],
        metadataMap: Record<string, ExecutorTicketMetadata> | undefined
    ): Set<string> {
        const uncertainWorkers = new Set(manager.listUncertainWorkers(session));
        for (const receipt of receipts) {
            if (receipt.state !== "settled") continue;
            const meta = metadataMap?.[receipt.ticketId];
            const admitted = receipt.diagnostics?.find((d) => d.event === "admitted");
            const workerSession = meta?.workerSession ?? admitted?.attribution.workerSession;
            if (
                workerSession &&
                uncertainWorkers.has(workerSession) &&
                !workerOperations.has(workerSession) &&
                manager.retireVerifiedSettledWorker(session, workerSession)
            ) {
                uncertainWorkers.delete(workerSession);
            }
        }
        return uncertainWorkers;
    }

    /**
    Retire the remaining inert uncertain workers of one coordinator without
    disturbing healthy workers. False means a worker could not be retired yet
    and the coordinator has to be rechecked later.
    */
    function canRetireRemainingUncertainWorkers(
        session: string,
        journal: ReturnType<typeof openXacpxCoordinatorJournal>,
        tickets: readonly string[]
    ): boolean {
        const remainingUncertain = manager.listUncertainWorkers(session);
        for (const workerId of remainingUncertain) {
            if (workerOperations.has(workerId)) {
                scheduleRecoveryRecheck(session);
                return false;
            }
            if (!manager.retireVerifiedSettledWorker(session, workerId)) {
                scheduleRecoveryRecheck(session);
                return false;
            }
        }
        // Fallback for older uncertain coordinator records without per-worker map.
        if (manager.hasUncertainCoordinatorCleanup(session) && journal.ticketsSettled(tickets)) {
            const workers = listCoordinatorWorkers(session);
            if (
                workers.length > 0 &&
                !doesCoordinatorHaveActiveWork(session) &&
                !manager.retireVerifiedSettledWorkers(
                    session,
                    workers.map((worker) => worker.sessionId)
                )
            ) {
                scheduleRecoveryRecheck(session);
                return false;
            }
        }
        return true;
    }

    async function reconcileRecoveredCoordinatorOnce(session: string): Promise<void> {
        const isRecovered = receiptRecovery.has(session);
        const lateSettlement = manager.hasUncertainCoordinatorCleanup(session);
        if ((!isRecovered && !lateSettlement) || persistenceFailures.has(session)) return;
        const journal = journals.get(session);
        const tickets = recoveryTickets.get(session);
        // An empty set is not proof of a current-generation uncertain launch.
        // Never replace lost or malformed machine evidence with terminal tasks.
        if (!tickets || !journal || !mayHaveExecuted.has(session) || (lateSettlement && tickets.length === 0)) return;

        const attemptState = recoveryAttempts.get(session) ?? {
            attempts: 0,
            lastAttemptAt: null,
            nextAttemptAt: null
        };
        attemptState.attempts += 1;
        attemptState.lastAttemptAt = new Date().toISOString();
        recoveryAttempts.set(session, attemptState);

        // Query authoritative OpenCLI execution state for any unrecorded OpenCLI
        // tickets so lost responses, disconnects, or service restarts self-heal.
        const initialReceipts = journal.inspectTickets(tickets) ?? [];
        const metadataMap = ticketMetadata.get(session);
        await settleOpencliReceipts(journal, initialReceipts, metadataMap, attemptState);
        // ACP recovery consumes only the durable supervisor/nonlaunch receipt.
        // Best-effort process logs cannot establish detached descendant cleanup.

        const updatedReceipts = journal.inspectTickets(tickets) ?? [];
        const uncertainWorkers = retireSettledWorkers(session, updatedReceipts, metadataMap);

        const isHealthyLiveTicket = (ticketId: string, state: string): boolean => {
            if (isRecovered || state !== "unrecorded") return false;
            const meta = metadataMap?.[ticketId];
            if (!meta) return false;
            return (
                !uncertainWorkers.has(meta.workerSession) &&
                (manager.getPinnedSession(meta.workerSession) !== null || workerOperations.has(meta.workerSession))
            );
        };
        const remainingUnresolved = updatedReceipts.filter(
            (receipt) => receipt.state !== "settled" && !isHealthyLiveTicket(receipt.ticketId, receipt.state)
        );
        const isAllUncertainSettled = remainingUnresolved.length === 0;
        if (!isAllUncertainSettled) {
            // Narrow the blocking set by pruning any already-settled inactive tickets
            // while leaving unresolved tickets and their receipts intact.
            if (!isRecovered) {
                pruneSettledTickets(session);
            }
            if (remainingUnresolved.some((r) => r.state === "unrecorded")) {
                scheduleRecoveryRecheck(session);
            }
            return;
        }

        // All uncertain tickets are settled! Retire any remaining inert uncertain
        // workers belonging to this coordinator without disturbing healthy workers.
        if (lateSettlement && !canRetireRemainingUncertainWorkers(session, journal, tickets)) {
            return;
        }

        if (doesCoordinatorHaveOutstandingWork(session)) {
            // Healthy unrelated persistent workers are still alive; prune the settled
            // recovery tickets while keeping active persistent sessions intact.
            pruneSettledTickets(session);
        } else {
            peerController.cancelPendingForCoordinator(session);
            publishCleanCheckpoint(session);
        }
        manager.acknowledgeCoordinatorSettlement(session);
        quarantined.delete(session);
        receiptRecovery.delete(session);
        cancelRecoveryRecheck(session);
        recordXacpxRecoveryEvent({
            phase: "auto_recovered",
            state: "settled",
            attempts: attemptState.attempts
        });
    }

    const notifyWaiters = (taskId: string): void => {
        const set = waiters.get(taskId);
        if (!set) return;
        waiters.delete(taskId);
        for (const wake of set) wake();
    };

    const appendEvent = (task: XacpxTaskRecord, event: Omit<XacpxTaskEventRecord, "seq" | "at">): void => {
        const at = new Date().toISOString();
        task.eventSeq += 1;
        task.updatedAt = at;
        task.events.push({
            seq: task.eventSeq,
            at,
            ...event
        });
        persistCoordinator(task.coordinatorSession, false);
        notifyWaiters(task.taskId);
    };

    /**
    Record what a running turn reported. The same summary again is a fresher
    time and tool count, not another event: a long turn would fill every read
    of the task with copies. The journal keeps up within a minute, so a task
    recovered after a restart still says when it was last seen working.
    */
    function recordProgress(task: XacpxTaskRecord, progress: XacpxTurnProgress): void {
        const latest = task.events.at(-1);
        const isRepeat = latest?.type === "progress" && latest.summary === progress.summary;
        const isCheckpointDue =
            Math.floor(Date.parse(progress.at) / PROGRESS_CHECKPOINT_INTERVAL_MS) !==
            Math.floor(Date.parse(task.lastProgressAt ?? task.createdAt) / PROGRESS_CHECKPOINT_INTERVAL_MS);
        task.updatedAt = progress.at;
        task.lastProgressAt = progress.at;
        task.lastProgressSummary = progress.summary;
        if (progress.tools) {
            task.toolCalls = progress.tools.toolCalls;
            task.lastToolActivityAt = progress.tools.lastToolActivityAt;
        }
        if (!isRepeat) appendEvent(task, { type: "progress", status: task.status, summary: progress.summary });
        else if (isCheckpointDue) persistCoordinator(task.coordinatorSession, false);
    }

    /**
    Record the first owned cancellation request before signalling the executor. Origin is represented in
    the durable event and summary using the existing journal schema; a later shutdown must not overwrite
    an earlier coordinator cancellation or peer interruption.
    */
    function requestDelegatedCancellation(task: XacpxTaskRecord, execution: DelegatedExecution, origin: DelegatedCancellationOrigin): void {
        if (execution.isFinishing || execution.controller.signal.aborted) return;
        execution.cancellationOrigin = origin;
        task.cancelRequestedAt = new Date().toISOString();
        task.summary = `Delegated task cancellation requested ${origin}`;
        appendEvent(task, { type: "cancel_requested", status: task.status, summary: task.summary });
        execution.controller.abort();
    }

    function recordAllocationFailure(task: XacpxTaskRecord, error: unknown): void {
        if (!(error instanceof AllocationUnavailableError)) return;
        task.allocationUnavailable = true;
        if (error.providerLimitReached) task.allocationLimited = true;
    }

    function assignCompletedValidatorVerdict(task: XacpxTaskRecord, outputText: string): void {
        if (task.role !== "validator") return;
        const verdict = parseValidatorVerdict(outputText);
        if (verdict !== null) task.verdict = verdict;
    }

    function settleCancelledDelegatedTask(task: XacpxTaskRecord, execution: DelegatedExecution, error: unknown): void {
        task.status = "cancelled";
        task.failureKind = "cancelled";
        if (task.cancelRequestedAt) task.cancelCompletedAt = new Date().toISOString();
        task.summary = execution.cancellationOrigin ? `Delegated task cancelled ${execution.cancellationOrigin}` : "Delegated task cancelled";
        if (error instanceof AcpTurnFailure && error.partialOutput.trim()) {
            task.resultText = `${error.partialOutput}\n\n[Incomplete: ${task.summary}]`;
        }
    }

    const applyDelegatedTurnOutcome = (
        task: XacpxTaskRecord,
        execution: DelegatedExecution,
        outcome: DelegatedTurnOutcome,
        cleanupError: unknown
    ): string | null => {
        delete task.verdict;
        if (cleanupError !== undefined) {
            task.status = "failed";
            task.failureKind = "cleanup";
            if ("result" in outcome) {
                task.resultText = outcome.result.outputText;
                task.summary = "Delegated session cleanup failed";
            } else if (cleanupError instanceof AcpSessionCleanupFailure && cleanupError.taskFailure) {
                const failure = cleanupError.taskFailure;
                task.resultText = failure.partialOutput.trim() ? `${failure.partialOutput}\n\n[Incomplete: ${failure.message}]` : failure.message;
                task.summary = `Delegated ${task.role} task failed (${failure.message}); session cleanup uncertain`;
            } else if (outcome.error instanceof AcpTurnFailure && outcome.error.partialOutput.trim()) {
                task.resultText = `${outcome.error.partialOutput}\n\n[Incomplete: ${errorMessage(outcome.error)}]`;
                task.summary = `Delegated ${task.role} task failed; session cleanup failed`;
            } else {
                task.summary = "Delegated session cleanup failed";
            }
            if (manager.hasUncertainCoordinatorCleanup(task.coordinatorSession)) {
                scheduleRecoveryRecheck(task.coordinatorSession);
            }
            return errorMessage(cleanupError);
        }

        if ("result" in outcome) {
            task.status = "completed";
            task.resultText = outcome.result.outputText;
            assignCompletedValidatorVerdict(task, outcome.result.outputText);
            task.summary = `${task.role} completed (${outcome.result.session.provider}/${outcome.result.session.model})`;
            return null;
        }
        if (execution.controller.signal.aborted) {
            settleCancelledDelegatedTask(task, execution, outcome.error);
            return null;
        }
        task.status = "failed";
        task.failureKind = delegatedFailureKind(outcome.error) ?? "turn";
        recordAllocationFailure(task, outcome.error);
        const message = errorMessage(outcome.error);
        // Partial provider output stays in the owner-scoped task result.
        task.resultText =
            outcome.error instanceof AcpTurnFailure && outcome.error.partialOutput.trim()
                ? `${outcome.error.partialOutput}\n\n[Incomplete: ${message}]`
                : message;
        task.summary = `Delegated ${task.role} task failed: ${message}`;
        return message;
    };

    const finishDelegatedTurn = async (task: XacpxTaskRecord, execution: DelegatedExecution, outcome: DelegatedTurnOutcome): Promise<void> => {
        execution.isFinishing = true;
        let cleanupError: unknown;
        let isClosedEphemeralWorker = false;
        try {
            if (execution.cancellation) {
                const failure = await execution.cancellation;
                if (failure) throw failure.error;
            } else if (task.ephemeralWorkerSession || "error" in outcome) {
                // An accepted follow-up keeps a healthy ephemeral worker alive
                // through its queue. Explicit message interruption may retain
                // a cooperatively cancelled conversation, not a dead executor.
                const hasFollowUp = agentMessages.hasPending(task.coordinatorSession, task.workerSession);
                const canContinue =
                    hasFollowUp &&
                    ("result" in outcome || execution.interruptedForMessage === true) &&
                    manager.canReuseIdleSession(task.workerSession);
                if (!canContinue) {
                    const wasClosed = await manager.closeSession(task.workerSession);
                    isClosedEphemeralWorker = task.ephemeralWorkerSession === true && !hasFollowUp && wasClosed;
                }
            }
            if (!("result" in outcome) && outcome.error instanceof AcpSessionCleanupFailure) {
                cleanupError = outcome.error;
            }
        } catch (error) {
            cleanupError = error;
        }
        const message = applyDelegatedTurnOutcome(task, execution, outcome, cleanupError);
        appendEvent(task, {
            type: "status_changed",
            status: task.status,
            summary: task.summary,
            ...(message && { message })
        });
        if (
            !isClosedEphemeralWorker ||
            task.status !== "completed" ||
            execution.controller.signal.aborted ||
            execution.cancellation ||
            !("result" in outcome) ||
            outcome.result.kind !== "acp" ||
            outcome.result.session.sessionId !== task.workerSession ||
            outcome.result.session.parentSessionId !== task.coordinatorSession ||
            outcome.result.session.cwd !== task.cwd
        )
            return;
        const origin = outcome.result[FRESH_CODEX_TURN_ORIGIN];
        if (!origin || origin.nativeThreadId !== outcome.result.acpSessionId) return;
        try {
            journals.get(task.coordinatorSession)?.recordTaskNativeCodexOrigin(task, origin);
        } catch {
            // Diagnostic metadata is optional; an absent/invalid
            // receipt never changes a completed task's outcome.
        }
    };

    const activeChildCount = (coordinatorSession: string): number => {
        let count = 0;
        for (const task of tasks.values()) {
            if (task.coordinatorSession === coordinatorSession && ACTIVE_STATUSES.has(task.status)) {
                count += 1;
            }
        }
        return count;
    };

    const beginWorkerOperation = (workerSession: string, coordinatorSession: string, scope?: RecoveryScopeCheck) => {
        const pinned = manager.getPinnedSession(workerSession);
        assertRecoveryScopeAllowed(
            coordinatorSession,
            scope ?? {
                kind: "worker",
                workerSession,
                ...(pinned && {
                    role: pinned.role,
                    cwd: pinned.cwd,
                    readOnly: isRoleReadOnly(pinned.role)
                })
            }
        );
        if (journals.has(coordinatorSession)) {
            mayHaveExecuted.add(coordinatorSession);
            persistCoordinator(coordinatorSession);
        }
        workerToCoordinator.set(workerSession, coordinatorSession);
        const completion = Promise.withResolvers<void>();
        const operations = workerOperations.get(workerSession) ?? new Set<Promise<void>>();
        operations.add(completion.promise);
        workerOperations.set(workerSession, operations);
        reportActiveOperations(1);
        let isFinished = false;
        return () => {
            if (isFinished) return;
            isFinished = true;
            operations.delete(completion.promise);
            if (operations.size === 0) workerOperations.delete(workerSession);
            try {
                // A fully closed ephemeral or failed executor no longer needs to
                // leave the coordinator dirty until the next Router shutdown.
                checkpointSettledCoordinator(coordinatorSession);
            } finally {
                completion.resolve();
                // Publish completion only after the checkpoint attempt. This count
                // describes activity, not proof that persistent ownership is clean.
                reportActiveOperations(-1);
            }
        };
    };

    const resolveBoundWorkspaceRoot = (coordinatorSession: string): string | null => {
        const coord = coordinators.get(coordinatorSession);
        if (coord?.workspaceRoot) return coord.workspaceRoot;
        return globalWorkspaceRoot;
    };

    const listCoordinatorWorkers = (coordinatorSession: string): PinnedSessionRecord[] =>
        manager
            .listPinnedSessions()
            .filter((session) => session.parentSessionId !== null && isSameXacpxCoordinatorSession(session.parentSessionId, coordinatorSession));

    /**
    Verify a gateway-signed execution context for one admission (a task or a
    peer request) against the coordinator and the delegated workspace, and
    refuse a replayed operation whichever record kind already admitted it.
    */
    function admitExecutionContext(
        token: unknown,
        operationIndex: unknown,
        coordinatorSession: string,
        workspace: string
    ):
        | { readonly provenance: XacpxTaskProvenance }
        | { readonly refusal: Extract<AgentLaunchRejection, "invalid_execution_context" | "duplicate_operation">; readonly message: string } {
        const secret = executionContextSecret();
        const claims = secret ? verifyDelegationContext(secret, token) : null;
        const isOperationIndex =
            typeof operationIndex === "number" &&
            Number.isSafeInteger(operationIndex) &&
            operationIndex >= 0 &&
            operationIndex < MAX_DELEGATION_OPERATION_TASKS;
        if (
            !isOperationIndex ||
            !claims ||
            stableXacpxCoordinatorSession(claims.coordinatorSession) !== coordinatorSession ||
            !isPathWithin(claims.workspace, workspace)
        ) {
            return {
                refusal: "invalid_execution_context",
                message: "The delegation's execution context is missing, expired or not valid for this coordinator and workspace."
            };
        }
        const isAdmission = (admitted: XacpxTaskProvenance | undefined): boolean =>
            admitted?.operationId === claims.operationId && admitted.operationIndex === operationIndex;
        if (tasks.values().some((task) => isAdmission(task.provenance)) || peerController.hasAdmission(isAdmission)) {
            return {
                refusal: "duplicate_operation",
                message: "This delegation operation already admitted a delegation; a repeated request cannot start another."
            };
        }
        return {
            provenance: {
                operationId: claims.operationId,
                operationIndex,
                admittedAt: new Date().toISOString(),
                conversation: claims.conversation,
                goal: claims.goal
            }
        };
    }

    const peerController = new PeerDelegationController({
        listCoordinatorWorkers,
        isKnownWorkerOfCoordinator: (workerSession, coordinatorSession) => {
            const recordedOwner = workerToCoordinator.get(workerSession);
            if (recordedOwner !== undefined && isSameXacpxCoordinatorSession(recordedOwner, coordinatorSession)) {
                return true;
            }
            return listCoordinatorWorkers(coordinatorSession).some((session) => session.sessionId === workerSession);
        },
        resolveBoundWorkspaceRoot,
        formatAgentDisplayName,
        beginWorkerOperation,
        enqueueWorkerTurn,
        promptWorkerSession: (workerSession, promptText) => manager.promptSession(workerSession, promptText, environment),
        createInvalidRequestError: (message) => new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", message),
        admitExecutionContext: (token, coordinatorSession, workspace) => {
            const admission = admitExecutionContext(token, 0, coordinatorSession, workspace);
            if ("refusal" in admission) throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", admission.message);
            return admission.provenance;
        },
        recordChanged: (session) => persistCoordinator(session)
    });

    function resolveRequestCoordinator(method: string, parameters: Record<string, unknown>): string | null {
        const explicitSession = orchestrationCoordinatorSession(method, parameters);
        const requestId = orchestrationPeerRequestId(method, parameters);
        return explicitSession ?? (requestId ? (peerController.coordinatorForRequest(requestId) ?? null) : null);
    }

    /**
    The workspace one coordinator registration binds to: the workspace the
    caller names, or the authorized workspace root.
    */
    function resolveCoordinatorWorkspace(parameters: Record<string, unknown>): {
        readonly rawWorkspace: string | undefined;
        readonly workspaceRoot: string | undefined;
    } {
        const rawWorkspace = nonEmptyString(parameters.workspace) ?? undefined;
        if (rawWorkspace && path.isAbsolute(rawWorkspace)) {
            return { rawWorkspace, workspaceRoot: validateDelegatedWorkspace(rawWorkspace, globalWorkspaceRoot) };
        }
        if (globalWorkspaceRoot) {
            return { rawWorkspace, workspaceRoot: validateDelegatedWorkspace(globalWorkspaceRoot) };
        }
        return { rawWorkspace, workspaceRoot: undefined };
    }

    /**
    Refuse a coordinator that is already bound to a different workspace.
    */
    function assertCoordinatorWorkspaceUnchanged(
        existing: RegisteredCoordinator | undefined,
        rawWorkspace: string | undefined,
        workspaceRoot: string | undefined
    ): void {
        if (
            existing &&
            ((workspaceRoot !== undefined && existing.workspaceRoot !== workspaceRoot) ||
                (rawWorkspace !== undefined &&
                    ((existing.workspaceRoot === undefined && existing.workspace !== rawWorkspace) ||
                        (workspaceRoot === undefined && existing.workspaceRoot !== undefined))))
        ) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "XACPX coordinator is already bound to a different workspace.");
        }
    }

    /**
    The registration one coordinator publishes after it is bound.
    */
    function coordinatorRegistrationView(record: RegisteredCoordinator): {
        readonly coordinatorSession: string;
        readonly workspace?: string;
        readonly createdAt: string;
        readonly updatedAt: string;
    } {
        return {
            coordinatorSession: record.coordinatorSession,
            ...(record.workspace && { workspace: record.workspace }),
            createdAt: record.createdAt,
            updatedAt: record.updatedAt
        };
    }

    /**
    Restore the records one recovered journal holds into the live coordinator.
    */
    function restoreRecoveredRecords(previous: XacpxCoordinatorCheckpoint, now: string): void {
        for (const task of previous.tasks) {
            if (!isTerminal(task.status)) {
                task.status = "failed";
                task.failureKind = "generation_lost";
                task.summary = "Previous Router generation lost; task outcome is uncertain and was not replayed.";
                task.updatedAt = now;
                task.eventSeq += 1;
                task.events.push({
                    seq: task.eventSeq,
                    at: now,
                    type: "status_changed",
                    status: "failed",
                    summary: task.summary
                });
            }
            tasks.set(task.taskId, task);
        }
        for (const group of previous.groups) {
            groups.set(group.groupId, group);
        }
        peerController.restore(
            previous.peers.map((peer) =>
                peer.status === "running"
                    ? {
                          ...peer,
                          status: "failed",
                          error: "Previous Router generation lost; peer outcome is uncertain.",
                          updatedAt: now,
                          completedAt: now
                      }
                    : peer.status === "needs_confirmation"
                      ? {
                            ...peer,
                            status: "cancelled",
                            updatedAt: now,
                            cancelledAt: now
                        }
                      : peer
            )
        );
        // An admitted peer message that had not settled is never replayed: the
        // worker session it targeted did not survive the generation change.
        agentMessages.restore(
            (previous.messages ?? []).map((message) =>
                TERMINAL_XACPX_AGENT_MESSAGE_STATES.has(message.status)
                    ? message
                    : {
                          ...message,
                          status: message.status === "queued" ? ("cancelled" as const) : ("uncertain" as const),
                          error:
                              message.status === "queued"
                                  ? "Previous Router generation lost before peer message dispatch; no delivery was attempted."
                                  : "Previous Router generation lost after dispatch began; peer message outcome is uncertain and was not replayed.",
                          updatedAt: now,
                          completedAt: now
                      }
            )
        );
    }

    /**
    Mark a recovered coordinator for recovery when its own record shows that
    execution may have started.
    */
    function markRecoveredCoordinatorForRecovery(previous: XacpxCoordinatorCheckpoint, coordinatorSession: string): void {
        // A nonterminal record is independent evidence that execution
        // may have started. Never trust an inconsistent clean marker.
        if (
            previous.mayHaveExecuted ||
            previous.tasks.some((task) => !isTerminal(task.status)) ||
            previous.peers.some((peer) => peer.status === "running") ||
            (previous.messages ?? []).some((message) => !TERMINAL_XACPX_AGENT_MESSAGE_STATES.has(message.status))
        ) {
            mayHaveExecuted.add(coordinatorSession);
            quarantined.add(coordinatorSession);
            if (previous.mayHaveExecuted && previous.recoveryTickets !== undefined) {
                recoveryTickets.set(coordinatorSession, previous.recoveryTickets);
                if (previous.ticketMetadata) {
                    ticketMetadata.set(coordinatorSession, {
                        ...previous.ticketMetadata
                    });
                }
                receiptRecovery.add(coordinatorSession);
            }
        } else {
            recoveryTickets.set(coordinatorSession, []);
        }
    }

    /**
    The durable executor ticket one admitted launch owns.
    */
    function coordinatorAdmissionRecorder(
        journal: ReturnType<typeof openXacpxCoordinatorJournal>,
        coordinatorSession: string,
        workspaceRoot: string
    ): Parameters<typeof manager.registerCoordinatorRecovery>[1] {
        return (attribution, executionId) =>
            journal.createAttributedTicket(
                (id) => {
                    const tickets = recoveryTickets.get(coordinatorSession);
                    if (!tickets || !mayHaveExecuted.has(coordinatorSession))
                        throw new Error("Executor launch has no durable coordinator admission.");
                    const activeTask = latestTaskByWorker.get(attribution.workerSession);
                    const pinned = manager.getPinnedSession(attribution.workerSession);
                    const scopeCwd = activeTask?.cwd ?? pinned?.cwd ?? coordinators.get(coordinatorSession)?.workspaceRoot ?? workspaceRoot;
                    const metaMap = ticketMetadata.get(coordinatorSession) ?? {};
                    metaMap[id] = {
                        ticketId: id,
                        workerSession: attribution.workerSession,
                        taskId: activeTask?.taskId ?? null,
                        role: attribution.role,
                        cwd: scopeCwd,
                        readOnly: isRoleReadOnly(attribution.role),
                        provider: attribution.provider,
                        model: attribution.model,
                        transport: attribution.transport,
                        ...((attribution.transport === "opencli" || executionId !== undefined) && {
                            executionId: executionId ?? id
                        }),
                        admittedAt: new Date().toISOString()
                    };
                    ticketMetadata.set(coordinatorSession, metaMap);
                    tickets.push(id);
                    persistCoordinator(coordinatorSession);
                },
                {
                    ...attribution,
                    taskId: latestTaskByWorker.get(attribution.workerSession)?.taskId ?? null
                }
            );
    }

    /**
    Forget every record one coordinator holds after a registration that
    failed, so a later registration starts from an empty coordinator.
    */
    function discardFailedCoordinatorRegistration(coordinatorSession: string, journal: ReturnType<typeof openXacpxCoordinatorJournal>): void {
        journals.delete(coordinatorSession);
        coordinators.delete(coordinatorSession);
        for (const [id, task] of tasks) if (task.coordinatorSession === coordinatorSession) tasks.delete(id);
        for (const [id, group] of groups) if (group.coordinatorSession === coordinatorSession) groups.delete(id);
        peerController.forget(coordinatorSession);
        agentMessages.forget(coordinatorSession);
        quarantined.delete(coordinatorSession);
        mayHaveExecuted.delete(coordinatorSession);
        recoveryTickets.delete(coordinatorSession);
        ticketMetadata.delete(coordinatorSession);
        receiptRecovery.delete(coordinatorSession);
        recoveryAttempts.delete(coordinatorSession);
        cancelRecoveryRecheck(coordinatorSession);
        manager.unregisterCoordinatorRecovery(coordinatorSession);
        persistenceFailures.delete(coordinatorSession);
        journal.close();
    }

    /**
    Register an external coordinator session and bind it to the
    workspace it may delegate in.
    */
    async function handleCoordinatorRegisterExternal(
        method: string,
        parameters: Record<string, unknown>,
        coordinatorSession: string | null
    ): Promise<unknown> {
        if (!coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_SESSION_REQUIRED_MESSAGE);
        }
        const { rawWorkspace, workspaceRoot } = resolveCoordinatorWorkspace(parameters);
        const now = new Date().toISOString();
        const existing = coordinators.get(coordinatorSession);
        assertCoordinatorWorkspaceUnchanged(existing, rawWorkspace, workspaceRoot);
        let record: RegisteredCoordinator = existing
            ? {
                  ...existing,
                  ...(rawWorkspace && { workspace: rawWorkspace }),
                  ...(workspaceRoot && { workspaceRoot }),
                  updatedAt: now
              }
            : {
                  coordinatorSession,
                  ...(rawWorkspace && { workspace: rawWorkspace }),
                  ...(workspaceRoot && { workspaceRoot }),
                  createdAt: now,
                  updatedAt: now
              };
        if (!journalRoot || journals.has(coordinatorSession)) {
            coordinators.set(coordinatorSession, record);
            return coordinatorRegistrationView(record);
        }
        if (!workspaceRoot) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Managed XACPX coordinator requires a physical workspace.");
        }
        const journal = openXacpxCoordinatorJournal(journalRoot, coordinatorSession, workspaceRoot);
        try {
            const previous = journal.previous;
            if (previous) {
                record = { ...record, createdAt: previous.createdAt };
                if (previous.tasks.some((task) => tasks.has(task.taskId)) || previous.groups.some((group) => groups.has(group.groupId))) {
                    throw new Error("Conflicting recovered XACPX record identity.");
                }
                peerController.assertCanRestore(previous.peers);
                markRecoveredCoordinatorForRecovery(previous, coordinatorSession);
                restoreRecoveredRecords(previous, now);
            }
            if (!previous) recoveryTickets.set(coordinatorSession, []);
            journals.set(coordinatorSession, journal);
            coordinators.set(coordinatorSession, record);
            persistCoordinator(coordinatorSession);
            await reconcileRecoveredCoordinator(coordinatorSession);
            manager.registerCoordinatorRecovery(coordinatorSession, coordinatorAdmissionRecorder(journal, coordinatorSession, workspaceRoot));
        } catch (error) {
            discardFailedCoordinatorRegistration(coordinatorSession, journal);
            throw error;
        }
        return coordinatorRegistrationView(record);
    }

    /**
    Refuse a workspace retirement while the coordinator still holds work.
    */
    function assertWorkspaceRetirementAllowed(method: string, parameters: Record<string, unknown>, coordinatorSession: string): void {
        if (method !== XACPX_WORKSPACE_RETIRE_METHOD) return;
        if (
            !journals.has(coordinatorSession) ||
            typeof parameters.workspace !== "string" ||
            coordinators.get(coordinatorSession)?.workspaceRoot !== validateDelegatedWorkspace(parameters.workspace)
        ) {
            throw new OrchestrationRpcError(
                "ORCHESTRATION_RECOVERY_REQUIRED",
                "Workspace retirement requires the matching live coordinator journal."
            );
        }
        if (
            tasks.values().some((task) => task.coordinatorSession === coordinatorSession && !isTerminal(task.status)) ||
            peerController.hasActiveExecutions(coordinatorSession) ||
            peerController.snapshot(coordinatorSession).some((peer) => peer.status === "running" || peer.status === "needs_confirmation") ||
            agentMessages.hasPending(coordinatorSession) ||
            listCoordinatorWorkers(coordinatorSession).some((worker) => manager.describeSessionActivity(worker.sessionId).state !== "idle")
        ) {
            throw new OrchestrationRpcError(
                "ORCHESTRATION_COORDINATOR_BUSY",
                "Settle pending tasks, peers and worker activity before retiring the workspace."
            );
        }
    }

    /**
    Forget the tasks, groups and workers one settled coordinator held.
    */
    function discardSettledCoordinatorRecords(coordinatorSession: string): void {
        for (const [id, task] of tasks) if (task.coordinatorSession === coordinatorSession) tasks.delete(id);
        for (const [id, group] of groups) if (group.coordinatorSession === coordinatorSession) groups.delete(id);
        for (const [id, task] of latestTaskByWorker) if (task.coordinatorSession === coordinatorSession) latestTaskByWorker.delete(id);
        peerController.forget(coordinatorSession);
        agentMessages.forget(coordinatorSession);
        mayHaveExecuted.delete(coordinatorSession);
    }

    /**
    Close, unregister or retire one coordinator session. Workspace
    retirement is stricter than an ordinary frontend close.
    */
    async function handleCoordinatorClose(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): Promise<unknown> {
        if (!coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_SESSION_REQUIRED_MESSAGE);
        }
        assertRecoveryScopeAllowed(coordinatorSession, {
            kind: "coordinator"
        });
        if (workerOperations.keys().some((worker) => workerToCoordinator.get(worker) === coordinatorSession)) {
            throw new OrchestrationRpcError("ORCHESTRATION_COORDINATOR_BUSY", "Wait for the coordinator's active work to finish before closing it.");
        }
        // Workspace retirement is stricter than ordinary frontend close:
        // it must never cancel pending work, or treat a missing journal as
        // successful settlement. The gateway supplies the already authorized
        // workspace, not a model-selected coordinator identity.
        assertWorkspaceRetirementAllowed(method, parameters, coordinatorSession);
        if (journals.has(coordinatorSession)) {
            closingCoordinators.add(coordinatorSession);
            try {
                await settleCoordinator(coordinatorSession);
                persistCoordinator(coordinatorSession);
                if (
                    mayHaveExecuted.has(coordinatorSession) ||
                    quarantined.has(coordinatorSession) ||
                    persistenceFailures.has(coordinatorSession) ||
                    manager.hasUncertainCoordinatorCleanup(coordinatorSession) ||
                    doesCoordinatorHaveOutstandingWork(coordinatorSession)
                ) {
                    quarantined.add(coordinatorSession);
                    throw new OrchestrationRpcError("ORCHESTRATION_RECOVERY_REQUIRED", "XACPX coordinator cleanup could not be verified.");
                }
                journals.get(coordinatorSession)?.close();
                journals.delete(coordinatorSession);
                manager.unregisterCoordinatorRecovery(coordinatorSession);
                recoveryTickets.delete(coordinatorSession);
                ticketMetadata.delete(coordinatorSession);
                receiptRecovery.delete(coordinatorSession);
                recoveryAttempts.delete(coordinatorSession);
                cancelRecoveryRecheck(coordinatorSession);
            } finally {
                closingCoordinators.delete(coordinatorSession);
                if (manager.hasUncertainCoordinatorCleanup(coordinatorSession)) {
                    scheduleRecoveryRecheck(coordinatorSession);
                }
            }
            discardSettledCoordinatorRecords(coordinatorSession);
        }
        const isExisted = coordinators.delete(coordinatorSession);
        return {
            coordinatorSession,
            closed: isExisted
        };
    }

    /**
    The providers this coordinator may delegate to for one role.
    */
    function handleProviderList(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): unknown {
        if (!coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_SESSION_REQUIRED_MESSAGE);
        }
        const requestedRole = nonEmptyString(parameters.role) ?? "default";
        if (!hasRoleContract(requestedRole)) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Unknown agent role.");
        }
        return manager.providerInventory(requestedRole, coordinatorSession);
    }

    function assertAuthorityReady(): void {
        if (options.isAuthorityReady?.() === false) {
            throw new OrchestrationRpcError("ORCHESTRATION_UNAVAILABLE", "Router shared-state authority is unavailable.");
        }
    }

    /**
    Bounded read-only verdict for an admitted delegation coordinator. The
    gateway grants the XACPX coordinator surface only to orchestrators; a
    worker's pinned session or unbound registration cannot use this lookup.
    */
    async function handleProviderEligibility(
        method: string,
        parameters: Record<string, unknown>,
        coordinatorSession: string | null
    ): Promise<unknown> {
        const coordinator = coordinatorSession ? coordinators.get(coordinatorSession) : undefined;
        const pinned = coordinatorSession ? manager.getPinnedSession(coordinatorSession) : null;
        if (!coordinatorSession || !coordinator?.workspaceRoot || (pinned && pinned.role !== "orchestrator")) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Provider eligibility requires an authorized workspace coordinator.");
        }
        const requestedRole = nonEmptyString(parameters.role);
        if (!requestedRole || Object.keys(parameters).some((key) => key !== "coordinatorSession" && key !== "role")) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Only a delegated role and its bound coordinator may be supplied.");
        }
        try {
            validateDelegatedRole(requestedRole);
        } catch (error) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", errorMessage(error));
        }
        assertAuthorityReady();
        try {
            const eligibility = await manager.delegatedProviderEligibility(requestedRole, coordinatorSession);
            return { ...eligibility, recovery: delegationRecovery(coordinatorSession, eligibility.role, coordinator.workspaceRoot) };
        } catch (error) {
            // A disconnect during the bounded read is also an unavailable
            // authority, not an invalid request or an invented verdict.
            assertAuthorityReady();
            throw error;
        }
    }

    /**
    The provider control catalogue the coordinator reads.
    */
    async function handleProviderControlCatalog(
        method: string,
        parameters: Record<string, unknown>,
        coordinatorSession: string | null
    ): Promise<unknown> {
        const parsedRequest = providerControlCatalogRpcRequestSchema.safeParse(parameters);
        if (!parsedRequest.success || parsedRequest.data.coordinatorSession !== coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "provider.control-catalog request is invalid");
        }
        if (!options.readProviderCatalogSnapshot) {
            throw new OrchestrationRpcError("ORCHESTRATION_UNAVAILABLE", "Provider catalog reader is not configured.");
        }
        return providerControlCatalogRpcResponseSchema.parse(await options.readProviderCatalogSnapshot());
    }

    /**
    The operator model catalogue the coordinator reads.
    */
    function handleProviderModelCatalog(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): unknown {
        if (!coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_SESSION_REQUIRED_MESSAGE);
        }
        if (!options.readModelCatalog) {
            throw new OrchestrationRpcError("ORCHESTRATION_UNAVAILABLE", "Model catalog reader is not configured.");
        }
        return options.readModelCatalog();
    }

    function isAutoDevelopmentRepositoryCoordinator(coordinatorSession: string): boolean {
        const workspaceRoot = coordinators.get(coordinatorSession)?.workspaceRoot;
        if (!workspaceRoot) return false;
        const routingRoot = options.repositoryRoot ?? (environment.AUTODEV_REPO_ROOT?.trim() || repositoryRoot);
        try {
            return resolveExistingPhysicalDirectory(workspaceRoot) === resolveExistingPhysicalDirectory(routingRoot);
        } catch {
            return false;
        }
    }

    /**
    Refuse a Router settings change from any coordinator but the AutoDev
    repository's own, and return the session that asked.
    */
    function requireRepositoryCoordinator(coordinatorSession: string | null, subject: string): string {
        if (!coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_SESSION_REQUIRED_MESSAGE);
        }
        if (!isAutoDevelopmentRepositoryCoordinator(coordinatorSession)) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", `${subject} require the AutoDev repository coordinator.`);
        }
        return coordinatorSession;
    }

    /**
    Answer one read of a view only this Router holds, for the AutoDev
    repository orchestrator.
    */
    async function readRouterView<Schema extends z.ZodType>(
        { label, read, schema }: { readonly label: string; readonly read: (() => Promise<unknown>) | undefined; readonly schema: Schema },
        method: string,
        parameters: Record<string, unknown>,
        coordinatorSession: string | null
    ): Promise<z.output<Schema>> {
        const request = routerViewRpcRequestSchema.safeParse(parameters);
        if (!coordinatorSession || !request.success || request.data.coordinatorSession !== coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", `${method} request is invalid.`);
        }
        const pinned = manager.getPinnedSession(coordinatorSession);
        if ((pinned && pinned.role !== "orchestrator") || !isAutoDevelopmentRepositoryCoordinator(coordinatorSession)) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", `${label} reads require the AutoDev repository orchestrator.`);
        }
        if (!read) {
            throw new OrchestrationRpcError("ORCHESTRATION_UNAVAILABLE", `The live Router cannot answer ${label} reads.`);
        }
        return schema.parse(await read());
    }

    const handleProviderRoutingView = readRouterView.bind(null, {
        label: "Provider routing",
        read: options.readRoutingView,
        schema: controlApiRoutingResponseSchema
    });
    const handleRuntimeStatus = readRouterView.bind(null, {
        label: "Runtime status",
        read: options.readRuntimeStatus,
        schema: controlApiRuntimeResponseSchema
    });

    /**
    Apply one provider routing mutation through the Router that owns
    the policy.
    */
    function handleProviderUpdate(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): unknown {
        requireRepositoryCoordinator(coordinatorSession, "Provider routing updates");
        const request = parseProviderRoutingUpdate(parameters);
        if (!request) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "provider.update settings are invalid or incomplete");
        }
        // The Router owns policy and its persistence connection. Frontends
        // only submit the mutation; they never write a process-local copy.
        if (!options.updateProviderRouting) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Provider routing mutation is unavailable on this Router.");
        }
        return options.updateProviderRouting(request);
    }

    /**
    Change settings on the Router that holds them. A change no operator made is
    recorded under the coordinator session that made it.
    */
    function handleRouterSettingsUpdate(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): unknown {
        const session = requireRepositoryCoordinator(coordinatorSession, "Router settings changes");
        const request = routerSettingsUpdateRpcSchema.safeParse(parameters);
        if (!request.success) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", `${method} settings are invalid or incomplete`);
        }
        const { operatorActor, update } = request.data;
        if (!operatorActor && requiresOperator(update)) {
            throw new RouterSettingsMutationError("autodev_control_api_forbidden", `${update.operation} requires an operator.`);
        }
        if (!options.updateRouterSettings) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Router settings changes are unavailable on this Router.");
        }
        return options.updateRouterSettings(update, operatorActor ?? session);
    }

    /**
    Open one delegated batch group for the coordinator.
    */
    function handleGroupNew(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): unknown {
        if (!coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_SESSION_REQUIRED_MESSAGE);
        }
        const title = nonEmptyString(parameters.title) ?? "Delegated batch";
        if (
            persistenceFailures.has(coordinatorSession) ||
            (quarantined.has(coordinatorSession) &&
                !receiptRecovery.has(coordinatorSession) &&
                !manager.hasUncertainCoordinatorCleanup(coordinatorSession))
        ) {
            assertRecoveryScopeAllowed(coordinatorSession, {
                kind: "coordinator"
            });
        }
        const now = new Date().toISOString();
        const group: XacpxGroupRecord = {
            groupId: `grp-${randomUUID().slice(0, 8)}`,
            coordinatorSession,
            title,
            createdAt: now,
            updatedAt: now
        };
        groups.set(group.groupId, group);
        persistCoordinator(coordinatorSession);
        return group;
    }

    /**
    Admit one delegation, bind its worker, and dispatch its turn.
    */
    function handleDelegateRequest(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): unknown {
        const sourceHandle = coordinatorSession;
        const targetAgent = nonEmptyString(parameters.targetAgent);
        const taskPrompt = nonEmptyString(parameters.task);
        const requestedRole = nonEmptyString(parameters.role) ?? targetAgent ?? null;
        // A refused delegation is a child launch attempt that was rejected
        // here, before the session manager ever saw it.
        const refuse = (reason: AgentLaunchRejection, message: string): OrchestrationRpcError => {
            for (const stage of ["attempted", "rejected"] as const) {
                recordAgentLaunchStage({
                    kind: "child",
                    stage,
                    role: requestedRole,
                    ...(stage === "rejected" && { reason })
                });
            }
            return new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", message);
        };
        if (!sourceHandle || !targetAgent || !taskPrompt || !requestedRole) {
            throw refuse("invalid_request", "sourceHandle, targetAgent, and task are required");
        }
        let validatedRole: string;
        try {
            validatedRole = validateDelegatedRole(requestedRole);
        } catch (error) {
            throw refuse("invalid_role", errorMessage(error));
        }

        const constraint = providerRoutingIntentSchema.optional().safeParse(parameters.routingConstraint);
        if (!constraint.success)
            throw refuse("invalid_request", "Invalid delegated routing constraint: supply an exact provider and optional model.");
        const routingConstraint = constraint.data;

        const boundWorkspaceRoot = resolveBoundWorkspaceRoot(coordinatorSession);
        const requestedCwd = nonEmptyString(parameters.cwd) ?? boundWorkspaceRoot ?? "";
        let validatedCwd: string;
        try {
            validatedCwd = validateDelegatedWorkspace(requestedCwd, boundWorkspaceRoot);
        } catch (error) {
            throw refuse("workspace_denied", errorMessage(error));
        }

        const groupId = nonEmptyString(parameters.groupId) ?? undefined;
        if (groupId) {
            const group = groups.get(groupId);
            if (!group || group.coordinatorSession !== coordinatorSession) {
                throw refuse("unknown_group", `Unknown or unauthorized group '${groupId}'`);
            }
        }

        // Trusted admission context: every new delegation must carry a
        // gateway-signed context, verified here and persisted with the
        // task record below before any worker turn is dispatched.
        const admission = admitExecutionContext(parameters.executionContext, parameters.operationIndex ?? 0, coordinatorSession, validatedCwd);
        if ("refusal" in admission) throw refuse(admission.refusal, admission.message);

        if (activeChildCount(coordinatorSession) >= maxConcurrent) {
            throw refuse("concurrency_limit", `Concurrency limit reached (${maxConcurrent} active delegated children for coordinator session)`);
        }
        const provenance = admission.provenance;

        const taskId = `task-${randomUUID().slice(0, 12)}`;
        const isParallel = parameters.parallel === true;
        const uncertainWorkerSet = new Set(manager.listUncertainWorkers(coordinatorSession));
        // Reuse only a successfully completed, idle, persistent worker with
        // the same exact coordinator, role, agent and physical working directory.
        // Reserve it synchronously below, before dispatching any asynchronous work.
        const reusableWorker = isParallel
            ? undefined
            : latestTaskByWorker
                  .values()
                  .find(
                      (previous) =>
                          previous.coordinatorSession === coordinatorSession &&
                          previous.role === validatedRole &&
                          previous.targetAgent === targetAgent &&
                          previous.cwd === validatedCwd &&
                          previous.status === "completed" &&
                          !previous.ephemeralWorkerSession &&
                          !workerOperations.has(previous.workerSession) &&
                          !uncertainWorkerSet.has(previous.workerSession) &&
                          manager.getPinnedSession(previous.workerSession)?.parentSessionId === coordinatorSession &&
                          manager.canReuseIdleSession(previous.workerSession, routingConstraint)
                  );
        const workerSession = reusableWorker?.workerSession ?? `child-${validatedRole}-${randomUUID().slice(0, 8)}`;
        const delegateScope: RecoveryScopeCheck = {
            kind: "delegate",
            workerSession,
            role: validatedRole,
            cwd: validatedCwd,
            readOnly: isRoleReadOnly(validatedRole)
        };
        assertRecoveryScopeAllowed(coordinatorSession, delegateScope);
        const now = new Date().toISOString();
        const workspaceLabel = coordinators.get(coordinatorSession)?.workspace ?? path.basename(validatedCwd);

        const taskRecord: XacpxTaskRecord = {
            taskId,
            sourceHandle,
            sourceKind: "coordinator",
            coordinatorSession,
            workerSession,
            workspace: workspaceLabel,
            cwd: validatedCwd,
            targetAgent,
            role: validatedRole,
            task: taskPrompt,
            ...(routingConstraint && { routingConstraint }),
            status: "running",
            summary: `Delegated ${validatedRole} task running`,
            resultText: "",
            createdAt: now,
            updatedAt: now,
            provenance,
            ...(groupId && { groupId }),
            ...(isParallel && { ephemeralWorkerSession: true }),
            eventSeq: 1,
            events: [
                {
                    seq: 1,
                    at: now,
                    type: "created",
                    status: "running",
                    summary: `Delegated ${validatedRole} task started`
                }
            ]
        };

        const systemPrompt = roleSystemPrompt(validatedRole, boundWorkspaceRoot ?? validatedCwd, repositoryRoot);
        const controller = new AbortController();
        const finishOperation = beginWorkerOperation(workerSession, coordinatorSession, delegateScope);
        const completion = Promise.withResolvers<void>();
        const execution: DelegatedExecution = {
            controller,
            finished: completion.promise,
            isFinishing: false
        };
        tasks.set(taskId, taskRecord);
        latestTaskByWorker.set(workerSession, taskRecord);
        executions.set(taskId, execution);
        try {
            persistCoordinator(coordinatorSession);
        } catch (error) {
            tasks.delete(taskId);
            if (reusableWorker) {
                latestTaskByWorker.set(workerSession, reusableWorker);
            } else {
                latestTaskByWorker.delete(workerSession);
            }
            executions.delete(taskId);
            finishOperation();
            completion.resolve();
            throw error;
        }

        void enqueueWorkerTurn(workerSession, async () => {
            let outcome: DelegatedTurnOutcome;
            try {
                outcome = {
                    result: await manager.executeTurn(
                        {
                            sessionId: workerSession,
                            role: validatedRole,
                            cwd: validatedCwd,
                            systemPrompt,
                            promptOrTask: taskPrompt,
                            parentSessionId: coordinatorSession,
                            ...(routingConstraint && { routingConstraint }),
                            ...(boundWorkspaceRoot && {
                                authorizedWorkspaceRoot: boundWorkspaceRoot
                            })
                        },
                        environment,
                        controller.signal,
                        (progress) => {
                            if (execution.isFinishing || execution.cancellation || isTerminal(taskRecord.status)) return;
                            recordProgress(taskRecord, progress);
                        }
                    )
                };
            } catch (error: unknown) {
                outcome = { error };
            }
            return finishDelegatedTurn(taskRecord, execution, outcome);
        }).finally(() => {
            executions.delete(taskId);
            finishOperation();
            completion.resolve();
        });

        return {
            taskId,
            status: "running",
            workerSession
        };
    }

    /**
    One delegated task of the coordinator.
    */
    function handleTaskGet(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): unknown {
        const taskId = nonEmptyString(parameters.taskId);
        if (!coordinatorSession || !taskId) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_TASK_REQUIRED_MESSAGE);
        }
        const task = tasks.get(taskId);
        if (!task || task.coordinatorSession !== coordinatorSession) {
            return null;
        }
        return task;
    }

    /**
    The delegated tasks of the coordinator, filtered and sorted.
    */
    async function handleTaskList(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): Promise<unknown> {
        if (!coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "coordinatorSession filter is required");
        }
        const filter = isRecord(parameters.filter) ? parameters.filter : parameters;
        // The gateway requests this projection through the same affinity-routed
        // task.list RPC. The public MCP tool does not accept activityOnly.
        if (filter.activityOnly === true) {
            const activity = workspaceScopeActivity(coordinatorSession, filter.workspace);
            if (filter.providerWaitRole === undefined) return activity;
            if (typeof filter.providerWaitRole !== "string") {
                throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "A provider wait requires a delegated role.");
            }
            const role = validateDelegatedRole(filter.providerWaitRole);
            let isProviderReady = false;
            let currentActivity = activity;
            if (activity === "idle") {
                isProviderReady = await manager.hasEligibleProviderForRole(role, coordinatorSession);
                // Readiness can await an independent transport observation. A task,
                // peer approval or recovery fence may have entered this exact scope
                // meanwhile. Publish the current activity, not the pre-await view.
                currentActivity = workspaceScopeActivity(coordinatorSession, filter.workspace);
            }
            return { activity: currentActivity, providerReady: currentActivity === "idle" && isProviderReady };
        }
        const statusFilter = nonEmptyString(filter.status);
        const sort = filter.sort === "createdAt" ? "createdAt" : "updatedAt";
        const order = filter.order === "asc" ? 1 : -1;
        return tasks
            .values()
            .filter(
                (task) =>
                    task.coordinatorSession === coordinatorSession &&
                    (!statusFilter || task.status === statusFilter) &&
                    (filter.stuck !== true ||
                        (ACTIVE_STATUSES.has(task.status) &&
                            Date.now() - Date.parse(manager.getSessionProgress(task.workerSession)?.at ?? task.lastProgressAt ?? task.createdAt) >=
                                XACPX_STUCK_AFTER_MS))
            )
            .toArray()
            .sort((a, b) => TASK_LIST_COLLATOR.compare(a[sort], b[sort]) * order);
    }

    /**
    Whether a running worker is using tools, for a coordinator deciding if a
    checkpoint was missed. A call still open is work however long it runs, so
    idle time counts only from the last update once every call has settled.
    Null: the turn has reported no tool activity, which proves nothing.
    */
    function runningToolActivity(task: XacpxTaskRecord): { readonly openCalls: number; readonly idleMs: number | null } | null {
        const tools = task.status === "running" ? manager.getSessionProgress(task.workerSession)?.tools : null;
        if (!tools) return null;
        const idleMs = Math.max(0, Date.now() - Date.parse(tools.lastToolActivityAt));
        return { openCalls: tools.openToolCalls, idleMs: tools.openToolCalls > 0 ? null : idleMs };
    }

    /**
    Watch one delegated task until it reports an event or reaches
    its terminal state.
    */
    async function handleTaskWatch(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): Promise<unknown> {
        const taskId = nonEmptyString(parameters.taskId);
        if (!coordinatorSession || !taskId) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_TASK_REQUIRED_MESSAGE);
        }
        const task = tasks.get(taskId);
        if (!task || task.coordinatorSession !== coordinatorSession) {
            return {
                status: "not_found",
                task: null,
                events: [],
                nextAfterSeq: 0
            };
        }
        const afterSeq =
            typeof parameters.afterSeq === "number" && Number.isFinite(parameters.afterSeq) && parameters.afterSeq >= 0
                ? Math.floor(parameters.afterSeq)
                : 0;
        const mode = parameters.mode === "next_event" ? "next_event" : "until_attention_or_terminal";
        const rawTimeout =
            typeof parameters.timeoutMs === "number" && Number.isFinite(parameters.timeoutMs)
                ? Math.floor(parameters.timeoutMs)
                : DEFAULT_WATCH_TIMEOUT_MS;
        const timeoutMs = Math.min(Math.max(rawTimeout, 0), MAX_WATCH_TIMEOUT_MS);

        const report = (status: "terminal" | "event" | "timeout") => {
            const { task: _prompt, events, ...outcome } = task;
            return {
                status,
                task: outcome satisfies XacpxTaskOutcome,
                events: events.filter((event) => event.seq > afterSeq),
                nextAfterSeq: task.eventSeq,
                toolActivity: runningToolActivity(task),
                // The wait this server applied, which can be shorter than the one asked for.
                timeoutMs
            };
        };
        const evaluate = () => {
            if (isTerminal(task.status)) return report("terminal");
            return mode === "next_event" && task.eventSeq > afterSeq ? report("event") : null;
        };

        const immediate = evaluate();
        if (immediate) return immediate;
        if (timeoutMs === 0) return report("timeout");

        const deadline = Date.now() + timeoutMs;
        /**
        Wait for the next event, the terminal state, or the watch deadline.
        Each round owns one timer and one wake-up.
        */
        const waitForWatchResult = async (): Promise<ReturnType<typeof evaluate>> => {
            if (isClosing || Date.now() >= deadline) return null;
            const ready = evaluate();
            if (ready) return ready;
            const remaining = Math.max(0, deadline - Date.now());
            if (remaining === 0) return null;
            await new Promise<void>((resolve) => {
                const set = waiters.get(taskId) ?? new Set<() => void>();
                const wake = () => {
                    clearTimeout(timer);
                    set.delete(wake);
                    resolve();
                };
                const timer = setTimeout(wake, remaining);
                timer.unref();
                set.add(wake);
                waiters.set(taskId, set);
            });
            return waitForWatchResult();
        };
        return (await waitForWatchResult()) ?? evaluate() ?? report("timeout");
    }

    /**
    One delegated task that awaits the coordinator's approval.
    */
    function handleTaskApprove(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): unknown {
        const taskId = nonEmptyString(parameters.taskId);
        if (!coordinatorSession || !taskId) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_TASK_REQUIRED_MESSAGE);
        }
        const task = tasks.get(taskId);
        if (!task || task.coordinatorSession !== coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", `Task '${taskId}' not found for coordinator session`);
        }
        return task;
    }

    /**
    Cancel one delegated task and wait for its settlement.
    */
    async function handleTaskCancel(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): Promise<unknown> {
        const taskId = nonEmptyString(parameters.taskId);
        if (!coordinatorSession || !taskId) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_TASK_REQUIRED_MESSAGE);
        }
        const task = tasks.get(taskId);
        if (!task || task.coordinatorSession !== coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", `Task '${taskId}' not found for coordinator session`);
        }
        const execution = executions.get(taskId);
        if (!execution) return task;
        if (!execution.isFinishing && !execution.cancellation && !execution.controller.signal.aborted) {
            const cleanup = Promise.withResolvers<{ error: unknown } | undefined>();
            execution.cancellation = cleanup.promise;
            requestDelegatedCancellation(task, execution, "by coordinator request");
            void manager
                .closeSession(task.workerSession)
                .then(() => cleanup.resolve(undefined))
                .catch((error: unknown) => cleanup.resolve({ error }));
        }
        await execution.finished;
        return task;
    }

    /**
    The capabilities one worker session advertises.

    Steering is never advertised: an ACP session has no same-turn injection, so
    a steer request is refused instead of silently degrading into a queued
    prompt.
    */
    function agentCapabilities(session: PinnedSessionRecord): {
        readonly receive: boolean;
        readonly steer: boolean;
        readonly queue: boolean;
        readonly interrupt: boolean;
        readonly conversation: boolean;
        readonly completion: boolean;
    } {
        const isReachable = manager.describeSessionActivity(session.sessionId).state !== "unreachable";
        return {
            receive: isReachable,
            steer: false,
            queue: isReachable,
            interrupt: isReachable,
            conversation: isReachable,
            completion: isReachable
        };
    }

    /**
    The peer messages one coordinator admitted for one worker, as the
    coordinator observes them. The identity and the state of every admitted
    message stay observable, so a message whose delivery outcome the
    coordinator could not observe is still recoverable.
    */
    function agentMessageViews(coordinatorSession: string, targetSession: string) {
        return agentMessages
            .forTarget(coordinatorSession, targetSession)
            .slice(-MAX_AGENT_MESSAGE_VIEWS)
            .map((record) => ({
                messageId: record.messageId,
                status: record.status,
                mode: record.mode,
                requestedMode: record.requestedMode,
                completion: record.completion,
                createdAt: record.createdAt,
                updatedAt: record.updatedAt,
                ...(record.deliveredAt !== undefined && { deliveredAt: record.deliveredAt }),
                ...(record.interruptOutcome !== undefined && { interruptOutcome: record.interruptOutcome }),
                ...(record.completedAt !== undefined && { completedAt: record.completedAt }),
                ...(record.completion === "result" &&
                    record.resultText !== undefined && {
                        resultText: record.resultText,
                        resultTruncated: record.resultTruncated === true
                    }),
                ...(record.error !== undefined && { error: record.error })
            }));
    }

    /**
    The worker sessions the coordinator owns.
    */
    function handleAgentList(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): unknown {
        if (!coordinatorSession) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", COORDINATOR_SESSION_REQUIRED_MESSAGE);
        }
        const owned = listCoordinatorWorkers(coordinatorSession);
        return owned.map((session) => {
            const observed = manager.describeSessionActivity(session.sessionId);
            const view =
                observed.state === "idle" && workerOperations.has(session.sessionId)
                    ? {
                          state: "running" as const,
                          activity: {
                              status: "waiting" as const,
                              summary: "Worker operation queued or settling"
                          }
                      }
                    : observed;
            return {
                address: { nodeId: "autodev-local", endpointId: session.sessionId },
                handle: session.sessionId,
                node: "autodev-local",
                agent: session.role,
                workspace: path.basename(session.cwd),
                displayName: formatAgentDisplayName(session),
                sessionAlias: session.sessionId,
                ...view,
                capabilities: agentCapabilities(session),
                messages: agentMessageViews(coordinatorSession, session.sessionId),
                endpointKind: "worker" as const
            };
        });
    }

    async function handleAgentMessageGet(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): Promise<unknown> {
        const messageId = nonEmptyString(parameters.messageId);
        if (!coordinatorSession || !messageId) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "coordinatorSession and messageId are required");
        }
        const timeoutMs = parameters.timeoutMs ?? 0;
        if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > DEFAULT_WATCH_TIMEOUT_MS) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Message wait timeout must be between 0 and 25000ms.");
        }
        const record = await agentMessages.wait(coordinatorSession, messageId, timeoutMs);
        if (persistenceFailures.has(coordinatorSession)) {
            throw new OrchestrationRpcError("ORCHESTRATION_CHECKPOINT_UNAVAILABLE", "The XACPX coordinator could not durably record its operation.");
        }
        return record ?? null;
    }

    function parseAgentMessageTargetIntent(parameters: Record<string, unknown>): AgentMessageTargetIntent {
        const to = nonEmptyString(parameters.to);
        const selector = isRecord(parameters.selector) ? parameters.selector : null;
        if (to !== null && parameters.selector === undefined) return { to };
        if (selector !== null && parameters.to === undefined) {
            const criteria = ["agent", "workspace", "displayName"] as const;
            if (
                Object.keys(selector).every((key) => criteria.includes(key as (typeof criteria)[number])) &&
                criteria.every((key) => selector[key] === undefined || nonEmptyString(selector[key]))
            ) {
                const agent = nonEmptyString(selector.agent);
                const workspace = nonEmptyString(selector.workspace);
                const displayName = nonEmptyString(selector.displayName);
                if (agent || workspace || displayName) {
                    return { selector: { ...(agent && { agent }), ...(workspace && { workspace }), ...(displayName && { displayName }) } };
                }
            }
        }
        throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Specify exactly one target handle or nonempty agent selector.");
    }

    function resolveAgentMessageTarget(coordinatorSession: string, intent: AgentMessageTargetIntent): PinnedSessionRecord {
        const targetHandle = "to" in intent ? intent.to : null;
        const selector = "selector" in intent ? intent.selector : null;
        const owned = listCoordinatorWorkers(coordinatorSession);
        const matches = targetHandle
            ? owned.filter((session) => session.sessionId === targetHandle)
            : selector
              ? owned.filter((session) => {
                    const isAgentMatch = !selector.agent || session.role === selector.agent;
                    const isWsMatch = !selector.workspace || path.basename(session.cwd) === selector.workspace || session.cwd === selector.workspace;
                    const isNameMatch =
                        !selector.displayName ||
                        formatAgentDisplayName(session) === selector.displayName ||
                        session.sessionId === selector.displayName;
                    return isAgentMatch && isWsMatch && isNameMatch;
                })
              : [];
        if (matches.length > 1) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Agent selector is ambiguous; use the unique worker handle.");
        }
        const target = matches[0];

        if (!target) {
            const recordedOwner = targetHandle ? workerToCoordinator.get(targetHandle) : undefined;
            const isForeignOwner = recordedOwner !== undefined && !isSameXacpxCoordinatorSession(recordedOwner, coordinatorSession);
            throw new OrchestrationRpcError(
                isForeignOwner ? "DELIVERY_DENIED" : "TARGET_NOT_FOUND",
                isForeignOwner
                    ? `Cross-session agent messaging denied for '${targetHandle}'`
                    : "Target child agent session not found in coordinator scope"
            );
        }

        return target;
    }

    function resolveAgentMessageDelivery(
        target: PinnedSessionRecord,
        requestedMode: NonNullable<ReturnType<typeof parseAgentMessageRequestedMode>>,
        completion: NonNullable<ReturnType<typeof parseAgentMessageCompletion>>
    ) {
        // Capability-aware delivery: a request the target cannot serve is
        // refused with a definite reason instead of degrading into another
        // mode the coordinator did not ask for.
        const capabilities = agentCapabilities(target);
        if (!capabilities.receive) {
            throw new OrchestrationRpcError("TARGET_NOT_FOUND", "Target worker is no longer reachable.");
        }
        if (requestedMode === "steer" && !capabilities.steer) {
            throw new OrchestrationRpcError("TARGET_NOT_STEERABLE", "The target does not support same-turn steering.");
        }
        if (requestedMode === "interrupt" && !capabilities.interrupt) {
            throw new OrchestrationRpcError("TARGET_NOT_INTERRUPTIBLE", "The target does not support explicit interrupt delivery.");
        }
        if (completion !== "none" && !capabilities.completion) {
            throw new OrchestrationRpcError("COMPLETION_NOT_SUPPORTED", `Completion mode '${completion}' is not supported by the target.`);
        }

        const isTargetBusy = manager.describeSessionActivity(target.sessionId).state === "running" || workerOperations.has(target.sessionId);
        // An interrupt reserves the message as the target's next turn while a
        // turn is running to interrupt. An idle target needs no cancellation,
        // so the message is queued like any other.
        const mode: XacpxAgentMessageMode = requestedMode === "interrupt" && isTargetBusy ? "interrupt" : "queue";
        return { mode, isTargetBusy };
    }

    /**
    Admit one peer message for a worker session the coordinator owns.

    The receipt is answered as soon as the message is admitted and recorded;
    the worker turn the message triggers runs afterwards. A coordinator never
    waits for a busy worker, so a peer message can no longer turn into an
    ambiguous delivery, and an admission the coordinator could not observe
    stays recoverable through the message's own identity and record.
    */
    function handleAgentSend(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): XacpxAgentMessageReceipt {
        const content = nonEmptyString(parameters.message) ?? nonEmptyString(parameters.content);
        if (!coordinatorSession || !content) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "coordinatorSession and message are required");
        }
        const targetIntent = parseAgentMessageTargetIntent(parameters);
        const requestedMode = parseAgentMessageRequestedMode(parameters.mode);
        if (!requestedMode) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", `Unsupported peer message mode '${String(parameters.mode)}'.`);
        }
        const completion = parseAgentMessageCompletion(parameters.completion);
        if (!completion) {
            throw new OrchestrationRpcError(
                "ORCHESTRATION_INVALID_REQUEST",
                `Unsupported peer message completion '${String(parameters.completion)}'.`
            );
        }
        const replyTo = nonEmptyString(parameters.replyTo) ?? undefined;
        const requestedMessageId = nonEmptyString(parameters.messageId) ?? undefined;
        if (requestedMessageId === undefined && parameters.messageId !== undefined) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "messageId must be a nonempty opaque identifier.");
        }
        const intent = {
            coordinatorSession,
            sourceHandle: coordinatorSession,
            targetIntent,
            content,
            requestedMode,
            completion,
            ...(replyTo !== undefined && { replyTo }),
            ...(requestedMessageId !== undefined && { messageId: requestedMessageId })
        };
        try {
            const retained = agentMessages.recover(intent);
            if (retained) {
                if (persistenceFailures.has(coordinatorSession)) {
                    throw new OrchestrationRpcError(
                        "ORCHESTRATION_CHECKPOINT_UNAVAILABLE",
                        "The XACPX coordinator could not durably record its operation."
                    );
                }
                return agentMessageReceipt(retained, true);
            }
            const target = resolveAgentMessageTarget(coordinatorSession, targetIntent);
            const { mode, isTargetBusy } = resolveAgentMessageDelivery(target, requestedMode, completion);
            assertRecoveryScopeAllowed(coordinatorSession, {
                kind: "worker",
                workerSession: target.sessionId,
                role: target.role,
                cwd: target.cwd,
                readOnly: isRoleReadOnly(target.role)
            });
            const admission = agentMessages.admit({
                ...intent,
                targetSession: target.sessionId,
                targetRole: target.role,
                targetWorkspace: path.basename(target.cwd),
                targetState: isTargetBusy ? "busy" : "idle",
                mode
            });
            if (!admission.deduplicated) {
                try {
                    // A caller can retry only an identity durably recorded before the receipt.
                    persistCoordinator(coordinatorSession);
                } catch (error) {
                    agentMessages.discard(coordinatorSession, admission.record.messageId);
                    throw error;
                }
                void deliverAgentMessage(admission.record, target, content, coordinatorSession).catch(() => {
                    // Finalizer failure is tracked by coordinator persistence and cleanup state.
                    quarantined.add(coordinatorSession);
                });
            }
            return agentMessageReceipt(admission.record, admission.deduplicated);
        } catch (error) {
            if (error instanceof AgentMessageConflictError) {
                throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", error.message);
            }
            throw error;
        }
    }

    async function requestMessageInterrupt(targetSession: string): Promise<{ requested: boolean } | { error: unknown }> {
        try {
            return { requested: await manager.cancelSession(targetSession) };
        } catch (error) {
            return { error };
        }
    }

    /**
    Deliver one admitted peer message to its target worker.

    The message runs in the target's own queue, behind the turn that is
    already running, and never in parallel with it. An interrupt message
    requests cancellation of that turn first and then runs as the target's
    next turn.
    */
    async function deliverAgentMessage(
        record: XacpxAgentMessageRecord,
        target: PinnedSessionRecord,
        content: string,
        coordinatorSession: string
    ): Promise<void> {
        let finishOperation: (() => void) | undefined;
        try {
            finishOperation = beginWorkerOperation(target.sessionId, coordinatorSession, {
                kind: "worker",
                workerSession: target.sessionId,
                role: target.role,
                cwd: target.cwd,
                readOnly: isRoleReadOnly(target.role)
            });
            if (record.mode === "interrupt") {
                const task = latestTaskByWorker.get(target.sessionId);
                const execution = task && executions.get(task.taskId);
                if (task && execution && !execution.isFinishing && !execution.cancellation && !execution.controller.signal.aborted) {
                    execution.interruptedForMessage = true;
                    requestDelegatedCancellation(task, execution, "by peer interrupt");
                }
            }
            const cancellation = record.mode === "interrupt" ? requestMessageInterrupt(target.sessionId) : undefined;
            await enqueueWorkerTurn(
                target.sessionId,
                async () => {
                    const interrupted = await cancellation;
                    if (interrupted && "error" in interrupted) throw interrupted.error;
                    if (isClosing || closingCoordinators.has(coordinatorSession) || !manager.getPinnedSession(target.sessionId)) {
                        agentMessages.markCancelled(coordinatorSession, record.messageId, "Target session closed before message dispatch.");
                        return;
                    }
                    assertRecoveryScopeAllowed(coordinatorSession, {
                        kind: "worker",
                        workerSession: target.sessionId,
                        role: target.role,
                        cwd: target.cwd,
                        readOnly: isRoleReadOnly(target.role)
                    });
                    // Persist the dispatch boundary before the provider can execute.
                    // Queued records therefore prove that no prompt was attempted.
                    agentMessages.markDelivering(
                        coordinatorSession,
                        record.messageId,
                        interrupted ? (interrupted.requested ? "requested" : "not_active") : undefined
                    );
                    persistCoordinator(coordinatorSession);
                    const result = await manager.promptSession(target.sessionId, renderAgentMessagePrompt(record, content), environment);
                    agentMessages.markCompleted(coordinatorSession, record.messageId, result.outputText);
                },
                record.mode === "interrupt" ? 1 : 0
            );
        } catch (error) {
            agentMessages.markFailed(coordinatorSession, record.messageId, error);
        } finally {
            try {
                persistCoordinator(coordinatorSession);
            } catch {
                // The checkpoint failure is tracked by the coordinator's own
                // persistence state and never changes the delivery outcome.
            }
            agentMessages.notify(coordinatorSession, record.messageId);
            try {
                const task = latestTaskByWorker.get(target.sessionId);
                if (task?.ephemeralWorkerSession && !agentMessages.hasPending(coordinatorSession, target.sessionId)) {
                    await manager.closeSession(target.sessionId);
                }
            } finally {
                finishOperation?.();
            }
        }
    }

    /**
    The RPC methods this server answers, each in one named handler.
    */
    type XacpxMethodHandler = (method: string, parameters: Record<string, unknown>, coordinatorSession: string | null) => unknown;
    const methodHandlers = new Map<string, XacpxMethodHandler>([
        ["coordinator.register_external", handleCoordinatorRegisterExternal],
        [XACPX_WORKSPACE_RETIRE_METHOD, handleCoordinatorClose],
        ["coordinator.close", handleCoordinatorClose],
        ["coordinator.unregister_external", handleCoordinatorClose],
        ["provider.list", handleProviderList],
        ["provider.eligibility", handleProviderEligibility],
        [PROVIDER_CONTROL_CATALOG_RPC_METHOD, handleProviderControlCatalog],
        [PROVIDER_ROUTING_VIEW_RPC_METHOD, handleProviderRoutingView],
        [RUNTIME_STATUS_RPC_METHOD, handleRuntimeStatus],
        ["provider.model-catalog", handleProviderModelCatalog],
        ["provider.update", handleProviderUpdate],
        [ROUTER_SETTINGS_UPDATE_RPC_METHOD, handleRouterSettingsUpdate],
        ["group.new", handleGroupNew],
        ["delegate.request", handleDelegateRequest],
        ["task.get", handleTaskGet],
        ["task.list", handleTaskList],
        ["task.watch", handleTaskWatch],
        ["task.approve", handleTaskApprove],
        ["task.cancel", handleTaskCancel],
        ["agent.list", handleAgentList],
        ["agent.message.get", handleAgentMessageGet],
        ["agent.send", handleAgentSend]
    ]);

    /**
    Refuse an operation a discovery-only coordinator may not serve.
    */
    function assertDiscoveryMethodAllowed(method: string): void {
        if (options.discoveryOnly && !DISCOVERY_ALLOWED_ORCHESTRATION_METHODS.has(method) && !DISCOVERY_ALLOWED_PEER_RPC_METHODS.has(method)) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "The XACPX discovery coordinator cannot execute agent operations.");
        }
    }

    /**
    Refuse a request for a coordinator this worker does not own.
    */
    function assertManagedCoordinatorRegistered(method: string, coordinatorSession: string | null): void {
        if (journalRoot && method !== "coordinator.register_external" && (!coordinatorSession || !journals.has(coordinatorSession))) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Managed XACPX coordinator is not registered.");
        }
    }

    /**
    Refuse a peer request that overlaps an unresolved recovery scope.
    */
    function assertPeerRequestScopeAllowed(method: string, parameters: Record<string, unknown>, coordinatorSession: string | null): void {
        if (method === "peer.cancel" || !coordinatorSession || isReadOnlyXacpxRpc(method)) return;
        const peerWorker = nonEmptyString(parameters.fromSession) ?? nonEmptyString(parameters.targetSession) ?? undefined;
        const pinnedPeer = peerWorker ? manager.getPinnedSession(peerWorker) : null;
        assertRecoveryScopeAllowed(coordinatorSession, {
            kind: "peer",
            ...(peerWorker && { workerSession: peerWorker }),
            ...(pinnedPeer && {
                role: pinnedPeer.role,
                cwd: pinnedPeer.cwd,
                readOnly: isRoleReadOnly(pinnedPeer.role)
            })
        });
    }

    const handleMethod = async (method: string, parameters: Record<string, unknown>): Promise<unknown> => {
        assertDiscoveryMethodAllowed(method);
        if (isClosing || options.isAdmissionClosed?.())
            throw new OrchestrationRpcError("ORCHESTRATION_UNAVAILABLE", "XACPX worker is shutting down.");
        const coordinatorSession = resolveRequestCoordinator(method, parameters);
        assertManagedCoordinatorRegistered(method, coordinatorSession);
        if (coordinatorSession && !isReadOnlyXacpxRpc(method) && !closingCoordinators.has(coordinatorSession)) {
            await reconcileRecoveredCoordinator(coordinatorSession);
        }
        if (coordinatorSession && !isReadOnlyXacpxRpc(method) && closingCoordinators.has(coordinatorSession)) {
            throw new OrchestrationRpcError("ORCHESTRATION_RECOVERY_REQUIRED", "XACPX coordinator is shutting down; retry after ownership settles.");
        }
        if (PEER_RPC_METHODS.has(method)) {
            assertPeerRequestScopeAllowed(method, parameters, coordinatorSession);
            return peerController.handleMethod(method, parameters);
        }
        const handler = methodHandlers.get(method);
        if (!handler) {
            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", `Unsupported XACPX orchestration RPC method: ${method}`);
        }
        return handler(method, parameters, coordinatorSession);
    };

    const isNamedPipe = isWindowsNamedPipePath(socketPath);
    if (!isNamedPipe) {
        mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
        if (existsSync(socketPath)) {
            rmSync(socketPath, { force: true });
        }
    }

    const server = createServer((socket) => {
        sockets.add(socket);
        // A client or ingress proxy that closes or resets mid-reply emits
        // EPIPE/ECONNRESET on the accepted socket; absorb it so a dying peer
        // cannot crash the orchestration IPC server.
        socket.on("error", () => undefined);
        socket.once("close", () => {
            sockets.delete(socket);
        });
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
            buffer += chunk;
            let newlineIndex = buffer.indexOf("\n");
            while (newlineIndex >= 0) {
                const line = buffer.slice(0, newlineIndex).trim();
                buffer = buffer.slice(newlineIndex + 1);
                newlineIndex = buffer.indexOf("\n");
                if (!line) continue;
                let requestCoordinator: string | null = null;
                const operation = (async () => {
                    let requestId = "unknown";
                    try {
                        const parsed: unknown = JSON.parse(line);
                        const envelope = xacpxRpcRequestSchema.safeParse(parsed);
                        if (!envelope.success) {
                            throw new OrchestrationRpcError("ORCHESTRATION_INVALID_REQUEST", "Invalid orchestration RPC request envelope");
                        }
                        const request = envelope.data;
                        requestId = request.id;
                        requestCoordinator = resolveRequestCoordinator(request.method, request.params);
                        const result = await handleMethod(request.method, request.params);
                        const response: XacpxRpcResponse = {
                            id: request.id,
                            ok: true,
                            result
                        };
                        if (!socket.destroyed && !socket.writableEnded && socket.writable) {
                            socket.write(`${JSON.stringify(response)}\n`);
                        }
                    } catch (error) {
                        const code =
                            error instanceof OrchestrationRpcError || error instanceof RouterSettingsMutationError
                                ? error.code
                                : "ORCHESTRATION_INTERNAL_ERROR";
                        const response: XacpxRpcResponse = {
                            id: requestId,
                            ok: false,
                            error: { code, message: errorMessage(error) }
                        };
                        if (!socket.destroyed && !socket.writableEnded && socket.writable) {
                            socket.write(`${JSON.stringify(response)}\n`);
                        }
                    }
                })();
                activeRpcRequests.set(operation, requestCoordinator);
                void operation.then(() => activeRpcRequests.delete(operation)).catch(() => activeRpcRequests.delete(operation));
            }
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        const onListening = () => {
            server.off("error", reject);
            server.on("error", ignoreOrchestrationServerError);
            if (!isNamedPipe) {
                try {
                    chmodSync(socketPath, 0o600);
                } catch {
                    // Ignore chmod failures on platforms without Unix socket permissions.
                }
            }
            resolve();
        };
        if (isNamedPipe) {
            // Node does not apply a restrictive DACL for false/false on current
            // Windows releases. Do not treat this as a production privacy boundary.
            server.listen({ path: socketPath, readableAll: false, writableAll: false }, onListening);
        } else {
            server.listen(socketPath, onListening);
        }
    });

    function checkpointSettledCoordinator(session: string): void {
        if (!journals.has(session) || persistenceFailures.has(session)) return;
        if (quarantined.has(session) || receiptRecovery.has(session) || manager.hasUncertainCoordinatorCleanup(session)) {
            // Recheck only authoritative receipts and OpenCLI execution state;
            // failure to persist remains fail-closed and must not escape the
            // task completion finalizer.
            void reconcileRecoveredCoordinator(session).catch(() => {
                persistenceFailures.add(session);
            });
            return;
        }
        if (doesCoordinatorHaveOutstandingWork(session)) {
            // Healthy persistent workers remain open; prune any already-settled
            // ephemeral/OpenCLI tickets so checkpoint state stays minimal.
            pruneSettledTickets(session);
            return;
        }
        // Only the live owner can certify settlement. An imported dirty journal
        // stays quarantined even when all its historical tasks are terminal.
        // Pending approvals cannot survive the loss of their target transports.
        try {
            peerController.cancelPendingForCoordinator(session);
            publishCleanCheckpoint(session);
        } catch {
            mayHaveExecuted.add(session);
            persistenceFailures.add(session);
        }
    }

    async function settleCoordinator(session: string, workers = listCoordinatorWorkers(session)): Promise<void> {
        const results = await Promise.allSettled(workers.map((worker) => manager.closeSession(worker.sessionId)));
        if (results.some((result) => result.status === "rejected")) {
            quarantined.add(session);
            return;
        }
        checkpointSettledCoordinator(session);
    }

    function isRecoveryInherited(session: string): boolean {
        return (
            journalRoot !== undefined &&
            journals.has(session) &&
            !persistenceFailures.has(session) &&
            readXacpxCheckpointSuccession(journalRoot, session) === "inherited"
        );
    }

    function isCoordinatorIdle(session: string): boolean {
        return (
            !closingCoordinators.has(session) &&
            !persistenceFailures.has(session) &&
            !doesCoordinatorHaveActiveWork(session) &&
            activeRpcRequests.values().every((owner) => owner !== session) &&
            peerController.snapshot(session).every((peer) => peer.status !== "needs_confirmation")
        );
    }

    /**
    A worker whose cleanup is uncertain is left to its own recovery: closing
    it again proves nothing, and must not hold back its healthy siblings.
    */
    async function settleIdleCoordinator(session: string): Promise<void> {
        const uncertain = new Set(manager.listUncertainWorkers(session));
        const workers = listCoordinatorWorkers(session).filter((worker) => !uncertain.has(worker.sessionId));
        if (workers.length === 0) return;
        // New work waits for the outcome instead of reaching a closing worker.
        closingCoordinators.add(session);
        try {
            await settleCoordinator(session, workers);
        } finally {
            closingCoordinators.delete(session);
            if (manager.hasUncertainCoordinatorCleanup(session)) scheduleRecoveryRecheck(session);
        }
    }

    async function settleIdleCoordinators(): Promise<void> {
        if (isClosing) return;
        await Promise.all(journals.keys().filter(isCoordinatorIdle).toArray().map(settleIdleCoordinator));
    }

    /**
    Why a coordinator's recovery state still blocks new work, as the operator
    inspection reports it.
    */
    function recoveryReasonFor(session: string, snapshot: XacpxCoordinatorCheckpoint): string {
        if (persistenceFailures.has(session)) return "checkpoint_unavailable";
        if (manager.hasUncertainCoordinatorCleanup(session)) return "cleanup_uncertain";
        if (receiptRecovery.has(session)) return "awaiting_executor_receipts";
        if (quarantined.has(session)) return "legacy_or_unverifiable_checkpoint";
        if (snapshot.mayHaveExecuted) return "active_or_persistent_executor";
        return "none";
    }

    function operatorRecovery(request: XacpxOperatorRecoveryRequest): unknown {
        const session = request.coordinatorSession;
        const journal = journals.get(session);
        const coordinator = coordinators.get(session);
        if (!journal || coordinator?.workspaceRoot !== validateDelegatedWorkspace(request.workspace))
            throw new Error("No matching live coordinator journal owner for the requested workspace.");
        if (isClosing || closingCoordinators.has(session)) throw new Error("Coordinator is shutting down; retry inspection after ownership settles.");
        const snapshot = journal.readCurrent();
        if (!snapshot) throw new Error("No coordinator checkpoint.");
        const report = inspectCoordinatorCheckpoint(snapshot, journal.inspectTickets(snapshot.recoveryTickets), true);
        if (request.action === "inspect") {
            const recoveryReason = recoveryReasonFor(session, snapshot);
            const attempts = recoveryAttempts.get(session);
            return {
                ...report,
                liveOwner: true,
                quarantined: hasUnresolvedRecoveryState(session),
                recoveryReason,
                recoveryAttempts: attempts?.attempts ?? 0,
                lastRecoveryAttemptAt: attempts?.lastAttemptAt ?? null,
                nextRecoveryAttemptAt: attempts?.nextAttemptAt ?? null,
                uncertainWorkers: manager.listUncertainWorkers(session)
            };
        }
        // Unlike offline reconciliation, the owner already holds the lease.
        // Only a recovered quarantine with no live operations is eligible.
        // The trusted operator may attest prior settlement, never current work.
        if (
            !quarantined.has(session) ||
            persistenceFailures.has(session) ||
            manager.hasUncertainCoordinatorCleanup(session) ||
            doesCoordinatorHaveOutstandingWork(session)
        )
            throw new Error("Live coordinator is not an idle, recovered quarantine.");
        reconcileCoordinatorCheckpoint(journal, snapshot, request.checkpointDigest, request.evidence);
        mayHaveExecuted.delete(session);
        recoveryTickets.set(session, []);
        ticketMetadata.delete(session);
        receiptRecovery.delete(session);
        recoveryAttempts.delete(session);
        quarantined.delete(session);
        cancelRecoveryRecheck(session);
        return { reconciled: true, coordinatorSession: session };
    }

    const offlineRecovery = new AbortController();
    let offlineRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let offlineRecoveryRun: Promise<void> | undefined;
    const sweepOfflineJournals = async (): Promise<void> => {
        if (!journalRoot || offlineRecovery.signal.aborted) return;
        try {
            await reconcileUnleasedCoordinatorJournals(journalRoot, {
                signal: offlineRecovery.signal,
                reconcileOpencli: async (executionId, expected) => {
                    try {
                        const lookup = await manager.reconcileOpencliExecution(executionId, { cancel: true });
                        const settlement = verifiedOpencliSettlement(lookup, expected);
                        return settlement ? { settled: true, ...(settlement.settlementReason && { reason: settlement.settlementReason }) } : null;
                    } catch {
                        return null;
                    }
                }
            });
        } catch {
            // Preserve evidence on recovery failures and retry later.
        } finally {
            if (!offlineRecovery.signal.aborted) {
                offlineRecoveryTimer = setTimeout(startOfflineSweep, 5000).unref();
            }
        }
    };
    function startOfflineSweep(): void {
        offlineRecoveryRun = sweepOfflineJournals();
    }
    // Defer startup scanning and serialize all subsequent sweeps.
    if (journalRoot) offlineRecoveryTimer = setTimeout(startOfflineSweep, 0).unref();

    let closePromise: Promise<void> | undefined;
    const close = async (): Promise<void> => {
        isClosing = true;
        offlineRecovery.abort();
        clearTimeout(offlineRecoveryTimer);
        await offlineRecoveryRun;
        for (const session of recoveryRechecks.keys()) cancelRecoveryRecheck(session);
        peerController.close();
        agentMessages.close();
        for (const [taskId, execution] of executions) {
            const task = tasks.get(taskId);
            if (task) requestDelegatedCancellation(task, execution, "during orchestration shutdown");
            else execution.controller.abort();
        }
        for (const taskId of waiters.keys()) {
            notifyWaiters(taskId);
        }
        for (const socket of sockets) {
            socket.destroy();
        }
        sockets.clear();
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
        });
        // Drain and checkpoint each coordinator independently. A stalled
        // operation in one scope must not prevent another scope from publishing
        // verified cleanup before the supervisor's shutdown deadline.
        if (journalRoot) {
            await Promise.allSettled(
                Array.from(journals, async ([session, journal]) => {
                    try {
                        await Promise.allSettled(
                            activeRpcRequests
                                .entries()
                                .filter(([, owner]) => owner === session)
                                .map(([operation]) => operation)
                        );
                        if (journals.get(session) !== journal) return; // explicit close already settled it
                        await peerController.settleExecutions(session);
                        await Promise.allSettled(
                            workerOperations
                                .entries()
                                .filter(([worker]) => workerToCoordinator.get(worker) === session)
                                .flatMap(([, operations]) => operations)
                        );
                        await settleCoordinator(session);
                        persistCoordinator(session, false);
                    } finally {
                        manager.unregisterCoordinatorRecovery(session);
                        journal.close();
                    }
                })
            );
            journals.clear();
        }
        server.off("error", ignoreOrchestrationServerError);
        if (!isNamedPipe) {
            rmSync(socketPath, { force: true });
        }
    };
    return {
        socketPath,
        server,
        operatorRecovery,
        hasOutstandingOperations: () =>
            activeRpcRequests.size > 0 ||
            activeOperationCount > 0 ||
            recoveryInFlight.size > 0 ||
            persistenceFailures.size > 0 ||
            quarantined
                .union(receiptRecovery)
                .values()
                .some((session) => !isRecoveryInherited(session)) ||
            coordinators
                .keys()
                .some(
                    (session) =>
                        doesCoordinatorHaveActiveWork(session) ||
                        peerController.snapshot(session).some((peer) => peer.status === "needs_confirmation")
                ),
        isRecoveryInherited,
        settleIdleCoordinators,
        close: () => {
            closePromise ??= close();
            return closePromise;
        }
    };
}
