/**
Workspace scope activity inspection, delegated coordinator queries, and
goal browser-continuation setup for the ChatGPT backend pool.
*/
import { isRecord } from "@simulatorlife/autodev-core";

import { settleEnrolledGoalRegistration } from "../operations/workspace-goals.ts";
import { autodevStateHome } from "../shared/autodev-home.ts";
import { XACPX_WORKSPACE_RETIRE_METHOD } from "../shared/xacpx-coordinator-session.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
import { requestXacpxOrchestration } from "../xacpx/orchestration-client.ts";
import {
    TERMINAL_XACPX_TASK_STATES,
    xacpxScopeActivitySchema,
    xacpxScopeProviderReadinessSchema,
    xacpxTaskStatusSchema
} from "../xacpx/orchestration-contracts.ts";
import {
    didRecordGoalValidatorSettlements,
    goalTasks,
    latestGoalTaskSettlement,
    latestTaskAllocationBlocker
} from "./chatgpt-backend-pool-attribution.ts";
import { loadSharedPoolTelemetry } from "./chatgpt-backend-pool-transport.ts";
import { createBrowserContinuationCoordinator } from "./chatgpt-browser-continuation.ts";
import type { ChatgptBrowserTabDriver } from "./chatgpt-browser-turns.ts";
import { reconcileGoalMutationReceipts } from "./chatgpt-goal-progress.ts";
import { AUTOMATIC_READINESS_MAX_AGE_MS, type ChatgptGoal, type ChatgptGoalScope } from "./chatgpt-goals.ts";
import type { CommandScheduler } from "./command-scheduler.ts";
import type { InspectWorkspaceScopeActivity, WorkspaceControl, WorkspaceScopeActivity } from "./workspace-control.ts";

export { createCocoIndexDaemonSupervisor } from "./cocoindex-daemon.ts";

type JsonRecord = Record<string, unknown>;

const TOOL_CALL_METHOD = "tools/call";

/**
Send a bounded orchestration request to an isolated workspace XACPX coordinator socket.
*/
function requestWorkspaceCoordinator(
    socketPath: string,
    request: {
        readonly method: typeof XACPX_WORKSPACE_RETIRE_METHOD | "task.list";
        readonly params: JsonRecord;
    },
    timeoutMs: number
): Promise<unknown> {
    const work = requestXacpxOrchestration(socketPath, request.method, request.params, {
        timeoutMs,
        maxResponseBytes: 16_384
    });
    return (async () => {
        try {
            return await work;
        } catch {
            return null;
        }
    })();
}

/**
Verify that no XACPX tasks are active in the previous workspace and retire its coordinator session.
*/
export async function isDelegationSettledForWorkspaceSwitch(options: {
    readonly key: string;
    readonly role: string;
    readonly previous: { readonly workspace: string; readonly session: string };
    readonly meta: unknown;
    readonly gatewayEnv: Record<string, string>;
    readonly idle: (key: string, session: string, canIgnoreSettledGoalResults?: boolean) => boolean;
    readonly bindingIsCurrent: () => boolean;
    readonly provisionXacpxEnv: (role: string, workspace: string, session: string) => Record<string, string> | undefined;
    readonly createSession: () => string;
    readonly handleRequest: (message: JsonRecord, sessionId: string) => Promise<JsonRecord | null>;
    readonly deleteSession: (sessionId: string) => void;
    readonly retireScope: (scopeKey: string) => Promise<void>;
}): Promise<boolean> {
    if (!options.bindingIsCurrent()) return false;
    const provisionEnvironment = options.provisionXacpxEnv(options.role, options.previous.workspace, options.previous.session);
    if (!provisionEnvironment) return false;
    const environment = { ...options.gatewayEnv, ...provisionEnvironment };
    const coordinator = environment.AUTODEV_XACPX_COORDINATOR_SESSION;
    if (!coordinator) return false;
    const sessionId = options.createSession();
    try {
        const reply = await options.handleRequest(
            {
                jsonrpc: "2.0",
                id: "task_list",
                method: TOOL_CALL_METHOD,
                params: { name: "task_list", arguments: {}, _meta: options.meta }
            },
            sessionId
        );
        const result = isRecord(reply?.result) ? reply.result : null;
        const structured = isRecord(result?.structuredContent) ? result.structuredContent : null;
        if (
            !result ||
            !structured ||
            result.isError === true ||
            !Array.isArray(structured.tasks) ||
            !options.idle(options.key, options.previous.session) ||
            !options.bindingIsCurrent()
        )
            return false;
        const retirement = await requestWorkspaceCoordinator(
            resolveXacpxOrchestrationSocketPath(undefined, environment),
            {
                method: XACPX_WORKSPACE_RETIRE_METHOD,
                params: { coordinatorSession: coordinator, workspace: options.previous.workspace }
            },
            45_000
        );
        if (!isRecord(retirement) || retirement.coordinatorSession !== coordinator || retirement.closed !== true) return false;
        await options.retireScope(JSON.stringify([options.previous.workspace, options.previous.session]));
        return true;
    } catch {
        return false;
    } finally {
        options.deleteSession(sessionId);
    }
}

export interface ScopeActivityInspectorOptions {
    readonly gatewayEnv: Record<string, string>;
    readonly codexHome?: string | undefined;
    readonly commandsScheduler?: CommandScheduler | undefined;
    readonly workspaceControl?: WorkspaceControl | undefined;
    readonly isScopeIdle: (conversationKey: string, session: string, canIgnoreSettledGoalResults?: boolean) => boolean;
    readonly hasActiveFilesystemMutation: (workspace: string) => boolean;
    readonly reconcileHostedCommands: (role: string, scope: ChatgptGoalScope, goalId: string) => Promise<boolean>;
    readonly provisionXacpxEnv: (role: string, workspace: string, session: string) => Record<string, string> | null;
    readonly createXacpxSession: (role: string) => {
        readonly sessionId: string;
        readonly handleTaskList: (meta: unknown) => Promise<JsonRecord | null>;
        readonly deleteSession: () => void;
    } | null;
    readonly delegatedCommandWorkspaces: (scope: ChatgptGoalScope) => readonly string[] | null | undefined;
}

function classifyCoordinatorActivity(
    activity: ReturnType<typeof xacpxScopeActivitySchema.parse> | null,
    settlement: { readonly lastSettlementAt: string; readonly lastSettlementSummary: string } | null = null
): WorkspaceScopeActivity | null {
    if (activity === null || activity === "unavailable") {
        return { busy: true, summary: "The gateway could not verify the workspace's delegated work." };
    }
    if (activity === "approval_required") {
        return {
            busy: true,
            requiresHumanInput: true,
            summary: "An XACPX peer request is waiting for approval.",
            ...settlement
        };
    }
    if (activity === "busy") {
        return {
            busy: true,
            summary: "The XACPX coordinator still has active work.",
            ...settlement
        };
    }
    return null;
}

async function inspectCoordinatorActivity(
    environment: Record<string, string>,
    coordinator: string,
    workspace: string,
    settlement: { readonly lastSettlementAt: string; readonly lastSettlementSummary: string } | null
): Promise<WorkspaceScopeActivity | null> {
    const observed = xacpxScopeActivitySchema.safeParse(
        await requestWorkspaceCoordinator(
            resolveXacpxOrchestrationSocketPath(undefined, environment),
            {
                method: "task.list",
                params: { coordinatorSession: coordinator, workspace, activityOnly: true }
            },
            5000
        )
    );
    return classifyCoordinatorActivity(observed.success ? observed.data : null, settlement);
}

function classifyXacpxTasksSummary(
    tasks: readonly unknown[],
    workspace: string,
    goalId: string | undefined
):
    | { readonly kind: "invalid" }
    | {
          readonly kind: "ok";
          readonly busy?: WorkspaceScopeActivity;
          readonly settlement: { readonly lastSettlementAt: string; readonly lastSettlementSummary: string } | null;
      } {
    const statuses = tasks.map((entry) => xacpxTaskStatusSchema.safeParse(isRecord(entry) ? entry.status : undefined));
    if (statuses.some((status) => !status.success)) return { kind: "invalid" };
    const associatedTasks = goalId ? goalTasks(tasks, workspace, goalId) : [];
    const activeTaskIds = tasks
        .flatMap((entry, index) => {
            const status = statuses[index];
            if (!status?.success || TERMINAL_XACPX_TASK_STATES.has(status.data)) return [];
            return isRecord(entry) && typeof entry.taskId === "string" ? [entry.taskId] : [];
        })
        .slice(0, 16);
    const settlement = latestGoalTaskSettlement(associatedTasks);
    const active = statuses.filter((status) => status.success && !TERMINAL_XACPX_TASK_STATES.has(status.data));
    if (active.some((status) => status.success && (status.data === "needs_confirmation" || status.data === "waiting_for_human"))) {
        return {
            kind: "ok",
            settlement,
            busy: {
                busy: true,
                requiresHumanInput: true,
                summary: "Delegated XACPX work is waiting for human input or approval.",
                prerequisiteIds: activeTaskIds,
                ...settlement
            }
        };
    }
    if (active.length > 0) {
        return {
            kind: "ok",
            settlement,
            busy: {
                busy: true,
                summary: `${String(active.length)} delegated XACPX task(s) or approval(s) are still active.`,
                prerequisiteIds: activeTaskIds,
                ...settlement
            }
        };
    }
    return { kind: "ok", settlement };
}

/**
Build the {@link InspectWorkspaceScopeActivity} gate consulted before goal completion or continuation.
*/
export function createScopeActivityInspector(options: ScopeActivityInspectorOptions): InspectWorkspaceScopeActivity {
    type PendingWorkspaceCommand = ReturnType<WorkspaceControl["goals"]["pendingWorkspaceCommands"]>[number];
    async function reconcileGoalWorkspaceActivity(
        scope: ChatgptGoalScope,
        isReadOnly: boolean,
        goals: WorkspaceControl["goals"] | undefined,
        pendingCommands: readonly PendingWorkspaceCommand[]
    ): Promise<WorkspaceScopeActivity | null> {
        if (isReadOnly) {
            if (pendingCommands.length > 0) {
                return { busy: true, summary: "Commands recovery has not reconciled workspace execution." };
            }
            return null;
        }
        goals?.recoverWorkspaceCommands(pendingCommands);
        const goal = goals?.get(scope).goal;
        if (goal?.status === "open") {
            try {
                if (await options.reconcileHostedCommands(scope.role, scope, goal.id)) {
                    return { busy: true, summary: "A hosted Commands submission is awaiting verified native recovery." };
                }
            } catch {
                return { busy: true, summary: "Hosted Commands recovery evidence could not be verified." };
            }
        }
        return null;
    }

    async function inspectGoalWorkspaceActivity(scope: ChatgptGoalScope, isReadOnly: boolean): Promise<WorkspaceScopeActivity | null> {
        const { inspectCommandWorkspaceActivityAcrossRoots } = await import("./commands-main.ts");
        if (options.hasActiveFilesystemMutation(scope.workspace) || !options.isScopeIdle(scope.conversationKey, scope.session, true)) {
            return {
                busy: true,
                summary: "Active commands or MCP tool calls are still in progress for this workspace scope."
            };
        }
        const schedulerActivity = options.commandsScheduler?.workspaceActivity(scope.workspace);
        if (schedulerActivity?.busy) {
            return { busy: true, summary: "Commands is still running or queued for this workspace." };
        }
        const delegatedWorkspaces = options.delegatedCommandWorkspaces(scope);
        if (delegatedWorkspaces === null) {
            return { busy: true, summary: "The XACPX coordinator checkpoint could not be verified." };
        }
        const quarantined = new Set(schedulerActivity?.quarantinedWorkspaces);
        const goals = options.workspaceControl?.goals;
        const pendingCommands = goals?.pendingWorkspaceCommands(scope.workspace) ?? [];
        const workspaces = new Set([
            scope.workspace,
            ...(delegatedWorkspaces ?? []),
            ...pendingCommands.map((command) => command.workspace),
            ...quarantined
        ]);
        const activity = inspectCommandWorkspaceActivityAcrossRoots([...workspaces], {
            gatewayHome: autodevStateHome(options.gatewayEnv),
            home: options.gatewayEnv.HOME?.trim(),
            quarantined
        });
        if (activity === "idle") {
            return reconcileGoalWorkspaceActivity(scope, isReadOnly, goals, pendingCommands);
        }
        if (!isReadOnly) {
            try {
                const goal = goals?.get(scope).goal;
                if (goal) goals?.recordWorkspaceMutation(scope, { expectedGoalId: goal.id });
            } catch {
                // The recovery guard still blocks goals if the store is unavailable.
            }
        }
        return {
            busy: true,
            summary:
                activity === "busy"
                    ? "A Commands recovery lease still protects an active workspace execution."
                    : "Commands workspace cleanup could not be verified from its recovery lease."
        };
    }

    async function inspectProviderWait(
        scope: ChatgptGoalScope,
        goal: ChatgptGoal,
        revision: number,
        goals: WorkspaceControl["goals"],
        requestReadiness: () => Promise<unknown>
    ): Promise<WorkspaceScopeActivity | null> {
        const wait = goal.providerWait;
        if (!wait) return null;
        const now = Date.now();
        const waiting = (state: string): WorkspaceScopeActivity => ({
            busy: false,
            providerWaitRole: wait.role,
            summary: `Waiting for an eligible delegated provider for ${wait.role} (${state}); recheck ${wait.nextCheckAt ?? "on retry deadline"}.`
        });
        if (wait.nextCheckAt && Date.parse(wait.nextCheckAt) > now) return waiting(wait.state);
        let state: "waiting" | "available" | "unobservable" = "unobservable";
        try {
            const verdict = xacpxScopeProviderReadinessSchema.safeParse(await requestReadiness());
            if (verdict.success) {
                const active = classifyCoordinatorActivity(verdict.data.activity);
                if (active) return active;
                state = verdict.data.providerReady ? "available" : "waiting";
            }
        } catch {
            // The policy owner is unreachable; lack of evidence never releases the wait.
        }
        const recorded = goals.recordProviderWaitObservation(scope, {
            expectedGoalId: goal.id,
            expectedRevision: revision,
            role: wait.role,
            state,
            now
        });
        return recorded && state === "available" && Date.now() - now <= AUTOMATIC_READINESS_MAX_AGE_MS ? null : waiting(state);
    }

    async function reconcileGoalProviderWait(
        scope: ChatgptGoalScope,
        tasks: readonly unknown[],
        goals: WorkspaceControl["goals"],
        goal: ChatgptGoal,
        revision: number,
        environment: Record<string, string>,
        coordinator: string,
        settlement: { readonly lastSettlementAt: string; readonly lastSettlementSummary: string } | null
    ): Promise<WorkspaceScopeActivity | null> {
        didRecordGoalValidatorSettlements(goals, scope, goal.id, tasks);
        reconcileGoalMutationReceipts(goals, scope, goal.id, options.codexHome);
        const role = goal.providerWait?.role;
        if (!role) return null;
        const resource = await inspectProviderWait(scope, goal, revision, goals, () =>
            requestWorkspaceCoordinator(
                resolveXacpxOrchestrationSocketPath(undefined, environment),
                {
                    method: "task.list",
                    params: { coordinatorSession: coordinator, workspace: scope.workspace, activityOnly: true, providerWaitRole: role }
                },
                5000
            )
        );
        return resource ? { ...resource, ...settlement } : null;
    }

    async function inspectLiveXacpxScope(
        scope: ChatgptGoalScope,
        metadata: unknown,
        isReadOnly: boolean,
        xacpxSession: NonNullable<ReturnType<ScopeActivityInspectorOptions["createXacpxSession"]>>
    ): Promise<WorkspaceScopeActivity> {
        const unavailable: WorkspaceScopeActivity = {
            busy: true,
            summary: "The gateway could not verify the workspace's delegated work."
        };
        try {
            const goals = options.workspaceControl?.goals;
            const current = goals?.get(scope);
            const goal = current?.goal;
            const reply = await xacpxSession.handleTaskList(metadata);
            const result = isRecord(reply?.result) ? reply.result : null;
            const structured = isRecord(result?.structuredContent) ? result.structuredContent : null;
            if (!result || result.isError === true || !Array.isArray(structured?.tasks)) return unavailable;
            const summary = classifyXacpxTasksSummary(structured.tasks, scope.workspace, goal?.id);
            if (summary.kind === "invalid") return unavailable;
            if (summary.busy) return summary.busy;

            const provisionEnvironment = options.provisionXacpxEnv(scope.role, scope.workspace, scope.session);
            if (!provisionEnvironment) return unavailable;
            const environment = { ...options.gatewayEnv, ...provisionEnvironment };
            const coordinator = environment.AUTODEV_XACPX_COORDINATOR_SESSION;
            if (!coordinator) return unavailable;
            const coordinatorVerdict = await inspectCoordinatorActivity(environment, coordinator, scope.workspace, summary.settlement);
            if (coordinatorVerdict) return coordinatorVerdict;

            const commandsAfterDelegation = await inspectGoalWorkspaceActivity(scope, isReadOnly);
            if (commandsAfterDelegation) return commandsAfterDelegation;
            if (!isReadOnly && goals && goal && current) {
                const waitOutcome = await reconcileGoalProviderWait(
                    scope,
                    structured.tasks,
                    goals,
                    goal,
                    current.revision,
                    environment,
                    coordinator,
                    summary.settlement
                );
                if (waitOutcome) return waitOutcome;
            }
            const providerBlocker = goal ? latestTaskAllocationBlocker(structured.tasks, scope.workspace, goal.id) : null;
            return {
                busy: false,
                prerequisiteIds: [],
                ...summary.settlement,
                ...(providerBlocker && { providerBlocker })
            };
        } catch {
            return unavailable;
        } finally {
            xacpxSession.deleteSession();
        }
    }

    return async (scope, metadata, inspection) => {
        const isReadOnly = inspection?.readOnly === true;
        const commandsBeforeDelegation = await inspectGoalWorkspaceActivity(scope, isReadOnly);
        if (commandsBeforeDelegation) return commandsBeforeDelegation;
        const xacpxSession = options.createXacpxSession(scope.role);
        if (!xacpxSession) {
            const goals = options.workspaceControl?.goals;
            const current = goals?.get(scope);
            const goal = current?.goal;
            if (!isReadOnly && goals && goal && current) {
                reconcileGoalMutationReceipts(goals, scope, goal.id, options.codexHome);
                if (goal.providerWait) {
                    const resource = await inspectProviderWait(scope, goal, current.revision, goals, () => Promise.resolve(null));
                    if (resource) return resource;
                }
            }
            return { busy: false };
        }
        return inspectLiveXacpxScope(scope, metadata, isReadOnly, xacpxSession);
    };
}

export function createPoolBrowserContinuation(options: {
    readonly workspaceControl: WorkspaceControl | undefined;
    readonly driver: ChatgptBrowserTabDriver | undefined;
    readonly isSwitching: (conversationKey: string, role: string) => boolean;
    readonly inspectActivity: InspectWorkspaceScopeActivity;
    readonly conversationMetaKey: string;
}) {
    const workspaceControl = options.workspaceControl;
    const browserTabs = workspaceControl?.browserTabs;
    if (!browserTabs || !workspaceControl || !options.driver) return null;
    return createBrowserContinuationCoordinator({
        goals: workspaceControl.goals,
        enrollments: browserTabs,
        turnHistory: workspaceControl.turnHistory,
        driver: options.driver,
        resolveScope(conversationKey, role) {
            if (options.isSwitching(conversationKey, role)) return null;
            const binding = workspaceControl.get(conversationKey, role);
            return binding && { conversationKey, role, workspace: binding.workspace, session: binding.session };
        },
        inspectActivity: options.inspectActivity,
        activateGoal: (enrollment) => {
            settleEnrolledGoalRegistration(workspaceControl, enrollment, options.isSwitching);
        },
        conversationMetadata: (identity) => ({ [options.conversationMetaKey]: identity }),
        record: (event) => {
            void (async () => {
                try {
                    const telemetry = await loadSharedPoolTelemetry();
                    telemetry.recordGoalBrowserContinuation(event);
                } catch {
                    // Telemetry is best effort; the decision is already persisted.
                }
            })();
        }
    });
}
