/**
Goal-evidence recording, delegation provenance signing, and filesystem/git
change-attribution capture for the ChatGPT backend pool.
*/
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import { isTerminal } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import type { Task } from "@modelcontextprotocol/sdk/types.js";
import { isRecord } from "@simulatorlife/autodev-core";
import { arePathsOverlapping, isPathWithin } from "@simulatorlife/autodev-data/files";

import { EXECUTION_CONTEXT_META_KEY, type GoalIncarnation, issueDelegationContext, taskGoalAttribution } from "../shared/execution-context.ts";
import { nativeSessionIdentity } from "../shared/native-session-observation.ts";
import { compareStrings } from "../shared/sorting.ts";
import { GOAL_CONTINUE_TOOL, MCP_SERVER_COMMANDS, MCP_SERVER_FILESYSTEM, MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import {
    abortFilesystemMutationSnapshot,
    type AuthenticatedAttributionContext,
    confirmFilesystemMutation,
    confirmGitCommitCommand,
    FILESYSTEM_MUTATION_TOOLS,
    type FilesystemMutationSnapshot,
    GIT_COMMIT_COMMANDS,
    type GitCommitCommandSnapshot,
    snapshotFilesystemMutation,
    snapshotGitCommitCommand
} from "../telemetry/change-attribution-ledger.ts";
import { TERMINAL_XACPX_TASK_STATES, type XacpxTaskRecord, xacpxTaskRecordSchema } from "../xacpx/orchestration-contracts.ts";
import { observeGoalFilesystemPaths } from "./chatgpt-filesystem-sandbox.ts";
import { appendGoalMutationReceipt } from "./chatgpt-goal-progress.ts";
import { GOAL_CONTINUE_BRIDGE_TOOL } from "./chatgpt-goal-ui.ts";
import { type ChatgptGoalProviderBlocker, type ChatgptGoalScope, formatCheckScope, requestContinuationOutputSchema } from "./chatgpt-goals.ts";
import {
    type CommandInputCoverage,
    type CommandResult,
    commandResultSchema,
    isGoalEvidenceCommand,
    unchangedCommandInputProofKey
} from "./commands-catalogue.ts";
import type { McpToolCallCorrelation, ToolCallOutcome } from "./mcp-telemetry.ts";
import { continuationBridgeOutputSchema, type WorkspaceControl } from "./workspace-control.ts";

export { EXECUTION_CONTEXT_META_KEY } from "../shared/execution-context.ts";

type JsonRecord = Record<string, unknown>;

const GOAL_MUTATING_FILESYSTEM_TOOLS = new Set(["write_file", "edit_file", "append_file", "create_directory", "move_file", "copy_file"]);
/**
The tools whose effect is confined to the one file they name. Every other
mutating tool creates directories, moves a tree or writes elsewhere, so its
effect cannot be shown to be confined to a named path.
*/
const CONFINED_FILESYSTEM_MUTATIONS = new Set(["write_file", "edit_file", "append_file", "delete_file"]);

/**
The one absolute path a confined mutation is proven to have touched.

The named path must resolve inside the workspace, must not be a link, and
its parent must already exist: a tool that creates the parent would change
more than the named path. The caller supplies the tool's own claim about the
path; this resolves it physically and refuses anything it cannot prove.
*/
function confinedMutationTarget(workspace: string, tool: string, paths: readonly string[]): string | null {
    if (!CONFINED_FILESYSTEM_MUTATIONS.has(tool) || paths.length !== 1) return null;
    const physicalWorkspace = realpathSync(workspace);
    const target = path.resolve(physicalWorkspace, paths[0]!);
    const parent = path.dirname(target);
    const parentEntry = lstatSync(parent, { throwIfNoEntry: false });
    const resolvedParent = parentEntry?.isDirectory() ? realpathSync(parent) : null;
    const isLink = lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true;
    if (isLink || !resolvedParent || resolvedParent !== parent || !isPathWithin(physicalWorkspace, resolvedParent)) {
        return null;
    }
    return isPathWithin(physicalWorkspace, target) ? target : null;
}

/**
The workspace-relative path of an absolute target, or null when the target
is not inside this workspace.
*/
function workspaceRelativeMutationPath(workspace: string, target: string): string | null {
    const physicalWorkspace = realpathSync(workspace);
    if (!isPathWithin(physicalWorkspace, target)) return null;
    const relative = path.relative(physicalWorkspace, target);
    if (!relative || relative.startsWith("..")) return null;
    return relative.split(path.sep).join("/");
}
const HOSTED_COMMAND_META_KEY = "autodev/hosted-command";
const TOOL_CALL_METHOD = "tools/call";

export type GoalCommandEvidenceOutcome = "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";

export interface GoalToolAttempt {
    readonly expectedGoalId: string | null;
    readonly startedAt: string;
    /**
    The native Commands task whose run this call observes.
    */
    readonly executionId?: string;
    readonly mutation?: {
        readonly paths: readonly string[];
        readonly before: string | null;
        /**
    The absolute path this mutation is proven to have touched, or undefined
    when its effect could not be confined to one path.
    */
        readonly affectedTarget?: string;
    };
}

export interface GoalCommandObservation {
    readonly attempt: GoalToolAttempt & { readonly expectedGoalId: string };
    readonly scope: ChatgptGoalScope;
    readonly isGoalWorkspaceRoot: boolean;
}

export type PendingChangeAttribution = (
    | {
          readonly kind: "filesystem";
          readonly snapshot: FilesystemMutationSnapshot;
          readonly context: AuthenticatedAttributionContext;
      }
    | {
          readonly kind: "git_commit";
          readonly snapshot: GitCommitCommandSnapshot;
          readonly context: AuthenticatedAttributionContext;
      }
) & {
    // Immutable goal association established by the authenticated admission.
    readonly goal?: { readonly scope: ChatgptGoalScope; readonly goalId: string };
    handedOff?: boolean;
};

export interface AttributionScopeInput {
    readonly key: string;
    readonly goalScope?: ChatgptGoalScope | undefined;
    readonly delegatedGoalId?: string | undefined;
    readonly toolWorkspace?: string | undefined;
    readonly server?: string | undefined;
    readonly clientSurface?: "chatgpt" | "local" | undefined;
    readonly correlation?: McpToolCallCorrelation | undefined;
    readonly message: JsonRecord;
}

export interface AttributionTaskPin {
    status: Task["status"] | "terminal_unknown";
    readonly invocation: { readonly tool: string };
    goalCommand?: GoalCommandObservation;
    goalCommandOutcome?: GoalCommandEvidenceOutcome;
}

function hasHostedCommandStatus(result: unknown): boolean {
    const meta = isRecord(result) && isRecord(result._meta) ? result._meta[HOSTED_COMMAND_META_KEY] : null;
    return (
        isRecord(meta) &&
        (meta.status === "working" || meta.status === "settled") &&
        typeof meta.taskId === "string" &&
        typeof meta.createdAt === "number"
    );
}

/**
Classify goal continuation control RPC outcomes for pool telemetry.
*/
export function continuationInvocationOutcome(
    tool: string,
    arguments_: unknown,
    result: unknown,
    hasFailed: boolean
): ToolCallOutcome["goalContinuation"] | null {
    if (tool === GOAL_CONTINUE_TOOL) {
        const parsed = requestContinuationOutputSchema.safeParse(result);
        if (hasFailed || !parsed.success) return "request_error";
        const data = parsed.data;
        if (data.continuationReady) return "request_ready";
        if (data.requiresReconciliation) return "request_reconciliation";
        if (data.stopped) return "request_stopped";
        if (data.stopCode === "transport_unavailable" || data.continuationTransport === "unavailable" || data.continuationTransport === "unqualified")
            return "request_unavailable";
        return "request_waiting";
    }
    if (tool !== GOAL_CONTINUE_BRIDGE_TOOL || !isRecord(arguments_)) return null;
    const parsed = continuationBridgeOutputSchema.safeParse(result);
    if (arguments_.action === "claim") {
        return !hasFailed && parsed.success && parsed.data.continuationAuthorized === true ? "claim_authorized" : "claim_error";
    }
    if (arguments_.action !== "settle") return null;
    if (hasFailed || !parsed.success) return "settlement_error";
    if (!parsed.data.settled) return "settlement_unconfirmed";
    switch (parsed.data.outcome) {
        case "acknowledged": {
            return "settlement_bridge_acknowledged";
        }
        case "denied": {
            return "settlement_denied";
        }
        case "ambiguous": {
            return "settlement_ambiguous";
        }
        case "cancelled": {
            return "settlement_cancelled";
        }
        default: {
            return "settlement_unconfirmed";
        }
    }
}

export function isFilesystemMutationTool(server: string | undefined, tool: unknown): boolean {
    return server === MCP_SERVER_FILESYSTEM && typeof tool === "string" && FILESYSTEM_MUTATION_TOOLS.has(tool);
}

function isGoalWorkspaceMutation(server: string | undefined, tool: string): boolean {
    return server === MCP_SERVER_FILESYSTEM && GOAL_MUTATING_FILESYSTEM_TOOLS.has(tool);
}

interface GoalCommandCheckOptions {
    readonly observedAt?: string;
    readonly extra?: {
        readonly scope?: string;
        readonly stale?: boolean;
        readonly inputRevision?: string;
        readonly inputCoverage?: CommandInputCoverage;
    };
}

/**
Whether a JSON-RPC invalid-params response proves the tool call was refused before execution.
*/
export function isMcpInvalidParametersResponse(response: unknown): boolean {
    return isRecord(response) && isRecord(response.error) && response.error.code === -32_602;
}

/**
Record one goal command check observation when the tool targets the goal workspace root.
*/
export function didRecordGoalCommandCheck(
    goals: WorkspaceControl["goals"],
    tool: string,
    { scope, attempt, isGoalWorkspaceRoot }: GoalCommandObservation,
    outcome: GoalCommandEvidenceOutcome,
    detail: string,
    options: GoalCommandCheckOptions = {}
): boolean {
    if (!isGoalWorkspaceRoot || !isGoalEvidenceCommand(tool)) return false;
    const { observedAt = new Date().toISOString(), extra = {} } = options;
    return goals.recordObservedCheck(scope, {
        ...attempt,
        observedAt,
        source: "gateway_command",
        name: tool,
        outcome,
        ...extra,
        detail
    });
}

/**
Whether a retained task still stands for work a goal must wait on.
*/
export function isTaskPinActiveWork(pin: Pick<AttributionTaskPin, "status" | "goalCommand">): boolean {
    return pin.status === "terminal_unknown" ? pin.goalCommand !== undefined : !isTerminal(pin.status);
}

/**
Map a settled structured Commands result and MCP error state into goal evidence outcomes.
*/
export function classifyGoalCommandResult(tool: string, command: CommandResult | null, hasToolError: boolean): GoalCommandEvidenceOutcome {
    // Scoped Prettier returns status 2 when a selection cannot be checked; it did not find a formatting violation.
    if (tool === "format_check" && command?.status === "failed" && command.exitCode === 2) return "unavailable";
    if (!command || (hasToolError && command.status === "succeeded")) return "unknown";
    switch (command.status) {
        case "running": {
            return "pending";
        }
        case "settled": {
            return "unknown";
        }
        case "succeeded": {
            if (command.cleanupVerified !== true) return "blocked";
            return command.exitCode === 0 ? "passed" : "unknown";
        }
        case "failed": {
            if (command.exitCode === null || command.exitCode === 0) return "unknown";
            return command.cleanupVerified === true ? "failed" : "blocked";
        }
        case "cancelled": {
            return "interrupted";
        }
        case "startup_failure": {
            return "unavailable";
        }
        case "timed_out":
        case "output_limit":
        case "infrastructure_error": {
            return "blocked";
        }
        default: {
            return "unknown";
        }
    }
}

function goalCommandResultDetail(tool: string, command: CommandResult | null, outcome: GoalCommandEvidenceOutcome): string {
    if (!command) return `commands__${tool}: outcome=${outcome}; matching command result unavailable.`;
    const diagnostics =
        command.inputObservationDiagnostics
            ?.map(
                (entry) =>
                    `${entry.stage}/${entry.classification}:e${entry.entriesInspected}:b${entry.bytesProcessed}:h${entry.cacheHits}:m${entry.cacheMisses}`
            )
            .join(",") ?? "none";
    return `commands__${tool}: ${command.status}; outcome=${outcome}; exit=${String(command.exitCode)}; freshness=${command.inputFreshness ?? "unobserved"}; cleanup=${String(command.cleanupVerified === true)}; observation=${command.inputObservationFailure ?? "none"}; diagnostics=${diagnostics}`;
}

/**
Convert an MCP task status into the corresponding provisional goal command outcome.
*/
export function goalTaskOutcome(status: Task["status"]): GoalCommandEvidenceOutcome {
    switch (status) {
        case "working": {
            return "pending";
        }
        case "input_required":
        case "failed": {
            return "blocked";
        }
        case "cancelled": {
            return "interrupted";
        }
        default: {
            return "unknown";
        }
    }
}

/**
Persist one goal check update derived from task status transitions.
*/
export function recordGoalTaskOutcome(
    goals: WorkspaceControl["goals"],
    pin: AttributionTaskPin,
    outcome: GoalCommandEvidenceOutcome,
    detail: string
): void {
    const observation = pin.goalCommand;
    if (!observation || pin.goalCommandOutcome === outcome || !observation.isGoalWorkspaceRoot || !isGoalEvidenceCommand(pin.invocation.tool)) return;
    if (didRecordGoalCommandCheck(goals, pin.invocation.tool, observation, outcome, detail)) pin.goalCommandOutcome = outcome;
}

/**
Read the active non-terminal goal ID matching a scope and optional delegated goal constraint.
*/
export function activeToolGoalId(
    goals: WorkspaceControl["goals"],
    scope: ChatgptGoalScope | undefined,
    delegatedGoalId: string | undefined
): string | null {
    if (!scope) return null;
    try {
        const goal = goals.get(scope).goal;
        return goal && goal.status !== "completed" && goal.status !== "cancelled" && (!delegatedGoalId || delegatedGoalId === goal.id)
            ? goal.id
            : null;
    } catch {
        return null;
    }
}

/**
Capture pre-execution metadata (and filesystem snapshot baseline for mutations) for a goal-relevant call.
*/
export async function goalToolAttempt(
    workspaceControl: WorkspaceControl | undefined,
    { toolWorkspace, server, message }: Pick<AttributionScopeInput, "toolWorkspace" | "server" | "message">,
    expectedGoalId: string | null,
    signal?: AbortSignal
): Promise<GoalToolAttempt | null> {
    if (!workspaceControl || message.method !== TOOL_CALL_METHOD) return null;
    const parameters = isRecord(message.params) ? message.params : null;
    const tool = parameters?.name;
    const isCommand = server === MCP_SERVER_COMMANDS;
    const isValidatorPoll = server === MCP_SERVER_XACPX && (tool === "task_get" || tool === "task_watch");
    const isWorkspaceMutation = typeof tool === "string" && isGoalWorkspaceMutation(server, tool);
    if (!isCommand && !isValidatorPoll && !isWorkspaceMutation) return null;
    const attempt = { expectedGoalId, startedAt: new Date().toISOString() };
    if (!isWorkspaceMutation) return expectedGoalId ? attempt : null;
    if (!toolWorkspace) return null;

    const mutationArguments = isRecord(parameters?.arguments) ? parameters.arguments : {};
    if (tool === "edit_file" && mutationArguments.dryRun === true) return null;
    const suppliedPaths =
        tool === "move_file" || tool === "copy_file" ? [mutationArguments.source, mutationArguments.destination] : [mutationArguments.path];
    const paths = suppliedPaths.filter((target) => typeof target === "string");
    if (paths.length !== suppliedPaths.length || paths.includes("")) return null;

    const before = await observeGoalFilesystemPaths(toolWorkspace, paths, signal);
    const affectedTarget = confinedMutationTarget(toolWorkspace, tool, paths);
    return { ...attempt, mutation: { paths, before, ...(affectedTarget && { affectedTarget }) } };
}

/**
Record command completion evidence and mutation invalidation for one synchronous or native-task command call.
*/
export function recordGoalCommandResult(
    goals: WorkspaceControl["goals"],
    tool: string,
    observation: GoalCommandObservation,
    result: JsonRecord | null,
    hasToolError: boolean
): CommandResult | null {
    const parsed = commandResultSchema.safeParse(result);
    const command = parsed.success && parsed.data.commandId === tool ? parsed.data : null;
    if (command?.workspaceMayHaveChanged === true) {
        const proofKey = observation.isGoalWorkspaceRoot ? unchangedCommandInputProofKey(command, command.cleanupVerified === true) : undefined;
        goals.recordWorkspaceMutation(observation.scope, {
            ...(command.settledAt && { observedAt: command.settledAt }),
            expectedGoalId: observation.attempt.expectedGoalId,
            ...(proofKey && { unchangedInputProofKey: proofKey })
        });
    }
    if (!observation.isGoalWorkspaceRoot || !isGoalEvidenceCommand(tool)) return command;

    const outcome = classifyGoalCommandResult(tool, command, hasToolError);
    const detail = goalCommandResultDetail(tool, command, outcome);
    const scope = formatCheckScope(command?.selection);
    didRecordGoalCommandCheck(goals, tool, observation, outcome, detail, {
        observedAt: command?.settledAt ?? new Date().toISOString(),
        extra: {
            ...(scope !== undefined && { scope }),
            ...(outcome === "passed" &&
                command?.inputFreshness === "changed" && {
                    stale: true
                }),
            ...(outcome === "passed" &&
                command?.inputFreshness === "unchanged" &&
                command.inputRevision &&
                command.inputCoverage && {
                    inputRevision: command.inputRevision,
                    inputCoverage: command.inputCoverage
                })
        }
    });
    return command;
}

/**
The well-formed task records of one workspace admitted under one goal incarnation.
*/
export function goalTasks(entries: readonly unknown[], workspace: string, goalId: string): XacpxTaskRecord[] {
    return entries.flatMap((entry) => {
        const parsed = xacpxTaskRecordSchema.safeParse(entry);
        if (!parsed.success) return [];
        const task = parsed.data;
        return task.workspace === workspace &&
            taskGoalAttribution(task, goalId) === "associated" &&
            Number.isFinite(Date.parse(task.createdAt)) &&
            Number.isFinite(Date.parse(task.updatedAt))
            ? [task]
            : [];
    });
}

/**
Find the newest provider-allocation failure attributed to one workspace goal incarnation.
*/
export function latestTaskAllocationBlocker(tasks: readonly unknown[], workspace: string, goalId: string): ChatgptGoalProviderBlocker | null {
    const latestByRole = new Map<string, XacpxTaskRecord>();
    for (const task of goalTasks(tasks, workspace, goalId)) {
        const prior = latestByRole.get(task.role);
        if (!prior || Date.parse(task.updatedAt) > Date.parse(prior.updatedAt)) {
            latestByRole.set(task.role, task);
        }
    }
    let latestBlocker: XacpxTaskRecord | null = null;
    for (const task of latestByRole.values()) {
        if (task.status !== "failed" || !task.allocationUnavailable) continue;
        if (!latestBlocker || Date.parse(task.updatedAt) > Date.parse(latestBlocker.updatedAt)) {
            latestBlocker = task;
        }
    }
    return latestBlocker
        ? {
              goalId,
              startedAt: latestBlocker.createdAt,
              observedAt: latestBlocker.updatedAt,
              ...(latestBlocker.allocationLimited && { limitReached: true as const })
          }
        : null;
}

/**
How a validator task's settlement is recorded on the goal.

A validator reports its verdict separately from task execution status: a
completed validator task maps its structured verdict (`passed` / `failed` ->
that outcome; `inconclusive` or missing -> `unknown`). A delegation that never
started, was cancelled, or failed delivered no verdict at all and is recorded
only as its execution outcome (`unavailable`, `interrupted`, or `unknown`),
never as a failed validation.
*/
function validatorSettlementOutcome(task: XacpxTaskRecord): "passed" | "failed" | "interrupted" | "unavailable" | "unknown" | null {
    if (!TERMINAL_XACPX_TASK_STATES.has(task.status)) return null;
    if (task.status === "completed") {
        if (task.role !== "validator") return null;
        return task.verdict === "passed" || task.verdict === "failed" ? task.verdict : "unknown";
    }
    if (task.status === "cancelled" || task.failureKind === "cancelled" || task.cancelRequestedAt !== undefined) return "interrupted";
    // The executor refused the configuration or never started: the
    // validation could not be performed at all.
    if (task.failureKind === "startup") return "unavailable";
    // A cleanup, turn or lost-generation failure left the outcome
    // uncertain, and a record without a kind cannot say more than that.
    return "unknown";
}

function validatorSettlementDetail(task: XacpxTaskRecord, outcome: "passed" | "failed" | "interrupted" | "unavailable" | "unknown"): string {
    if (task.status === "completed") {
        if (task.verdict !== undefined) return `XACPX validator task ${task.taskId} reported ${task.verdict}.`;
        return `XACPX validator task ${task.taskId} completed without a structured verdict.`;
    }
    const reason = outcome === "interrupted" ? "was cancelled" : outcome === "unavailable" ? "never started" : "ended without a verdict";
    return `XACPX validator task ${task.taskId} ${reason}.`;
}

/**
Reconcile the terminal validator observations retained by the authenticated
coordinator. One goal-store transaction owns deduplication and retention.
*/
export function didRecordGoalValidatorSettlements(
    goals: WorkspaceControl["goals"],
    scope: ChatgptGoalScope,
    expectedGoalId: string,
    entries: readonly unknown[]
): boolean {
    const checks = goalTasks(entries, scope.workspace, expectedGoalId)
        .filter((task) => task.role === "validator" && !task.allocationUnavailable && Date.parse(task.updatedAt) >= Date.parse(task.createdAt))
        .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || compareStrings(a.taskId, b.taskId))
        .flatMap((task) => {
            const outcome = validatorSettlementOutcome(task);
            return outcome
                ? {
                      expectedGoalId,
                      startedAt: new Date(task.createdAt).toISOString(),
                      observedAt: new Date(task.updatedAt).toISOString(),
                      source: "gateway_xacpx_validator" as const,
                      name: `validator:${task.taskId}`,
                      outcome,
                      detail: validatorSettlementDetail(task, outcome)
                  }
                : [];
        });
    return goals.recordObservedChecks(scope, checks);
}

/**
Summarize the most recent terminal XACPX task settlement in a goal's task list.
*/
export function latestGoalTaskSettlement(
    tasks: readonly XacpxTaskRecord[]
): { readonly lastSettlementAt: string; readonly lastSettlementSummary: string } | null {
    let latest: XacpxTaskRecord | null = null;
    for (const task of tasks) {
        if (!TERMINAL_XACPX_TASK_STATES.has(task.status)) continue;
        if (!latest || Date.parse(task.updatedAt) > Date.parse(latest.updatedAt)) {
            latest = task;
        }
    }
    if (!latest) return null;
    return {
        lastSettlementAt: new Date(latest.updatedAt).toISOString(),
        lastSettlementSummary: `Delegated ${latest.role} task ${latest.taskId} ${latest.status}.`
    };
}

async function didObserveFilesystemChange(
    goals: WorkspaceControl["goals"],
    workspace: string,
    {
        goalScope,
        attempt,
        signal
    }: {
        goalScope: ChatgptGoalScope | undefined;
        attempt: GoalToolAttempt;
        signal: AbortSignal | undefined;
    }
): Promise<boolean> {
    const before = attempt.mutation?.before;
    const after = before && attempt.mutation ? await observeGoalFilesystemPaths(workspace, attempt.mutation.paths, signal) : null;
    if (after !== null && before === after) return false;
    // Only the identical workspace root can interpret these relative paths.
    // Overlapping parent/child bindings stay broad until their paths are translated.
    const affectedPath =
        before !== null && after !== null && attempt.mutation?.affectedTarget
            ? workspaceRelativeMutationPath(workspace, attempt.mutation.affectedTarget)
            : undefined;
    goals.recordSharedWorkspaceMutation(workspace, affectedPath ? [affectedPath] : undefined);
    if (goalScope && attempt.expectedGoalId) {
        goals.recordWorkspaceMutation(goalScope, {
            expectedGoalId: attempt.expectedGoalId,
            ...(affectedPath && { affectedPaths: [affectedPath] })
        });
    }
    return after !== null;
}

/**
Start capturing filesystem or git-commit attribution snapshots before dispatching a mutating tool call.
*/
export async function beginChangeAttributionCapture(
    resolution: AttributionScopeInput,
    toolName: string | null,
    rawArguments: unknown,
    goalId: string | null,
    requestId: string | number | null,
    transportSessionId: string | null | undefined
): Promise<PendingChangeAttribution | null> {
    if (!toolName || !resolution.toolWorkspace || !resolution.server) return null;
    const isFilesystem = isFilesystemMutationTool(resolution.server, toolName);
    const isGitCommit = resolution.server === MCP_SERVER_COMMANDS && GIT_COMMIT_COMMANDS.has(toolName);
    if (!isFilesystem && !isGitCommit) return null;

    const externalSessionId =
        resolution.clientSurface === "chatgpt" && resolution.goalScope?.conversationKey
            ? nativeSessionIdentity({ client: "chatgpt", sessionId: resolution.goalScope.conversationKey })
            : null;
    const requestIdText = requestId === null ? null : String(requestId);
    const operationId = requestIdText === null ? null : `${transportSessionId ?? resolution.key}:${requestIdText}`;
    const context: AuthenticatedAttributionContext = {
        workspaceKey: resolution.correlation?.workspace ?? path.basename(resolution.toolWorkspace) ?? null,
        sessionId: resolution.correlation?.sessionId ?? externalSessionId ?? null,
        goalId: goalId ?? resolution.delegatedGoalId ?? null,
        role: resolution.correlation?.role ?? null,
        provider: resolution.correlation?.provider ?? null,
        model: resolution.correlation?.model ?? null,
        requestId: requestIdText,
        operationId,
        clientSurface: resolution.clientSurface ?? null
    };

    try {
        if (isFilesystem) {
            const arguments_ = isRecord(rawArguments) ? rawArguments : {};
            const snapshot = await snapshotFilesystemMutation(resolution.toolWorkspace, toolName, arguments_);
            if (!snapshot) return null;
            return {
                kind: "filesystem",
                snapshot,
                context,
                ...(resolution.goalScope && goalId && { goal: { scope: resolution.goalScope, goalId } })
            };
        }
        const snapshot = await snapshotGitCommitCommand(resolution.toolWorkspace, toolName);
        return snapshot
            ? {
                  kind: "git_commit",
                  snapshot,
                  context,
                  ...(resolution.goalScope && goalId && { goal: { scope: resolution.goalScope, goalId } })
              }
            : null;
    } catch {
        return null;
    }
}

/**
Abort any pending filesystem mutation snapshot without recording a ledger entry.
*/
export function abortChangeAttributionCapture(pending: PendingChangeAttribution | null): void {
    if (pending?.kind === "filesystem") {
        abortFilesystemMutationSnapshot(pending.snapshot);
    }
}

function extractToolResultText(resultObject: JsonRecord | null): string | null {
    if (!resultObject || !Array.isArray(resultObject.content)) return null;
    const chunks: string[] = [];
    for (const item of resultObject.content) {
        if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
            chunks.push(item.text);
        }
    }
    return chunks.length > 0 ? chunks.join("\n") : null;
}

/**
Finalize a pending change-attribution capture from a tool or MCP task result.
*/
export async function finishChangeAttributionCapture(
    pending: PendingChangeAttribution | null,
    response: JsonRecord | null,
    {
        codexHome,
        goals,
        mcpTaskId,
        isGoalChangeObserved = false
    }: {
        codexHome?: string | undefined;
        goals?: WorkspaceControl["goals"] | undefined;
        mcpTaskId?: string;
        isGoalChangeObserved?: boolean;
    } = {}
): Promise<void> {
    if (!pending) return;
    const resultObject = isRecord(response?.result) ? response.result : null;
    const isFailed = !response || Boolean(response.error) || resultObject?.isError === true;
    const taskOperationId = mcpTaskId ? `mcp-task:${mcpTaskId}` : null;
    const baseContext: AuthenticatedAttributionContext = taskOperationId ? { ...pending.context, operationId: taskOperationId } : pending.context;
    try {
        if (pending.kind === "filesystem") {
            const resultText = extractToolResultText(resultObject);
            const records = confirmFilesystemMutation(pending.snapshot, baseContext, !isFailed, undefined, resultText ? { resultText } : undefined);
            const goal = isGoalChangeObserved ? pending.goal : undefined;
            for (const record of records) appendGoalMutationReceipt(record, goal, goals, codexHome);
            return;
        }
        const structured = isRecord(resultObject?.structuredContent) ? resultObject.structuredContent : null;
        const parsed = commandResultSchema.safeParse(structured);
        const isCommandSucceeded = !isFailed && parsed.success && parsed.data.status === "succeeded" && parsed.data.exitCode === 0;
        const commitContext: AuthenticatedAttributionContext =
            parsed.success && parsed.data.executionId ? { ...baseContext, operationId: parsed.data.executionId } : baseContext;
        const record = await confirmGitCommitCommand(
            pending.snapshot,
            commitContext,
            isCommandSucceeded,
            parsed.success ? { stdout: parsed.data.stdout, outputTruncated: parsed.data.outputTruncated } : undefined
        );
        if (record) appendGoalMutationReceipt(record, pending.goal, goals, codexHome);
    } catch {
        // Observational attribution capture must never disrupt the primary tool reply.
    }
}

/**
Record goal workspace change or validation evidence after a tool response finishes.
*/
export async function didObserveGoalToolChange(
    workspaceControl: WorkspaceControl | undefined,
    { goalScope, toolWorkspace, server, message }: AttributionScopeInput,
    response: JsonRecord | null,
    attempt: GoalToolAttempt | null,
    signal?: AbortSignal
): Promise<boolean> {
    if (!attempt || !workspaceControl || !server || message.method !== TOOL_CALL_METHOD) {
        return false;
    }
    const parameters = isRecord(message.params) ? message.params : null;
    const toolName = typeof parameters?.name === "string" ? parameters.name : null;
    if (!toolName) return false;
    const resultObject = isRecord(response?.result) ? response.result : null;
    const structured = isRecord(resultObject?.structuredContent) ? resultObject.structuredContent : null;
    const isFailed = !response || Boolean(response.error) || resultObject?.isError === true;
    try {
        if (toolWorkspace && isGoalWorkspaceMutation(server, toolName)) {
            return await didObserveFilesystemChange(workspaceControl.goals, toolWorkspace, {
                goalScope,
                attempt,
                signal
            });
        }
        if (!goalScope || !attempt.expectedGoalId) return false;
        if (server === MCP_SERVER_COMMANDS) {
            if (isMcpInvalidParametersResponse(response) || hasHostedCommandStatus(resultObject)) return false;
            const call: GoalCommandObservation = {
                scope: goalScope,
                attempt: { ...attempt, expectedGoalId: attempt.expectedGoalId },
                isGoalWorkspaceRoot: toolWorkspace === undefined || toolWorkspace === goalScope.workspace
            };
            recordGoalCommandResult(workspaceControl.goals, toolName, call, structured, isFailed);
            return false;
        }
        if (!isFailed && structured && server === MCP_SERVER_XACPX) {
            const task = xacpxTaskRecordSchema.safeParse(structured.task ?? structured);
            if (task.success) {
                didRecordGoalValidatorSettlements(workspaceControl.goals, goalScope, attempt.expectedGoalId, [task.data]);
            }
        }
    } catch {
        // Observational evidence updates must never disrupt the primary tool reply.
    }
    return false;
}

/**
Sign an admitted delegation's execution context and attach it as request `_meta`.
*/
export function attributeDelegation(
    secret: string | undefined,
    resolution: Pick<AttributionScopeInput, "goalScope" | "delegatedGoalId" | "message">,
    delegation: { readonly coordinatorSession: string; readonly workspace: string; readonly conversation: string | null },
    workspaceControl: WorkspaceControl | undefined
): JsonRecord | string {
    const unavailable = "Goal attribution for this delegation could not be established; retry.";
    if (!secret) return unavailable;
    let goal: GoalIncarnation | null = null;
    if (workspaceControl && resolution.goalScope) {
        try {
            const { goal: current, revision } = workspaceControl.goals.get(resolution.goalScope);
            const isActive = current && current.status !== "completed" && current.status !== "cancelled";
            if (isActive && (!resolution.delegatedGoalId || resolution.delegatedGoalId === current.id)) goal = { id: current.id, revision };
        } catch {
            return unavailable;
        }
    }
    const token = issueDelegationContext(secret, {
        operationId: randomUUID(),
        coordinatorSession: delegation.coordinatorSession,
        workspace: delegation.workspace,
        conversation: delegation.conversation,
        goal
    });
    const parameters = isRecord(resolution.message.params) ? resolution.message.params : {};
    const meta = isRecord(parameters._meta) ? parameters._meta : {};
    return { ...resolution.message, params: { ...parameters, _meta: { ...meta, [EXECUTION_CONTEXT_META_KEY]: token } } };
}

/**
Increment an active call count for an owner key and return its decrement release callback.
*/
export function trackActiveCall(calls: Map<string, number>, key: string | undefined): () => void {
    if (key === undefined) return () => {};
    calls.set(key, (calls.get(key) ?? 0) + 1);
    return () => {
        const remaining = (calls.get(key) ?? 1) - 1;
        if (remaining > 0) calls.set(key, remaining);
        else calls.delete(key);
    };
}

function canonicalJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalJsonValue);
    if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;
        return Object.fromEntries(
            Object.keys(record)
                .sort(compareStrings)
                .filter((key) => record[key] !== undefined)
                .map((key) => [key, canonicalJsonValue(record[key])])
        );
    }
    return value;
}

/**
Compute a canonical request digest independently of the caller's submission
key.
*/
export function hostedCommandRequestDigest(owner: string, toolName: string, arguments_: unknown): string {
    return createHash("sha256")
        .update(JSON.stringify([owner, toolName, canonicalJsonValue(arguments_ ?? {})]))
        .digest("hex");
}

/**
A submission key is scoped to its authorized caller, not its arguments:
reusing it for a different command or arguments must conflict, never launch.
*/
export function hostedCommandSubmissionIdentity(owner: string, submissionKey: string): string {
    return createHash("sha256")
        .update(JSON.stringify(["hosted-submission", owner, submissionKey]))
        .digest("hex");
}

/**
Check whether any active filesystem mutation key overlaps a target workspace.
*/
export function hasOverlappingFilesystemMutation(activeTargets: Iterable<string>, workspace: string): boolean {
    for (const target of activeTargets) {
        if (arePathsOverlapping(target, workspace)) return true;
    }
    return false;
}
