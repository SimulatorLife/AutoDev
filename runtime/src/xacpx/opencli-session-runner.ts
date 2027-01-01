import path from "node:path";

import type { AllocationCandidateVerdict } from "@simulatorlife/autodev-core";
import type { Candidate, ManagedTurnLease } from "@simulatorlife/autodev-runtime/router/routing";
import type { AgentLaunchStage } from "@simulatorlife/autodev-runtime/router/telemetry";
import { createChatgptConversationRoleStore } from "@simulatorlife/autodev-runtime/shared/chatgpt-conversation-roles";
import { operatorCodexHome } from "@simulatorlife/autodev-runtime/shared/codex-login";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { providerContract } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { resolveChatgptMcpApp } from "@simulatorlife/autodev-runtime/shared/opencli-mcp-app";

import {
    buildOpencliRoleTaskSpec,
    classifyOpencliFailure,
    type OpencliExecutionLookupResult,
    type OpencliRoleTaskSpec,
    OpencliRoleTurnRejected,
    type OpencliRunner,
    type OpencliRunResult
} from "../providers/opencli-role.ts";
import { OpencliCommandError } from "../providers/opencli-turn.ts";
import {
    type LiveOpencliSessionHandle,
    type PinnedSessionRecord,
    type PlanSessionRequest,
    SAFE_CONVERSATION_ID,
    type SessionDispatchPlan,
    type SessionTurnResult
} from "./acp-errors.ts";
import type { ExecutorTicket } from "./executor-supervisor.ts";
import type { AcpPinLedgerPublisher } from "./pin-ledger.ts";

/**
Withdraw a role binding challenge no conversation presented.

A challenge is a single-use grant to bind one conversation to one role. A
turn that ends without a conversation presenting it leaves that grant
behind, where a later conversation could still present it. The store drops
it; a challenge that was presented keeps the binding it produced.
*/
export function withdrawUnpresentedRoleBinding(plan: SessionDispatchPlan, environment: NodeJS.ProcessEnv): void {
    if (plan.kind !== "opencli") return;
    const binding = plan.task.roleBinding;
    if (!binding) return;
    try {
        const roles = createChatgptConversationRoleStore(operatorCodexHome(environment));
        if (roles.presentedBy(binding.id) === null) roles.withdraw(binding.id);
    } catch {
        // A challenge that cannot be withdrawn expires on its own, and
        // only a presentation can ever turn one into a binding.
    }
}

export function buildOpencliDispatchPlan(context: {
    readonly request: PlanSessionRequest;
    readonly role: string;
    readonly cwd: string;
    readonly authorizedWorkspace: string;
    readonly systemPrompt: string;
    readonly chosen: Candidate;
    readonly provider: OpencliRoleTaskSpec["provider"];
    readonly session: PinnedSessionRecord;
    readonly allocation: readonly AllocationCandidateVerdict[];
    readonly opencli: LiveOpencliSessionHandle | undefined;
    readonly environment: NodeJS.ProcessEnv;
}): SessionDispatchPlan {
    const { request, role, cwd, authorizedWorkspace, systemPrompt, chosen, provider, session, allocation, opencli, environment } = context;
    // The site's one MCP app carries every role's tools. A new
    // conversation is first bound to this role with a single-use
    // challenge, so its calls run with the role's canonical contract
    // under the coordinator that owns its delegated children.
    const mcpApp = providerContract(provider).mcpIngress === "gateway" ? resolveChatgptMcpApp(environment) : null;
    const conversationId = opencli?.conversationId ?? null;
    // The challenge carries the delegation it was issued for: the
    // worker session that runs the turn, the coordinator that owns it,
    // and the workspace it was admitted to. The browser service stamps
    // the execution id when it admits the turn, so the binding can
    // only authorize this one delegated turn.
    const coordinatorSession = session.parentSessionId ?? request.sessionId;
    const roleBinding =
        mcpApp !== null && conversationId === null
            ? createChatgptConversationRoleStore(operatorCodexHome(environment)).issueChallenge(role, {
                  workerSession: request.sessionId,
                  coordinatorSession,
                  workspace: authorizedWorkspace
              })
            : null;
    return {
        kind: "opencli",
        session,
        allocation,
        task: buildOpencliRoleTaskSpec({
            role,
            provider,
            model: chosen.model,
            reasoningEffort: chosen.reasoningEffort ?? null,
            repository: opencli?.repository ?? request.repository ?? path.basename(cwd),
            task: request.promptOrTask,
            sessionId: request.sessionId,
            coordinatorSession,
            conversationId,
            workspace: authorizedWorkspace,
            mcpApp,
            roleBinding: roleBinding && { id: roleBinding.id, challenge: roleBinding.challenge },
            systemPrompt
        })
    };
}

function reportProviderFailure(
    sessionId: string,
    session: PinnedSessionRecord,
    error: unknown,
    reportTurnProgress: (sessionId: string, summary: string) => void
): void {
    const failureCode = error instanceof OpencliCommandError ? error.code : "unknown";
    const readiness = classifyOpencliFailure(error);
    const remedy = readiness ? ` (${readiness.dimension}: ${readiness.remedy})` : "";
    reportTurnProgress(sessionId, `Provider attempt ${session.provider}/${session.model} failed: ${failureCode} — ${errorMessage(error)}${remedy}`);
}

async function readOpencliProgress(
    sessionId: string,
    executionId: string,
    seen: Set<string>,
    opencliReconciler: (executionId: string) => Promise<OpencliExecutionLookupResult>,
    reportTurnProgress: (sessionId: string, summary: string) => void,
    observeExecution: (lookup: OpencliExecutionLookupResult) => void
): Promise<void> {
    const lookup = await opencliReconciler(executionId);
    observeExecution(lookup);
    if (lookup.status !== "found") return;
    const diagnostics = lookup.execution.diagnostics ?? [];
    for (const diagnostic of diagnostics) {
        const key = `${diagnostic.phase}@${diagnostic.at}`;
        if (seen.has(key)) continue;
        seen.add(key);
        reportTurnProgress(sessionId, `OpenCLI ${diagnostic.phase.replaceAll("_", " ")}`);
    }
}

function watchOpencliProgress(
    sessionId: string,
    executionId: string | undefined,
    signal: AbortSignal,
    opencliReconciler: (executionId: string) => Promise<OpencliExecutionLookupResult>,
    reportTurnProgress: (sessionId: string, summary: string) => void,
    observeExecution: (lookup: OpencliExecutionLookupResult) => void
): { stop(): void } {
    if (!executionId) return { stop: () => {} };
    const seen = new Set<string>();
    let isStopped = false;
    const accept = (lookup: OpencliExecutionLookupResult): void => {
        if (!isStopped && !signal.aborted) observeExecution(lookup);
    };
    const timer = setInterval(() => {
        void readOpencliProgress(sessionId, executionId, seen, opencliReconciler, reportTurnProgress, accept).catch(() => undefined);
    }, 2000);
    timer.unref?.();
    const stop = (): void => {
        isStopped = true;
        clearInterval(timer);
        signal.removeEventListener("abort", stop);
    };
    signal.addEventListener("abort", stop, { once: true });
    return { stop };
}

function shouldReleasePinAfterOpencliFailure(context: {
    readonly error: unknown;
    readonly opencli: LiveOpencliSessionHandle;
    readonly isProvisional: boolean;
    readonly isRunnerInvoked: boolean;
    readonly isTicketSettled: boolean;
    readonly isOpencliCancelled: boolean;
    readonly ticket: ExecutorTicket | undefined;
    readonly settleRecoveryTicket: (ticket: ExecutorTicket | undefined, reason: string) => void;
    readonly markPreStartRejection: () => void;
}): boolean {
    const {
        error,
        opencli,
        isProvisional,
        isRunnerInvoked,
        isTicketSettled,
        isOpencliCancelled,
        ticket,
        settleRecoveryTicket,
        markPreStartRejection
    } = context;
    if (isTicketSettled) {
        // Subprocess settlement was already recorded durably, so executor
        // cleanup is verified. Mark conversation outcome uncertain so
        // follow-up turns never replay on a mismatched/cancelled chat.
        opencli.uncertain = true;
        return false;
    }
    if (!isRunnerInvoked || error instanceof OpencliRoleTurnRejected) {
        // The local owner or authenticated service definitively refused
        // admission. There is no remote turn to cancel or reconcile.
        markPreStartRejection();
        try {
            settleRecoveryTicket(
                ticket,
                error instanceof OpencliRoleTurnRejected ? (error.settlementReason ?? "rejected_before_start") : "rejected_before_start"
            );
            return isProvisional;
        } catch (settlementError) {
            opencli.uncertain = true;
            opencli.cleanupUncertain = true;
            throw settlementError;
        }
    }
    if (error instanceof OpencliCommandError && error.settled === true) {
        // Authoritative settlement from the OpenCLI browser owner: the
        // subprocess exited cleanly, so task failure is separate from
        // executor cleanup and does not quarantine the coordinator.
        // A settled process does not establish that an admitted browser turn
        // had no effects. Even if no conversation ID was returned, preserve
        // its pin and refuse replay until the outcome is reconciled.
        opencli.uncertain = true;
        try {
            settleRecoveryTicket(ticket, error.settlementReason ?? (isOpencliCancelled ? "cancelled" : "provider_failed"));
            return false;
        } catch (settlementError) {
            opencli.uncertain = true;
            opencli.cleanupUncertain = true;
            throw settlementError;
        }
    }
    opencli.uncertain = true;
    opencli.cleanupUncertain = true;
    return false;
}

export interface OpencliTurnExecutionState {
    isExecutorStarted: boolean;
    isOpencliCancelled: boolean;
}

export interface OpencliTurnDependencies {
    readonly request: PlanSessionRequest;
    readonly plan: Extract<SessionDispatchPlan, { kind: "opencli" }>;
    readonly opencli: LiveOpencliSessionHandle;
    readonly signal: AbortSignal | undefined;
    readonly isProvisional: boolean;
    readonly lease: ManagedTurnLease;
    readonly turnId: string;
    readonly state: OpencliTurnExecutionState;
    readonly opencliRunner: OpencliRunner;
    readonly opencliReconciler: (executionId: string) => Promise<OpencliExecutionLookupResult>;
    readonly pinLedger: AcpPinLedgerPublisher | null;
    readonly recordLaunch: (stage: AgentLaunchStage, session?: PinnedSessionRecord) => void;
    readonly reportTurnProgress: (sessionId: string, summary: string) => void;
    readonly recoveryTicket: () => ExecutorTicket | undefined;
    readonly settleRecoveryTicket: (ticket: ExecutorTicket | undefined, reason: string) => void;
    readonly closeRecoveryTicket: (ticket: ExecutorTicket | undefined) => void;
    readonly clearPinnedSession: (sessionId: string) => void;
    readonly endSessionActivity: (session: PinnedSessionRecord, turnId: string, outcome: "success" | "failure") => void;
    readonly emitCompleted: (phases: OpencliRunResult["phases"]) => void;
}

export async function executeOpencliAdmittedTurn(dependencies: OpencliTurnDependencies): Promise<SessionTurnResult> {
    const {
        request,
        plan,
        opencli,
        signal,
        isProvisional,
        lease,
        state,
        opencliRunner,
        opencliReconciler,
        pinLedger,
        recordLaunch,
        reportTurnProgress,
        recoveryTicket,
        settleRecoveryTicket,
        closeRecoveryTicket,
        clearPinnedSession,
        endSessionActivity,
        emitCompleted
    } = dependencies;
    const controller = new AbortController();
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    opencli.active = { controller, settled };
    const abort = (): void => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });

    let result: OpencliRunResult;
    let ticket: ExecutorTicket | undefined;
    let isRunnerInvoked = false;
    let isTicketSettled = false;
    let isReleaseProvisionalPin = false;
    state.isExecutorStarted = true;
    recordLaunch("started", plan.session);

    try {
        ticket = recoveryTicket();
        reportTurnProgress(request.sessionId, "OpenCLI request submitted; awaiting provider");
        isRunnerInvoked = true;
        const taskWithExecutionId: OpencliRoleTaskSpec = { ...plan.task, executionId: lease.id };
        const progressWatch = watchOpencliProgress(
            request.sessionId,
            taskWithExecutionId.executionId,
            controller.signal,
            opencliReconciler,
            reportTurnProgress,
            (lookup) => {
                if (lookup.status !== "found" || !lookup.durable) return;
                const execution = lookup.execution;
                if (execution.executionId !== lease.id || execution.provider !== plan.session.provider || execution.model !== plan.session.model)
                    return;
                if (execution.settled) lease.reportLifecycle("stopped");
                else if (["admitted", "running", "cancelling"].includes(execution.state)) lease.reportLifecycle("started");
            }
        );
        try {
            result = await opencliRunner(taskWithExecutionId, controller.signal);
        } finally {
            progressWatch.stop();
        }
        // Once opencliRunner resolves, the subprocess has exited and settled.
        // Validate the response after recording settlement so response-shape
        // errors do not misclassify a settled execution as uncertain cleanup.
        settleRecoveryTicket(ticket, "completed");
        isTicketSettled = true;
        reportTurnProgress(request.sessionId, "OpenCLI response received; settling turn");
        if (controller.signal.aborted) {
            throw new Error("OpenCLI turn cancelled.");
        }
        if (
            result.exitCode !== 0 ||
            typeof result.conversationId !== "string" ||
            !SAFE_CONVERSATION_ID.test(result.conversationId) ||
            (opencli.conversationId !== null && result.conversationId !== opencli.conversationId)
        ) {
            throw new Error("OpenCLI response does not match the pinned conversation.");
        }
        opencli.conversationId = result.conversationId;
        pinLedger?.recordOpencliConversation(request.sessionId, result.conversationId);
    } catch (error) {
        state.isOpencliCancelled = controller.signal.aborted;
        reportProviderFailure(request.sessionId, plan.session, error, reportTurnProgress);
        isReleaseProvisionalPin = shouldReleasePinAfterOpencliFailure({
            error,
            opencli,
            isProvisional,
            isRunnerInvoked,
            isTicketSettled,
            isOpencliCancelled: state.isOpencliCancelled,
            ticket,
            settleRecoveryTicket,
            markPreStartRejection: () => {
                state.isExecutorStarted = false;
            }
        });
        throw error;
    } finally {
        closeRecoveryTicket(ticket);
        signal?.removeEventListener("abort", abort);
        opencli.active = null;
        // A provisional pin is removable only after this attempt's
        // verified settlement and active handle release.
        if (isReleaseProvisionalPin) clearPinnedSession(request.sessionId);
        settle();
    }

    recordLaunch("succeeded", plan.session);
    endSessionActivity(plan.session, dependencies.turnId, "success");
    emitCompleted(result.phases);
    return {
        session: plan.session,
        kind: "opencli",
        outputText: result.outputText,
        stopReason: "end_turn",
        acpSessionId: null,
        conversationId: result.conversationId
    };
}
