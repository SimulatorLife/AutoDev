/**
The local CLI and authenticated Control API use the same binding, coordinator
checkpoint and durable command recovery observation for a goal.
*/
import path from "node:path";

import {
    CHATGPT_GOALS_SCHEMA_ID,
    type ChatgptGoalOperatorView,
    type ChatgptGoalsStatus,
    chatgptGoalsStatusSchema
} from "@simulatorlife/autodev-core";
import { readInstalledMcpGatewayConfig, readMcpGatewayState } from "@simulatorlife/autodev-runtime/platform";

import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { taskGoalAttribution } from "../shared/execution-context.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";
import { type XacpxCoordinatorCheckpoint, xacpxCoordinatorJournalDirectory } from "../xacpx/coordinator-journal.ts";
import { TERMINAL_XACPX_PEER_STATES, TERMINAL_XACPX_TASK_STATES } from "../xacpx/orchestration-contracts.ts";
import { type BrowserTabEnrollmentView, createBrowserEnrollmentStore } from "./chatgpt-browser-enrollments.ts";
import { hasGoalContinuationWidget } from "./chatgpt-goal-ui.ts";
import {
    type ChatgptGoalOperatorAction,
    type ChatgptGoalOperatorRecord,
    type ChatgptGoalScope,
    type ChatgptGoalStore,
    createChatgptGoalStore,
    goalBindingDigests,
    summarizeGoalProgressEvidence
} from "./chatgpt-goals.ts";
import { inspectCommandWorkspaceActivity } from "./commands-main.ts";
import { readExternalWorkspaceState } from "./external-workspace-state.ts";
import { readGatewayGoalCoordinatorCheckpoint } from "./gateway-admission.ts";
import { WORKSPACE_CONTROL_SERVER } from "./workspace-control.ts";

export interface GatewayOperatorGoal extends ChatgptGoalOperatorRecord {
    readonly delegatedWork: ChatgptGoalOperatorView["delegatedWork"];
    readonly commandsRecovery: ChatgptGoalOperatorView["commandsRecovery"];
    readonly clearBlockedReason: string | null;
}

function goalDelegatedWork(
    entry: ChatgptGoalOperatorRecord,
    checkpoint: XacpxCoordinatorCheckpoint | null
): ChatgptGoalOperatorView["delegatedWork"] {
    if (!checkpoint) return null;
    // Only provenance persisted at admission attributes a task or a peer
    // request. Records without it (legacy or unattested) are counted, never
    // assigned by time.
    const tasks = checkpoint.tasks.filter(
        (task) => taskGoalAttribution(task, entry.goal.id) === "associated" && Number.isFinite(Date.parse(task.updatedAt))
    );
    const unobservedTasks = checkpoint.tasks.filter((task) => taskGoalAttribution(task, entry.goal.id) === "unattributed").length;
    tasks.sort(
        (a, b) =>
            Number(TERMINAL_XACPX_TASK_STATES.has(a.status)) - Number(TERMINAL_XACPX_TASK_STATES.has(b.status)) ||
            Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    );
    const peers = checkpoint.peers.filter(
        (peer) => taskGoalAttribution(peer, entry.goal.id) === "associated" && Number.isFinite(Date.parse(peer.updatedAt))
    );
    peers.sort(
        (a, b) =>
            Number(TERMINAL_XACPX_PEER_STATES.has(a.status)) - Number(TERMINAL_XACPX_PEER_STATES.has(b.status)) ||
            Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    );
    return {
        peers: {
            total: peers.length,
            unobserved: checkpoint.peers.filter((peer) => taskGoalAttribution(peer, entry.goal.id) === "unattributed").length,
            requests: peers.slice(0, 12).map((peer) => ({
                requestId: peer.requestId,
                target: peer.target.alias,
                status: peer.status,
                updatedAt: new Date(peer.updatedAt).toISOString()
            }))
        },
        totalTasks: tasks.length,
        unobservedTasks,
        tasks: tasks.slice(0, 12).map((task) => ({
            taskId: task.taskId,
            agent: task.targetAgent,
            role: task.role,
            status: task.status,
            updatedAt: new Date(task.updatedAt).toISOString()
        }))
    };
}

export class GoalWorkSettlementError extends Error {}

function observeGoalWork(codexHome: string, binding: ChatgptGoalScope, goals: ChatgptGoalStore) {
    const observedCheckpoint = readGatewayGoalCoordinatorCheckpoint(xacpxCoordinatorJournalDirectory(codexHome), binding);
    const checkpoint = observedCheckpoint === "unavailable" ? null : observedCheckpoint;
    let pendingCommands: ReturnType<ChatgptGoalStore["pendingWorkspaceCommands"]>;
    try {
        pendingCommands = goals.pendingWorkspaceCommands(binding.workspace);
    } catch {
        return {
            checkpoint,
            pendingCommands: [],
            commandsRecovery: "unavailable" as const,
            clearBlockedReason: "The pending Commands observations could not be verified."
        };
    }
    const workspaces = new Set([
        binding.workspace,
        ...(checkpoint?.tasks.map((task) => task.cwd) ?? []),
        ...pendingCommands.map((command) => command.workspace)
    ]);
    // The managed gateway gives its Commands backend this Codex home.
    const commandsRecovery = inspectCommandWorkspaceActivity(autodevRunDirectory({ CODEX_HOME: codexHome }), [...workspaces]);
    let clearBlockedReason: string | null = null;
    if (commandsRecovery === "busy") {
        clearBlockedReason = "A Commands recovery lease still protects active work.";
    } else if (commandsRecovery === "unavailable") {
        clearBlockedReason = "Commands workspace cleanup could not be verified.";
    } else if (observedCheckpoint === "unavailable") {
        return {
            checkpoint,
            pendingCommands,
            commandsRecovery: "unavailable" as const,
            clearBlockedReason: "The XACPX coordinator checkpoint could not be verified."
        };
    } else if (
        checkpoint?.tasks.some((task) => !TERMINAL_XACPX_TASK_STATES.has(task.status)) ||
        checkpoint?.peers.some((peer) => peer.status === "running" || peer.status === "needs_confirmation")
    ) {
        clearBlockedReason = "The coordinator has unresolved delegated work or approvals.";
    } else if (checkpoint?.mayHaveExecuted) {
        clearBlockedReason = "The coordinator has not recorded verified execution settlement.";
    }
    return { checkpoint, pendingCommands, commandsRecovery, clearBlockedReason };
}

function verifyGoalWorkSettlement(codexHome: string, scopeDigest: string | null, goals: ChatgptGoalStore, action: "clear" | "resume") {
    if (scopeDigest === null && action === "clear") return [];
    let bindings: ReturnType<typeof readExternalWorkspaceState>["bindings"];
    try {
        bindings = readExternalWorkspaceState(codexHome).bindings;
    } catch {
        throw new GoalWorkSettlementError("The current workspace binding could not be verified.");
    }
    const binding = bindings.find((candidate) => goalBindingDigests(candidate).scope === scopeDigest);
    if (!binding) {
        if (action === "clear") return [];
        throw new GoalWorkSettlementError("Resuming requires the goal's current workspace binding.");
    }
    const { clearBlockedReason, pendingCommands } = observeGoalWork(codexHome, binding, goals);
    if (clearBlockedReason) throw new GoalWorkSettlementError(clearBlockedReason);
    return pendingCommands;
}

export function applyGatewayOperatorGoalAction(codexHome: string, action: ChatgptGoalOperatorAction) {
    const store: ChatgptGoalStore = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"), {
        listBindings: () => readExternalWorkspaceState(codexHome).bindings,
        verifyOperatorWorkSettlement: (scopeDigest, operation) => verifyGoalWorkSettlement(codexHome, scopeDigest, store, operation)
    });
    return store.applyOperatorAction(action);
}

export function listGatewayBrowserTabs(codexHome: string): BrowserTabEnrollmentView[] {
    return [...createBrowserEnrollmentStore(path.join(mcpGatewayDirectory(codexHome), "goals")).listViews()];
}

export function listGatewayOperatorGoalProbes(codexHome: string) {
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
    return store.probeReceipts.listRecent();
}

function installedGoalWidgetRoles(codexHome: string): string[] | null {
    try {
        const state = readMcpGatewayState(codexHome);
        if (!state) return [];
        const config = readInstalledMcpGatewayConfig(codexHome, state);
        return state.roles.filter((role) => {
            const surface = config.mcpServers[role];
            const tools = surface && "mcpServers" in surface ? surface.mcpServers[WORKSPACE_CONTROL_SERVER]?.tools : undefined;
            return tools !== undefined && hasGoalContinuationWidget(new Set(tools));
        });
    } catch {
        return null;
    }
}

function observedDiagnosticProbes(codexHome: string): ChatgptGoalsStatus["diagnosticProbes"] {
    try {
        return listGatewayOperatorGoalProbes(codexHome);
    } catch {
        return null;
    }
}

function observedBrowserTabs(codexHome: string): ChatgptGoalsStatus["browserTabs"] {
    try {
        return listGatewayBrowserTabs(codexHome);
    } catch {
        return null;
    }
}

export function readGatewayOperatorGoalStatus(codexHome: string): ChatgptGoalsStatus {
    const records = listGatewayOperatorGoals(codexHome);
    const widgetRoles = installedGoalWidgetRoles(codexHome);
    const browserTabs = observedBrowserTabs(codexHome);
    return chatgptGoalsStatusSchema.parse({
        schema: CHATGPT_GOALS_SCHEMA_ID,
        observedAt: new Date().toISOString(),
        // Qualified only per verified enrolled tab; never a global capability.
        automaticContinuationTransport: browserTabs?.some((tab) => tab.status === "verified") ? "qualified" : "unqualified",
        browserTabs,
        userConfirmedContinuationTransport: widgetRoles === null ? "unknown" : widgetRoles.length > 0 ? "configured" : "unavailable",
        userConfirmedContinuationRoles: widgetRoles ?? [],
        diagnosticProbes: observedDiagnosticProbes(codexHome),
        goals: records.map((entry) => ({
            recordKey: entry.recordKey,
            recordVersion: entry.recordVersion,
            orphaned: entry.orphaned,
            conversationKey: entry.conversationKey,
            role: entry.role,
            workspace: entry.workspace,
            workspaceLabel: entry.workspaceLabel,
            revision: entry.revision,
            id: entry.goal.id,
            title: entry.goal.title,
            objective: entry.goal.objective ?? null,
            description: entry.goal.description,
            status: entry.goal.status,
            acceptanceCriteria: entry.goal.acceptanceCriteria,
            userRequirements: entry.goal.userRequirements,
            remainingWork: entry.goal.remainingWork,
            progressPercent: entry.goal.progressPercent,
            progressSummary: entry.goal.progressSummary,
            reportedEvidence: entry.goal.evidence,
            observedChecks: entry.goal.observedChecks,
            evidence: entry.evidence,
            completion: entry.goal.completion,
            checkpoints: entry.goal.checkpoints,
            delegatedWork: entry.delegatedWork,
            commandsRecovery: entry.commandsRecovery,
            clearBlockedReason: entry.clearBlockedReason,
            budget: entry.goal.budget,
            observedUsage: {
                continuationsDispatched: entry.goal.observedUsage.continuationsDispatched,
                consecutiveNoProgress: entry.goal.observedUsage.consecutiveNoProgress,
                activeElapsedMs: entry.goal.observedUsage.activeElapsedMs,
                lastResumedAt: entry.goal.observedUsage.lastResumedAt,
                lastDispatchAt: entry.goal.observedUsage.lastDispatchAt
            },
            remainingBudget: entry.remainingBudget,
            stopReason: entry.goal.stopReason,
            liveness: entry.goal.liveness ?? null,
            providerWait: entry.goal.providerWait ?? null,
            progressEvidence: summarizeGoalProgressEvidence(entry.goal),
            inFlightDispatch: entry.goal.inFlightDispatch,
            recentDispatches: entry.goal.recentDispatches,
            createdAt: entry.goal.createdAt,
            updatedAt: entry.goal.updatedAt
        }))
    });
}

export function getGatewayOperatorGoalLastClear(codexHome: string, recordKey: string) {
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
    return store.getLastOperatorClear(recordKey);
}

export function listGatewayOperatorGoals(codexHome: string): GatewayOperatorGoal[] {
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
    let bindings: ReturnType<typeof readExternalWorkspaceState>["bindings"];
    try {
        bindings = readExternalWorkspaceState(codexHome).bindings;
    } catch {
        bindings = [];
    }
    const byConversationAndRole = new Map(bindings.map((binding) => [`${binding.conversationKey}:${binding.role}`, binding]));
    return store.listOperatorGoals(bindings).map((entry) => {
        const binding = byConversationAndRole.get(`${entry.conversationKey}:${entry.role}`);
        if (!binding || entry.orphaned || binding.workspace !== entry.workspace) {
            return { ...entry, delegatedWork: null, commandsRecovery: null, clearBlockedReason: null };
        }
        const { checkpoint, commandsRecovery, clearBlockedReason } = observeGoalWork(codexHome, binding, store);
        return { ...entry, delegatedWork: goalDelegatedWork(entry, checkpoint), commandsRecovery, clearBlockedReason };
    });
}
