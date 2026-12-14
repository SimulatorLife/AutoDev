/**
Loopback pooled MCP backend host for Supergateway Streamable HTTP ingress.

External clients such as ChatGPT often open a fresh Streamable HTTP session
(`initialize` -> `notifications/initialized` -> single `tools/call`) for
every tool invocation without ever reusing `Mcp-Session-Id` or sending
`DELETE`. Letting Supergateway spawn a fresh stdio tree per session × per
backend multiplies Node/Python processes linearly with every tool call and
exhausts host memory.

This host sits strictly on loopback (`127.0.0.1:<ephemeral>`, per-generation
Bearer token) behind Supergateway's native `streamableHttp` combined
upstreams:
- Supergateway retains Streamable HTTP transport, `Mcp-Session-Id` isolation,
  external Bearer auth, `/readyz`, `toolPrefix` namespacing, combining, and
  session expiry.
- Each configured backend runs at most ONE confined local process (or one
  remote Streamable HTTP transport), started lazily on demand with
  single-flight coalescing, idle-reaped when unused, and cleaned up by full
  POSIX process group so wrapper launchers never orphan grandchildren.
- `initialize` and `tools/list` answers are cached per backend (invalidated
  on `notifications/tools/list_changed` or backend exit), so repeated
  one-shot sessions complete handshakes in milliseconds without waking idle
  backends.
- Role allowlists, capability filtering, truthful tool annotations,
  per-request deadlines, secret isolation, and lazy OpenTelemetry spans are
  enforced uniformly at this boundary.
*/

import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { createInterface, type Interface } from "node:readline";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isTerminal } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
    CallToolResultSchema,
    CancelledNotificationSchema,
    CreateTaskResultSchema,
    JSONRPCErrorResponseSchema,
    type JSONRPCMessage,
    LATEST_PROTOCOL_VERSION,
    ListResourcesResultSchema,
    ListTasksResultSchema,
    ProgressNotificationSchema,
    type ProgressToken,
    ProgressTokenSchema,
    ReadResourceResultSchema,
    RELATED_TASK_META_KEY,
    SUPPORTED_PROTOCOL_VERSIONS,
    type Task,
    TaskSchema,
    TaskStatusNotificationSchema
} from "@modelcontextprotocol/sdk/types.js";
import { isRecord, type NativeTaskCounts, safeAutoDevelopmentSessionId } from "@simulatorlife/autodev-core";
import { arePathsOverlapping } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import {
    createWorkspaceGoalOperations,
    settleEnrolledGoalRegistration,
    WORKSPACE_GOAL_SERVER,
    WORKSPACE_GOAL_TOOL_NAMES,
    type WorkspaceGoalOperationsContext
} from "../operations/workspace-goals.ts";
import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { didSettleWithin, didStopChild, signalChild } from "../shared/bounded-wait.ts";
import { didVerifyCodeGraphWorkspaceListing, scopedCodeGraphArguments, verifyCodeGraphWorkspaceStats } from "../shared/code-graph-workspace.ts";
import { errorMessage } from "../shared/error-message.ts";
import { EXECUTION_CONTEXT_META_KEY, type GoalIncarnation, issueDelegationContext, taskGoalAttribution } from "../shared/execution-context.ts";
import { chatgptConversationDigest, nativeSessionIdentity } from "../shared/native-session-observation.ts";
import { codexTurnSessionId } from "../shared/resolve-workspace.ts";
import { AUTODEV_DISABLE_KEYCHAIN_ENV, KEYCHAIN_SECRET_NAMES } from "../shared/runtime-secrets.ts";
import { createSerialQueue } from "../shared/serial-queue.ts";
import { reportGatewaySkillReads } from "../shared/skill-read-observation.ts";
import {
    MCP_SERVER_AUTODEV,
    MCP_SERVER_COCOINDEX,
    MCP_SERVER_CODEGRAPHCONTEXT,
    MCP_SERVER_COMMANDS,
    MCP_SERVER_FILESYSTEM,
    MCP_SERVER_PLAYWRIGHT,
    MCP_SERVER_XACPX
} from "../shared/tool-names.ts";
import { XACPX_WORKSPACE_RETIRE_METHOD } from "../shared/xacpx-coordinator-session.ts";
import { resolveXacpxOrchestrationSocketPath } from "../shared/xacpx-socket-path.ts";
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
import { readOtlpHeaders, readOtlpTraceEndpoint } from "../telemetry/otlp-config.ts";
import {
    readXacpxCoordinatorCheckpoint,
    XACPX_COORDINATOR_JOURNAL_ENV,
    type XacpxCoordinatorCheckpoint,
    xacpxCoordinatorJournalDirectory
} from "../xacpx/coordinator-journal.ts";
import { requestXacpxOrchestration } from "../xacpx/orchestration-client.ts";
import {
    TERMINAL_XACPX_PEER_STATES,
    TERMINAL_XACPX_TASK_STATES,
    type XacpxPeerRequestRecord,
    xacpxScopeActivitySchema,
    xacpxScopeProviderReadinessSchema,
    type XacpxTaskRecord,
    xacpxTaskRecordSchema,
    xacpxTaskStatusSchema
} from "../xacpx/orchestration-contracts.ts";
import { describeMcpBackendStartupFailure, MCP_STARTUP_STDERR_LIMIT } from "./backend-startup-diagnostics.ts";
import { createBrowserContinuationCoordinator, requestGoalTabEnrollment } from "./chatgpt-browser-continuation.ts";
import type { ChatgptBrowserTabDriver } from "./chatgpt-browser-turns.ts";
import { observeGoalFilesystemPaths } from "./chatgpt-filesystem-sandbox.ts";
import { appendGoalMutationReceipt, reconcileGoalMutationReceipts } from "./chatgpt-goal-progress.ts";
import { GOAL_CONTINUE_BRIDGE_TOOL, GOAL_UI_HTML, GOAL_UI_MIME, GOAL_UI_URI, hasGoalUiResource } from "./chatgpt-goal-ui.ts";
import {
    AUTOMATIC_READINESS_MAX_AGE_MS,
    type ChatgptGoal,
    chatgptGoalMutationOutputSchema,
    type ChatgptGoalProviderBlocker,
    type ChatgptGoalScope,
    formatCheckScope,
    GOAL_CONTINUE_TOOL,
    goalBindingDigests,
    requestContinuationOutputSchema
} from "./chatgpt-goals.ts";
import type { ChatgptSessionObserver } from "./chatgpt-session-observation.ts";
import { createCocoIndexDaemonSupervisor } from "./cocoindex-daemon.ts";
import { observeCommandWorkspaceRevision } from "./command-input-revision.ts";
import type { CommandScheduler } from "./command-scheduler.ts";
import { observeCurrentOwnerStart } from "./command-task-store.ts";
import { type CommandResult, commandResultSchema, type ExcludedInput, isGoalEvidenceCommand } from "./commands-catalogue.ts";
import type { CommandsServer } from "./commands-server.ts";
import {
    collectNativeTaskEvidence,
    type GatewayCallObservations,
    type GatewayInvocation,
    gatewayInvocation,
    mergeNativeTaskCounts,
    nativeTaskCounts,
    type NativeTaskEvidence,
    type NativeTaskObservation
} from "./gateway-observations.ts";
import {
    type DurableHostedCommandEntry,
    HOSTED_TERMINAL_RETENTION_MS,
    HostedCommandIndex,
    type NativeHostedRecovery
} from "./hosted-command-index.ts";
import type * as McpTelemetry from "./mcp-telemetry.ts";
import type { McpToolCallCorrelation, ToolCallOutcome } from "./mcp-telemetry.ts";
import { createRemoteMcpTransport, publicRemoteMcpMessage, remoteTransportErrorMessage } from "./remote-transport.ts";
import {
    MCP_ATTRIBUTION_CONTEXT_META_KEY,
    SESSION_GRANT_META_KEY,
    type SessionGrantClaims,
    verifySessionAttributionContext,
    verifySessionGrant
} from "./session-grant.ts";
import {
    continuationBridgeOutputSchema,
    createWorkspaceControlOperations,
    goalControlCallKind,
    goalControlCorrelationId,
    type InspectWorkspaceScopeActivity,
    nominatedWorkspacePaths,
    WORKSPACE_CONTROL_SERVER,
    WORKSPACE_CONTROL_TOOLS,
    type WorkspaceControl,
    type WorkspaceScopeActivity
} from "./workspace-control.ts";

type JsonRecord = Record<string, unknown>;
type JsonRpcId = string | number;

/**
One collator for every string comparison in this module, so ordering never
depends on the runtime locale the comparison happens to run under.
*/
const STRING_COLLATOR = new Intl.Collator();

function compareStrings(left: string, right: string): number {
    return STRING_COLLATOR.compare(left, right);
}

/**
The MCP SDK transports report through the `Transport` contract's callback
properties: they are not `EventTarget`s and expose no `addEventListener`.
Installing the callbacks through one seam keeps that contract explicit.
*/
function assignTransportCallbacks(transport: Transport, callbacks: Partial<Transport>): void {
    Object.assign(transport, callbacks);
}

function errorResponse(id: JsonRpcId, message: string, code = -32_601): JsonRecord {
    return { jsonrpc: "2.0", id, error: { code, message } };
}

const identifier = z.string().regex(/^[a-zA-Z0-9_.-]+$/u);
const toolIdentifier = z.string().regex(/^[a-zA-Z0-9_.-]+$/u);

export const CHATGPT_MCP_POOL_PORT_ENV = "AUTODEV_MCP_POOL_PORT";
export const CHATGPT_MCP_POOL_TOKEN_ENV = "AUTODEV_MCP_POOL_TOKEN";
const DEFAULT_BACKEND_IDLE_TIMEOUT_MS = 180_000;
const REQUEST_TIMEOUT_MS = 15_000;
const TOOL_CALL_TIMEOUT_MS = 60_000;
// The scheduler bounds queueing plus execution by the approved definition.
// Allow the executor's bounded process-tree/output settlement to finish.
const COMMAND_SETTLEMENT_ALLOWANCE_MS = 30_000;

/**
OpenAI's Secure MCP Tunnel ends every hosted request after 120 seconds, and
ordinary ChatGPT does not request native MCP task execution. A ChatGPT call
to an approved command that may outlast that deadline therefore runs as a
native Commands task the pool owns for the conversation: the call answers
with the result when it settles within this budget, and otherwise with a
typed receipt before the tunnel would cut it off. The task keeps running; the
same call from the same conversation waits on that same task again, so a
retry never starts a second run and a dropped connection loses nothing.
*/
const HOSTED_RESPONSE_BUDGET_MS = 100_000;
/**
The `_meta` key of a hosted receipt for a command still running.
*/
const HOSTED_COMMAND_META_KEY = "autodev/hosted-command";
const MAX_TASK_STATUS_MESSAGE = 1200;
const HOSTED_CANCEL_TIMEOUT_MS = 35_000;

function canonicalJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalJsonValue);
    if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort(compareStrings)) {
            const entry = record[key];
            if (entry !== undefined) sorted[key] = canonicalJsonValue(entry);
        }
        return sorted;
    }
    return value;
}

function hostedCommandRejoinKey(owner: string, toolName: string, arguments_: unknown): string {
    return createHash("sha256")
        .update(JSON.stringify([owner, toolName, canonicalJsonValue(arguments_ ?? {})]))
        .digest("hex");
}

interface HostedCommandRun {
    readonly status: "working" | "settled";
    readonly taskId: string;
    /**
  When the backend created the run's task, as epoch milliseconds.
  */
    readonly createdAt: number;
}

/**
What a hosted caller can know about a run: how long it has run and, while it
is still in progress, its scheduling phase as the backend last reported it
and the approved deadline that bounds how long it may legitimately run.
*/
interface HostedCommandProgress {
    readonly elapsedMs: number;
    readonly phase?: string;
    readonly deadlineMs?: number;
}

/**
The metadata the pool attaches to every hosted reply it serves through a
native task, naming the one run the reply belongs to.
*/
function hostedCommandMeta({ status, taskId, createdAt }: HostedCommandRun, { elapsedMs, phase, deadlineMs }: HostedCommandProgress): JsonRecord {
    return {
        [HOSTED_COMMAND_META_KEY]: {
            status,
            taskId,
            createdAt,
            elapsedMs: Math.round(elapsedMs),
            ...(phase !== undefined && { phase }),
            ...(deadlineMs !== undefined && { deadlineMs })
        }
    };
}

/**
The run a hosted Commands reply belongs to, read back from its metadata.
*/
function hostedCommandRun(result: unknown): HostedCommandRun | null {
    const meta = isRecord(result) && isRecord(result._meta) ? result._meta[HOSTED_COMMAND_META_KEY] : null;
    if (!isRecord(meta) || (meta.status !== "working" && meta.status !== "settled")) return null;
    if (typeof meta.taskId !== "string" || typeof meta.createdAt !== "number" || !Number.isFinite(meta.createdAt)) return null;
    return { status: meta.status, taskId: meta.taskId, createdAt: meta.createdAt };
}

/**
Bind a goal command observation to the one run it observes: the native task
and the time the backend started it, which every later observation shares.
*/
function observeRun(observation: GoalCommandObservation, taskId: string, createdAt: number): GoalCommandObservation {
    return { ...observation, attempt: { ...observation.attempt, executionId: taskId, startedAt: new Date(createdAt).toISOString() } };
}

/**
The answer to a hosted call whose command is still running: a `running`
command result, not an error, because ChatGPT raises every `isError` result
as an `INVALID_ARGUMENT` runtime exception.
*/
function hostedCommandRunningResult(tool: string, run: HostedCommandRun, progress: HostedCommandProgress): JsonRecord {
    const durationMs = Math.round(progress.elapsedMs);
    const snapshot: CommandResult = {
        commandId: tool,
        status: "running",
        exitCode: null,
        durationMs,
        stdout: "",
        stderr: "",
        outputTruncated: false,
        executionId: run.taskId,
        ...(progress.phase !== undefined && { progress: progress.phase }),
        ...(progress.deadlineMs !== undefined && { deadlineMs: progress.deadlineMs })
    };
    const deadline = progress.deadlineMs === undefined ? undefined : `stops at its approved ${Math.round(progress.deadlineMs / 1000)}s deadline`;
    const state = [`${Math.round(durationMs / 1000)}s`, `task ${run.taskId}`, progress.phase, deadline].filter(Boolean).join("; ");
    return {
        content: [
            {
                type: "text",
                text:
                    `commands__${tool} is still running (${state}). It continues without this request. ` +
                    `Call commands__${tool} again with the same arguments to keep waiting for this same run and receive its result; ` +
                    "no second run is started. Do not report a result until one is returned."
            }
        ],
        structuredContent: snapshot,
        _meta: hostedCommandMeta(run, progress)
    };
}

/**
Deliver a Commands outcome to a hosted ChatGPT call as an ordinary result.
A command that ran and did not succeed is still a delivered, structured
outcome (`status`, exit code, bounded output), but ChatGPT raises every
`isError` result as an `INVALID_ARGUMENT` runtime exception, which hides it
and makes it indistinguishable from a transport or delivery failure. Only a
result that carries a valid command outcome is delivered this way; protocol
errors and anything else stay errors. Goal evidence and telemetry are
recorded from the backend's own result before this.
*/
export function hostedCommandOutcome(response: JsonRecord): JsonRecord {
    const result = isRecord(response.result) ? response.result : null;
    if (result?.isError !== true || !commandResultSchema.safeParse(result.structuredContent).success) return response;
    return { ...response, result: { ...result, isError: false } };
}

export function commandRequestTimeout(ordinaryTimeoutMs: number, approvedTimeoutMs: number | undefined): number {
    return approvedTimeoutMs === undefined ? ordinaryTimeoutMs : Math.max(ordinaryTimeoutMs, approvedTimeoutMs + COMMAND_SETTLEMENT_ALLOWANCE_MS);
}
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_SESSIONS_PER_SERVER = 256;
// Limit gateway lifetime bookkeeping, not the backend's own task store.
const MAX_PINNED_TASKS = 256;
const MAX_TIMER_MS = 2_147_483_647;
const MCP_BACKEND_PATH_PATTERN = /^\/mcp\/([a-zA-Z0-9_.-]+)$/u;

function externalSwitchKey(key: string, role: string): string {
    return JSON.stringify([key, role]);
}

function boundedTimerDelayUntil(deadlines: readonly number[]): number {
    const earliestDeadline = Math.min(...deadlines);
    const remainingMs = Math.ceil(earliestDeadline - performance.now());
    return Math.min(MAX_TIMER_MS, Math.max(1, remainingMs));
}
const PROCESS_KILL_GRACE_MS = 5000;

const NO_LIVE_ROUTER_GENERATION_PATTERN = /No live router worker generation is available for XACPX orchestration\./u;
const XACPX_ORCHESTRATION_IPC_UNAVAILABLE_PATTERN = /xacpx daemon orchestration IPC is unavailable|connect (?:ENOENT|ECONNREFUSED|ECONNRESET)\b/u;
const XACPX_IPC_PERMISSION_DENIED_PATTERN = /connect (?:EACCES|EPERM)\b/u;
const XACPX_WORKSPACE_UNCONFIGURED_PATTERN = /workspace "[^"\r\n]*" is not configured/u;
const XACPX_SESSION_CONFLICT_PATTERN = /conflicts with an existing logical session|already bound to workspace/u;
const XACPX_REQUEST_OUTCOME_UNKNOWN_PATTERN = /ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN/u;
const XACPX_SESSION_AFFINITY_UNAVAILABLE_PATTERN =
    /ORCHESTRATION_SESSION_AFFINITY_UNAVAILABLE|The Router could not record the coordinator's session ownership\./u;
const XACPX_SESSION_GENERATION_LOST_PATTERN = /ORCHESTRATION_SESSION_GENERATION_LOST|The Router worker that owned this XACPX coordinator is gone\./u;
const XACPX_ORCHESTRATION_UNAVAILABLE_PATTERN = /ORCHESTRATION_UNAVAILABLE/u;
const XACPX_PROCESS_PERMISSION_DENIED_PATTERN = /\b(?:EACCES|EPERM|Operation not permitted|Permission denied)\b/u;

/**
Map only recognized XACPX startup failures to fixed public diagnostics.
Never return arbitrary upstream stderr, which can include private paths,
coordinator identifiers or credential material.
*/
export function classifyXacpxStartupFailure(stderr: string): string {
    if (NO_LIVE_ROUTER_GENERATION_PATTERN.test(stderr)) return "Router has no live XACPX worker generation";
    if (XACPX_ORCHESTRATION_IPC_UNAVAILABLE_PATTERN.test(stderr)) return "Router XACPX orchestration IPC is unavailable";
    if (XACPX_IPC_PERMISSION_DENIED_PATTERN.test(stderr)) return "Router XACPX IPC connection was denied";
    if (XACPX_WORKSPACE_UNCONFIGURED_PATTERN.test(stderr)) return "XACPX coordinator workspace configuration was rejected";
    if (XACPX_SESSION_CONFLICT_PATTERN.test(stderr)) return "XACPX coordinator identity conflicts with its registered workspace";
    if (XACPX_REQUEST_OUTCOME_UNKNOWN_PATTERN.test(stderr)) return "The XACPX worker did not confirm the coordinator request";
    if (XACPX_SESSION_AFFINITY_UNAVAILABLE_PATTERN.test(stderr)) return "The Router could not record XACPX coordinator ownership";
    if (XACPX_SESSION_GENERATION_LOST_PATTERN.test(stderr)) return "The Router worker that owned this XACPX coordinator is gone";
    if (XACPX_ORCHESTRATION_UNAVAILABLE_PATTERN.test(stderr)) return "Router XACPX orchestration is unavailable";
    if (XACPX_PROCESS_PERMISSION_DENIED_PATTERN.test(stderr)) return "XACPX startup encountered a filesystem or process permission denial";
    return "XACPX startup failed before MCP initialization; inspect Router and launcher diagnostics";
}

const XACPX_GENERATION_LOST_PATTERN = /ORCHESTRATION_SESSION_GENERATION_LOST|The Router worker that owned this XACPX coordinator is gone\./u;
const XACPX_UNAVAILABLE_PATTERN =
    /Router has no live XACPX worker generation|Router XACPX orchestration(?: IPC)? is unavailable|No live router worker generation is available for XACPX orchestration\.|ORCHESTRATION_UNAVAILABLE/u;
const XACPX_WATCH_TOOLS = new Set(["task_watch", "peer_watch"]);
const XACPX_WATCH_POOL_TIMEOUT_MS = 75_000;
const XACPX_OFFLINE_READ_ONLY_TOOLS = new Set(["task_list", "task_get", "peer_list", "peer_get"]);

function isXacpxUnavailableText(text: string): boolean {
    return XACPX_UNAVAILABLE_PATTERN.test(text);
}

function isXacpxUnavailableResponse(response: JsonRecord): boolean {
    if (isRecord(response.error) && typeof response.error.message === "string" && isXacpxUnavailableText(response.error.message)) {
        return true;
    }
    const result = isRecord(response.result) ? response.result : null;
    if (!result || result.isError !== true || !Array.isArray(result.content)) {
        return false;
    }
    return result.content.some((entry) => isRecord(entry) && typeof entry.text === "string" && isXacpxUnavailableText(entry.text));
}

function xacpxJournalRootForEnvironment(environment: Readonly<Record<string, string>> | undefined): string {
    const explicit = environment?.[XACPX_COORDINATOR_JOURNAL_ENV]?.trim() || process.env[XACPX_COORDINATOR_JOURNAL_ENV]?.trim();
    if (explicit) return explicit;
    const codexHome = environment?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim();
    if (codexHome) return xacpxCoordinatorJournalDirectory(codexHome);
    return path.join(autodevRunDirectory(environment ?? process.env), "xacpx-coordinators");
}

type OfflineXacpxPayload = Record<string, unknown>;

/**
A retained task or peer whose status is not terminal is unverified: the live
worker that would confirm it is gone.
*/
function annotateOfflineXacpxTask(task: XacpxTaskRecord): XacpxTaskRecord & { readonly liveStatusUnverified?: boolean } {
    return {
        ...task,
        ...(!TERMINAL_XACPX_TASK_STATES.has(task.status) && { liveStatusUnverified: true })
    };
}

function annotateOfflineXacpxPeer(peer: XacpxPeerRequestRecord): XacpxPeerRequestRecord & { readonly liveStatusUnverified?: boolean } {
    return {
        ...peer,
        ...(!TERMINAL_XACPX_PEER_STATES.has(peer.status) && { liveStatusUnverified: true })
    };
}

function offlineXacpxPayloadBase(unavailableReason: string): OfflineXacpxPayload {
    return {
        source: "retained_coordinator_journal",
        liveWorkerUnavailable: true,
        reason: unavailableReason
    };
}

function offlineXacpxStatusFilter(parameters: JsonRecord): string | null {
    return typeof parameters.status === "string" && parameters.status.trim().length > 0 ? parameters.status.trim() : null;
}

function offlineXacpxCallerAlias(parameters: JsonRecord): string | null {
    return typeof parameters.callerAlias === "string" && parameters.callerAlias.trim().length > 0 ? parameters.callerAlias.trim() : null;
}

function offlineXacpxTaskListPayload(parameters: JsonRecord, checkpoint: XacpxCoordinatorCheckpoint, unavailableReason: string): OfflineXacpxPayload {
    const statusFilter = offlineXacpxStatusFilter(parameters);
    const sort = parameters.sort === "createdAt" ? "createdAt" : "updatedAt";
    const order = parameters.order === "asc" ? 1 : -1;
    const tasks = checkpoint.tasks
        .filter((task) => !statusFilter || task.status === statusFilter)
        .sort((a, b) => compareStrings(a[sort], b[sort]) * order)
        .map(annotateOfflineXacpxTask);
    return {
        ...offlineXacpxPayloadBase(unavailableReason),
        mayHaveExecuted: checkpoint.mayHaveExecuted,
        tasks
    };
}

function offlineXacpxTaskGetPayload(parameters: JsonRecord, checkpoint: XacpxCoordinatorCheckpoint, unavailableReason: string): OfflineXacpxPayload {
    const taskId = typeof parameters.taskId === "string" ? parameters.taskId.trim() : "";
    const task = taskId ? (checkpoint.tasks.find((entry) => entry.taskId === taskId) ?? null) : null;
    return {
        ...offlineXacpxPayloadBase(unavailableReason),
        task: task ? annotateOfflineXacpxTask(task) : null
    };
}

function offlineXacpxPeerListPayload(parameters: JsonRecord, checkpoint: XacpxCoordinatorCheckpoint, unavailableReason: string): OfflineXacpxPayload {
    const statusFilter = offlineXacpxStatusFilter(parameters);
    const callerAlias = offlineXacpxCallerAlias(parameters);
    const peers = checkpoint.peers
        .filter((peer) => {
            if (statusFilter && peer.status !== statusFilter) return false;
            if (callerAlias && peer.originator.alias !== callerAlias && peer.target.alias !== callerAlias) return false;
            return true;
        })
        .map(annotateOfflineXacpxPeer);
    return {
        ...offlineXacpxPayloadBase(unavailableReason),
        peers
    };
}

function offlineXacpxPeerGetPayload(parameters: JsonRecord, checkpoint: XacpxCoordinatorCheckpoint, unavailableReason: string): OfflineXacpxPayload {
    const requestId = typeof parameters.requestId === "string" ? parameters.requestId.trim() : "";
    const callerAlias = offlineXacpxCallerAlias(parameters);
    const peer = requestId
        ? (checkpoint.peers.find(
              (entry) =>
                  entry.requestId === requestId && (!callerAlias || entry.originator.alias === callerAlias || entry.target.alias === callerAlias)
          ) ?? null)
        : null;
    return {
        ...offlineXacpxPayloadBase(unavailableReason),
        peer: peer ? annotateOfflineXacpxPeer(peer) : null
    };
}

function offlineXacpxPayload(
    toolName: string,
    parameters: JsonRecord,
    checkpoint: XacpxCoordinatorCheckpoint,
    unavailableReason: string
): OfflineXacpxPayload {
    if (toolName === "task_list") return offlineXacpxTaskListPayload(parameters, checkpoint, unavailableReason);
    if (toolName === "task_get") return offlineXacpxTaskGetPayload(parameters, checkpoint, unavailableReason);
    if (toolName === "peer_list") return offlineXacpxPeerListPayload(parameters, checkpoint, unavailableReason);
    return offlineXacpxPeerGetPayload(parameters, checkpoint, unavailableReason);
}

function buildOfflineXacpxReadOnlyResponse(
    id: unknown,
    toolName: string,
    arguments_: unknown,
    environment: Readonly<Record<string, string>> | undefined,
    unavailableReason: string
): JsonRecord | null {
    if (!XACPX_OFFLINE_READ_ONLY_TOOLS.has(toolName)) return null;
    const parameters = isRecord(arguments_) ? arguments_ : {};
    // activityOnly is an internal settlement gate for workspace switching/goals;
    // it must fail closed when no live owner exists.
    if (toolName === "task_list" && parameters.activityOnly === true) return null;
    const coordinatorSession = environment?.AUTODEV_XACPX_COORDINATOR_SESSION?.trim();
    const workspace = (environment?.AUTODEV_XACPX_WORKSPACE ?? environment?.AUTODEV_MCP_WORKSPACE)?.trim();
    if (!coordinatorSession || !workspace) return null;
    const journalRoot = xacpxJournalRootForEnvironment(environment);
    const checkpoint = readXacpxCoordinatorCheckpoint(journalRoot, coordinatorSession, workspace);
    if (!checkpoint || checkpoint === "unavailable") return null;
    const notice = `Live XACPX worker execution is currently unavailable (${unavailableReason}). Showing authoritative retained coordinator journal evidence; non-terminal statuses are unverified until a live worker resumes.`;
    const payload = offlineXacpxPayload(toolName, parameters, checkpoint, unavailableReason);
    return {
        jsonrpc: "2.0",
        id,
        result: {
            content: [{ type: "text", text: `${notice}\n${JSON.stringify(payload, null, 2)}` }],
            structuredContent: payload
        }
    };
}

function isXacpxGenerationLostResponse(response: JsonRecord): boolean {
    if (isRecord(response.error) && typeof response.error.message === "string" && XACPX_GENERATION_LOST_PATTERN.test(response.error.message)) {
        return true;
    }
    const result = isRecord(response.result) ? response.result : null;
    if (!result || result.isError !== true || !Array.isArray(result.content)) {
        return false;
    }
    return result.content.some((entry) => isRecord(entry) && typeof entry.text === "string" && XACPX_GENERATION_LOST_PATTERN.test(entry.text));
}

const TASK_RESULT_METHOD = "tasks/result";
const TOOL_CALL_METHOD = "tools/call";
const TOOLS_LIST_METHOD = "tools/list";
const TASK_LIST_METHOD = "tasks/list";
const CANCELLED_NOTIFICATION_METHOD = "notifications/cancelled";
const WORKSPACE_CONTROL_BACKEND_KIND = "workspace-control";
const WORKSPACE_GOAL_BACKEND_KIND = "workspace-goals";
/**
The servers whose backend holds mutable state of its own, so it is
provisioned per session rather than per workspace: a browser's state and an
agent coordinator's identity. One session must never inherit another's.
*/
const SESSION_SCOPED_SERVERS = new Set<string>([MCP_SERVER_AUTODEV, MCP_SERVER_PLAYWRIGHT, MCP_SERVER_XACPX]);
const TASK_NOT_FOUND_MESSAGE = "Task not found";
const EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE = "External MCP request cancelled";
const CLIENT_METHODS = new Set([
    "initialize",
    "ping",
    TOOLS_LIST_METHOD,
    TOOL_CALL_METHOD,
    "tasks/get",
    TASK_LIST_METHOD,
    TASK_RESULT_METHOD,
    "tasks/cancel",
    "notifications/initialized",
    CANCELLED_NOTIFICATION_METHOD
]);

const pooledLocalBackendSchema = z
    .object({
        kind: z.literal("stdio"),
        /**
    The canonical MCP server this backend serves. The pool key may be
    role-qualified, but the server identity decides the confinement and
    sandbox rules the backend runs under.
    */
        server: z.string().min(1),
        command: z.string().min(1),
        args: z.array(z.string()),
        cwd: z.string().min(1),
        tools: z.array(toolIdentifier).min(1),
        /**
    Role-scoped environment for this backend. It is applied on top of the
    shared gateway environment so one pooled backend per role can enforce
    that role's own permissions.
    */
        env: z.record(z.string(), z.string()).optional(),
        /**
    The `env` variable that carries this backend's coordinator identity.
    When set, the backend is conversation-scoped: every ChatGPT
    conversation gets its own process, whose identity is this variable's
    value suffixed with a digest of the conversation's platform-supplied
    `_meta["openai/session"]`. A call without that identity is refused, so
    one conversation never acts under another's coordinator.
    */
        conversationScopedEnv: z
            .string()
            .regex(/^[A-Z0-9_]+$/u)
            .optional()
    })
    .strict()
    .refine((spec) => spec.conversationScopedEnv === undefined || spec.env?.[spec.conversationScopedEnv] !== undefined, {
        message: "conversationScopedEnv must name a variable set in env"
    });

const pooledRemoteBackendSchema = z
    .object({
        kind: z.literal("remote"),
        /**
    The role whose contract publishes this backend. A remote backend has no
    workspace of its own, so its authority is the caller's grant for this
    role: the pool refuses a call whose grant or conversation names another.
    */
        role: z.string().regex(/^[a-z0-9-]+$/u),
        /**
    The canonical MCP server this backend serves, for attribution and
    diagnostics.
    */
        server: z.string().min(1),
        url: z.string().min(1),
        bearer_token_env_var: z
            .string()
            .regex(/^[A-Z0-9_]+$/u)
            .optional(),
        http_headers: z.record(z.string(), z.string()).optional(),
        tools: z.array(toolIdentifier).min(1)
    })
    .strict();

/**
A role's server for locally admitted sessions. It has no fixed workspace:
each request's session grant names the workspace its backend runs in, and
the gateway's admission provisions that backend on first use.
*/
const admittedBackendSchema = z
    .object({
        kind: z.literal("admitted"),
        role: z.string().regex(/^[a-z0-9-]+$/u),
        server: z.string().min(1),
        tools: z.array(toolIdentifier).min(1)
    })
    .strict();
type AdmittedBackendSpec = z.infer<typeof admittedBackendSchema>;

/**
A role's workspace-dependent server for external (ChatGPT) conversations.
It has no static execution workspace: each conversation must be independently
authorized for a workspace through trusted Runtime/operator context before
executing tools or tasks. Discovery (`initialize`, `tools/list`) still runs
through the separate catalogue controller.
*/
const externalAdmittedBackendSchema = z
    .object({
        kind: z.literal("external-admitted"),
        role: z.string().regex(/^[a-z0-9-]+$/u),
        server: z.string().min(1),
        tools: z.array(toolIdentifier).min(1)
    })
    .strict();
type ExternalAdmittedBackendSpec = z.infer<typeof externalAdmittedBackendSchema>;

const workspaceControlBackendSchema = z
    .object({
        kind: z.literal(WORKSPACE_CONTROL_BACKEND_KIND),
        server: z.literal(WORKSPACE_CONTROL_SERVER),
        role: z.string().regex(/^[a-z0-9-]+$/u),
        tools: z.array(z.enum(WORKSPACE_CONTROL_TOOLS)).min(1)
    })
    .strict();

const workspaceGoalBackendSchema = z
    .object({
        kind: z.literal(WORKSPACE_GOAL_BACKEND_KIND),
        server: z.literal(WORKSPACE_GOAL_SERVER),
        role: z.string().regex(/^[a-z0-9-]+$/u),
        tools: z.array(z.enum(WORKSPACE_GOAL_TOOL_NAMES)).min(1)
    })
    .strict();

/**
The one surface every ChatGPT conversation reaches. Each server on it is
served by the role routes listed for it, and each call goes to the route of
the role its conversation is bound to (the primary role when it has none).
*/
const roleIdentifier = z.string().regex(/^[a-z0-9-]+$/u);
const chatgptRouteSchema = z.record(roleIdentifier, identifier);
const chatgptSurfaceSchema = z
    .object({
        primaryRole: roleIdentifier,
        // Server name to its pooled route key per role.
        servers: z.record(identifier, chatgptRouteSchema)
    })
    .strict();

export const chatgptBackendPoolConfigSchema = z
    .object({
        version: z.literal(1),
        surface: chatgptSurfaceSchema.optional(),
        servers: z.record(
            identifier,
            z.discriminatedUnion("kind", [
                pooledLocalBackendSchema,
                pooledRemoteBackendSchema,
                admittedBackendSchema,
                externalAdmittedBackendSchema,
                workspaceControlBackendSchema,
                workspaceGoalBackendSchema
            ])
        )
    })
    .strict();

export type PooledBackendSpec = Exclude<
    z.infer<typeof chatgptBackendPoolConfigSchema>["servers"][string],
    AdmittedBackendSpec | ExternalAdmittedBackendSpec
>;
export type ChatgptBackendPoolConfig = z.infer<typeof chatgptBackendPoolConfigSchema>;

export interface ChatgptBackendPoolOptions {
    /**
  Base clean environment inherited by local backends (never contains tunnel/remote secrets).
  */
    readonly gatewayEnv: Record<string, string>;
    /**
  One scheduler for all Commands frontends in the serving gateway.
  */
    readonly commandsScheduler?: CommandScheduler;
    /**
  Schedule graph refresh only for an authorized workspace tool call.
  */
    readonly ensureCodeGraphWorkspace?: (workspace: string) => void;
    /**
  A production graph query holds this lease until all backend reads settle.
  */
    readonly acquireCodeGraphReadLease?: (workspace: string) => {
        release(): void;
    };
    /**
  Ensure the unsandboxed host `ccc run-daemon` is listening before starting or calling a Seatbelt-confined CocoIndex backend.
  */
    readonly ensureCocoIndexDaemon?: () => Promise<void>;
    /**
  Private discovery-only IPC; never used for a client tool or task call.
  */
    readonly xacpxCatalogueSocket?: string;
    /**
  Host environment used solely for resolving per-remote-server credentials in memory.
  */
    readonly secretEnv?: NodeJS.ProcessEnv;
    /**
  Optional pre-generated Bearer token; defaults to a freshly minted 256-bit token.
  */
    readonly token?: string;
    /**
  Idle duration before an unused local backend process is gracefully reaped.
  */
    readonly idleTimeoutMs?: number;
    /**
  Maximum duration for an individual `tools/call` before timing out.
  */
    readonly toolCallTimeoutMs?: number;
    /**
  Maximum duration for initialize/list/ping requests.
  */
    readonly requestTimeoutMs?: number;
    /**
  How long a hosted call to a long command waits before answering with a
  running receipt; defaults to `HOSTED_RESPONSE_BUDGET_MS`.
  */
    readonly hostedResponseBudgetMs?: number;
    /**
  Most concurrently retained conversations per conversation-scoped backend.
  */
    readonly maxConversations?: number;
    /**
  Admits locally granted sessions to `admitted` servers.
  */
    readonly admission?: GatewayAdmission;
    /**
  Automatic ordinary Chat goal continuation through verified enrolled browser
  tabs. Omitted (tests, probes): no browser is ever observed or driven.
  */
    readonly browserContinuation?: {
        readonly driver: ChatgptBrowserTabDriver;
        readonly intervalMs?: number;
    };
    /**
  Pool-owned switch fence and settlement verification.
  */
    readonly isExternalSwitching?: (key: string, role: string) => boolean;
    readonly inspectScopeActivity?: InspectWorkspaceScopeActivity;
    readonly changeExternalWorkspace?: (
        key: string,
        role: string,
        nomination: string,
        metadata: unknown
    ) => Promise<{ workspace: string; session: string }>;
    /**
  The gateway's ledger of the tool calls it served.
  */
    readonly observations?: GatewayCallObservations;
    /**
  Source-owned observations for the authenticated external ChatGPT surfaces.
  */
    readonly chatgptSessions?: ChatgptSessionObserver;
    /**
  Optional CODEX_HOME override for private observational ledgers (e.g. tests).
  */
    readonly codexHome?: string;
}

export interface GatewayAdmission {
    /**
  The private secret session grants are signed with.
  */
    readonly secret: string;
    /**
  Reviewed workspace for discovery-only backends; never a client execution grant.
  */
    readonly catalogueWorkspace: string;
    /**
  Resolve a verified execution path to its canonical workspace ID or bounded label.
  */
    workspaceKey(workspace: string): string | null;
    /**
  Resolve and cryptographically verify an operator-authorized workspace grant
  for an external conversation digest and role. Returns null when unbound,
  revoked, expired, or forged.
  */
    resolveExternal?(conversationKey: string, role: string): SessionGrantClaims | null;
    /**
  Record an unbound external conversation's pending admission request so an
  operator can authorize a workspace. Never grants execution authority.
  */
    recordPendingExternal?(conversationKey: string, role: string): void;
    resolveDelegatedGoal?(claims: SessionGrantClaims): {
        readonly scope: ChatgptGoalScope;
        readonly goalId: string;
    } | null;
    delegatedCommandWorkspaces?(scope: ChatgptGoalScope): readonly string[] | null;
    readonly workspaceControl?: WorkspaceControl;
    selectExternalForPath?(conversationKey: string, role: string, paths: readonly string[]): SessionGrantClaims | null;
    /**
  The confined launch of one role's server in an admitted workspace. A
  delegation backend also receives the session it acts for and which surface
  (`local` or `external`) initiated it.
  */
    provision(
        server: string,
        role: string,
        workspace: string,
        session?: string,
        surface?: "local" | "external"
    ): {
        server: string;
        command: string;
        args: string[];
        cwd: string;
        env?: Record<string, string>;
    };
}

export interface ChatgptBackendPoolHandle {
    readonly port: number;
    readonly token: string;
    readonly server: Server;
    /**
  Bounded Task evidence from the current retained pins.
  */
    nativeTaskEvidence(): NativeTaskEvidence;
    /**
  Active backend process/transport metrics for diagnostics and tests.
  */
    stats(): Record<
        string,
        {
            running: boolean;
            spawns: number;
            activeCalls: number;
            retainedTasks: number;
            uncertainTaskCreation: boolean;
            taskCounts: NativeTaskCounts;
            sessions: number;
            cachedTools: boolean;
            /**
      Conversation-scoped backends: the conversations with a backend of their own.
      */
            conversations?: number;
        }
    >;
    close(): Promise<void>;
}

interface PendingRpc {
    readonly backend: LiveBackend;
    readonly internalId: string;
    readonly clientId: JsonRpcId;
    readonly sessionId: string | null;
    readonly method: string;
    readonly progressToken?: ProgressToken;
    readonly createsTask: boolean;
    readonly hostedSubmissionId?: string;
    readonly taskId?: string;
    readonly taskPin?: TaskPin;
    readonly taskInvocation?: GatewayInvocation;
    readonly goalCommand?: GoalCommandObservation;
    readonly changeCapture?: PendingChangeAttribution;
    // Who may see the task this request creates or names.
    readonly taskOwner: string | null;
    readonly timer: NodeJS.Timeout;
    readonly detachAbort: () => void;
    cancelled: boolean;
    resolve(message: JsonRecord): void;
    reject(error: Error): void;
}

interface LiveBackend {
    /**
  Only the trusted Commands frontend can supply an approved deadline.
  */
    commandTimeoutMs?(tool: string): number | undefined;
    readonly hostedRecovery?: CommandsServer["hostedRecovery"];
    send(message: JsonRecord): void;
    setProtocolVersion?(version: string): void;
    close(): Promise<void>;
    kill(): void;
}

interface TaskPin {
    readonly backend: LiveBackend;
    // The conversation (or, without one, the MCP session) that created the
    // task. A task ID is a handle, never a credential: only its owner may read,
    // cancel or list it.
    readonly owner: string;
    readonly invocation: GatewayInvocation;
    goalCommand?: GoalCommandObservation;
    goalCommandOutcome?: GoalCommandEvidenceOutcome;
    changeCapture?: PendingChangeAttribution;
    changeCaptureSettlement?: Promise<void>;
    bgSettle?: Promise<void>;
    readonly ttl: number | null;
    readonly createdAt: number;
    status: Task["status"] | "terminal_unknown";
    statusUpdatedAt: number;
    /**
  The backend's latest bounded status message, such as its scheduling phase.
  */
    statusMessage?: string;
    // Null means execution or retention is not yet known to have ended.
    expiresAt: number | null;
}

interface HostedCommandRequest {
    readonly backend: LiveBackend;
    readonly toolName: string;
    readonly parameters: JsonRecord;
    readonly id: JsonRpcId;
    readonly sessionId: string | null;
    readonly owner: string;
    readonly signal: AbortSignal | undefined;
    readonly invocation: GatewayInvocation;
    readonly goalCommand?: GoalCommandObservation;
    readonly changeCapture?: PendingChangeAttribution | null;
}

type HostedCommandCreationOutcome =
    { readonly kind: "reply"; readonly response: JsonRecord } | { readonly kind: "created"; readonly taskId: string; readonly pin: TaskPin };

function hostedSettledResponse(id: JsonRpcId, result: JsonRecord, taskId: string, createdAt: number): JsonRecord {
    const meta = isRecord(result._meta) ? result._meta : {};
    const structured =
        isRecord(result.structuredContent) && commandResultSchema.safeParse(result.structuredContent).success
            ? { ...result.structuredContent, executionId: taskId }
            : result.structuredContent;
    return {
        jsonrpc: "2.0",
        id,
        result: {
            ...result,
            ...(structured !== undefined && { structuredContent: structured }),
            _meta: { ...meta, ...hostedCommandMeta({ status: "settled", taskId, createdAt }, { elapsedMs: Math.max(0, Date.now() - createdAt) }) }
        }
    };
}

interface LogicalSession {
    readonly id: string;
    sse?: ServerResponse | undefined;
    lastSeen: number;
}

/**
Finds a logical session another route owns. Role routes behind the shared
ChatGPT surface deliver progress to the session the surface route created.
*/
type SessionResolver = (sessionId: string) => LogicalSession | undefined;

function parseJson(value: string): JsonRecord | null {
    try {
        const parsed: unknown = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function isTimingSafeBearerMatch(header: string | undefined, expectedToken: string): boolean {
    if (!header) return false;
    const expected = `Bearer ${expectedToken}`;
    const actualBuffer = Buffer.from(header, "utf8");
    const expectedBuffer = Buffer.from(expected, "utf8");
    if (actualBuffer.length !== expectedBuffer.length) return false;
    return timingSafeEqual(actualBuffer, expectedBuffer);
}

const sharedTelemetryState: { promise: Promise<typeof McpTelemetry> | null } = { promise: null };

function loadSharedTelemetry(): Promise<typeof McpTelemetry> {
    sharedTelemetryState.promise ??= (async () => {
        const module_ = await import("./mcp-telemetry.ts");
        // The exporter destination is the operator's OTLP configuration, read
        // by its one owner. A process without a configured endpoint (a test
        // run, a stripped environment) declares no producer and exports
        // nothing, rather than writing into whatever collector listens on
        // the default port.
        const endpoint = readOtlpTraceEndpoint();
        try {
            if (endpoint) module_.configureExternalMcpTelemetry("pooled", endpoint, readOtlpHeaders("traces"));
        } catch {
            /*
        Telemetry may already be initialized in the same process (e.g. tests).
        */
        }
        return module_;
    })();
    return sharedTelemetryState.promise;
}

async function loadSharedTelemetryOrNull(): Promise<typeof McpTelemetry | null> {
    try {
        return await loadSharedTelemetry();
    } catch {
        return null;
    }
}

interface CachedInitialize {
    readonly serverInfo: unknown;
    readonly capabilities: JsonRecord;
    readonly instructions?: string;
    readonly fetchRawTools: () => Promise<readonly unknown[]>;
}

/**
Run `onSettled` once `promise` settles, without re-wrapping it: callers share
the original promise, so identity checks against it stay valid and a rejection
still reaches every awaiter.
*/
async function afterSettled(promise: Promise<unknown>, onSettled: (isRejected: boolean) => void): Promise<void> {
    let isRejected = false;
    try {
        await promise;
    } catch {
        isRejected = true;
    }
    onSettled(isRejected);
}

function getOrComputeAndEvictOnFailure<T>(entries: Map<string, Promise<T>>, key: string, compute: () => Promise<T>): Promise<T> {
    const existing = entries.get(key);
    if (existing) return existing;
    const pending = Promise.try(compute);
    entries.set(key, pending);
    void afterSettled(pending, (isRejected) => {
        if (isRejected && entries.get(key) === pending) entries.delete(key);
    });
    return pending;
}

class CatalogueDiscoveryCache {
    private readonly initEntries = new Map<string, Promise<CachedInitialize>>();
    private readonly toolEntries = new Map<string, Promise<readonly unknown[]>>();

    publishInit(key: string, init: CachedInitialize): void {
        if (!this.initEntries.has(key)) {
            this.initEntries.set(key, Promise.resolve(init));
        }
    }

    publishTools(key: string, rawTools: readonly unknown[]): void {
        if (!this.toolEntries.has(key)) {
            this.toolEntries.set(key, Promise.resolve(rawTools));
        }
    }

    getOrComputeInit(key: string, compute: () => Promise<CachedInitialize>): Promise<CachedInitialize> {
        return getOrComputeAndEvictOnFailure(this.initEntries, key, compute);
    }

    getOrComputeTools(key: string, compute: () => Promise<readonly unknown[]>): Promise<readonly unknown[]> {
        return getOrComputeAndEvictOnFailure(this.toolEntries, key, compute);
    }
}

function discoveryCacheKey(spec: PooledBackendSpec): string | null {
    if (spec.kind === WORKSPACE_CONTROL_BACKEND_KIND || spec.kind === WORKSPACE_GOAL_BACKEND_KIND) return null;
    if (spec.kind === "remote") {
        return JSON.stringify(["remote", spec.url, spec.bearer_token_env_var ?? null, spec.http_headers ?? null]);
    }
    if (spec.conversationScopedEnv !== undefined) return null;
    return JSON.stringify(["stdio", spec.server, spec.command, spec.args, spec.cwd]);
}

interface ControllerDiscoveryOptions {
    readonly cache: CatalogueDiscoveryCache;
    readonly shareDiscovery: boolean;
}

class PooledBackendController {
    private readonly spec: PooledBackendSpec;
    private readonly workspaceControl: WorkspaceControl | undefined;
    private readonly admission: GatewayAdmission | undefined;
    private readonly changeExternalWorkspace: ChatgptBackendPoolOptions["changeExternalWorkspace"];
    private readonly isExternalSwitching: ChatgptBackendPoolOptions["isExternalSwitching"];
    private readonly inspectScopeActivity: ChatgptBackendPoolOptions["inspectScopeActivity"];
    private readonly browserDriver: ChatgptBrowserTabDriver | undefined;
    private readonly allowed: Set<string>;
    private readonly gatewayEnv: Record<string, string>;
    private readonly commandsScheduler: CommandScheduler | undefined;
    private readonly secretEnv: NodeJS.ProcessEnv;
    private readonly idleTimeoutMs: number;
    private readonly toolCallTimeoutMs: number;
    private readonly requestTimeoutMs: number;
    private readonly hostedResponseBudgetMs: number;
    private readonly discoveryCache: CatalogueDiscoveryCache | null;
    private readonly discoveryKey: string | null;
    private readonly shareDiscovery: boolean;
    private readonly observations: GatewayCallObservations | null;
    private readonly chatgptSessions: ChatgptSessionObserver | undefined;
    private readonly codexHome: string | undefined;
    private readonly goals: WorkspaceControl["goals"] | undefined;
    /**
  Hosted command calls running as native tasks, by owner, tool and
  arguments, to the task that serves them.
  */
    private readonly hostedCommandTasks = new Map<string, string>();
    private readonly hostedCommandCreations = new Map<string, Promise<HostedCommandCreationOutcome>>();
    private readonly ensureCodeGraphWorkspace: ((workspace: string) => void) | undefined;
    private readonly acquireCodeGraphReadLease: ChatgptBackendPoolOptions["acquireCodeGraphReadLease"];
    private readonly ensureCocoIndexDaemon: (() => Promise<void>) | undefined;

    private live: LiveBackend | null = null;
    private starting: Promise<LiveBackend> | null = null;
    private cachedInitialize: {
        serverInfo: unknown;
        capabilities: JsonRecord;
        instructions?: string;
    } | null = null;
    private cachedTools: unknown[] | null = null;
    private toolsRefreshInFlight: Promise<unknown[]> | null = null;
    private idleTimer: NodeJS.Timeout | null = null;
    private nextInternalId = 0;
    private spawns = 0;
    private activeCalls = 0;
    private closing = false;
    private readonly pending = new Map<string, PendingRpc>();
    private readonly taskPins = new Map<string, TaskPin>();
    // A lost creation acknowledgement may hide a running mutation. Do not
    // reap or admit more task creations on that backend until explicit close.
    private uncertainTaskBackend: LiveBackend | null = null;
    private readonly sessions = new Map<string, LogicalSession>();
    private readonly resolveSession: SessionResolver | undefined;

    readonly name: string;

    constructor(
        name: string,
        spec: PooledBackendSpec,
        options: ChatgptBackendPoolOptions,
        discovery?: ControllerDiscoveryOptions,
        resolveSession?: SessionResolver
    ) {
        this.name = name;
        this.spec = spec;
        this.workspaceControl = options.admission?.workspaceControl;
        this.admission = options.admission;
        this.changeExternalWorkspace = options.changeExternalWorkspace;
        this.isExternalSwitching = options.isExternalSwitching;
        this.inspectScopeActivity = options.inspectScopeActivity;
        this.browserDriver = options.browserContinuation?.driver;
        this.allowed = new Set(spec.tools);
        this.gatewayEnv = options.gatewayEnv;
        this.commandsScheduler = options.commandsScheduler;
        this.secretEnv = options.secretEnv ?? process.env;
        this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_BACKEND_IDLE_TIMEOUT_MS;
        this.toolCallTimeoutMs = options.toolCallTimeoutMs ?? TOOL_CALL_TIMEOUT_MS;
        this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
        this.hostedResponseBudgetMs = options.hostedResponseBudgetMs ?? HOSTED_RESPONSE_BUDGET_MS;
        this.discoveryCache = discovery?.cache ?? null;
        this.discoveryKey = discovery ? discoveryCacheKey(spec) : null;
        this.shareDiscovery = discovery?.shareDiscovery === true && this.discoveryKey !== null;
        this.observations = options.observations ?? null;
        this.chatgptSessions = this.name.startsWith("local.") ? undefined : options.chatgptSessions;
        this.codexHome = options.codexHome;
        this.goals = options.admission?.workspaceControl?.goals;
        this.ensureCodeGraphWorkspace = options.ensureCodeGraphWorkspace;
        this.acquireCodeGraphReadLease = options.acquireCodeGraphReadLease;
        this.ensureCocoIndexDaemon = options.ensureCocoIndexDaemon;
        this.resolveSession = resolveSession;
    }

    /**
  Run one admitted tool call and record what the gateway saw of it: the
  canonical server, the tool, the verified role, the outcome and the time.
  */
    private async observedToolCall(invocation: GatewayInvocation, call: () => Promise<ToolCallOutcome>): Promise<void> {
        const finish = this.observations?.begin(invocation);
        let status: ToolCallOutcome["status"] = "error";
        try {
            const outcome = await call();
            status = outcome.status;
        } finally {
            finish?.(status);
        }
    }

    private hostedIndex(): HostedCommandIndex | null {
        if (this.spec.kind !== "stdio" || this.spec.server !== MCP_SERVER_COMMANDS) return null;
        const directory = path.join(autodevRunDirectory(this.gatewayEnv), "hosted-command-index");
        const scopeHash = createHash("sha256").update(this.name).digest("hex").slice(0, 24);
        return new HostedCommandIndex(path.join(directory, `${scopeHash}.json`));
    }

    private abortTaskChangeCapture(pin: TaskPin): void {
        if (!pin.changeCapture) return;
        const pending = pin.changeCapture;
        delete pin.changeCapture;
        abortChangeAttributionCapture(pending);
    }

    private settleTaskChangeCapture(pin: TaskPin, taskId: string, response: JsonRecord): void {
        if (!pin.changeCapture) return;
        const pending = pin.changeCapture;
        delete pin.changeCapture;
        pin.changeCaptureSettlement = finishChangeAttributionCapture(pending, response, {
            codexHome: this.codexHome,
            goals: this.goals,
            mcpTaskId: taskId
        });
    }

    private pruneTaskPins(): void {
        const now = performance.now();
        for (const [id, pin] of this.taskPins) {
            if (pin.expiresAt === null || pin.expiresAt > now) {
                continue;
            }

            this.abortTaskChangeCapture(pin);
            this.taskPins.delete(id);
            for (const [key, taskId] of this.hostedCommandTasks) {
                if (taskId === id) this.hostedCommandTasks.delete(key);
            }
        }
    }

    private canCreateTask(): boolean {
        this.pruneTaskPins();
        let pendingCreations = 0;
        for (const request of this.pending.values()) {
            if (request.createsTask) pendingCreations += 1;
        }
        return this.uncertainTaskBackend === null && this.taskPins.size + pendingCreations < MAX_PINNED_TASKS;
    }

    private forgetBackendTasks(backend: LiveBackend): void {
        for (const [id, pin] of this.taskPins) {
            if (pin.backend !== backend) {
                continue;
            }

            this.abortTaskChangeCapture(pin);
            this.taskPins.delete(id);
            for (const [key, taskId] of this.hostedCommandTasks) {
                if (taskId === id) this.hostedCommandTasks.delete(key);
            }
        }
        if (this.uncertainTaskBackend === backend) this.uncertainTaskBackend = null;
    }

    private observeTask(backend: LiveBackend, task: Task): void {
        const pin = this.taskPins.get(task.taskId);
        if (!pin || pin.backend !== backend) return;
        const updatedAt = Date.parse(task.lastUpdatedAt);
        if (Date.parse(task.createdAt) !== pin.createdAt || !Number.isFinite(updatedAt) || updatedAt < pin.statusUpdatedAt) return;
        // Terminal evidence cannot be undone by a delayed notification or
        // concurrent status reply. A result-only terminal can be refined by
        // an explicit terminal status, but never by a nonterminal report.
        if (pin.status !== "terminal_unknown" && isTerminal(pin.status)) return;
        if (pin.status === "terminal_unknown" && !isTerminal(task.status)) return;
        pin.status = task.status;
        pin.statusUpdatedAt = updatedAt;
        if (task.statusMessage !== undefined) pin.statusMessage = task.statusMessage.slice(0, MAX_TASK_STATUS_MESSAGE);
        if (!isTerminal(task.status)) return;
        this.markTaskTerminal(pin);
        if (task.status === "cancelled") {
            this.abortTaskChangeCapture(pin);
        }
        // If this is a hosted command or observed task that finished while no client was
        // actively awaiting tasks/result, eagerly collect its result once
        // so goal/attribution evidence settles and the durable recovery index keeps it.
        const isHosted = this.hostedCommandTasks.values().toArray().includes(task.taskId);
        const hasResultPending = this.pending.values().some((entry) => entry.method === TASK_RESULT_METHOD && entry.taskId === task.taskId);
        if (!hasResultPending && (isHosted || pin.goalCommand || pin.changeCapture) && task.status !== "cancelled") {
            pin.bgSettle = (async () => {
                try {
                    const reply = await this.sendRawRequest(
                        backend,
                        TASK_RESULT_METHOD,
                        { taskId: task.taskId },
                        `bg-settle:${task.taskId}`,
                        null,
                        this.requestTimeoutMs,
                        pin.owner,
                        undefined,
                        pin
                    );
                    await pin.changeCaptureSettlement;
                    if (isHosted && isRecord(reply.result)) {
                        const index = this.hostedIndex();
                        if (index) this.persistHostedResult(index, backend, task.taskId, reply.result);
                    }
                } catch {
                    // A background settle must not fail the task that triggered it.
                }
            })();
        }
    }

    private markTaskTerminal(pin: TaskPin): void {
        if (pin.status !== "terminal_unknown" && !isTerminal(pin.status)) pin.status = "terminal_unknown";
        // The SDK resets its result TTL when a task becomes terminal. Measure
        // from the first observed terminal state, capped at HOSTED_TERMINAL_RETENTION_MS.
        if (pin.expiresAt === null && pin.ttl !== null) {
            pin.expiresAt = performance.now() + Math.min(pin.ttl, HOSTED_TERMINAL_RETENTION_MS);
        }
    }

    /**
  Validate task replies at the same boundary that owns their pins. A
  backend response is not permission to disclose a different task, and a
  rejected creation may still have started work. Never forward unverified
  task receipts, list metadata or upstream task errors.
  */
    private taskResultEnvelope(pending: PendingRpc, value: unknown): JsonRecord {
        return {
            jsonrpc: "2.0",
            id: pending.clientId,
            result: value
        };
    }

    private unavailableTaskReply(pending: PendingRpc): JsonRecord {
        const message = pending.createsTask
            ? "Backend task creation unavailable"
            : pending.method === TASK_LIST_METHOD
              ? "Backend task list unavailable"
              : "Backend task reply unavailable";
        return errorResponse(pending.clientId, message, -32_603);
    }

    private noteGoalTaskResultUnavailable(pending: PendingRpc, outcome: "unavailable" | "unknown", detail: string): void {
        const pin = pending.taskPin;
        if (!pending.method.startsWith("tasks/") || !pin?.goalCommand || !this.workspaceControl) return;
        recordGoalTaskOutcome(this.workspaceControl.goals, pin, outcome, detail);
    }

    private taskErrorReply(pending: PendingRpc, message: JsonRecord): JsonRecord {
        const error = isRecord(message.error) ? message.error : null;
        if (pending.hostedSubmissionId) {
            try {
                pending.backend.hostedRecovery?.forgetHostedSubmission(pending.internalId);
            } catch {
                // A failed durable write cannot establish non-admission.
            }
        }
        if (pending.method.startsWith("tasks/")) {
            const outcome = error?.code === -32_601 ? "unavailable" : "unknown";
            const tool = pending.taskPin?.invocation.tool ?? "validation";
            const detail = "commands__" + tool + ": " + pending.method + " unavailable; outcome=" + outcome + ".";
            this.noteGoalTaskResultUnavailable(pending, outcome, detail);
        }
        // Preserve the distinction between client argument validation rejections
        // (-32602) and backend infrastructure unavailability (-32603) using a
        // fixed non-leaking message.
        if (pending.createsTask && error?.code === -32_602) {
            return errorResponse(
                pending.clientId,
                "Invalid command arguments; verify required parameters, allowed values, and workspace-relative paths.",
                -32_602
            );
        }
        return this.unavailableTaskReply(pending);
    }

    private createTaskReply(pending: PendingRpc, message: JsonRecord): JsonRecord {
        const parsed = CreateTaskResultSchema.safeParse(message.result);
        if (!parsed.success) {
            if (!pending.hostedSubmissionId) this.uncertainTaskBackend = pending.backend;
            return this.unavailableTaskReply(pending);
        }
        const task = parsed.data.task;
        const createdAt = Date.parse(task.createdAt);
        const updatedAt = Date.parse(task.lastUpdatedAt);
        if (
            message.jsonrpc !== "2.0" ||
            "error" in message ||
            !task.taskId ||
            pending.taskOwner === null ||
            !pending.taskInvocation ||
            !Number.isFinite(createdAt) ||
            !Number.isFinite(updatedAt) ||
            updatedAt < createdAt ||
            this.taskPins.has(task.taskId) ||
            (pending.hostedSubmissionId !== undefined && task.taskId !== pending.hostedSubmissionId.replaceAll("-", ""))
        ) {
            this.uncertainTaskBackend = pending.backend;
            return this.unavailableTaskReply(pending);
        }
        // The installed SDK store treats zero as unlimited too.
        const ttl = task.ttl !== null && Number.isFinite(task.ttl) && task.ttl > 0 ? task.ttl : null;
        const pin: TaskPin = {
            backend: pending.backend,
            owner: pending.taskOwner,
            invocation: pending.taskInvocation,
            ...(pending.goalCommand && { goalCommand: observeRun(pending.goalCommand, task.taskId, createdAt) }),
            ttl,
            createdAt,
            status: task.status,
            ...(task.statusMessage !== undefined && { statusMessage: task.statusMessage.slice(0, MAX_TASK_STATUS_MESSAGE) }),
            statusUpdatedAt: updatedAt,
            expiresAt: null
        };
        this.taskPins.set(task.taskId, pin);
        if (pending.changeCapture) {
            pending.changeCapture.handedOff = true;
            if (task.status === "cancelled") {
                abortChangeAttributionCapture(pending.changeCapture);
            } else {
                pin.changeCapture = pending.changeCapture;
            }
        }
        if (isTerminal(task.status)) this.markTaskTerminal(pin);
        if (pin.goalCommand && this.workspaceControl) {
            try {
                const outcome = goalTaskOutcome(task.status);
                const detail =
                    "commands__" + pin.invocation.tool + ": task " + task.status + "; outcome=" + outcome + "; awaiting verified command result.";
                recordGoalTaskOutcome(this.workspaceControl.goals, pin, outcome, detail);
            } catch {
                // Task delivery must not depend on the goal store.
            }
        }
        // The SDK's ResultSchema permits extra fields. Publish only the
        // validated task receipt, not arbitrary outer metadata.
        return this.taskResultEnvelope(pending, { task });
    }

    private ownedTaskPin(pending: PendingRpc, taskId: string): TaskPin | undefined {
        const pin = this.taskPins.get(taskId);
        return pin && pin.backend === pending.backend && pin.owner === pending.taskOwner ? pin : undefined;
    }

    private listTasksReply(pending: PendingRpc, message: JsonRecord): JsonRecord {
        const parsed = ListTasksResultSchema.safeParse(message.result);
        if (!parsed.success) return this.unavailableTaskReply(pending);
        const { tasks, nextCursor } = parsed.data;
        const uniqueIds = new Set(tasks.map((task) => task.taskId));
        if (uniqueIds.size !== tasks.length) return this.unavailableTaskReply(pending);
        for (const task of tasks) this.observeTask(pending.backend, task);
        const ownedTasks = tasks.filter((task) => this.ownedTaskPin(pending, task.taskId) !== undefined);
        return this.taskResultEnvelope(pending, {
            tasks: ownedTasks,
            ...(nextCursor !== undefined && { nextCursor })
        });
    }

    private taskResultReply(pending: PendingRpc, message: JsonRecord, taskId: string, pin: TaskPin): JsonRecord {
        const parsed = CallToolResultSchema.safeParse(message.result);
        const result = message.result;
        const hasToolContent = isRecord(result) && (Array.isArray(result.content) || isRecord(result.structuredContent));
        if (!hasToolContent || !parsed.success) {
            const detail = "commands__" + pin.invocation.tool + ": task result was malformed; outcome=unknown.";
            this.noteGoalTaskResultUnavailable(pending, "unknown", detail);
            return this.unavailableTaskReply(pending);
        }
        const related = parsed.data._meta?.[RELATED_TASK_META_KEY];
        if (related !== undefined && related.taskId !== taskId) {
            const detail = "commands__" + pin.invocation.tool + ": task result identity did not match; outcome=unknown.";
            this.noteGoalTaskResultUnavailable(pending, "unknown", detail);
            return this.unavailableTaskReply(pending);
        }
        this.markTaskTerminal(pin);
        if (pin.goalCommand && this.workspaceControl) {
            try {
                const toolResult = parsed.data;
                const command = recordGoalCommandResult(
                    this.workspaceControl.goals,
                    pin.invocation.tool,
                    pin.goalCommand,
                    isRecord(toolResult.structuredContent) ? toolResult.structuredContent : null,
                    toolResult.isError === true
                );
                pin.goalCommandOutcome = classifyGoalCommandResult(command, toolResult.isError === true);
                // Keep the correlation while execution settlement is unverified so
                // a later result read can repair missing or unavailable evidence.
                if (command?.cleanupVerified === true || command?.status === "startup_failure") delete pin.goalCommand;
            } catch {
                // The caller can still fetch its result when the goal store is busy.
            }
        }
        const envelope = this.taskResultEnvelope(pending, parsed.data);
        this.settleTaskChangeCapture(pin, taskId, envelope);
        return envelope;
    }

    private taskStatusReply(pending: PendingRpc, message: JsonRecord, taskId: string, pin: TaskPin): JsonRecord {
        const parsed = TaskSchema.safeParse(message.result);
        if (!parsed.success || parsed.data.taskId !== taskId) {
            const detail = "commands__" + pin.invocation.tool + ": " + pending.method + " reply was malformed; outcome=unknown.";
            this.noteGoalTaskResultUnavailable(pending, "unknown", detail);
            return this.unavailableTaskReply(pending);
        }
        this.observeTask(pending.backend, parsed.data);
        if (pin.goalCommand && this.workspaceControl && pin.status === parsed.data.status) {
            try {
                const outcome = goalTaskOutcome(parsed.data.status);
                const detail =
                    "commands__" +
                    pin.invocation.tool +
                    ": task " +
                    parsed.data.status +
                    "; outcome=" +
                    outcome +
                    "; awaiting verified command result.";
                recordGoalTaskOutcome(this.workspaceControl.goals, pin, outcome, detail);
            } catch {
                // Status reads must not depend on the goal store.
            }
        }
        return this.taskResultEnvelope(pending, parsed.data);
    }

    private taskReply(pending: PendingRpc, message: JsonRecord): JsonRecord {
        const id = pending.clientId;
        if (!pending.createsTask && !pending.method.startsWith("tasks/")) return { ...message, id };
        if (JSONRPCErrorResponseSchema.safeParse(message).success) return this.taskErrorReply(pending, message);
        if (pending.createsTask) return this.createTaskReply(pending, message);
        if (message.jsonrpc !== "2.0" || "error" in message) return this.unavailableTaskReply(pending);
        this.pruneTaskPins();
        if (pending.method === TASK_LIST_METHOD) return this.listTasksReply(pending, message);
        const taskId = pending.taskId;
        if (taskId === undefined) return errorResponse(id, TASK_NOT_FOUND_MESSAGE);
        const pin = this.ownedTaskPin(pending, taskId);
        if (!pin || pin !== pending.taskPin) return errorResponse(id, TASK_NOT_FOUND_MESSAGE);
        if (pending.method === TASK_RESULT_METHOD) return this.taskResultReply(pending, message, taskId, pin);
        if (pending.method === "tasks/get" || pending.method === "tasks/cancel") return this.taskStatusReply(pending, message, taskId, pin);
        return this.unavailableTaskReply(pending);
    }

    private async observeGoalResultOnTaskStatus(
        reply: JsonRecord,
        request: {
            readonly backend: LiveBackend;
            readonly method: string;
            readonly params: unknown;
            readonly id: JsonRpcId;
            readonly sessionId: string | null;
            readonly owner: string;
            readonly signal: AbortSignal | undefined;
            readonly pin: TaskPin | undefined;
        }
    ): Promise<JsonRecord> {
        const { backend, method, params, id, sessionId, owner, signal, pin } = request;
        if (
            method !== "tasks/get" ||
            !("result" in reply) ||
            (!pin?.goalCommand && !pin?.changeCapture) ||
            (pin.status !== "completed" && pin.status !== "failed") ||
            this.pending.values().some((entry) => entry.method === TASK_RESULT_METHOD && entry.taskPin === pin)
        )
            return reply;

        try {
            // A terminal status does not carry validation or cleanup evidence.
            // Use the same admitted task path and keep the status response intact.
            await this.sendRawRequest(backend, TASK_RESULT_METHOD, params, id, sessionId, this.requestTimeoutMs, owner, signal, pin);
        } catch {
            // Result retrieval can be retried while the pin is still retained.
        }
        return reply;
    }

    private sendNotification(session: LogicalSession, message: JsonRecord): void {
        const sse = session.sse;
        if (!sse || sse.writableEnded || sse.destroyed) return;
        try {
            sse.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
        } catch {
            session.sse = undefined;
        }
    }

    private broadcastNotification(message: JsonRecord): void {
        for (const session of this.sessions.values()) {
            this.sendNotification(session, message);
        }
    }

    /**
  A progress token is request-scoped, not a globally unique client ID.
  Only forward progress for a still-pending request on this backend.
  */
    private routeProgress(backend: LiveBackend, message: JsonRecord): void {
        if (message.jsonrpc !== "2.0") return;
        const parsed = ProgressNotificationSchema.safeParse(message);
        if (!parsed.success) return;
        const { progressToken } = parsed.data.params;
        if (typeof progressToken !== "string") return;
        const pending = this.pending.get(progressToken);
        if (!pending || pending.backend !== backend || pending.cancelled || pending.progressToken === undefined || !pending.sessionId) {
            return;
        }
        const session = this.resolveSession?.(pending.sessionId) ?? this.sessions.get(pending.sessionId);
        if (!session) return;
        this.sendNotification(session, {
            jsonrpc: "2.0",
            method: parsed.data.method,
            params: {
                ...parsed.data.params,
                progressToken: pending.progressToken
            }
        });
    }

    private clearIdleTimer(): void {
        if (!this.idleTimer) {
            return;
        }

        clearTimeout(this.idleTimer);
        this.idleTimer = null;
    }

    private armIdleTimer(): void {
        this.clearIdleTimer();
        if (this.closing || !this.live || this.activeCalls > 0 || this.pending.size > 0 || this.idleTimeoutMs <= 0) {
            return;
        }
        this.pruneTaskPins();
        if (this.uncertainTaskBackend !== null) return;
        if (this.taskPins.size > 0) {
            // A terminal task still owns its advertised result-retention window.
            // Active/unobserved tasks never expire merely because of elapsed time.
            const deadlines = Array.from(this.taskPins.values(), (pin) => pin.expiresAt).filter((deadline): deadline is number => deadline !== null);
            if (deadlines.length > 0) {
                this.idleTimer = setTimeout(() => this.armIdleTimer(), boundedTimerDelayUntil(deadlines));
                this.idleTimer.unref();
            }
            return;
        }
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            if (this.closing || !this.live || this.busy()) return;
            const backend = this.live;
            this.live = null;
            // Preserve cachedInitialize and cachedTools across idle reaps so
            // future discovery-only sessions never wake an unused backend.
            void backend.close().catch(() => {});
        }, this.idleTimeoutMs);
        this.idleTimer.unref();
    }

    private removePending(entry: PendingRpc): void {
        this.pending.delete(entry.internalId);
        clearTimeout(entry.timer);
        entry.detachAbort();
    }

    private cancelPending(entry: PendingRpc): void {
        if (this.pending.get(entry.internalId) !== entry) return;
        entry.cancelled = true;
        if (entry.createsTask && !entry.hostedSubmissionId) this.uncertainTaskBackend = entry.backend;
        this.removePending(entry);
        entry.backend.send({
            jsonrpc: "2.0",
            method: CANCELLED_NOTIFICATION_METHOD,
            params: { requestId: entry.internalId }
        });
        entry.resolve(errorResponse(entry.clientId, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE));
        this.armIdleTimer();
    }

    private handleBackendMessage(backend: LiveBackend, message: JsonRecord | null): void {
        if (!message) return;
        const rawId = message.id;
        const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
        if (typeof message.method === "string") {
            if (id !== null) {
                backend.send(errorResponse(id, "MCP client capability is not externally approved"));
                return;
            }
            if (message.method === "notifications/tools/list_changed" && this.live === backend) {
                this.cachedTools = null;
                // The shared catalogue changed, not the callers' private state.
                // Never broadcast arbitrary backend metadata with this signal.
                this.broadcastNotification({
                    jsonrpc: "2.0",
                    method: "notifications/tools/list_changed"
                });
            } else if (message.method === "notifications/progress") {
                this.routeProgress(backend, message);
            } else if (message.method === "notifications/tasks/status") {
                const parsed = TaskStatusNotificationSchema.safeParse(message);
                if (message.jsonrpc === "2.0" && parsed.success) {
                    this.observeTask(backend, parsed.data.params);
                    this.armIdleTimer();
                }
            }
            return;
        }
        if (id === null) return;
        const key = String(id);
        const pending = this.pending.get(key);
        if (!pending || pending.backend !== backend) return;
        this.removePending(pending);
        if (pending.cancelled) {
            this.armIdleTimer();
            return;
        }
        pending.resolve(this.taskReply(pending, message));
        this.armIdleTimer();
    }

    private handleBackendExit(backend: LiveBackend, reason: string): void {
        this.forgetBackendTasks(backend);
        if (this.live === backend) {
            this.live = null;
            this.clearIdleTimer();
            // Unexpected exit invalidates cached discovery so recovery/failure semantics stay truthful.
            this.cachedInitialize = null;
            this.cachedTools = null;
        }
        for (const entry of this.pending.values()) {
            if (entry.backend !== backend) continue;
            this.removePending(entry);
            entry.reject(new Error(reason));
        }
    }

    private async buildLocalChildEnv(): Promise<NodeJS.ProcessEnv> {
        if (this.spec.kind !== "stdio") return {};
        const isSandboxed = this.spec.command === "/usr/bin/sandbox-exec";
        const server = this.spec.server;
        if (isSandboxed && server === MCP_SERVER_FILESYSTEM) {
            return {
                HOME: this.spec.cwd,
                PATH: "/usr/bin:/bin",
                LANG: "en_US.UTF-8",
                ...this.spec.env
            };
        }
        if (isSandboxed && server === MCP_SERVER_COCOINDEX) {
            // Ensure the unsandboxed host `ccc run-daemon` is listening BEFORE
            // launching a Seatbelt-confined `ccc mcp`. A jailed `ccc mcp` must
            // ALWAYS run with COCOINDEX_CODE_DAEMON_SUPERVISED=1 so it never spawns
            // a workspace-jailed daemon onto the shared ~/.cocoindex_code/daemon.sock.
            await this.ensureCocoIndexDaemon?.();
        }
        const childEnvironment: NodeJS.ProcessEnv = {
            ...(isSandboxed &&
                server === MCP_SERVER_COCOINDEX && {
                    HF_HUB_OFFLINE: "1",
                    TRANSFORMERS_OFFLINE: "1"
                }),
            ...this.gatewayEnv,
            // The role-scoped environment is applied last so one role's identity and
            // coordinator always win over the gateway's shared defaults.
            ...this.spec.env,
            ...(isSandboxed &&
                server === MCP_SERVER_COCOINDEX && {
                    COCOINDEX_CODE_DAEMON_SUPERVISED: "1"
                })
        };
        for (const secretName of [
            ...KEYCHAIN_SECRET_NAMES,
            "OPENAI_ADMIN_KEY",
            "OPENLIT_OTLP_API_KEY",
            CHATGPT_MCP_POOL_TOKEN_ENV,
            CHATGPT_MCP_POOL_PORT_ENV
        ]) {
            delete childEnvironment[secretName];
        }
        return childEnvironment;
    }

    private async transportBackend(
        client: Transport,
        closeServer: () => Promise<void>,
        failureMessage: string,
        commandTimeoutMs?: (tool: string) => number | undefined,
        hostedRecovery?: CommandsServer["hostedRecovery"]
    ): Promise<LiveBackend> {
        let closing: Promise<void> | undefined;
        const close = (): Promise<void> => {
            closing ??= (async () => {
                try {
                    await closeServer();
                } finally {
                    await client.close();
                }
            })();
            return closing;
        };
        const sendToClient = async (message: unknown): Promise<void> => {
            try {
                await client.send(message as JSONRPCMessage);
            } catch {
                this.handleBackendExit(live, failureMessage);
                try {
                    await close();
                } catch {
                    // The original send failure already initiated backend cleanup.
                }
            }
        };
        const live: LiveBackend = {
            ...(commandTimeoutMs && { commandTimeoutMs }),
            ...(hostedRecovery && { hostedRecovery }),
            send: (message) => {
                if (closing) return;
                void sendToClient(message);
            },
            close,
            kill: () => {
                void close().catch(() => {});
            }
        };
        assignTransportCallbacks(client, {
            onmessage: (message) => this.handleBackendMessage(live, message as unknown as JsonRecord),
            // The in-memory transport reports its close through the SDK's transport
            // contract (`onclose`), not through the DOM event API: it invokes the
            // callback when either side of the linked pair closes.
            onclose: () => {
                if (closing) return;
                this.handleBackendExit(live, failureMessage);
                void close().catch(() => {});
            }
        });
        try {
            await client.start();
            return live;
        } catch (error) {
            await close();
            throw error;
        }
    }

    private async spawnLiveBackend(): Promise<LiveBackend> {
        this.spawns += 1;
        if (this.spec.kind === WORKSPACE_GOAL_BACKEND_KIND) {
            const control = this.workspaceControl;
            if (!control) throw new Error("Workspace control is unavailable.");
            const context: WorkspaceGoalOperationsContext = {
                role: this.spec.role,
                control,
                conversationKey: chatgptConversationKey,
                conversationIdentity: chatgptConversationIdentity,
                continuationWidget: true,
                ...(this.isExternalSwitching && { isWorkspaceChanging: this.isExternalSwitching }),
                ...(this.inspectScopeActivity && { inspectScopeActivity: this.inspectScopeActivity }),
                ...(this.commandsScheduler && {
                    observeWorkspaceRevision: (workspace: string, signal: AbortSignal, excludedInputs: readonly ExcludedInput[]) =>
                        observeCommandWorkspaceRevision(workspace, signal, true, excludedInputs)
                }),
                ...(this.browserDriver &&
                    control.browserTabs && {
                        browserDriver: this.browserDriver,
                        requestGoalEnrollment: requestGoalTabEnrollment.bind(undefined, {
                            enrollments: control.browserTabs,
                            driver: this.browserDriver
                        })
                    })
            };
            const cli = createWorkspaceGoalOperations(context);
            const transport = new StreamableHTTPClientTransport(new URL("http://autodev-workspace-goals.local/mcp"), {
                fetch: (input, init) => cli.fetch(init === undefined && input instanceof Request ? input : new Request(input, init))
            });
            return this.transportBackend(transport, async () => {}, "Workspace goal Incur transport closed");
        }
        if (this.spec.kind === WORKSPACE_CONTROL_BACKEND_KIND) {
            if (!this.workspaceControl) throw new Error("Workspace control is unavailable.");
            const cli = createWorkspaceControlOperations({
                role: this.spec.role,
                tools: this.spec.tools,
                control: this.workspaceControl,
                conversationKey: chatgptConversationKey,
                conversationIdentity: chatgptConversationIdentity,
                ...(this.isExternalSwitching && {
                    isWorkspaceChanging: this.isExternalSwitching
                }),
                ...(this.inspectScopeActivity && {
                    inspectScopeActivity: this.inspectScopeActivity
                }),
                changeWorkspace: this.changeExternalWorkspace ?? (() => Promise.reject(new Error("Workspace switching is unavailable."))),
                ...(this.browserDriver && {
                    browserDriver: this.browserDriver
                })
            });
            const transport = new StreamableHTTPClientTransport(new URL("http://autodev-workspace-control.local/mcp"), {
                fetch: (input, init) => cli.fetch(init === undefined && input instanceof Request ? input : new Request(input, init))
            });
            return this.transportBackend(transport, async () => {}, "Workspace control Incur transport closed");
        }
        if (this.spec.kind === "remote") {
            // The credential refusal names the server the operator declared,
            // not the pool's route key, which is a gateway internal.
            const transport = createRemoteMcpTransport(this.spec, this.spec.server, this.secretEnv);
            let isClosed = false;
            const sendQueue = createSerialQueue();
            const live: LiveBackend = {
                setProtocolVersion: (version) => {
                    transport.setProtocolVersion(version);
                },
                send: (message) => {
                    if (isClosed) return;
                    void sendQueue(async () => {
                        if (isClosed) return;
                        try {
                            await transport.send(message as JSONRPCMessage);
                        } catch (error) {
                            const messageId =
                                isRecord(message) && (typeof message.id === "string" || typeof message.id === "number") ? String(message.id) : null;
                            if (messageId) {
                                const entry = this.pending.get(messageId);
                                if (entry && entry.backend === live) {
                                    if (entry.createsTask) this.uncertainTaskBackend = live;
                                    this.removePending(entry);
                                    entry.resolve(errorResponse(entry.clientId, remoteTransportErrorMessage(error)));
                                }
                            }
                        }
                    });
                },
                close: async () => {
                    if (isClosed) return;
                    isClosed = true;
                    await didSettleWithin(transport.terminateSession(), 300);
                    try {
                        await transport.close();
                    } catch {
                        // Closing the remote transport is best-effort after termination.
                    }
                },
                kill: () => {
                    void live.close();
                }
            };
            assignTransportCallbacks(transport, {
                onmessage: (message) => {
                    this.handleBackendMessage(live, publicRemoteMcpMessage(message) as unknown as JsonRecord);
                },
                onerror: () => {
                    /*
        Surface errors through pending requests rather than leaking URLs/headers.
        */
                },
                onclose: () => {
                    if (isClosed) {
                        return;
                    }

                    isClosed = true;
                    this.handleBackendExit(live, `Remote MCP "${this.name}" closed`);
                }
            });
            return live;
        }

        const childEnvironment = await this.buildLocalChildEnv();
        if (this.spec.server === MCP_SERVER_COMMANDS && this.commandsScheduler) {
            const [{ resolveCommandsScope, startCommandsServer }, { effectiveCommands }] = await Promise.all([
                import("./commands-main.ts"),
                import("./commands-server.ts")
            ]);
            const resolved = resolveCommandsScope({
                moduleDirectory: import.meta.dirname,
                env: childEnvironment,
                args: this.spec.args
            });
            const effective = effectiveCommands(resolved);
            const [client, server] = InMemoryTransport.createLinkedPair();
            const goals = this.workspaceControl?.goals;
            const running = await startCommandsServer(resolved, server, {
                scheduler: this.commandsScheduler,
                environment: childEnvironment,
                ...(goals && {
                    beginWorkspaceCommand: goals.beginWorkspaceCommand,
                    allowGoalObservation(commandId) {
                        try {
                            const definition = effective.get(commandId);
                            if (definition?.coalescing === "verified_inputs") return true;
                            return (
                                definition !== undefined &&
                                definition.executionClass !== "dependency_install" &&
                                isGoalEvidenceCommand(commandId) &&
                                goals.hasActiveGoalForWorkspace(resolved.workspace)
                            );
                        } catch {
                            return false;
                        }
                    }
                })
            });
            return this.transportBackend(
                client,
                () => running.close(),
                "Commands transport closed",
                (tool) => effective.get(tool)?.timeoutMs,
                running.server.hostedRecovery
            );
        }
        const child = spawn(this.spec.command, this.spec.args, {
            cwd: this.spec.cwd,
            env: childEnvironment,
            detached: process.platform !== "win32",
            stdio: ["pipe", "pipe", "pipe"]
        });
        const lines: Interface = createInterface({ input: child.stdout! });
        let isClosed = false;
        const live: LiveBackend = {
            send: (message) => {
                if (isClosed || !child.stdin || child.stdin.destroyed) return;
                child.stdin.write(`${JSON.stringify(message)}\n`);
            },
            close: async () => {
                if (isClosed) return;
                isClosed = true;
                lines.close();
                await didStopChild(child, {
                    termGraceMs: PROCESS_KILL_GRACE_MS,
                    killGraceMs: 1000,
                    group: true
                });
            },
            kill: () => {
                if (isClosed) return;
                isClosed = true;
                lines.close();
                signalChild(child, "SIGKILL", true);
            }
        };
        lines.on("line", (line) => {
            this.handleBackendMessage(live, parseJson(line));
        });
        // Capture a bounded prefix while draining stderr for every managed backend.
        // Only fixed classifications leave this process; raw stderr can contain secrets.
        let startupStderr = "";
        const isXacpx = this.spec.server === MCP_SERVER_XACPX;
        child.stderr?.on("data", (chunk: Buffer) => {
            const remaining = MCP_STARTUP_STDERR_LIMIT - startupStderr.length;
            if (remaining > 0) startupStderr += chunk.subarray(0, remaining).toString("utf8");
        });
        child.once("error", (error) => {
            if (isClosed) {
                return;
            }

            isClosed = true;
            lines.close();
            this.handleBackendExit(live, `External MCP backend "${this.name}" failed to start; ${describeMcpBackendStartupFailure(error.message)}`);
        });
        child.once("close", (code, signal) => {
            if (isClosed) {
                return;
            }

            isClosed = true;
            lines.close();
            let startupFailure = "";
            if (isXacpx && code === 2) {
                startupFailure = `; ${classifyXacpxStartupFailure(startupStderr)}`;
            } else if (code !== 0 && this.live !== live) {
                startupFailure = `; ${describeMcpBackendStartupFailure(startupStderr)}`;
            }
            this.handleBackendExit(live, `External MCP backend "${this.name}" exited (code=${code}, signal=${signal})${startupFailure}`);
        });
        return live;
    }

    /**
  Serve one hosted call to a long approved command through a native task:
  create it (or rejoin the one an identical earlier call from this owner
  created), then wait on its result for what remains of the hosted budget.

  A dropped connection only ends the wait; the task and its result stay with
  the owner for the next identical call. Only an explicit cancellation of the
  call cancels the task (`handleCancellation`).
  */
    private persistHostedResult(index: HostedCommandIndex, backend: LiveBackend, taskId: string, result: JsonRecord): void {
        index.settle(taskId, result);
        const entry = index
            .read()
            .values()
            .find((record) => record.taskId === taskId && record.status === "settled");
        if (entry?.submissionId) backend.hostedRecovery?.acknowledgeHostedTask(entry.submissionId, entry.toolName);
    }

    private rejoinHostedCommand(index: HostedCommandIndex, persisted: DurableHostedCommandEntry, request: HostedCommandRequest): JsonRecord {
        const { backend, toolName, id, goalCommand, signal } = request;
        let recovered = persisted;
        if (["preparing", "creating", "working"].includes(persisted.status)) {
            if (!backend.hostedRecovery) return errorResponse(id, "Hosted native recovery is unavailable.", -32_603);
            const outcome = index.reconcileNative(persisted, backend.hostedRecovery);
            if (outcome.status === "unavailable") {
                return errorResponse(
                    id,
                    "Prior command submission has no verified native task receipt; its outcome is unknown. It was not replayed.",
                    -32_603
                );
            }
            recovered = outcome.entry;
            if (outcome.status === "working") {
                const deadlineMs = backend.commandTimeoutMs?.(toolName);
                return {
                    jsonrpc: "2.0",
                    id,
                    result: hostedCommandRunningResult(
                        toolName,
                        { status: "working", taskId: recovered.taskId, createdAt: recovered.createdAt },
                        {
                            elapsedMs: Math.max(0, Date.now() - recovered.createdAt),
                            ...(outcome.task.statusMessage !== undefined && { phase: outcome.task.statusMessage.slice(0, MAX_TASK_STATUS_MESSAGE) }),
                            ...(deadlineMs !== undefined && { deadlineMs })
                        }
                    )
                };
            }
        }
        if (recovered.status !== "settled" || !recovered.settledResult) {
            return errorResponse(id, "Prior command recovery state is unavailable.", -32_603);
        }
        if (goalCommand?.isGoalWorkspaceRoot) {
            this.reconcileHostedGoalCommands(goalCommand.scope, goalCommand.attempt.expectedGoalId);
        }
        if (recovered.submissionId) backend.hostedRecovery?.acknowledgeHostedTask(recovered.submissionId, toolName);
        if (signal?.aborted) return errorResponse(id, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE);
        index.consume(recovered.key, recovered.taskId);
        return hostedSettledResponse(id, recovered.settledResult, recovered.taskId, recovered.createdAt);
    }

    private prepareHostedCommand(
        index: HostedCommandIndex,
        key: string,
        request: HostedCommandRequest,
        deadlineMs: number
    ): DurableHostedCommandEntry {
        const { backend, toolName, owner, goalCommand } = request;
        const recovery = backend.hostedRecovery;
        if (!recovery) throw new Error("Hosted native admission identity unavailable.");
        const submissionId = randomUUID();
        const createdAt = Date.now();
        const preparation: DurableHostedCommandEntry = {
            key,
            owner,
            toolName,
            taskId: "",
            submissionId,
            createdAt,
            expiresAt: createdAt + deadlineMs + HOSTED_TERMINAL_RETENTION_MS,
            status: "preparing",
            preparationOwner: { pid: process.pid, start: observeCurrentOwnerStart() },
            ...(goalCommand?.isGoalWorkspaceRoot &&
                isGoalEvidenceCommand(toolName) && {
                    goalAdmission: {
                        goalId: goalCommand.attempt.expectedGoalId,
                        scopeDigest: goalBindingDigests(goalCommand.scope).scope
                    }
                })
        };
        index.upsert(preparation);
        const intent: DurableHostedCommandEntry = { ...preparation, status: "creating" };
        try {
            recovery.prepareHostedSubmission(submissionId, toolName);
            index.upsert(intent);
        } catch (error) {
            // No native request has been sent. Preserve an explicit
            // non-admission receipt even when preparation failed.
            recovery.rejectHostedSubmission(submissionId);
            const retained = index.read().get(key);
            if (retained?.status === "preparing") {
                index.settlePreparation(preparation);
                recovery.acknowledgeHostedTask(submissionId, toolName);
            }
            throw error;
        }
        return intent;
    }

    private async createHostedCommandTask(
        index: HostedCommandIndex,
        key: string,
        request: HostedCommandRequest
    ): Promise<HostedCommandCreationOutcome> {
        const { backend, toolName, parameters, id, sessionId, owner, invocation, goalCommand, changeCapture } = request;
        // No native dispatch may occur before durable preparation and authorization.
        if (!this.canCreateTask()) return { kind: "reply", response: errorResponse(id, "Backend task retention capacity unavailable") };
        if (!backend.hostedRecovery) return { kind: "reply", response: errorResponse(id, "Hosted native admission identity unavailable.", -32_603) };
        const deadlineMs = backend.commandTimeoutMs?.(toolName) ?? 900_000;
        const intent = this.prepareHostedCommand(index, key, request, deadlineMs);
        const created = await this.sendRawRequest(
            backend,
            TOOL_CALL_METHOD,
            { ...parameters, task: {} },
            id,
            sessionId,
            this.toolCallTimeoutMs,
            owner,
            undefined,
            undefined,
            invocation,
            goalCommand,
            changeCapture ?? undefined,
            intent.submissionId
        );
        const receipt = CreateTaskResultSchema.safeParse(created.result);
        if (!receipt.success) {
            // A validated invalid-arguments response is a pre-admission rejection.
            // Retain all ambiguous acknowledgements until independently reconciled.
            if (isRecord(created.error) && created.error.code === -32_602) {
                const rejected = index.reconcileNative(intent, backend.hostedRecovery);
                if (rejected.status === "settled") index.consume(key, rejected.entry.taskId);
            }
            return { kind: "reply", response: created };
        }
        const taskId = receipt.data.task.taskId;
        if (taskId !== intent.submissionId?.replaceAll("-", "")) throw new Error("Hosted native task identity did not match submission.");
        const pin = this.taskPins.get(taskId);
        if (!pin) return { kind: "reply", response: errorResponse(id, "Backend task creation unavailable", -32_603) };
        index.upsert({
            ...intent,
            taskId,
            createdAt: pin.createdAt,
            expiresAt: pin.createdAt + deadlineMs + HOSTED_TERMINAL_RETENTION_MS,
            status: "working"
        });
        this.hostedCommandTasks.set(key, taskId);
        return { kind: "created", taskId, pin };
    }

    private async hostedCommandCall(request: HostedCommandRequest): Promise<JsonRecord> {
        const { backend, toolName, parameters, id, owner, changeCapture } = request;
        const index = this.hostedIndex();
        if (!index) throw new Error("Hosted command recovery index is unavailable.");
        const startedAt = performance.now();
        const key = hostedCommandRejoinKey(owner, toolName, parameters.arguments);
        const discardRejoinCapture = () => {
            if (!changeCapture || changeCapture.handedOff) return;
            changeCapture.handedOff = true;
            abortChangeAttributionCapture(changeCapture);
        };
        this.pruneTaskPins();
        const taskId = this.hostedCommandTasks.get(key);
        const pin = taskId === undefined ? undefined : this.taskPins.get(taskId);
        if (taskId && pin?.backend === backend && pin.owner === owner && pin.status !== "cancelled") {
            discardRejoinCapture();
            return this.waitHostedCommand(index, key, request, { taskId, pin, startedAt });
        }
        this.hostedCommandTasks.delete(key);
        // Concurrent callers join creation even while its write-ahead record exists.
        let creation = this.hostedCommandCreations.get(key);
        if (creation) {
            discardRejoinCapture();
        } else {
            const persisted = index.read().get(key);
            if (persisted) {
                discardRejoinCapture();
                if (persisted.owner !== owner || persisted.toolName !== toolName)
                    return errorResponse(id, "Hosted command recovery identity mismatch.", -32_603);
                return this.rejoinHostedCommand(index, persisted, request);
            }
            creation = this.createHostedCommandTask(index, key, request);
            this.hostedCommandCreations.set(key, creation);
        }
        let outcome: HostedCommandCreationOutcome;
        try {
            outcome = await creation;
        } finally {
            if (this.hostedCommandCreations.get(key) === creation) this.hostedCommandCreations.delete(key);
        }
        if (outcome.kind === "reply") return outcome.response;
        return this.waitHostedCommand(index, key, request, { taskId: outcome.taskId, pin: outcome.pin, startedAt });
    }

    private async waitHostedCommand(
        index: HostedCommandIndex,
        key: string,
        request: HostedCommandRequest,
        run: {
            readonly taskId: string;
            readonly pin: TaskPin;
            readonly startedAt: number;
        }
    ): Promise<JsonRecord> {
        const { backend, toolName, id, sessionId, owner, signal } = request;
        const { taskId, pin, startedAt } = run;
        const budget = new AbortController();
        const remainingMs = this.hostedResponseBudgetMs - (performance.now() - startedAt);
        const timer = setTimeout(() => budget.abort(), Math.max(0, remainingMs));
        timer.unref();
        try {
            const waitSignal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
            const reply = await this.sendRawRequest(
                backend,
                TASK_RESULT_METHOD,
                { taskId },
                id,
                sessionId,
                commandRequestTimeout(this.toolCallTimeoutMs, backend.commandTimeoutMs?.(toolName)),
                owner,
                waitSignal,
                pin
            );
            if (budget.signal.aborted && !signal?.aborted) {
                const deadlineMs = backend.commandTimeoutMs?.(toolName);
                return {
                    jsonrpc: "2.0",
                    id,
                    result: hostedCommandRunningResult(
                        toolName,
                        { status: "working", taskId, createdAt: pin.createdAt },
                        {
                            elapsedMs: Date.now() - pin.createdAt,
                            ...(pin.statusMessage !== undefined && { phase: pin.statusMessage }),
                            ...(deadlineMs !== undefined && { deadlineMs })
                        }
                    )
                };
            }
            if (signal?.aborted || !isRecord(reply.result)) return reply;
            await pin.changeCaptureSettlement;
            // Persist settlement before consuming the delivery mapping.
            this.persistHostedResult(index, backend, taskId, reply.result);
            if (signal?.aborted) return reply;
            this.hostedCommandTasks.delete(key);
            index.consume(key, taskId);
            return hostedSettledResponse(id, reply.result, taskId, pin.createdAt);
        } finally {
            clearTimeout(timer);
        }
    }

    private sendRawRequest(
        backend: LiveBackend,
        method: string,
        parameters: unknown,
        clientId: JsonRpcId,
        sessionId: string | null,
        timeoutMs: number,
        taskOwnerId: string | null = null,
        signal?: AbortSignal,
        expectedTaskPin?: TaskPin,
        taskInvocation?: GatewayInvocation,
        goalCommand?: GoalCommandObservation,
        changeCapture?: PendingChangeAttribution,
        hostedSubmissionId?: string
    ): Promise<JsonRecord> {
        if (signal?.aborted) return Promise.resolve(errorResponse(clientId, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE));
        const createsTask = method === TOOL_CALL_METHOD && isRecord(parameters) && parameters.task !== undefined;
        if (createsTask && !this.canCreateTask()) {
            return Promise.resolve(errorResponse(clientId, "Backend task retention capacity unavailable"));
        }
        const taskId = isRecord(parameters) && typeof parameters.taskId === "string" ? parameters.taskId : undefined;
        // Recheck ownership after the asynchronous backend startup. An
        // admitted handle must never be sent to a replacement backend, and
        // an expired/reused ID cannot authorize a different task's reply.
        let taskPin: TaskPin | undefined;
        if (method !== TASK_LIST_METHOD && method.startsWith("tasks/")) {
            this.pruneTaskPins();
            taskPin = taskId === undefined ? undefined : this.taskPins.get(taskId);
            if (!taskPin || taskPin !== expectedTaskPin || taskPin.backend !== backend || taskPin.owner !== taskOwnerId)
                return Promise.resolve(errorResponse(clientId, TASK_NOT_FOUND_MESSAGE));
        }
        const internalId = `pool:${++this.nextInternalId}`;
        if (hostedSubmissionId !== undefined) {
            if (!createsTask || !backend.hostedRecovery) throw new Error("Hosted native submission registration unavailable.");
            backend.hostedRecovery.registerHostedSubmission(internalId, hostedSubmissionId);
        }
        const meta = isRecord(parameters) && isRecord(parameters._meta) ? parameters._meta : null;
        const progressToken = ProgressTokenSchema.safeParse(meta?.progressToken);
        const forwardedParameters =
            progressToken.success && isRecord(parameters) ? { ...parameters, _meta: { ...meta, progressToken: internalId } } : parameters;
        return new Promise<JsonRecord>((resolve, reject) => {
            const timer = setTimeout(() => {
                const entry = this.pending.get(internalId);
                if (!entry) return;
                this.removePending(entry);
                if (entry.createsTask && !entry.hostedSubmissionId) this.uncertainTaskBackend = backend;
                if (!entry.cancelled) {
                    backend.send({
                        jsonrpc: "2.0",
                        method: CANCELLED_NOTIFICATION_METHOD,
                        params: { requestId: internalId, reason: "timeout" }
                    });
                }
                resolve(errorResponse(clientId, "External MCP request timed out"));
                // If no other calls are active, recycle a backend that timed out so a
                // wedged server does not poison subsequent requests.
                this.pruneTaskPins();
                if (this.live !== backend || this.pending.size > 0 || this.taskPins.size > 0 || this.uncertainTaskBackend !== null) {
                    return;
                }

                this.live = null;
                this.cachedInitialize = null;
                this.cachedTools = null;
                void backend.close().catch(() => {});
            }, timeoutMs);
            timer.unref();
            const onAbort = () => {
                const entry = this.pending.get(internalId);
                if (entry) this.cancelPending(entry);
            };
            this.pending.set(internalId, {
                backend,
                internalId,
                clientId,
                sessionId,
                method,
                createsTask,
                ...(hostedSubmissionId !== undefined && { hostedSubmissionId }),
                ...(taskId !== undefined && { taskId }),
                ...(taskPin !== undefined && { taskPin }),
                ...(createsTask && taskInvocation && { taskInvocation }),
                ...(createsTask && goalCommand && { goalCommand }),
                ...(createsTask && changeCapture && { changeCapture }),
                taskOwner: taskOwnerId,
                ...(progressToken.success && { progressToken: progressToken.data }),
                timer,
                detachAbort: () => signal?.removeEventListener("abort", onAbort),
                cancelled: false,
                resolve,
                reject
            });
            signal?.addEventListener("abort", onAbort, { once: true });
            backend.send({
                jsonrpc: "2.0",
                id: internalId,
                method,
                ...(forwardedParameters !== undefined && {
                    params: forwardedParameters
                })
            });
        });
    }

    private ensureStarted(): Promise<LiveBackend> {
        if (this.closing) return Promise.reject(new Error("Backend pool is shutting down"));
        if (this.live) {
            this.clearIdleTimer();
            return Promise.resolve(this.live);
        }
        if (this.starting) return this.starting;
        const startPromise = (async (): Promise<LiveBackend> => {
            const backend = await this.spawnLiveBackend();
            try {
                const initResp = await this.sendRawRequest(
                    backend,
                    "initialize",
                    {
                        protocolVersion: LATEST_PROTOCOL_VERSION,
                        capabilities: {},
                        clientInfo: {
                            name: "autodev-chatgpt-backend-pool",
                            version: "1.0.0"
                        }
                    },
                    0,
                    null,
                    this.requestTimeoutMs
                );
                if (initResp.error || !isRecord(initResp.result)) {
                    throw new Error(
                        isRecord(initResp.error) && typeof initResp.error.message === "string"
                            ? initResp.error.message
                            : `Backend "${this.name}" failed initialize`
                    );
                }
                const backendProtocol = initResp.result.protocolVersion;
                if (typeof backendProtocol !== "string" || !SUPPORTED_PROTOCOL_VERSIONS.includes(backendProtocol)) {
                    throw new Error("Backend negotiated an unsupported MCP protocol version");
                }
                backend.setProtocolVersion?.(backendProtocol);
                const rawCaps = isRecord(initResp.result.capabilities) ? initResp.result.capabilities : {};
                const instructions =
                    this.spec.kind === WORKSPACE_CONTROL_BACKEND_KIND &&
                    typeof initResp.result.instructions === "string" &&
                    initResp.result.instructions.trim().length > 0
                        ? initResp.result.instructions
                        : undefined;
                this.cachedInitialize = {
                    serverInfo: initResp.result.serverInfo ?? {
                        name: this.name,
                        version: "1.0.0"
                    },
                    capabilities: {
                        tools: isRecord(rawCaps.tools) ? rawCaps.tools : {},
                        ...(isRecord(rawCaps.tasks) && { tasks: rawCaps.tasks }),
                        ...(this.hasApprovedUiResource() && isRecord(rawCaps.resources) && { resources: {} })
                    },
                    ...(instructions !== undefined && { instructions })
                };
                if (this.discoveryCache && this.discoveryKey) {
                    this.discoveryCache.publishInit(this.discoveryKey, {
                        serverInfo: this.cachedInitialize.serverInfo,
                        capabilities: this.cachedInitialize.capabilities,
                        ...(this.cachedInitialize.instructions !== undefined && {
                            instructions: this.cachedInitialize.instructions
                        }),
                        fetchRawTools: async () => this.fetchRawTools(await this.ensureStarted())
                    });
                }
                backend.send({
                    jsonrpc: "2.0",
                    method: "notifications/initialized"
                });
                // Publish `this.live` only AFTER handshake and cachedInitialize are ready
                // so concurrent callers coalesce onto `this.starting` instead of racing.
                this.live = backend;
                this.armIdleTimer();
                return backend;
            } catch (error) {
                if (this.live === backend) this.live = null;
                this.cachedInitialize = null;
                this.cachedTools = null;
                try {
                    await backend.close();
                } catch {
                    // Preserve the startup error after best-effort backend cleanup.
                }
                throw error;
            }
        })();
        this.starting = startPromise;
        void afterSettled(startPromise, () => {
            if (this.starting === startPromise) this.starting = null;
        });
        return startPromise;
    }

    private filterAllowedTools(rawTools: readonly unknown[]): unknown[] {
        // Review stores each approved name once; keep the live list in that same form.
        const collected: unknown[] = [];
        const seen = new Set<string>();
        for (const tool of rawTools) {
            if (!isRecord(tool) || typeof tool.name !== "string" || !this.allowed.has(tool.name) || seen.has(tool.name)) continue;
            seen.add(tool.name);
            collected.push(tool);
        }
        return collected;
    }

    private async fetchRawTools(backend: LiveBackend): Promise<unknown[]> {
        const collected: unknown[] = [];
        const seenCursors = new Set<string>();
        const collectPage = async (cursor?: string): Promise<void> => {
            const response = await this.sendRawRequest(backend, TOOLS_LIST_METHOD, cursor ? { cursor } : {}, 0, null, this.requestTimeoutMs);
            if (response.error || !isRecord(response.result)) {
                throw new Error(
                    isRecord(response.error) && typeof response.error.message === "string"
                        ? response.error.message
                        : `Backend "${this.name}" failed tools/list`
                );
            }
            if (Array.isArray(response.result.tools)) {
                collected.push(...response.result.tools);
            }
            const next = typeof response.result.nextCursor === "string" ? response.result.nextCursor : undefined;
            if (!next) return;
            if (seenCursors.has(next)) throw new Error(`Backend "${this.name}" repeated a tool discovery cursor`);
            seenCursors.add(next);
            await collectPage(next);
        };
        await collectPage();
        return collected;
    }

    private ensureSharedInitialize(): Promise<CachedInitialize> {
        return this.discoveryCache!.getOrComputeInit(this.discoveryKey!, async () => {
            await this.ensureStarted();
            return {
                serverInfo: this.cachedInitialize!.serverInfo,
                capabilities: this.cachedInitialize!.capabilities,
                ...(this.cachedInitialize!.instructions !== undefined && {
                    instructions: this.cachedInitialize!.instructions
                }),
                fetchRawTools: async () => this.fetchRawTools(await this.ensureStarted())
            };
        });
    }

    private async fetchFilteredTools(): Promise<unknown[]> {
        if (this.cachedTools !== null) return this.cachedTools;
        if (this.shareDiscovery && this.discoveryCache && this.discoveryKey) {
            const init = await this.ensureSharedInitialize();
            this.cachedInitialize ??= {
                serverInfo: init.serverInfo,
                capabilities: init.capabilities,
                ...(init.instructions !== undefined && {
                    instructions: init.instructions
                })
            };
            const rawTools = await this.discoveryCache.getOrComputeTools(this.discoveryKey, init.fetchRawTools);
            const collected = this.filterAllowedTools(rawTools);
            this.cachedTools = collected;
            return collected;
        }
        if (this.toolsRefreshInFlight) return this.toolsRefreshInFlight;
        const fetchPromise = (async (): Promise<unknown[]> => {
            const backend = await this.ensureStarted();
            const rawTools = await this.fetchRawTools(backend);
            if (this.discoveryCache && this.discoveryKey && this.cachedInitialize) {
                this.discoveryCache.publishInit(this.discoveryKey, {
                    serverInfo: this.cachedInitialize.serverInfo,
                    capabilities: this.cachedInitialize.capabilities,
                    ...(this.cachedInitialize.instructions !== undefined && {
                        instructions: this.cachedInitialize.instructions
                    }),
                    fetchRawTools: async () => this.fetchRawTools(await this.ensureStarted())
                });
                this.discoveryCache.publishTools(this.discoveryKey, rawTools);
            }
            const collected = this.filterAllowedTools(rawTools);
            this.cachedTools = collected;
            return collected;
        })();
        this.toolsRefreshInFlight = fetchPromise;
        void afterSettled(fetchPromise, () => {
            if (this.toolsRefreshInFlight === fetchPromise) this.toolsRefreshInFlight = null;
        });
        return fetchPromise;
    }

    private hasApprovedUiResource(): boolean {
        return (
            (this.spec.kind === WORKSPACE_CONTROL_BACKEND_KIND && hasGoalUiResource(this.allowed)) ||
            (this.spec.kind === WORKSPACE_GOAL_BACKEND_KIND && this.allowed.has("set_goal"))
        );
    }

    /**
  A remote backend is shared by every session of its role and has no
  workspace of its own, so the caller's own grant is its authority: a local
  surface requires a session grant for the server's role, a published
  surface a conversation authorized for that role. A static registration
  alone never confers execution authority over a remote backend.
    */
    private remoteAuthorizationFailure(message: JsonRecord): string | null {
        if (this.spec.kind !== "remote") return null;
        const role = this.spec.role;
        const parameters = isRecord(message.params) ? message.params : {};
        const meta = isRecord(parameters._meta) ? parameters._meta : {};
        if (this.name.startsWith("local.")) {
            const admission = this.admission;
            if (!admission) return `${this.spec.server} needs gateway admission, which is not configured`;
            const claims = verifySessionGrant(admission.secret, meta[SESSION_GRANT_META_KEY]);
            if (!claims) return `${this.spec.server} needs a valid AutoDev session grant (_meta "${SESSION_GRANT_META_KEY}").`;
            if (claims.role !== role) return `This session's grant is for the ${claims.role} role, not ${role}.`;
            return null;
        }
        const conversationKey = chatgptConversationKey(meta);
        if (!conversationKey) {
            return `${this.spec.server} requires a platform conversation identity (_meta "${CHATGPT_CONVERSATION_META_KEY}").`;
        }
        const claims = this.admission?.resolveExternal?.(conversationKey, role) ?? null;
        if (!claims) {
            return `External conversation ${conversationKey} (role ${role}) is not authorized for a workspace.`;
        }
        if (claims.role !== role) return `This conversation's grant is for the ${claims.role} role, not ${role}.`;
        return null;
    }

    /**
  Include task execution and result retention, not just pending RPCs.
  */
    /**
Static UI resources are served only by the gateway-owned workspace
controller; never relay resource operations to arbitrary backends.
*/
    private isApprovedResourceMethod(method: unknown): boolean {
        return (
            this.hasApprovedUiResource() &&
            typeof method === "string" &&
            ["resources/list", "resources/templates/list", "resources/read"].includes(method)
        );
    }

    private isApprovedMethod(method: unknown, hasApprovedResourceMethod: boolean): boolean {
        return typeof method === "string" && (hasApprovedResourceMethod || CLIENT_METHODS.has(method));
    }

    private handleCancelledNotification(message: JsonRecord, sessionId: string | null, ownerOverride: string | undefined): void {
        const parsed = CancelledNotificationSchema.safeParse(message);
        if (sessionId && parsed.success && parsed.data.params.requestId !== undefined) {
            this.handleCancellation(sessionId, parsed.data.params.requestId, ownerOverride);
        }
    }

    private remoteAuthorizationRefusal(method: string, message: JsonRecord): string | null {
        if (method !== TOOL_CALL_METHOD && !method.startsWith("tasks/")) return null;
        return this.remoteAuthorizationFailure(message);
    }

    private async handleInitialize(id: JsonRpcId, message: JsonRecord): Promise<JsonRecord> {
        const requestedProtocol =
            isRecord(message.params) && typeof message.params.protocolVersion === "string" ? message.params.protocolVersion : undefined;
        // Match the SDK server's negotiation contract. The pool terminates
        // the client and backend handshakes separately; pinning either to an
        // old revision prevents native Tasks negotiation.
        const negotiatedProtocol =
            requestedProtocol && SUPPORTED_PROTOCOL_VERSIONS.includes(requestedProtocol) ? requestedProtocol : LATEST_PROTOCOL_VERSION;
        if (!this.cachedInitialize) {
            try {
                if (this.shareDiscovery) {
                    const init = await this.ensureSharedInitialize();
                    this.cachedInitialize = {
                        serverInfo: init.serverInfo,
                        capabilities: init.capabilities,
                        ...(init.instructions !== undefined && {
                            instructions: init.instructions
                        })
                    };
                } else {
                    await this.ensureStarted();
                }
            } catch (error) {
                return errorResponse(id, error instanceof Error ? error.message : "Backend failed to start");
            }
        }
        const init = this.cachedInitialize!;
        return {
            jsonrpc: "2.0",
            id,
            result: {
                protocolVersion: negotiatedProtocol,
                serverInfo: init.serverInfo,
                capabilities: init.capabilities,
                ...(init.instructions !== undefined && {
                    instructions: init.instructions
                })
            }
        };
    }

    private async handleToolsList(id: JsonRpcId): Promise<JsonRecord> {
        try {
            const tools = await this.fetchFilteredTools();
            return { jsonrpc: "2.0", id, result: { tools } };
        } catch (error) {
            return errorResponse(id, error instanceof Error ? error.message : "Failed to list MCP tools");
        }
    }

    private async handleApprovedResourceMethod(
        id: JsonRpcId,
        method: string,
        message: JsonRecord,
        sessionId: string | null,
        signal: AbortSignal | undefined
    ): Promise<JsonRecord> {
        const parameters = isRecord(message.params) ? message.params : {};
        if (method === "resources/read" && parameters.uri !== GOAL_UI_URI) return errorResponse(id, "MCP resource is not externally approved");
        if (parameters.cursor !== undefined) return errorResponse(id, "Invalid resource cursor", -32_602);
        if (method === "resources/templates/list") return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
        this.activeCalls += 1;
        this.clearIdleTimer();
        try {
            const backend = await this.ensureStarted();
            if (!isRecord(this.cachedInitialize?.capabilities.resources)) return errorResponse(id, "Approved UI resource is unavailable");
            const response = await this.sendRawRequest(
                backend,
                method,
                method === "resources/read" ? { uri: GOAL_UI_URI } : {},
                id,
                sessionId,
                this.requestTimeoutMs,
                null,
                signal
            );
            if (response.error) return response;
            // Never publish unreviewed resource descriptors or dynamic content,
            // even if the gateway-owned controller registers more resources later.
            return method === "resources/list"
                ? this.approvedResourceListResponse(id, response.result)
                : this.approvedResourceContentResponse(id, response.result);
        } catch (error) {
            return errorResponse(id, error instanceof Error ? error.message : "Failed to read approved UI resource");
        } finally {
            this.activeCalls = Math.max(0, this.activeCalls - 1);
            this.armIdleTimer();
        }
    }

    private approvedResourceListResponse(id: JsonRpcId, result: unknown): JsonRecord {
        const parsed = ListResourcesResultSchema.safeParse(result);
        if (!parsed.success || parsed.data.nextCursor !== undefined) return errorResponse(id, "Invalid static resource catalogue");
        const resources = parsed.data.resources.filter((resource) => resource.uri === GOAL_UI_URI && resource.mimeType === GOAL_UI_MIME);
        if (resources.length !== 1) return errorResponse(id, "Approved UI resource is unavailable");
        return { jsonrpc: "2.0", id, result: { resources } };
    }

    private approvedResourceContentResponse(id: JsonRpcId, result: unknown): JsonRecord {
        const parsed = ReadResourceResultSchema.safeParse(result);
        const item = parsed.success && parsed.data.contents.length === 1 ? parsed.data.contents[0] : undefined;
        if (!item || item.uri !== GOAL_UI_URI || item.mimeType !== GOAL_UI_MIME || !("text" in item) || item.text !== GOAL_UI_HTML)
            return errorResponse(id, "Unexpected static UI resource content");
        return { jsonrpc: "2.0", id, result: { contents: [item] } };
    }

    private async handleToolCall(options: {
        readonly id: JsonRpcId;
        readonly message: JsonRecord;
        readonly sessionId: string | null;
        readonly signal: AbortSignal | undefined;
        readonly owner: string | null;
        readonly correlation: McpToolCallCorrelation | undefined;
        readonly goalCommand: GoalCommandObservation | undefined;
        readonly changeCapture: PendingChangeAttribution | null | undefined;
    }): Promise<JsonRecord | null> {
        const { id, message, sessionId, signal, owner, goalCommand } = options;
        let correlation = options.correlation;
        const parameters = isRecord(message.params) ? message.params : null;
        const toolName = parameters?.name;
        const conversation = this.chatgptSessions ? chatgptConversationKey(parameters?._meta) : null;
        if (typeof toolName !== "string" || !this.allowed.has(toolName)) {
            await this.recordDeniedToolCall(correlation, conversation, toolName, parameters);
            return errorResponse(id, "Tool is not enabled for this role");
        }
        let forwardedParameters = parameters;
        const graphWorkspace = this.spec.kind === "stdio" && this.spec.server === MCP_SERVER_CODEGRAPHCONTEXT ? this.spec.cwd : undefined;
        if (graphWorkspace !== undefined) {
            try {
                forwardedParameters = {
                    ...parameters,
                    arguments: scopedCodeGraphArguments(graphWorkspace, toolName, parameters?.arguments)
                };
            } catch (error) {
                return errorResponse(id, error instanceof Error ? error.message : "Invalid graph scope", -32_602);
            }
        }
        if (owner === null && parameters?.task !== undefined) {
            return errorResponse(id, TASK_OWNER_REQUIRED);
        }
        // External routes are distinct from locally admitted routes. Correlation
        // is observation only: never turn platform metadata into an execution grant.
        const isGoalControlBackend = this.spec.kind === WORKSPACE_CONTROL_BACKEND_KIND || this.spec.kind === WORKSPACE_GOAL_BACKEND_KIND;
        const isGoalMutation = isGoalControlBackend && GOAL_MUTATION_TOOLS.has(toolName);
        correlation = this.toolCallCorrelation(correlation, conversation, toolName, parameters, isGoalMutation);
        const observed = conversation ? this.chatgptSessions?.begin(conversation, correlation?.workspace ?? null) : undefined;
        if (observed) {
            correlation = { ...correlation, sessionId: observed.sessionId };
        }
        const invocation = this.toolInvocation(correlation, toolName);
        this.activeCalls += 1;
        this.clearIdleTimer();
        try {
            let callResult: JsonRecord | undefined;
            const runCall = async (): Promise<ToolCallOutcome> => {
                const { response, outcome } = await this.executeToolCall({
                    id,
                    toolName,
                    parameters,
                    forwardedParameters,
                    graphWorkspace,
                    sessionId,
                    owner,
                    signal,
                    invocation,
                    goalCommand,
                    changeCapture: options.changeCapture,
                    isGoalMutation,
                    isGoalControlBackend
                });
                callResult = response;
                return outcome;
            };
            try {
                const telemetry = await loadSharedTelemetryOrNull();
                await this.observedToolCall(invocation, () =>
                    telemetry
                        ? telemetry.recordToolCallSpan(`${this.name}__${toolName}`, runCall, parameters?._meta, {
                              ...correlation,
                              server: invocation.server,
                              toolName: invocation.tool
                          })
                        : runCall()
                );
            } catch (error) {
                return errorResponse(id, error instanceof Error ? error.message : "External MCP call failed");
            }
            this.publishToolCallObservations({
                conversation,
                toolName,
                parameters,
                invocation,
                callResult
            });
            return callResult ?? errorResponse(id, "External MCP call returned no reply");
        } finally {
            observed?.finish();
            this.activeCalls = Math.max(0, this.activeCalls - 1);
            this.armIdleTimer();
        }
    }

    private toolCallCorrelation(
        correlation: McpToolCallCorrelation | undefined,
        conversation: string | null,
        toolName: string,
        parameters: JsonRecord | null,
        isGoalMutation: boolean
    ): McpToolCallCorrelation | undefined {
        let next = correlation;
        if (this.spec.kind === WORKSPACE_CONTROL_BACKEND_KIND || this.spec.kind === WORKSPACE_GOAL_BACKEND_KIND) {
            const { server, role } = this.spec;
            next = { ...next, server, role };
            if (conversation) {
                next = this.goalControlCorrelation(next, conversation, toolName, isGoalMutation, parameters, role);
            }
        }
        if (this.spec.kind === "remote") {
            // A remote backend's authority is the caller's own grant, verified
            // against this backend's role before the request reaches the
            // vendor, so the gateway's ledger attributes the call to that
            // role like it attributes an admitted local call.
            next = { ...next, role: this.spec.role };
        }
        return next;
    }

    private toolInvocation(correlation: McpToolCallCorrelation | undefined, toolName: string): GatewayInvocation {
        return gatewayInvocation({
            server: correlation?.server ?? ("server" in this.spec ? this.spec.server : this.name),
            tool: toolName,
            role: correlation?.role ?? null,
            workspace: correlation?.workspace ?? null,
            sessionId: correlation?.sessionId ?? null
        });
    }

    private async recordDeniedToolCall(
        correlation: McpToolCallCorrelation | undefined,
        conversation: string | null,
        toolName: unknown,
        parameters: JsonRecord | null
    ): Promise<void> {
        if (!conversation || typeof toolName !== "string") return;
        const deniedObserved = this.chatgptSessions?.begin(conversation, correlation?.workspace ?? null);
        try {
            const telemetry = await loadSharedTelemetryOrNull();
            const deniedCorrelation: McpToolCallCorrelation = {
                ...correlation,
                server: correlation?.server ?? ("server" in this.spec ? this.spec.server : this.name),
                toolName,
                ...(deniedObserved && { sessionId: deniedObserved.sessionId })
            };
            await telemetry?.recordToolCallSpan(
                `${this.name}__${toolName}`,
                () => Promise.resolve({ status: "error", errorType: "denied" }),
                parameters?._meta,
                deniedCorrelation
            );
        } finally {
            deniedObserved?.finish();
        }
    }

    /**
Goal correlation is observation only: it never grants execution and never
changes the tool reply.
*/
    private goalControlCorrelation(
        correlation: McpToolCallCorrelation | undefined,
        conversation: string,
        toolName: string,
        isGoalMutation: boolean,
        parameters: JsonRecord | null,
        role: string
    ): McpToolCallCorrelation | undefined {
        let next = correlation;
        try {
            const binding = this.workspaceControl?.get(conversation, role);
            if (!binding || !this.workspaceControl) return next;
            next = { ...next, workspace: path.basename(binding.workspace) };
            const scope = { conversationKey: conversation, role, ...binding };
            if (GOAL_CONTROL_CONTEXT_TOOLS.has(toolName)) {
                const arguments_ = parameters?.arguments;
                const goalId = goalControlCorrelationId(this.workspaceControl.goals.get(scope), toolName, arguments_);
                next = {
                    ...next,
                    goalId,
                    ...(goalId !== null && { goalCallKind: goalControlCallKind(toolName, arguments_) })
                };
            } else if (isGoalMutation) {
                // Capture the current incarnation only for a current-revision
                // mutation. A successful registration may replace it with the
                // owning result's incarnation after the call settles.
                const current = this.workspaceControl.goals.get(scope);
                const arguments_ = parameters?.arguments;
                const goalId = isRecord(arguments_) && arguments_.expectedRevision === current.revision ? (current.goal?.id ?? null) : null;
                next = { ...next, goalId, goalCallKind: "operation" };
            }
            return next;
        } catch {
            // Goal correlation is best effort and never affects the tool reply.
            return next;
        }
    }

    private publishToolCallObservations(options: {
        readonly conversation: string | null;
        readonly toolName: string;
        readonly parameters: JsonRecord | null;
        readonly invocation: GatewayInvocation;
        readonly callResult: JsonRecord | undefined;
    }): void {
        const { conversation, toolName, parameters, invocation, callResult } = options;
        // The gateway serves every `filesystem` call on every provider, so it
        // observes a SKILL.md read -- delivered or failed -- unless the
        // client's host reports it with the session the gateway cannot see.
        if (callResult && invocation.server === MCP_SERVER_FILESYSTEM) {
            const hasReadFailed = Boolean(callResult.error) || (isRecord(callResult.result) && callResult.result.isError === true);
            void reportGatewaySkillReads(toolName, parameters?.arguments, invocation, hasReadFailed);
        }
        // After a workspace assignment/switch succeeds, immediately publish
        // the newly bound workspace label to the native-session observer.
        if (
            callResult &&
            conversation &&
            this.spec.kind === WORKSPACE_CONTROL_BACKEND_KIND &&
            (toolName === "set_workspace" || toolName === "change_workspace") &&
            !callResult.error &&
            (!isRecord(callResult.result) || callResult.result.isError !== true)
        ) {
            try {
                const updatedBinding = this.workspaceControl?.get(conversation, this.spec.role);
                if (updatedBinding) {
                    this.chatgptSessions?.begin(conversation, path.basename(updatedBinding.workspace))?.finish();
                }
            } catch {
                // Best-effort workspace observation refresh.
            }
        }
    }

    private async executeToolCall(options: {
        readonly id: JsonRpcId;
        readonly toolName: string;
        readonly parameters: JsonRecord | null;
        readonly forwardedParameters: JsonRecord | null;
        readonly graphWorkspace: string | undefined;
        readonly sessionId: string | null;
        readonly owner: string | null;
        readonly signal: AbortSignal | undefined;
        readonly invocation: GatewayInvocation;
        readonly goalCommand: GoalCommandObservation | undefined;
        readonly changeCapture: PendingChangeAttribution | null | undefined;
        readonly isGoalMutation: boolean;
        readonly isGoalControlBackend: boolean;
    }): Promise<{ response: JsonRecord; outcome: ToolCallOutcome }> {
        const {
            id,
            toolName,
            parameters,
            forwardedParameters,
            graphWorkspace,
            sessionId,
            owner,
            signal,
            invocation,
            goalCommand,
            changeCapture,
            isGoalMutation,
            isGoalControlBackend
        } = options;
        if (graphWorkspace !== undefined) this.ensureCodeGraphWorkspace?.(graphWorkspace);
        const graphLease = graphWorkspace === undefined ? undefined : this.acquireCodeGraphReadLease?.(graphWorkspace);
        try {
            if (this.spec.kind === "stdio" && this.spec.command === "/usr/bin/sandbox-exec" && this.spec.server === MCP_SERVER_COCOINDEX) {
                await this.ensureCocoIndexDaemon?.();
            }
            let backend: LiveBackend;
            try {
                backend = await this.ensureStarted();
            } catch (startupError) {
                const message = errorMessage(startupError);
                const offline = this.offlineXacpxStartupResponse(id, toolName, parameters, message);
                if (offline) {
                    return { response: offline, outcome: { status: "ok" } };
                }
                throw startupError;
            }
            if (graphWorkspace !== undefined && toolName !== "list_indexed_repositories") {
                await this.preflightCodeGraphWorkspace(backend, graphWorkspace, toolName, id, sessionId, owner, signal);
            }
            const sendToolCall = (targetBackend: LiveBackend): Promise<JsonRecord> =>
                this.sendRawRequest(
                    targetBackend,
                    TOOL_CALL_METHOD,
                    forwardedParameters,
                    id,
                    sessionId,
                    this.effectiveToolCallTimeoutMs(targetBackend, parameters, toolName),
                    owner,
                    signal,
                    undefined,
                    invocation,
                    goalCommand,
                    changeCapture ?? undefined
                );
            // Only hosted ChatGPT requests carry the tunnel deadline;
            // local clients wait on their own terms.
            const isHostedCommand =
                !this.name.startsWith("local.") &&
                chatgptConversationKey(parameters?._meta) !== null &&
                owner !== null &&
                parameters?.task === undefined &&
                ((backend.commandTimeoutMs?.(toolName) ?? 0) > this.hostedResponseBudgetMs ||
                    this.hostedIndex()
                        ?.read()
                        .has(hostedCommandRejoinKey(owner, toolName, forwardedParameters?.arguments)) === true);
            let response =
                isHostedCommand && forwardedParameters
                    ? await this.hostedCommandCall({
                          backend,
                          toolName,
                          parameters: forwardedParameters,
                          id,
                          sessionId,
                          owner,
                          signal,
                          invocation,
                          ...(goalCommand && { goalCommand }),
                          ...(changeCapture && { changeCapture })
                      })
                    : await sendToolCall(backend);
            response = await this.retryAfterXacpxGenerationLost(response, backend, sendToolCall, signal);
            response = this.offlineXacpxUnavailableResponse(response, id, toolName, parameters);
            this.verifyCodeGraphToolResponse(graphWorkspace, toolName, response, graphLease);
            return {
                response,
                outcome: this.toolCallOutcome(toolName, parameters, response, isGoalMutation, isGoalControlBackend)
            };
        } finally {
            graphLease?.release();
        }
    }

    private offlineXacpxStartupResponse(id: JsonRpcId, toolName: string, parameters: JsonRecord | null, message: string): JsonRecord | null {
        if (this.spec.kind !== "stdio" || this.spec.server !== MCP_SERVER_XACPX || !isXacpxUnavailableText(message)) return null;
        return buildOfflineXacpxReadOnlyResponse(id, toolName, parameters?.arguments, { ...this.gatewayEnv, ...this.spec.env }, message);
    }

    private async preflightCodeGraphWorkspace(
        backend: LiveBackend,
        graphWorkspace: string,
        toolName: string,
        id: JsonRpcId,
        sessionId: string | null,
        owner: string | null,
        signal: AbortSignal | undefined
    ): Promise<void> {
        const preflight = (name: string): Promise<JsonRecord> =>
            this.sendRawRequest(
                backend,
                TOOL_CALL_METHOD,
                {
                    name,
                    arguments: scopedCodeGraphArguments(graphWorkspace, name, {})
                },
                id,
                sessionId,
                this.toolCallTimeoutMs,
                owner,
                signal
            );
        const listing = await preflight("list_indexed_repositories");
        if (listing.error || !didVerifyCodeGraphWorkspaceListing(graphWorkspace, listing.result))
            throw new Error("CodeGraphContext workspace is not indexed or its scope cannot be verified.");
        if (toolName !== "get_repository_stats") return;
        const stats = await preflight("get_repository_stats");
        verifyCodeGraphWorkspaceStats(graphWorkspace, stats.result);
    }

    private effectiveToolCallTimeoutMs(targetBackend: LiveBackend, parameters: JsonRecord | null, toolName: string): number {
        if (parameters?.task !== undefined) return this.toolCallTimeoutMs;
        if (this.spec.kind === "stdio" && this.spec.server === MCP_SERVER_XACPX && XACPX_WATCH_TOOLS.has(toolName)) {
            return Math.max(this.toolCallTimeoutMs, XACPX_WATCH_POOL_TIMEOUT_MS);
        }
        return commandRequestTimeout(this.toolCallTimeoutMs, targetBackend.commandTimeoutMs?.(toolName));
    }

    private async retryAfterXacpxGenerationLost(
        response: JsonRecord,
        backend: LiveBackend,
        sendToolCall: (targetBackend: LiveBackend) => Promise<JsonRecord>,
        signal: AbortSignal | undefined
    ): Promise<JsonRecord> {
        if (
            this.spec.kind !== "stdio" ||
            this.spec.server !== MCP_SERVER_XACPX ||
            signal?.aborted === true ||
            !isXacpxGenerationLostResponse(response)
        ) {
            return response;
        }
        // xacpx-ipc-proxy guarantees ORCHESTRATION_SESSION_GENERATION_LOST
        // is emitted before forwarding to any worker (zero side effects).
        // Recycle the stale xacpx frontend once so existing conversations
        // seamlessly re-register against the active Router generation.
        if (this.live === backend) {
            this.live = null;
            this.cachedInitialize = null;
            this.cachedTools = null;
        }
        try {
            await backend.close();
        } catch {
            // Retry against a fresh backend even if stale transport cleanup fails.
        }
        const freshBackend = await this.ensureStarted();
        return sendToolCall(freshBackend);
    }

    private offlineXacpxUnavailableResponse(response: JsonRecord, id: JsonRpcId, toolName: string, parameters: JsonRecord | null): JsonRecord {
        if (this.spec.kind !== "stdio" || this.spec.server !== MCP_SERVER_XACPX || !isXacpxUnavailableResponse(response)) return response;
        const offline = buildOfflineXacpxReadOnlyResponse(
            id,
            toolName,
            parameters?.arguments,
            { ...this.gatewayEnv, ...this.spec.env },
            "Router has no live XACPX worker generation"
        );
        return offline ?? response;
    }

    private verifyCodeGraphToolResponse(
        graphWorkspace: string | undefined,
        toolName: string,
        response: JsonRecord,
        graphLease: { release(): void } | undefined
    ): void {
        if (graphWorkspace === undefined) return;
        if (toolName === "list_indexed_repositories") {
            const listed = didVerifyCodeGraphWorkspaceListing(graphWorkspace, response.result);
            if (graphLease && !listed) throw new Error("CodeGraphContext workspace graph disappeared; indexing must be repaired.");
        } else if (toolName === "get_repository_stats") {
            verifyCodeGraphWorkspaceStats(graphWorkspace, response.result);
        }
    }

    private toolCallOutcome(
        toolName: string,
        parameters: JsonRecord | null,
        response: JsonRecord,
        isGoalMutation: boolean,
        isGoalControlBackend: boolean
    ): ToolCallOutcome {
        const resultObject = isRecord(response.result) ? response.result : null;
        const mutation =
            isGoalMutation && !response.error && resultObject?.isError !== true
                ? chatgptGoalMutationOutputSchema.safeParse(resultObject?.structuredContent)
                : null;
        const hasFailed = Boolean(response.error || resultObject?.isError === true);
        const goalContinuation = isGoalControlBackend
            ? continuationInvocationOutcome(toolName, parameters?.arguments, resultObject?.structuredContent, hasFailed)
            : undefined;
        return hasFailed
            ? { status: "error", errorType: "tool_error", ...(goalContinuation && { goalContinuation }) }
            : {
                  status: "ok",
                  ...(mutation?.success && mutation.data.goalId && { resultGoalId: mutation.data.goalId }),
                  ...(goalContinuation && { goalContinuation })
              };
    }

    /**
The tasks/* methods are forwarded to the warm backend, each confined to the
tasks its caller created.
*/
    private async handleTaskMethod(options: {
        readonly id: JsonRpcId;
        readonly message: JsonRecord;
        readonly method: string;
        readonly sessionId: string | null;
        readonly signal: AbortSignal | undefined;
        readonly owner: string | null;
        readonly correlation: McpToolCallCorrelation | undefined;
    }): Promise<JsonRecord> {
        const { id, message, method, sessionId, signal, owner, correlation } = options;
        if (owner === null) return errorResponse(id, TASK_OWNER_REQUIRED);
        const named = isRecord(message.params) && typeof message.params.taskId === "string" ? message.params.taskId : undefined;
        let requestedPin: TaskPin | undefined;
        if (method !== TASK_LIST_METHOD) {
            this.pruneTaskPins();
            // Not found, whether it never existed or belongs to someone else.
            requestedPin = named === undefined ? undefined : this.taskPins.get(named);
            if (!requestedPin || requestedPin.owner !== owner) return errorResponse(id, TASK_NOT_FOUND_MESSAGE);
        }
        const taskConversation = this.chatgptSessions && isRecord(message.params) ? chatgptConversationKey(message.params._meta) : null;
        const taskObserved = taskConversation ? this.chatgptSessions?.begin(taskConversation, correlation?.workspace ?? null) : undefined;
        this.activeCalls += 1;
        this.clearIdleTimer();
        try {
            const backend = await this.ensureStarted();
            const reply = await this.sendRawRequest(
                backend,
                method,
                message.params,
                id,
                sessionId,
                method === TASK_RESULT_METHOD && requestedPin
                    ? commandRequestTimeout(this.requestTimeoutMs, backend.commandTimeoutMs?.(requestedPin.invocation.tool))
                    : this.requestTimeoutMs,
                owner,
                signal,
                requestedPin
            );
            const observedReply = await this.observeGoalResultOnTaskStatus(reply, {
                backend,
                method,
                params: message.params,
                id,
                sessionId,
                owner,
                signal,
                pin: requestedPin
            });
            if (
                requestedPin &&
                (method === TASK_RESULT_METHOD ||
                    (method === "tasks/get" && (requestedPin.status === "completed" || requestedPin.status === "failed")))
            ) {
                await requestedPin.bgSettle;
                await requestedPin.changeCaptureSettlement;
            }
            return observedReply;
        } catch (error) {
            return errorResponse(id, error instanceof Error ? error.message : "External MCP request failed");
        } finally {
            taskObserved?.finish();
            this.activeCalls = Math.max(0, this.activeCalls - 1);
            this.armIdleTimer();
        }
    }

    supportsToolListChanged(): boolean {
        const tools = this.cachedInitialize?.capabilities.tools;
        return isRecord(tools) && tools.listChanged === true;
    }

    busyForOwner(owner: string, canIgnoreSettledGoalResults = false): boolean {
        this.pruneTaskPins();
        return (
            this.uncertainTaskBackend !== null ||
            this.pending.values().some((request) => request.taskOwner === owner) ||
            this.taskPins.values().some((pin) => pin.owner === owner && (!canIgnoreSettledGoalResults || isTaskPinActiveWork(pin)))
        );
    }

    *taskObservations(): IterableIterator<NativeTaskObservation> {
        this.pruneTaskPins();
        for (const pin of this.taskPins.values()) yield { identity: pin.invocation, status: pin.status };
        if (this.uncertainTaskBackend !== null) yield { status: "uncertainBackends" };
    }

    stats() {
        const taskCounts = nativeTaskCounts();
        for (const observation of this.taskObservations()) taskCounts[observation.status] += 1;
        return {
            running: this.live !== null,
            spawns: this.spawns,
            activeCalls: this.activeCalls,
            retainedTasks: this.taskPins.size,
            uncertainTaskCreation: this.uncertainTaskBackend !== null,
            taskCounts,
            sessions: this.sessions.size,
            cachedTools: this.cachedTools !== null
        };
    }

    createSession(): LogicalSession {
        if (this.sessions.size >= MAX_SESSIONS_PER_SERVER) {
            let oldest: LogicalSession | null = null;
            for (const session of this.sessions.values()) {
                if (!oldest || session.lastSeen < oldest.lastSeen) oldest = session;
            }
            if (oldest) this.deleteSession(oldest.id);
        }
        const session: LogicalSession = {
            id: randomUUID(),
            lastSeen: Date.now()
        };
        this.sessions.set(session.id, session);
        return session;
    }

    getSession(sessionId: string): LogicalSession | undefined {
        const session = this.sessions.get(sessionId);
        if (session) session.lastSeen = Date.now();
        return session;
    }

    deleteSession(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (!session) return;
        this.sessions.delete(sessionId);
        if (session.sse && !session.sse.writableEnded) {
            try {
                session.sse.end();
            } catch {
                /*
        ignore closed socket
        */
            }
        }
    }

    attachSse(session: LogicalSession, response: ServerResponse): void {
        if (session.sse && !session.sse.writableEnded) {
            try {
                session.sse.end();
            } catch {
                /*
        replace prior stream
        */
            }
        }
        session.sse = response;
        response.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "mcp-session-id": session.id
        });
        response.write(": connected\n\n");
        response.once("close", () => {
            if (session.sse === response) session.sse = undefined;
        });
    }

    matchingPendingCount(sessionId: string, requestId: JsonRpcId): number {
        let count = 0;
        for (const entry of this.pending.values()) {
            if (entry.sessionId === sessionId && entry.clientId === requestId) {
                count += 1;
            }
        }
        return count;
    }

    handleCancellation(sessionId: string, requestId: JsonRpcId, owner?: string): void {
        // An ambiguous request ID is not authority to cancel multiple requests.
        const matches = this.pending
            .values()
            .filter((entry) => entry.sessionId === sessionId && entry.clientId === requestId && (owner === undefined || entry.taskOwner === owner))
            .take(2)
            .toArray();
        const [entry] = matches;
        if (!entry || matches.length !== 1) return;
        this.cancelPending(entry);
        // Explicitly cancelling a hosted command call cancels the task serving it.
        const hosted = entry.method === TASK_RESULT_METHOD && entry.taskId !== undefined ? entry.taskId : undefined;
        if (hosted === undefined || entry.taskPin === undefined || !this.hostedCommandTasks.values().toArray().includes(hosted)) return;
        // Keep the durable mapping until the backend acknowledges cancellation
        // after cleanup. A dropped acknowledgement must not enable another run.
        void this.sendRawRequest(
            entry.backend,
            "tasks/cancel",
            { taskId: hosted },
            requestId,
            sessionId,
            Math.max(this.requestTimeoutMs, HOSTED_CANCEL_TIMEOUT_MS),
            entry.taskOwner,
            undefined,
            entry.taskPin
        )
            .then((reply) => {
                const task = TaskSchema.safeParse(reply.result);
                if (!task.success || task.data.taskId !== hosted || task.data.status !== "cancelled") return undefined;
                const index = this.hostedIndex();
                const recovery = entry.backend.hostedRecovery;
                if (!index || !recovery) return undefined;
                for (const [key, taskId] of this.hostedCommandTasks) {
                    if (taskId !== hosted) continue;
                    const record = index.read().get(key);
                    if (!record || record.taskId !== hosted) continue;
                    // Cancellation replies are not delivery of the original
                    // call's result. Retain the native outcome for rejoin,
                    // including its settlement time and cleanup evidence.
                    const outcome = index.reconcileNative(record, recovery);
                    if (outcome.status !== "settled") continue;
                    this.hostedCommandTasks.delete(key);
                }
                return undefined;
            })
            .catch(() => {
                // Unknown cancellation outcome retains the original record.
            });
    }

    handleRequest(
        message: JsonRecord,
        sessionId: string | null,
        signal?: AbortSignal,
        // Set when the caller's scope already established who owns its tasks.
        ownerOverride?: string,
        // The admission facts the caller verified, for the call's span.
        correlation?: McpToolCallCorrelation,
        goalCommand?: GoalCommandObservation,
        changeCapture?: PendingChangeAttribution | null
    ): Promise<JsonRecord | null> {
        const method = message.method;
        const rawId = message.id;
        const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
        if (typeof method !== "string") return Promise.resolve(null);

        // Static UI resources are served only by the gateway-owned workspace
        // controller; never relay resource operations to arbitrary backends.
        const approvedResourceMethod = this.isApprovedResourceMethod(method);
        if (!this.isApprovedMethod(method, approvedResourceMethod)) {
            return Promise.resolve(id !== null && typeof method === "string" ? errorResponse(id, "MCP capability is not externally approved") : null);
        }

        if (method === "notifications/initialized") {
            return Promise.resolve(null);
        }

        if (method === CANCELLED_NOTIFICATION_METHOD) {
            this.handleCancelledNotification(message, sessionId, ownerOverride);
            return Promise.resolve(null);
        }

        if (id === null) return Promise.resolve(null);
        if (signal?.aborted) return Promise.resolve(errorResponse(id, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE));

        if (method === "ping") {
            return Promise.resolve({ jsonrpc: "2.0", id, result: {} });
        }

        // A remote backend is shared by every session of its role, so its
        // authority is the caller's own grant, verified before the request
        // reaches the backend.
        const refusal = this.remoteAuthorizationRefusal(method, message);
        if (refusal) return Promise.resolve(errorResponse(id, refusal));

        if (method === "initialize") {
            return this.handleInitialize(id, message);
        }

        if (method === TOOLS_LIST_METHOD) {
            return this.handleToolsList(id);
        }

        if (approvedResourceMethod) {
            return this.handleApprovedResourceMethod(id, method, message, sessionId, signal);
        }

        const owner = ownerOverride ?? taskOwner(message.params, sessionId);
        if (method === TOOL_CALL_METHOD) {
            return this.handleToolCall({
                id,
                message,
                sessionId,
                signal,
                owner,
                correlation,
                goalCommand,
                changeCapture
            });
        }

        return this.handleTaskMethod({
            id,
            message,
            method,
            sessionId,
            signal,
            owner,
            correlation
        });
    }

    busy(): boolean {
        this.pruneTaskPins();
        return this.activeCalls > 0 || this.pending.size > 0 || this.taskPins.size > 0 || this.uncertainTaskBackend !== null;
    }

    /**
    Reconcile the existing retained result without consuming its delivery
    receipt. Admission is immutable: no historical or foreign run can earn
    credit merely because a new goal asks for its result.
    */
    reconcileHostedGoalCommands(scope: ChatgptGoalScope, goalId: string, recovery?: NativeHostedRecovery): boolean {
        if (!this.goals) return false;
        const owner = `external:${scope.conversationKey}:${scope.session}`;
        const scopeDigest = goalBindingDigests(scope).scope;
        const index = this.hostedIndex();
        if (!index) return false;
        let isUnresolved = false;
        for (const entry of index.read().values()) {
            if (entry.owner !== owner || entry.goalAdmission?.goalId !== goalId || entry.goalAdmission.scopeDigest !== scopeDigest) continue;
            let recovered = entry;
            if (entry.status !== "settled") {
                const outcome = recovery && index.reconcileNative(entry, recovery);
                if (!outcome || outcome.status !== "settled") {
                    isUnresolved = true;
                    continue;
                }
                recovered = outcome.entry;
            }
            if (!recovered.settledResult) continue;
            const result = recovered.settledResult;
            const command = commandResultSchema.safeParse(result.structuredContent);
            if (!command.success || command.data.commandId !== recovered.toolName) continue;
            // An interrupted native receipt can explain a pending check, but
            // cannot establish a fresh pass without a verified settlement time.
            if (!command.data.settledAt && command.data.status === "succeeded") {
                isUnresolved = true;
                continue;
            }
            recordGoalCommandResult(
                this.goals,
                recovered.toolName,
                observeRun(
                    {
                        scope,
                        attempt: { expectedGoalId: goalId, startedAt: new Date(recovered.createdAt).toISOString() },
                        isGoalWorkspaceRoot: true
                    },
                    recovered.taskId,
                    recovered.createdAt
                ),
                isRecord(result.structuredContent) ? result.structuredContent : null,
                result.isError === true
            );
        }
        return isUnresolved;
    }

    async close(): Promise<void> {
        this.closing = true;
        this.clearIdleTimer();
        for (const sessionId of this.sessions.keys()) {
            this.deleteSession(sessionId);
        }
        for (const entry of this.pending.values()) {
            this.removePending(entry);
            entry.reject(new Error("Backend pool shutting down"));
        }
        const starting = this.starting;
        if (starting) {
            try {
                await starting;
            } catch {
                // Continue shutdown after failed startup.
            }
        }
        const backend = this.live;
        this.live = null;
        if (!backend) {
            return;
        }

        this.forgetBackendTasks(backend);
        try {
            await backend.close();
        } catch {
            // Backend shutdown is best-effort after pending requests settle.
        }
    }
}

const DEFAULT_MAX_CONVERSATIONS = 32;
const TASK_OWNER_REQUIRED = "MCP tasks belong to one conversation or session, and this request carries neither";

/**
Who owns the tasks a request creates or names: the ChatGPT conversation when
the platform supplies one, otherwise the MCP session the request arrived on.
*/
function taskOwner(parameters: unknown, sessionId: string | null): string | null {
    const conversation = isRecord(parameters) ? chatgptConversationKey(parameters._meta) : null;
    if (conversation) return `conversation:${conversation}`;
    return sessionId ? `session:${sessionId}` : null;
}
const MAX_CONVERSATION_IDENTITY_LENGTH = 512;
/**
The platform-supplied conversation identity ChatGPT attaches to every tool
call: "an anonymized conversation id you can use to correlate requests within
a ChatGPT session" (Apps SDK changelog). It travels in request metadata the
client sets, never in tool arguments the model writes.
*/
const CHATGPT_CONVERSATION_META_KEY = "openai/session";

/**
The digest a conversation is known by inside AutoDev.

The raw identifier never reaches a process argument, environment or log.
*/
function chatgptConversationKey(meta: unknown): string | null {
    const identity = chatgptConversationIdentity(meta);
    return identity === null ? null : chatgptConversationDigest(identity);
}

/**
The raw conversation identity. Only a verified browser tab enrollment keeps
it (in the gateway's private goal directory) so the coordinator can inspect
the conversation's delegated work between MCP calls.
*/
function chatgptConversationIdentity(meta: unknown): string | null {
    if (!isRecord(meta)) return null;
    const identity = meta[CHATGPT_CONVERSATION_META_KEY];
    if (typeof identity !== "string" || !identity.trim() || identity.length > MAX_CONVERSATION_IDENTITY_LENGTH) return null;
    return identity.trim();
}

type ConversationScopedSpec = Extract<PooledBackendSpec, { kind: "stdio" }> & {
    readonly conversationScopedEnv: string;
    readonly env: Record<string, string>;
};

/**
Where one tool call or task request runs: the backend scope it belongs to, how
to start that scope's backend, who owns the tasks it creates, and the request
as the backend should see it. A string is the refusal sent instead.
*/
type ScopeResolution =
    | string
    | {
          readonly refusal: string;
          readonly code?: number;
      }
    | {
          readonly key: string;
          readonly spec: () => PooledBackendSpec;
          readonly owner?: string;
          /**
      The verified admission facts the call's span carries.
      */
          readonly correlation?: McpToolCallCorrelation;
          /**
      Authenticated external goal scope for gateway-observed verification
      evidence and workspace mutation staleness tracking.
      */
          readonly goalScope?: ChatgptGoalScope;
          readonly delegatedGoalId?: string;
          /**
      Set for an admitted XACPX delegation call: the trusted facts its
      signed execution context is issued from.
      */
          readonly delegation?: DelegationAdmission;
          readonly toolWorkspace?: string;
          readonly server?: string;
          readonly clientSurface?: "chatgpt" | "local";
          readonly message: JsonRecord;
      };

/**
The authenticated conversation's digest for a delegation's context: null for
a local client, which has no platform conversation.
*/
function conversationDigest(conversationKey: string | null, { role, workspace, session }: SessionGrantClaims): string | null {
    return conversationKey ? goalBindingDigests({ conversationKey, role, workspace, session }).conversation : null;
}

interface DelegationAdmission {
    readonly coordinatorSession: string;
    readonly workspace: string;
    readonly conversation: string | null;
}

// The XACPX calls that admit delegated work (tasks, task-augmented or not, and
// peer requests); each is signed an execution context at admission.
const XACPX_DELEGATION_TOOLS = new Set(["delegate_request", "delegate_batch", "peer_delegate"]);
// Successful mutation results own their incarnation (including replays).
// Other goal controls capture the existing binding before dispatch. Standalone
// diagnostic probes are intentionally not attributed to a development goal.
const GOAL_MUTATION_TOOLS = new Set(["set_goal", "update_goal", "clear_goal"]);
const GOAL_CONTROL_CONTEXT_TOOLS = new Set(["get_goal", GOAL_CONTINUE_TOOL, GOAL_CONTINUE_BRIDGE_TOOL]);
// Classify only results from the owning workspace controller. These categories
// describe RPC invocations (including retries), not durable dispatch counts.
function continuationInvocationOutcome(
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

const GOAL_MUTATING_FILESYSTEM_TOOLS = new Set(["write_file", "edit_file", "append_file", "create_directory", "move_file", "copy_file"]);

function isGoalWorkspaceMutation(server: string | undefined, tool: string): boolean {
    return server === MCP_SERVER_FILESYSTEM && GOAL_MUTATING_FILESYSTEM_TOOLS.has(tool);
}

type AdmittedScope = Extract<ScopeResolution, { message: JsonRecord }>;
type GoalToolAttempt = {
    readonly expectedGoalId: string | null;
    readonly startedAt: string;
    /**
    The native Commands task whose run this call observes.
    */
    readonly executionId?: string;
    readonly mutation?: {
        readonly paths: readonly string[];
        readonly before: string | null;
    };
};

interface GoalCommandObservation {
    readonly attempt: GoalToolAttempt & { readonly expectedGoalId: string };
    readonly scope: ChatgptGoalScope;
    readonly isGoalWorkspaceRoot: boolean;
}

export type GoalCommandEvidenceOutcome = "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";

interface GoalCommandCheckOptions {
    readonly observedAt?: string;
    readonly extra?: {
        readonly scope?: string;
        readonly stale?: boolean;
        readonly workspaceRevision?: string;
        readonly workspaceExclusions?: readonly ExcludedInput[];
    };
}

function didRecordGoalCommandCheck(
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
Whether a retained task still stands for work a goal must wait on: a run
that has not ended, or a goal check whose result has not been recorded with
verified cleanup. A finished run's retained result is not active work;
lingering processes are found by the Commands scheduler and its recovery
leases, which goal activity inspection consults next. A hosted run's
evidence is recorded from the call that delivered it, so its pin carries no
goal correlation.
*/
function isTaskPinActiveWork(pin: TaskPin): boolean {
    return (pin.status !== "terminal_unknown" && !isTerminal(pin.status)) || pin.goalCommand !== undefined;
}

export function classifyGoalCommandResult(command: CommandResult | null, hasToolError: boolean): GoalCommandEvidenceOutcome {
    if (!command || (hasToolError && command.status === "succeeded")) return "unknown";
    switch (command.status) {
        case "running": {
            // A hosted snapshot of a run that has not settled yet.
            return "pending";
        }
        case "succeeded": {
            // Input freshness is recorded separately; it never turns a real
            // pass into another outcome or a changed input into a pass.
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
        case "timed_out": {
            return "blocked";
        }
        case "output_limit": {
            return "blocked";
        }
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

function goalTaskOutcome(status: Task["status"]): GoalCommandEvidenceOutcome {
    switch (status) {
        case "working": {
            return "pending";
        }
        case "input_required": {
            return "blocked";
        }
        case "failed": {
            return "blocked";
        }
        case "cancelled": {
            return "interrupted";
        }
        case "completed": {
            return "unknown";
        }
        default: {
            return "unknown";
        }
    }
}

function recordGoalTaskOutcome(goals: WorkspaceControl["goals"], pin: TaskPin, outcome: GoalCommandEvidenceOutcome, detail: string): void {
    const observation = pin.goalCommand;
    if (!observation || pin.goalCommandOutcome === outcome || !observation.isGoalWorkspaceRoot || !isGoalEvidenceCommand(pin.invocation.tool)) return;
    if (didRecordGoalCommandCheck(goals, pin.invocation.tool, observation, outcome, detail)) pin.goalCommandOutcome = outcome;
}

function activeToolGoalId(goals: WorkspaceControl["goals"], scope: ChatgptGoalScope | undefined, delegatedGoalId: string | undefined): string | null {
    if (!scope) return null;
    try {
        const goal = goals.get(scope).goal;
        return goal && goal.status !== "completed" && goal.status !== "cancelled" && (!delegatedGoalId || delegatedGoalId === goal.id)
            ? goal.id
            : null;
    } catch {
        // Shared invalidation still applies when the caller's goal is unavailable.
        return null;
    }
}

async function goalToolAttempt(
    workspaceControl: WorkspaceControl | undefined,
    { toolWorkspace, server, message }: AdmittedScope,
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
    return { ...attempt, mutation: { paths, before } };
}

function recordGoalCommandResult(
    goals: WorkspaceControl["goals"],
    tool: string,
    observation: GoalCommandObservation,
    result: JsonRecord | null,
    hasToolError: boolean
) {
    const parsed = commandResultSchema.safeParse(result);
    const command = parsed.success && parsed.data.commandId === tool ? parsed.data : null;
    if (command?.workspaceMayHaveChanged === true) {
        // A possible workspace mutation invalidates older checks but is not
        // proof of substantive progress. Credit confirmed operation receipts.
        goals.recordWorkspaceMutation(observation.scope, {
            ...(command.settledAt && { observedAt: command.settledAt }),
            expectedGoalId: observation.attempt.expectedGoalId
        });
    }
    if (!observation.isGoalWorkspaceRoot || !isGoalEvidenceCommand(tool)) return command;

    const outcome = classifyGoalCommandResult(command, hasToolError);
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
                command.workspaceRevision && {
                    workspaceRevision: command.workspaceRevision,
                    ...(command.workspaceExclusions && { workspaceExclusions: command.workspaceExclusions })
                })
        }
    });
    return command;
}

/**
The goal's latest provider-allocation failure, from tasks whose admission
provenance names this goal incarnation; other goals' and unattributed tasks
never block it.
*/
function latestTaskAllocationBlocker(tasks: readonly unknown[], workspace: string, goalId: string): ChatgptGoalProviderBlocker | null {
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

function latestFailedValidatorTask(entries: readonly unknown[], workspace: string, goalId: string): XacpxTaskRecord | null {
    let latest: XacpxTaskRecord | null = null;
    for (const task of goalTasks(entries, workspace, goalId)) {
        if (
            task.role === "validator" &&
            task.status === "failed" &&
            !task.allocationUnavailable &&
            Date.parse(task.updatedAt) >= Date.parse(task.createdAt) &&
            (!latest || Date.parse(task.updatedAt) > Date.parse(latest.updatedAt))
        ) {
            latest = task;
        }
    }
    return latest;
}

/**
The well-formed task records of one workspace admitted under one goal incarnation.
*/
function goalTasks(entries: readonly unknown[], workspace: string, goalId: string): XacpxTaskRecord[] {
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

function recordGoalValidatorFailure(goals: WorkspaceControl["goals"], scope: ChatgptGoalScope, expectedGoalId: string, task: XacpxTaskRecord): void {
    // A validator admitted under another goal, or without provenance, never
    // fails this one, however recently it ran.
    if (
        taskGoalAttribution(task, expectedGoalId) !== "associated" ||
        task.workspace !== scope.workspace ||
        task.role !== "validator" ||
        task.status !== "failed" ||
        task.allocationUnavailable ||
        !Number.isFinite(Date.parse(task.createdAt)) ||
        !Number.isFinite(Date.parse(task.updatedAt))
    )
        return;
    goals.recordObservedCheck(scope, {
        expectedGoalId,
        startedAt: new Date(task.createdAt).toISOString(),
        observedAt: new Date(task.updatedAt).toISOString(),
        source: "gateway_xacpx_validator",
        name: `validator:${task.taskId}`,
        outcome: "failed",
        detail: `XACPX validator task ${task.taskId} failed.`
    });
}

function latestGoalTaskSettlement(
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
    // A tool error can follow a partial write. Only a verified unchanged
    // destination preserves earlier checks.
    goals.recordSharedWorkspaceMutation(workspace);
    if (goalScope && attempt.expectedGoalId) {
        goals.recordWorkspaceMutation(goalScope, {
            expectedGoalId: attempt.expectedGoalId
        });
    }
    // Only a change both bounded sandbox reads compared earns goal progress;
    // an unobservable destination (absent, redirected or over the per-path
    // byte bound) only invalidates.
    return after !== null;
}

type PendingChangeAttribution = (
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

async function beginChangeAttributionCapture(
    resolution: AdmittedScope,
    toolName: string | null,
    rawArguments: unknown,
    goalId: string | null,
    requestId: string | number | null,
    transportSessionId: string | null | undefined
): Promise<PendingChangeAttribution | null> {
    if (!toolName || !resolution.toolWorkspace || !resolution.server) return null;
    const isFilesystem = resolution.server === MCP_SERVER_FILESYSTEM && FILESYSTEM_MUTATION_TOOLS.has(toolName);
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

function abortChangeAttributionCapture(pending: PendingChangeAttribution | null): void {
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

async function finishChangeAttributionCapture(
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
        /**
        Whether the gateway's bounded before/after comparison saw this
        filesystem write change its paths. The ledger's own snapshot reads
        larger files, so it measures the change but cannot grant goal credit
        the documented comparison bound withholds.
        */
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

async function didObserveGoalToolChange(
    workspaceControl: WorkspaceControl | undefined,
    { goalScope, toolWorkspace, server, message }: AdmittedScope,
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
            // Hosted task creation and result collection own the original
            // admission. A rejoin must not assign an older run to a new goal.
            if (hostedCommandRun(resultObject)) return false;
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
                recordGoalValidatorFailure(workspaceControl.goals, goalScope, attempt.expectedGoalId, task.data);
            }
        }
    } catch {
        // Observational evidence updates must never disrupt the primary tool reply.
    }
    return false;
}

/**
Sign an admitted delegation's execution context and attach it as request
`_meta` (`shared/execution-context.ts`). The goal incarnation is read here, at
admission, from the goal store: the caller's own goal for a ChatGPT
conversation, the delegating task's goal for a worker. An unreadable goal
store refuses the delegation rather than admitting it unattributed.
*/
function attributeDelegation(
    secret: string | undefined,
    resolution: AdmittedScope,
    delegation: DelegationAdmission,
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

function trackActiveCall(calls: Map<string, number>, key: string | undefined): () => void {
    if (key === undefined) return () => {};
    calls.set(key, (calls.get(key) ?? 0) + 1);
    return () => {
        const remaining = (calls.get(key) ?? 1) - 1;
        if (remaining > 0) calls.set(key, remaining);
        else calls.delete(key);
    };
}

/**
A server whose tool calls and MCP task requests each run in a backend of
their own scope -- one ChatGPT conversation (the XACPX delegation
coordinator), or one admitted workspace (and, for delegation, session).
Discovery -- `initialize`, `tools/list` and the logical sessions that carry
them -- is answered by one catalogue backend. Scoped backends start lazily and
are reaped like any pooled backend; scopes beyond the retention bound evict
the least recently used idle one.
*/
class ScopedController {
    private readonly options: ChatgptBackendPoolOptions;
    private readonly maxScopes: number;
    private readonly catalogue: PooledBackendController;
    private readonly scopes = new Map<string, PooledBackendController>();
    private readonly activeOwners = new Map<string, number>();
    private readonly filesystemMutations = new Map<string, number>();
    private readonly allowUnscopedSessionCancellation: boolean;
    private readonly resolve: (message: JsonRecord, isSettlementProbe?: boolean) => ScopeResolution;
    private readonly sharedSessions: SessionResolver | undefined;
    readonly name: string;

    constructor(
        name: string,
        catalogueSpec: PooledBackendSpec,
        resolve: (message: JsonRecord, isSettlementProbe?: boolean) => ScopeResolution,
        options: ChatgptBackendPoolOptions,
        catalogueDiscovery?: ControllerDiscoveryOptions,
        isUnscopedSessionCancellationAllowed = false,
        sharedSessions?: SessionResolver
    ) {
        this.name = name;
        this.resolve = resolve;
        this.options = options;
        this.allowUnscopedSessionCancellation = isUnscopedSessionCancellationAllowed;
        this.maxScopes = options.maxConversations ?? DEFAULT_MAX_CONVERSATIONS;
        const discoverySpec =
            catalogueSpec.kind === "stdio" && catalogueSpec.server === MCP_SERVER_XACPX && options.xacpxCatalogueSocket
                ? {
                      ...catalogueSpec,
                      env: {
                          ...catalogueSpec.env,
                          XACPX_ORCHESTRATION_SOCKET: options.xacpxCatalogueSocket
                      }
                  }
                : catalogueSpec.kind === "stdio" && catalogueSpec.server === MCP_SERVER_AUTODEV
                  ? {
                        ...catalogueSpec,
                        env: {
                            ...catalogueSpec.env,
                            [AUTODEV_DISABLE_KEYCHAIN_ENV]: "1"
                        }
                    }
                  : catalogueSpec;
        this.catalogue = new PooledBackendController(name, discoverySpec, options, catalogueDiscovery, sharedSessions);
        this.sharedSessions = sharedSessions;
    }

    private scope(key: string, spec: () => PooledBackendSpec): PooledBackendController | null {
        const existing = this.scopes.get(key);
        if (existing) {
            // Map order is recency order.
            this.scopes.delete(key);
            this.scopes.set(key, existing);
            return existing;
        }
        if (this.scopes.size >= this.maxScopes) {
            const idle = this.scopes.entries().find(([, controller]) => !controller.busy());
            if (!idle) return null;
            this.scopes.delete(idle[0]);
            void idle[1].close();
        }
        const controller = new PooledBackendController(
            this.name,
            spec(),
            this.options,
            undefined,
            (sessionId) => this.sharedSessions?.(sessionId) ?? this.catalogue.getSession(sessionId)
        );
        this.scopes.set(key, controller);
        return controller;
    }

    private async handleCancelledRequest(
        message: JsonRecord,
        sessionId: string | null,
        signal: AbortSignal | undefined,
        isSettlementProbe: boolean
    ): Promise<void> {
        // Supergateway strips/omits conversation metadata on MCP client
        // cancellations; on external/conversation-scoped routes without
        // metadata, allow cancelling only an unambiguous single pending RPC on
        // the caller's own session. Local admitted routes always require grants.
        const parameters = isRecord(message.params) ? message.params : {};
        const meta = isRecord(parameters._meta) ? parameters._meta : {};
        if (sessionId && this.allowUnscopedSessionCancellation && !Object.hasOwn(meta, CHATGPT_CONVERSATION_META_KEY)) {
            const parsed = CancelledNotificationSchema.safeParse(message);
            if (parsed.success && parsed.data.params.requestId !== undefined) {
                const requestId = parsed.data.params.requestId;
                const matches = this.scopes
                    .values()
                    .filter((controller) => controller.matchingPendingCount(sessionId, requestId) > 0)
                    .take(2)
                    .toArray();
                const [controller] = matches;
                if (matches.length === 1 && controller?.matchingPendingCount(sessionId, requestId) === 1) {
                    await controller.handleRequest(message, sessionId, signal);
                }
            }
            return;
        }
        // Resolve the same scope and owner as the original invocation.
        // A cancellation never provisions a new backend or searches unrelated
        // scopes. Missing/expired grants and ambiguous identities fail closed.
        const resolution = this.resolve(message, isSettlementProbe);
        if (!sessionId || typeof resolution === "string" || "refusal" in resolution) return;
        const owner = resolution.owner ?? taskOwner(resolution.message.params, sessionId);
        if (owner === null) return;
        await this.scopes.get(resolution.key)?.handleRequest(resolution.message, sessionId, signal, owner);
    }

    private async recordDeniedToolCall(message: JsonRecord): Promise<void> {
        if (message.method !== TOOL_CALL_METHOD || this.name.startsWith("local.") || !this.options.chatgptSessions) return;
        const deniedParameters = isRecord(message.params) ? message.params : null;
        const deniedTool = typeof deniedParameters?.name === "string" ? deniedParameters.name : null;
        const deniedConversation = chatgptConversationKey(deniedParameters?._meta);
        if (!deniedConversation || !deniedTool) return;
        const deniedObserved = this.options.chatgptSessions.begin(deniedConversation, null);
        try {
            const telemetry = await loadSharedTelemetryOrNull();
            await telemetry?.recordToolCallSpan(
                `${this.name}__${deniedTool}`,
                () => Promise.resolve({ status: "error", errorType: "denied" }),
                deniedParameters?._meta,
                {
                    server: this.name.includes(".") ? this.name.slice(this.name.indexOf(".") + 1) : this.name,
                    role: this.name.includes(".") ? this.name.slice(0, this.name.indexOf(".")) : null,
                    workspace: null,
                    sessionId: deniedObserved?.sessionId ?? null,
                    toolName: deniedTool
                }
            );
        } finally {
            deniedObserved?.finish();
        }
    }

    private runAdmittedRequest(
        resolution: AdmittedScope,
        id: JsonRpcId | null,
        sessionId: string | null,
        signal: AbortSignal | undefined
    ): Promise<JsonRecord | null> {
        const controller = this.scope(resolution.key, resolution.spec);
        if (!controller)
            return Promise.resolve(
                id === null ? null : errorResponse(id, `${this.name} is busy in ${this.maxScopes} other scopes; retry when one finishes.`)
            );
        const owner = resolution.owner;
        const mutationWorkspace = resolution.server === MCP_SERVER_FILESYSTEM ? resolution.toolWorkspace : undefined;
        const finishMutation = trackActiveCall(this.filesystemMutations, mutationWorkspace);
        const finishOwner = trackActiveCall(this.activeOwners, owner);
        return this.runScopedRequest(resolution, controller, id, sessionId, signal, owner, finishMutation, finishOwner);
    }

    private async runScopedRequest(
        resolution: AdmittedScope,
        controller: PooledBackendController,
        id: JsonRpcId | null,
        sessionId: string | null,
        signal: AbortSignal | undefined,
        owner: string | undefined,
        finishMutation: () => void,
        finishOwner: () => void
    ): Promise<JsonRecord | null> {
        try {
            const workspaceControl = this.options.admission?.workspaceControl;
            const goalId =
                workspaceControl && resolution.message.method === TOOL_CALL_METHOD
                    ? activeToolGoalId(workspaceControl.goals, resolution.goalScope, resolution.delegatedGoalId)
                    : null;
            const parameters = isRecord(resolution.message.params) ? resolution.message.params : null;
            const toolName = typeof parameters?.name === "string" ? parameters.name : null;
            const scoped = this.attributedResolution(resolution, workspaceControl);
            if (typeof scoped === "string") return id === null ? null : errorResponse(id, scoped);
            const attempt = await goalToolAttempt(workspaceControl, scoped, goalId, signal);
            let changeCapture =
                scoped.message.method === TOOL_CALL_METHOD
                    ? await beginChangeAttributionCapture(scoped, toolName, parameters?.arguments, goalId, id, sessionId)
                    : null;
            const goalCommand = this.goalCommandObservation(attempt, scoped, toolName) ?? undefined;
            try {
                const response = await controller.handleRequest(
                    scoped.message,
                    sessionId,
                    signal,
                    owner,
                    goalId ? { ...scoped.correlation, goalId } : scoped.correlation,
                    goalCommand,
                    changeCapture
                );
                const isGoalChangeObserved = await this.observeGoalToolChange(
                    workspaceControl,
                    scoped,
                    goalCommand,
                    toolName,
                    parameters,
                    response,
                    attempt,
                    signal
                );
                const pendingCapture = changeCapture;
                changeCapture = null;
                await this.settleChangeCapture(pendingCapture, response, parameters, workspaceControl, isGoalChangeObserved);
                return this.hostedCallOutcome(response, scoped, parameters);
            } finally {
                if (changeCapture && !changeCapture.handedOff) {
                    abortChangeAttributionCapture(changeCapture);
                }
            }
        } finally {
            finishMutation();
            finishOwner();
        }
    }

    private attributedResolution(resolution: AdmittedScope, workspaceControl: WorkspaceControl | undefined): AdmittedScope | string {
        if (!resolution.delegation) return resolution;
        const attributed = attributeDelegation(this.options.admission?.secret, resolution, resolution.delegation, workspaceControl);
        if (typeof attributed === "string") return attributed;
        return { ...resolution, message: attributed };
    }

    private goalCommandObservation(
        attempt: GoalToolAttempt | null,
        resolution: AdmittedScope,
        toolName: string | null
    ): GoalCommandObservation | null {
        if (!toolName || !resolution.goalScope || !attempt?.expectedGoalId || resolution.server !== MCP_SERVER_COMMANDS) return null;
        return {
            attempt: { ...attempt, expectedGoalId: attempt.expectedGoalId },
            scope: resolution.goalScope,
            isGoalWorkspaceRoot: resolution.toolWorkspace === undefined || resolution.toolWorkspace === resolution.goalScope.workspace
        };
    }

    private observeGoalToolChange(
        workspaceControl: WorkspaceControl | undefined,
        resolution: AdmittedScope,
        goalCommand: GoalCommandObservation | undefined,
        toolName: string | null,
        parameters: JsonRecord | null,
        response: JsonRecord | null,
        attempt: GoalToolAttempt | null,
        signal: AbortSignal | undefined
    ): Promise<boolean> {
        if (!goalCommand || parameters?.task === undefined) {
            return didObserveGoalToolChange(workspaceControl, resolution, response, attempt, signal);
        }
        if (workspaceControl && toolName) {
            const taskResult = isRecord(response?.result) ? response.result : null;
            if (response?.error || !isRecord(taskResult?.task)) {
                try {
                    didRecordGoalCommandCheck(
                        workspaceControl.goals,
                        toolName,
                        goalCommand,
                        "unknown",
                        `commands__${toolName}: task creation did not return a valid task receipt; outcome=unknown.`
                    );
                } catch {
                    // A task creation error must not replace its primary response.
                }
            }
        }
        return Promise.resolve(false);
    }

    private async settleChangeCapture(
        pendingCapture: PendingChangeAttribution | null,
        response: JsonRecord | null,
        parameters: JsonRecord | null,
        workspaceControl: WorkspaceControl | undefined,
        isGoalChangeObserved: boolean
    ): Promise<void> {
        if (!pendingCapture || pendingCapture.handedOff) return;
        if (parameters?.task !== undefined) {
            abortChangeAttributionCapture(pendingCapture);
            return;
        }
        await finishChangeAttributionCapture(pendingCapture, response, {
            codexHome: this.options.codexHome,
            goals: workspaceControl?.goals,
            isGoalChangeObserved
        });
    }

    private hostedCallOutcome(response: JsonRecord | null, resolution: AdmittedScope, parameters: JsonRecord | null): JsonRecord | null {
        const isHostedChatgptCall = !this.name.startsWith("local.") && chatgptConversationKey(parameters?._meta) !== null;
        return response && isHostedChatgptCall && resolution.server === MCP_SERVER_COMMANDS && parameters?.task === undefined
            ? hostedCommandOutcome(response)
            : response;
    }
    createSession(): LogicalSession {
        return this.catalogue.createSession();
    }

    getSession(sessionId: string): LogicalSession | undefined {
        return this.catalogue.getSession(sessionId);
    }

    deleteSession(sessionId: string): void {
        this.catalogue.deleteSession(sessionId);
    }

    attachSse(session: LogicalSession, response: ServerResponse): void {
        this.catalogue.attachSse(session, response);
    }

    async handleRequest(message: JsonRecord, sessionId: string | null, signal?: AbortSignal, isSettlementProbe = false): Promise<JsonRecord | null> {
        const method = message.method;
        if (method === CANCELLED_NOTIFICATION_METHOD) {
            await this.handleCancelledRequest(message, sessionId, signal, isSettlementProbe);
            return null;
        }
        if (typeof method !== "string" || (method !== TOOL_CALL_METHOD && !method.startsWith("tasks/")))
            return this.catalogue.handleRequest(message, sessionId, signal);
        const rawId = message.id;
        const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
        if (signal?.aborted) return id === null ? null : errorResponse(id, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE);
        const resolved = this.resolve(message, isSettlementProbe);
        if (typeof resolved === "string" || "refusal" in resolved) {
            await this.recordDeniedToolCall(message);
            if (typeof resolved === "string") return id === null ? null : errorResponse(id, resolved);
            return id === null ? null : errorResponse(id, resolved.refusal, resolved.code);
        }
        return this.runAdmittedRequest(resolved, id, sessionId, signal);
    }

    busyForOwner(owner: string, canIgnoreSettledGoalResults = false): boolean {
        return (
            (this.activeOwners.get(owner) ?? 0) > 0 ||
            this.scopes.values().some((controller) => controller.busyForOwner(owner, canIgnoreSettledGoalResults))
        );
    }

    async reconcileHostedGoalCommands(scope: ChatgptGoalScope, goalId: string): Promise<boolean> {
        if (!this.catalogue.reconcileHostedGoalCommands(scope, goalId)) return false;
        const admission = this.options.admission;
        const claims = admission?.resolveExternal?.(scope.conversationKey, scope.role);
        if (!admission || claims?.workspace !== scope.workspace || claims.session !== scope.session || claims.role !== scope.role) return true;
        const provision = admission.provision(MCP_SERVER_COMMANDS, scope.role, scope.workspace, undefined, "external");
        const { resolveCommandRecoveryScope } = await import("./commands-main.ts");
        const { DurableCommandTaskStore } = await import("./command-task-store.ts");
        const resolved = resolveCommandRecoveryScope({
            moduleDirectory: import.meta.dirname,
            env: { ...this.options.gatewayEnv, ...provision.env },
            args: ["--role", scope.role, "--workspace", scope.workspace]
        });
        const recovery = new DurableCommandTaskStore({
            directory: resolved.taskDirectory,
            authorize: () => {
                if (!resolved.isAuthorized()) throw new Error("Command recovery scope is no longer authorized.");
                const current = admission.resolveExternal?.(scope.conversationKey, scope.role);
                if (current?.workspace !== scope.workspace || current.session !== scope.session || current.role !== scope.role) {
                    throw new Error("Command recovery conversation is no longer authorized.");
                }
            }
        });
        return this.catalogue.reconcileHostedGoalCommands(scope, goalId, recovery);
    }

    isFilesystemMutationActive(workspace: string): boolean {
        return this.filesystemMutations.keys().some((target) => arePathsOverlapping(target, workspace));
    }

    /** Retire the frontend after the Router has acknowledged coordinator close.
  A future registration (e.g. if publishing a new binding fails) must start
  a new frontend, not reuse one that believes the old coordinator is live. */
    async retireScope(key: string): Promise<void> {
        const controller = this.scopes.get(key);
        if (!controller) return;
        if (controller.busy()) throw new Error("The previous workspace frontend is busy.");
        this.scopes.delete(key);
        await controller.close();
    }

    *taskObservations(): IterableIterator<NativeTaskObservation> {
        yield* this.catalogue.taskObservations();
        for (const controller of this.scopes.values()) yield* controller.taskObservations();
    }

    stats() {
        const catalogue = this.catalogue.stats();
        const scopes = this.scopes
            .values()
            .map((controller) => controller.stats())
            .toArray();
        return {
            ...catalogue,
            running: catalogue.running || scopes.some((scope) => scope.running),
            spawns: scopes.reduce((total, scope) => total + scope.spawns, catalogue.spawns),
            activeCalls: scopes.reduce((total, scope) => total + scope.activeCalls, 0),
            retainedTasks: scopes.reduce((total, scope) => total + scope.retainedTasks, catalogue.retainedTasks),
            uncertainTaskCreation: catalogue.uncertainTaskCreation || scopes.some((scope) => scope.uncertainTaskCreation),
            taskCounts: mergeNativeTaskCounts([catalogue.taskCounts, ...scopes.map((scope) => scope.taskCounts)]),
            conversations: scopes.length
        };
    }

    async close(): Promise<void> {
        await Promise.all([this.catalogue.close(), ...this.scopes.values().map((controller) => controller.close())]);
        this.scopes.clear();
    }
}

// One backend per ChatGPT conversation, named by its digest.
function conversationScoped(
    name: string,
    spec: ConversationScopedSpec,
    options: ChatgptBackendPoolOptions,
    sharedSessions?: SessionResolver
): ScopedController {
    const scoped = (scope: string): PooledBackendSpec => {
        const variable = spec.conversationScopedEnv;
        return {
            ...spec,
            env: { ...spec.env, [variable]: `${spec.env[variable] ?? ""}:${scope}` }
        };
    };
    return new ScopedController(
        name,
        scoped("catalogue"),
        (message) => {
            const key = chatgptConversationKey(isRecord(message.params) ? message.params._meta : undefined);
            return key
                ? { key, spec: () => scoped(`conversation-${key}`), message }
                : `${name} acts for one ChatGPT conversation, and this request carries no conversation identity (_meta "${CHATGPT_CONVERSATION_META_KEY}").`;
        },
        options,
        undefined,
        true,
        sharedSessions
    );
}

// One backend per admitted workspace and, for delegation, per binding session.
// Local grants travel in request metadata; external grants are resolved from
// the operator-authorized conversation binding. Both use the same provisioning,
// ownership, and correlation path after verification.
interface AdmittedRequest {
    readonly message: JsonRecord;
    readonly meta: JsonRecord;
    readonly parameters: JsonRecord;
    readonly settlementProbe: boolean;
}

interface AdmittedClaims {
    readonly claims: SessionGrantClaims;
    readonly conversationKey: string | null;
}

/**
An external conversation's workspace authorization: the platform
conversation identity, its grant, and the workspace selection it earned.
*/
function resolveExternalClaims(
    name: string,
    spec: AdmittedBackendSpec | ExternalAdmittedBackendSpec,
    options: ChatgptBackendPoolOptions,
    admission: GatewayAdmission,
    request: AdmittedRequest
): AdmittedClaims | string {
    const { message, meta, parameters, settlementProbe } = request;
    const conversationKey = chatgptConversationKey(meta);
    if (!conversationKey) return `${name} requires a platform conversation identity (_meta "${CHATGPT_CONVERSATION_META_KEY}").`;
    if (!settlementProbe && options.isExternalSwitching?.(conversationKey, spec.role)) {
        return "This conversation is changing workspace; retry after selection settles.";
    }
    let claims = admission.resolveExternal?.(conversationKey, spec.role) ?? null;
    if (!claims && message.method === TOOL_CALL_METHOD && admission.selectExternalForPath) {
        const selected = selectExternalWorkspace(spec, admission, conversationKey, parameters);
        if (typeof selected === "string") return selected;
        if (selected) claims = selected;
    }
    if (!claims) {
        // Retain pending observation for exceptional operator intervention,
        // not as a prerequisite to ordinary in-policy assignment.
        if (message.method === TOOL_CALL_METHOD) admission.recordPendingExternal?.(conversationKey, spec.role);
        return `External conversation ${conversationKey} (role ${spec.role}) is not authorized for a workspace. Call workspace__list_workspaces or workspace__set_workspace with an eligible project; do not retry against a default directory.`;
    }
    return { claims, conversationKey };
}

/**
The workspace an external conversation selects for the tool it calls.
*/
function selectExternalWorkspace(
    spec: AdmittedBackendSpec | ExternalAdmittedBackendSpec,
    admission: GatewayAdmission,
    conversationKey: string,
    parameters: JsonRecord
): SessionGrantClaims | string | null {
    const select = admission.selectExternalForPath;
    if (!select) return null;
    const selectedToolName = parameters.name;
    if (typeof selectedToolName !== "string" || !spec.tools.includes(selectedToolName)) return null;
    const paths = nominatedWorkspacePaths(spec.server, selectedToolName, parameters.arguments);
    if (paths.length === 0) return null;
    try {
        return select(conversationKey, spec.role, paths);
    } catch (error) {
        return error instanceof Error ? error.message : "Workspace selection failed.";
    }
}

/**
A local route's own signed grant; the caller never supplies its own.
*/
function resolveLocalClaims(name: string, admission: GatewayAdmission, meta: JsonRecord): AdmittedClaims | string {
    const claims = verifySessionGrant(admission.secret, meta[SESSION_GRANT_META_KEY]);
    if (!claims) return `${name} needs a valid AutoDev session grant (_meta "${SESSION_GRANT_META_KEY}").`;
    return { claims, conversationKey: null };
}

/**
The admitted scope of one call: the provisioned backend, its owner, and the
correlation facts its span carries.
*/
function admittedScope(options: {
    readonly name: string;
    readonly spec: AdmittedBackendSpec | ExternalAdmittedBackendSpec;
    readonly admission: GatewayAdmission;
    readonly message: JsonRecord;
    readonly meta: JsonRecord;
    readonly parameters: JsonRecord;
    readonly claims: SessionGrantClaims;
    readonly conversationKey: string | null;
    readonly isExternal: boolean;
    readonly provisioned: (workspace: string, session?: string) => PooledBackendSpec;
}): AdmittedScope {
    const { spec, admission, message, meta, parameters, claims, conversationKey, isExternal, provisioned } = options;
    // Neither a local signed grant nor any caller-supplied grant on an
    // external route is forwarded to the backend.
    // Nor is a caller-supplied execution context: only the gateway
    // issues one, below, for an admitted delegation.
    const attributionContext = isExternal
        ? null
        : verifySessionAttributionContext(admission.secret, meta[MCP_ATTRIBUTION_CONTEXT_META_KEY], meta[SESSION_GRANT_META_KEY]);
    const {
        [SESSION_GRANT_META_KEY]: _grant,
        [EXECUTION_CONTEXT_META_KEY]: _context,
        [MCP_ATTRIBUTION_CONTEXT_META_KEY]: _attributionContext,
        ...forwardedMeta
    } = meta;
    const { workspace, session, role, runtimeSession } = claims;
    // A backend that holds mutable state of its own -- a browser, an
    // agent coordinator -- is provisioned per session, so one session
    // never inherits another's state. The others are workspace-scoped
    // by design: a project has one index and one filesystem.
    const scopeSession = SESSION_SCOPED_SERVERS.has(spec.server) ? session : undefined;
    const tool = parameters.name;
    const isAdmittedToolCall = message.method === TOOL_CALL_METHOD && typeof tool === "string" && spec.tools.includes(tool);
    const delegatedGoal = !isExternal && isAdmittedToolCall ? admission.resolveDelegatedGoal?.(claims) : null;
    const coordinatorSession =
        isAdmittedToolCall && spec.server === MCP_SERVER_XACPX && XACPX_DELEGATION_TOOLS.has(tool)
            ? admission.provision(spec.server, spec.role, workspace, scopeSession, isExternal ? "external" : "local").env
                  ?.AUTODEV_XACPX_COORDINATOR_SESSION
            : undefined;
    return {
        key: JSON.stringify([workspace, scopeSession ?? null]),
        spec: () => provisioned(workspace, scopeSession),
        owner: isExternal ? `external:${conversationKey}:${session}` : `grant:${session}`,
        correlation: {
            server: spec.server,
            role,
            workspace: admission.workspaceKey(workspace),
            // A Runtime session's grant names its session; a host's own
            // launcher (the Codex app shares one across its threads)
            // does not, and Codex names the session on each call.
            sessionId: isExternal ? null : runtimeSession ? session : safeAutoDevelopmentSessionId(codexTurnSessionId(meta)),
            ...(attributionContext?.provider && { provider: attributionContext.provider }),
            ...(attributionContext?.model && { model: attributionContext.model })
        },
        ...(isExternal &&
            isAdmittedToolCall &&
            conversationKey && {
                goalScope: {
                    conversationKey,
                    role,
                    workspace,
                    session
                },
                server: spec.server
            }),
        ...(isAdmittedToolCall && {
            toolWorkspace: workspace,
            server: spec.server,
            clientSurface: isExternal ? ("chatgpt" as const) : ("local" as const)
        }),
        ...(delegatedGoal && {
            goalScope: delegatedGoal.scope,
            delegatedGoalId: delegatedGoal.goalId
        }),
        ...(coordinatorSession && {
            delegation: { coordinatorSession, workspace, conversation: conversationDigest(conversationKey, claims) }
        }),
        message: { ...message, params: { ...parameters, _meta: forwardedMeta } }
    };
}
function admitted(
    name: string,
    spec: AdmittedBackendSpec | ExternalAdmittedBackendSpec,
    options: ChatgptBackendPoolOptions,
    discoveryCache: CatalogueDiscoveryCache,
    sharedSessions?: SessionResolver
): ScopedController {
    const admission = options.admission;
    if (!admission) throw new Error(`${name} needs gateway admission, which is not configured`);
    const isExternal = spec.kind === "external-admitted";
    const provisioned = (workspace: string, session?: string): PooledBackendSpec => ({
        kind: "stdio",
        tools: spec.tools,
        ...admission.provision(spec.server, spec.role, workspace, session, isExternal ? "external" : "local")
    });
    const refuse = (refusal: string): ScopeResolution => (isExternal ? { refusal, code: -32_000 } : refusal);
    return new ScopedController(
        name,
        provisioned(admission.catalogueWorkspace),
        (message, settlementProbe) => {
            const parameters = isRecord(message.params) ? message.params : {};
            const meta = isRecord(parameters._meta) ? parameters._meta : {};
            const request: AdmittedRequest = { message, meta, parameters, settlementProbe: settlementProbe === true };
            const admittedClaims = isExternal
                ? resolveExternalClaims(name, spec, options, admission, request)
                : resolveLocalClaims(name, admission, meta);
            if (typeof admittedClaims === "string") return refuse(admittedClaims);
            const { claims, conversationKey } = admittedClaims;
            if (claims.role !== spec.role) return refuse(`This session's grant is for the ${claims.role} role, not ${spec.role}.`);
            return admittedScope({
                name,
                spec,
                admission,
                message,
                meta,
                parameters,
                claims,
                conversationKey,
                isExternal,
                provisioned
            });
        },
        options,
        { cache: discoveryCache, shareDiscovery: true },
        isExternal,
        sharedSessions
    );
}

type BackendRoute = PooledBackendController | ScopedController;

function backendRoute(
    name: string,
    spec: PooledBackendSpec | AdmittedBackendSpec | ExternalAdmittedBackendSpec,
    options: ChatgptBackendPoolOptions,
    discoveryCache: CatalogueDiscoveryCache,
    sharedSessions?: SessionResolver
): BackendRoute {
    if (spec.kind === "admitted" || spec.kind === "external-admitted") return admitted(name, spec, options, discoveryCache, sharedSessions);
    return spec.kind === "stdio" && spec.conversationScopedEnv !== undefined
        ? conversationScoped(name, spec as ConversationScopedSpec, options, sharedSessions)
        : new PooledBackendController(
              name,
              spec,
              options,
              {
                  cache: discoveryCache,
                  shareDiscovery: spec.kind === "remote" && name.startsWith("local.")
              },
              sharedSessions
          );
}

/**
The pooled route key that serves one server on the shared ChatGPT surface.
*/
export function chatgptSurfaceServerKey(server: string): string {
    return `${CHATGPT_SURFACE_ROUTE_PREFIX}.${server}`;
}
const CHATGPT_SURFACE_ROUTE_PREFIX = "chatgpt";
// The tool that binds a conversation to its role. It must answer before the
// conversation has a role, so it is served by the surface's session owner.
const BIND_ROLE_TOOL = "bind_role";

interface SurfaceRoleRoute {
    readonly route: BackendRoute;
    readonly tools: ReadonlySet<string>;
}

interface SurfaceRoleToolsResult {
    readonly reply: JsonRecord | null;
    readonly tools: readonly unknown[] | null;
}

async function listSurfaceRoleTools(
    role: string,
    server: string,
    route: BackendRoute,
    approvedTools: ReadonlySet<string>,
    message: JsonRecord,
    sessionId: string | null,
    signal?: AbortSignal
): Promise<SurfaceRoleToolsResult> {
    const reply = await route.handleRequest(message, sessionId, signal);
    const result = isRecord(reply?.result) ? reply.result : null;
    if (!result || !Array.isArray(result.tools)) {
        return {
            reply: reply ?? {
                jsonrpc: "2.0",
                id: message.id ?? null,
                error: {
                    code: -32_000,
                    message: `The ${role} role's ${server} tools/list request was not answered.`
                }
            },
            tools: null
        };
    }

    const listedNames = result.tools.flatMap((entry) => (isRecord(entry) && typeof entry.name === "string" ? [entry.name] : []));
    const listedTools = new Set(listedNames);
    if (
        route instanceof PooledBackendController &&
        !route.supportsToolListChanged() &&
        (listedNames.length !== approvedTools.size || approvedTools.values().some((name) => !listedTools.has(name)))
    ) {
        return {
            reply: {
                jsonrpc: "2.0",
                id: message.id ?? null,
                error: {
                    code: -32_000,
                    message: `The ${role} role's ${server} tool inventory is incomplete.`
                }
            },
            tools: null
        };
    }

    const tools = result.tools.filter((entry) => isRecord(entry) && typeof entry.name === "string" && approvedTools.has(entry.name));
    return { reply: null, tools };
}

/**
One server on the shared ChatGPT surface. ChatGPT lists one tool set for the
app, so discovery answers the union of every role's tools; each call then runs
on the route of the role its conversation is bound to, with that role's
allowlist, workspace confinement and coordinator. A tool outside the role's
allowlist is refused here, before any backend sees it.
*/
class ConversationRoleRoute {
    private readonly server: string;
    private readonly primaryRole: string;
    private readonly routes: ReadonlyMap<string, SurfaceRoleRoute>;
    private readonly sessionOwner: BackendRoute;
    private readonly roleOf: (conversationKey: string) => string | null;
    readonly name: string;

    constructor(
        server: string,
        primaryRole: string,
        routes: ReadonlyMap<string, SurfaceRoleRoute>,
        sessionOwner: BackendRoute,
        roleOf: (conversationKey: string) => string | null
    ) {
        this.name = chatgptSurfaceServerKey(server);
        this.server = server;
        this.primaryRole = primaryRole;
        this.routes = routes;
        this.sessionOwner = sessionOwner;
        this.roleOf = roleOf;
    }

    private async listTools(message: JsonRecord, sessionId: string | null, signal?: AbortSignal): Promise<JsonRecord | null> {
        const replies = await Promise.all(
            Array.from(this.routes, ([role, { route, tools }]) => listSurfaceRoleTools(role, this.server, route, tools, message, sessionId, signal))
        );
        const failure = replies.find(({ reply }) => reply !== null);
        if (failure) return failure.reply;

        const tools = new Map<string, unknown>();
        for (const reply of replies) {
            const roleTools = reply.tools ?? [];
            for (const entry of roleTools) {
                const name = isRecord(entry) ? entry.name : null;
                // The first role to list a tool describes it; the roles share one definition.
                if (typeof name === "string" && !tools.has(name)) tools.set(name, entry);
            }
        }
        return { jsonrpc: "2.0", id: message.id, result: { tools: tools.values().toArray() } };
    }

    createSession(): LogicalSession {
        return this.sessionOwner.createSession();
    }

    getSession(sessionId: string): LogicalSession | undefined {
        return this.sessionOwner.getSession(sessionId);
    }

    deleteSession(sessionId: string): void {
        this.sessionOwner.deleteSession(sessionId);
    }

    attachSse(session: LogicalSession, response: ServerResponse): void {
        this.sessionOwner.attachSse(session, response);
    }

    async handleRequest(message: JsonRecord, sessionId: string | null, signal?: AbortSignal): Promise<JsonRecord | null> {
        const method = message.method;
        if (method === TOOLS_LIST_METHOD) return this.listTools(message, sessionId, signal);
        const parameters = isRecord(message.params) ? message.params : {};
        const isCall = method === TOOL_CALL_METHOD;
        if (
            method === CANCELLED_NOTIFICATION_METHOD &&
            !Object.hasOwn(isRecord(parameters._meta) ? parameters._meta : {}, CHATGPT_CONVERSATION_META_KEY)
        ) {
            // A cancellation without its conversation reaches every role's route;
            // each cancels only its own pending request.
            await Promise.all(this.routes.values().map(({ route }) => route.handleRequest(message, sessionId, signal)));
            return null;
        }
        const isTaskMethod = typeof method === "string" && method.startsWith("tasks/");
        if (!isCall && !isTaskMethod && method !== CANCELLED_NOTIFICATION_METHOD) {
            return this.sessionOwner.handleRequest(message, sessionId, signal);
        }
        const rawId = message.id;
        const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
        const tool = typeof parameters.name === "string" ? parameters.name : null;
        if (tool === BIND_ROLE_TOOL && isCall && this.server === WORKSPACE_CONTROL_SERVER) {
            return this.sessionOwner.handleRequest(message, sessionId, signal);
        }
        const conversationKey = chatgptConversationKey(parameters._meta);
        const role = (conversationKey && this.roleOf(conversationKey)) || this.primaryRole;
        const target = this.routes.get(role);
        if (!target) {
            return id === null ? null : errorResponse(id, `The ${role} role has no ${this.server} tools.`, -32_000);
        }
        if (tool !== null && isCall && !target.tools.has(tool)) {
            return id === null ? null : errorResponse(id, `${this.server}__${tool} is not available to the ${role} role.`, -32_000);
        }
        return target.route.handleRequest(message, sessionId, signal);
    }

    async close(): Promise<void> {
        // The role routes are the pool's own and close with it.
    }
}

/**
Build the shared surface's routes over the pool's role routes.
*/
function chatgptSurfaceRoutes(
    surface: NonNullable<ChatgptBackendPoolConfig["surface"]>,
    config: ChatgptBackendPoolConfig,
    controllers: ReadonlyMap<string, BackendRoute>,
    roleOf: (conversationKey: string) => string | null
): Map<string, ConversationRoleRoute> {
    const routes = new Map<string, ConversationRoleRoute>();
    for (const [server, byRole] of Object.entries(surface.servers)) {
        const roleRoutes = new Map<string, SurfaceRoleRoute>();
        for (const [role, key] of Object.entries(byRole)) {
            const route = controllers.get(key);
            const spec = config.servers[key];
            if (!route || !spec) throw new Error(`The ChatGPT surface names an unknown route for ${role} ${server}: ${key}`);
            roleRoutes.set(role, { route, tools: new Set(spec.tools) });
        }
        const owner = roleRoutes.get(surface.primaryRole) ?? roleRoutes.values().next().value;
        if (!owner) continue;
        const route = new ConversationRoleRoute(server, surface.primaryRole, roleRoutes, owner.route, roleOf);
        routes.set(route.name, route);
    }
    return routes;
}

/**
The session owner of the shared-surface route a role route sits behind.
*/
function surfaceSessionOwnerKey(surface: ChatgptBackendPoolConfig["surface"], key: string): string | null {
    if (!surface) return null;
    for (const byRole of Object.values(surface.servers)) {
        const keys = Object.values(byRole);
        if (!keys.includes(key)) continue;
        const owner = byRole[surface.primaryRole] ?? keys[0]!;
        return owner === key ? null : owner;
    }
    return null;
}

/**
Ask the canonical, affinity-routed XACPX owner about an admitted scope.
The result must match this specific private socket request.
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

async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > MAX_BODY_BYTES) {
            throw new Error("Request body exceeds limit");
        }
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

/**
Start the loopback pooled MCP backend HTTP server consumed by Supergateway.
Each configured server is mounted at `/mcp/<serverName>` and authenticated
with a freshly minted 256-bit Bearer token.
*/
export async function startChatgptBackendPool(
    rawConfig: ChatgptBackendPoolConfig,
    options: ChatgptBackendPoolOptions
): Promise<ChatgptBackendPoolHandle> {
    const config = chatgptBackendPoolConfigSchema.parse(rawConfig);
    const token = options.token?.trim() || randomBytes(32).toString("hex");
    const discoveryCache = new CatalogueDiscoveryCache();
    const controllers = new Map<string, BackendRoute>();
    const switching = new Set<string>();

    const idle = (key: string, session: string, canIgnoreSettledGoalResults = false) => {
        const owner = `external:${key}:${session}`;
        return controllers
            .values()
            .every((controller) => !(controller instanceof ScopedController) || !controller.busyForOwner(owner, canIgnoreSettledGoalResults));
    };

    // Reuse the authorized XACPX frontend to register/recover the exact old
    // coordinator. Lists are not evidence of settlement: only its owning
    // Router generation can acknowledge an idle close.
    async function isDelegationSettled(key: string, role: string, previous: { workspace: string; session: string }, meta: unknown): Promise<boolean> {
        const controller = controllers.get(`${role}.${MCP_SERVER_XACPX}`);
        if (!controller) return true;
        const admission = options.admission;
        if (!admission || !(controller instanceof ScopedController)) return false;
        const bindingIsCurrent = () => {
            const claims = admission.resolveExternal?.(key, role);
            return claims?.workspace === previous.workspace && claims.session === previous.session && claims.role === role;
        };
        if (!bindingIsCurrent()) return false;
        const provision = admission.provision(MCP_SERVER_XACPX, role, previous.workspace, previous.session, "external");
        const environment = { ...options.gatewayEnv, ...provision.env };
        const coordinator = environment.AUTODEV_XACPX_COORDINATOR_SESSION;
        if (!coordinator) return false;
        const session = controller.createSession();
        try {
            const reply = await controller.handleRequest(
                {
                    jsonrpc: "2.0",
                    id: "task_list",
                    method: TOOL_CALL_METHOD,
                    params: { name: "task_list", arguments: {}, _meta: meta }
                },
                session.id,
                undefined,
                true
            );
            const result = isRecord(reply?.result) ? reply.result : null;
            const structured = isRecord(result?.structuredContent) ? result.structuredContent : null;
            if (
                !result ||
                !structured ||
                result.isError === true ||
                !Array.isArray(structured.tasks) ||
                !idle(key, previous.session) ||
                !bindingIsCurrent()
            )
                return false;
            // Use the same environment and socket resolver as the scoped launcher.
            // No caller-provided coordinator or socket is accepted.
            const retirement = await requestWorkspaceCoordinator(
                resolveXacpxOrchestrationSocketPath(undefined, environment),
                {
                    method: XACPX_WORKSPACE_RETIRE_METHOD,
                    params: { coordinatorSession: coordinator, workspace: previous.workspace }
                },
                45_000
            );
            if (!isRecord(retirement) || retirement.coordinatorSession !== coordinator || retirement.closed !== true) return false;
            await controller.retireScope(JSON.stringify([previous.workspace, previous.session]));
            return true;
        } catch {
            return false;
        } finally {
            controller.deleteSession(session.id);
        }
    }

    async function changeExternalWorkspace(key: string, role: string, nomination: string, metadata: unknown) {
        const control = options.admission?.workspaceControl;
        if (!control) throw new Error("Workspace control is unavailable.");
        const fence = externalSwitchKey(key, role);
        if (switching.has(fence)) throw new Error("A workspace change is already in progress.");
        switching.add(fence);
        try {
            const previous = control.get(key, role);
            const destination = control.resolve(nomination);
            if (previous?.workspace === destination) return control.select(key, role, destination, false);
            const isGoalClear = () =>
                !previous ||
                control.goals.get({
                    conversationKey: key,
                    role,
                    workspace: previous.workspace,
                    session: previous.session
                }).goal === null;
            if (!isGoalClear()) {
                throw new Error("Clear the current goal before changing workspace; goal ownership never moves.");
            }
            if (previous && (!idle(key, previous.session) || !(await isDelegationSettled(key, role, previous, metadata)))) {
                throw new Error("The previous workspace has active or unverified delegation or task activity; settle it before changing workspace.");
            }
            return control.select(key, role, destination, true, (session) => session === previous?.session && idle(key, session) && isGoalClear());
        } finally {
            switching.delete(fence);
        }
    }

    const cocoIndexDaemon = options.ensureCocoIndexDaemon ? null : createCocoIndexDaemonSupervisor(options.gatewayEnv);
    const ensureCocoIndexDaemon = options.ensureCocoIndexDaemon ?? (() => cocoIndexDaemon!.ensureRunning());

    async function inspectGoalWorkspaceActivity(scope: ChatgptGoalScope, isReadOnly: boolean): Promise<WorkspaceScopeActivity | null> {
        const { inspectCommandWorkspaceActivity } = await import("./commands-main.ts");
        const isFilesystemBusy = controllers
            .values()
            .some((controller) => controller instanceof ScopedController && controller.isFilesystemMutationActive(scope.workspace));
        if (isFilesystemBusy || !idle(scope.conversationKey, scope.session, true)) {
            return {
                busy: true,
                summary: "Active commands or MCP tool calls are still in progress for this workspace scope."
            };
        }
        const schedulerActivity = options.commandsScheduler?.workspaceActivity(scope.workspace);
        if (schedulerActivity?.busy) {
            return { busy: true, summary: "Commands is still running or queued for this workspace." };
        }
        const delegatedWorkspaces = options.admission?.delegatedCommandWorkspaces?.(scope);
        if (delegatedWorkspaces === null) {
            return { busy: true, summary: "The XACPX coordinator checkpoint could not be verified." };
        }
        const quarantined = new Set(schedulerActivity?.quarantinedWorkspaces);
        const goals = options.admission?.workspaceControl?.goals;
        const pendingCommands = goals?.pendingWorkspaceCommands(scope.workspace) ?? [];
        const workspaces = new Set([
            scope.workspace,
            ...(delegatedWorkspaces ?? []),
            ...pendingCommands.map((command) => command.workspace),
            ...quarantined
        ]);
        const activity = inspectCommandWorkspaceActivity(autodevRunDirectory(options.gatewayEnv), [...workspaces], quarantined);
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
        const commands = controllers.get(`${scope.role}.${MCP_SERVER_COMMANDS}`);
        if (goal?.status === "open" && commands instanceof ScopedController) {
            try {
                if (await commands.reconcileHostedGoalCommands(scope, goal.id)) {
                    return { busy: true, summary: "A hosted Commands submission is awaiting verified native recovery." };
                }
            } catch {
                return { busy: true, summary: "Hosted Commands recovery evidence could not be verified." };
            }
        }
        return null;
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
            if (verdict.success && verdict.data.activity === "idle") state = verdict.data.providerReady ? "available" : "waiting";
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

    const inspectScopeActivity: InspectWorkspaceScopeActivity = async (scope, metadata, inspection) => {
        const isReadOnly = inspection?.readOnly === true;
        const commandsBeforeDelegation = await inspectGoalWorkspaceActivity(scope, isReadOnly);
        if (commandsBeforeDelegation) return commandsBeforeDelegation;
        const xacpxController = controllers.get(`${scope.role}.${MCP_SERVER_XACPX}`);
        if (!xacpxController) {
            const goals = options.admission?.workspaceControl?.goals;
            const current = goals?.get(scope);
            const goal = current?.goal;
            if (!isReadOnly && goals && goal) {
                reconcileGoalMutationReceipts(goals, scope, goal.id, options.codexHome);
                if (goal.providerWait) {
                    const resource = await inspectProviderWait(scope, goal, current.revision, goals, () => Promise.resolve(null));
                    if (resource) return resource;
                }
            }
            return { busy: false };
        }
        const unavailable = {
            busy: true,
            summary: "The gateway could not verify the workspace's delegated work."
        };
        const admission = options.admission;
        if (!admission || !(xacpxController instanceof ScopedController)) return unavailable;
        const session = xacpxController.createSession();
        try {
            const goals = admission.workspaceControl?.goals;
            const current = goals?.get(scope);
            const goal = current?.goal;
            const reply = await xacpxController.handleRequest(
                {
                    jsonrpc: "2.0",
                    id: "goal_task_list",
                    method: TOOL_CALL_METHOD,
                    params: { name: "task_list", arguments: {}, _meta: metadata }
                },
                session.id,
                undefined,
                true
            );
            const result = isRecord(reply?.result) ? reply.result : null;
            const structured = isRecord(result?.structuredContent) ? result.structuredContent : null;
            if (!result || result.isError === true || !Array.isArray(structured?.tasks)) return unavailable;
            const statuses = structured.tasks.map((entry) => xacpxTaskStatusSchema.safeParse(isRecord(entry) ? entry.status : undefined));
            if (statuses.some((status) => !status.success)) return unavailable;
            const associatedTasks = goal ? goalTasks(structured.tasks, scope.workspace, goal.id) : [];
            const activeTaskIds = structured.tasks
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
                    busy: true,
                    requiresHumanInput: true,
                    summary: "Delegated XACPX work is waiting for human input or approval.",
                    prerequisiteIds: activeTaskIds,
                    ...settlement
                };
            }
            if (active.length > 0) {
                return {
                    busy: true,
                    summary: `${String(active.length)} delegated XACPX task(s) or approval(s) are still active.`,
                    prerequisiteIds: activeTaskIds,
                    ...settlement
                };
            }
            const provision = admission.provision(MCP_SERVER_XACPX, scope.role, scope.workspace, scope.session, "external");
            const environment = { ...options.gatewayEnv, ...provision.env };
            const coordinator = environment.AUTODEV_XACPX_COORDINATOR_SESSION;
            if (!coordinator) return unavailable;
            const observed = xacpxScopeActivitySchema.safeParse(
                await requestWorkspaceCoordinator(
                    resolveXacpxOrchestrationSocketPath(undefined, environment),
                    {
                        method: "task.list",
                        params: { coordinatorSession: coordinator, workspace: scope.workspace, activityOnly: true }
                    },
                    5000
                )
            );
            if (!observed.success || observed.data === "unavailable") return unavailable;
            if (observed.data === "approval_required") {
                return {
                    busy: true,
                    requiresHumanInput: true,
                    summary: "An XACPX peer request is waiting for approval.",
                    ...settlement
                };
            }
            if (observed.data === "busy") {
                return {
                    busy: true,
                    summary: "The XACPX coordinator still has active work.",
                    ...settlement
                };
            }
            const commandsAfterDelegation = await inspectGoalWorkspaceActivity(scope, isReadOnly);
            if (commandsAfterDelegation) return commandsAfterDelegation;
            if (!isReadOnly && goals && goal) {
                const latestFailure = latestFailedValidatorTask(structured.tasks, scope.workspace, goal.id);
                if (latestFailure) recordGoalValidatorFailure(goals, scope, goal.id, latestFailure);
                reconcileGoalMutationReceipts(goals, scope, goal.id, options.codexHome);
                const role = goal.providerWait?.role;
                if (role) {
                    const resource = await inspectProviderWait(scope, goal, current.revision, goals, () =>
                        requestWorkspaceCoordinator(
                            resolveXacpxOrchestrationSocketPath(undefined, environment),
                            {
                                method: "task.list",
                                params: { coordinatorSession: coordinator, workspace: scope.workspace, activityOnly: true, providerWaitRole: role }
                            },
                            5000
                        )
                    );
                    if (resource) return { ...resource, ...settlement };
                }
            }
            const providerBlocker = goal ? latestTaskAllocationBlocker(structured.tasks, scope.workspace, goal.id) : null;
            return {
                busy: false,
                prerequisiteIds: [],
                ...settlement,
                ...(providerBlocker && { providerBlocker })
            };
        } catch {
            return unavailable;
        } finally {
            xacpxController.deleteSession(session.id);
        }
    };

    for (const [name, spec] of Object.entries(config.servers)) {
        const sessionOwner = surfaceSessionOwnerKey(config.surface, name);
        controllers.set(
            name,
            backendRoute(
                name,
                spec,
                {
                    ...options,
                    ensureCocoIndexDaemon,
                    isExternalSwitching: (key, role) => switching.has(externalSwitchKey(key, role)),
                    inspectScopeActivity,
                    changeExternalWorkspace
                },
                discoveryCache,
                sessionOwner === null ? undefined : (sessionId) => controllers.get(sessionOwner)?.getSession(sessionId)
            )
        );
    }
    const conversationRoles = options.admission?.workspaceControl?.conversationRoles;
    const surfaceRoutes = config.surface
        ? chatgptSurfaceRoutes(config.surface, config, controllers, (conversationKey) => conversationRoles?.roleOf(conversationKey) ?? null)
        : new Map<string, ConversationRoleRoute>();

    const workspaceControl = options.admission?.workspaceControl;
    const browserTabs = workspaceControl?.browserTabs;
    const browserContinuation =
        browserTabs && workspaceControl && options.browserContinuation
            ? createBrowserContinuationCoordinator({
                  goals: workspaceControl.goals,
                  enrollments: browserTabs,
                  turnHistory: workspaceControl.turnHistory,
                  driver: options.browserContinuation.driver,
                  resolveScope(conversationKey, role) {
                      if (switching.has(externalSwitchKey(conversationKey, role))) return null;
                      const binding = workspaceControl.get(conversationKey, role);
                      return binding && { conversationKey, role, workspace: binding.workspace, session: binding.session };
                  },
                  inspectActivity: inspectScopeActivity,
                  activateGoal: (enrollment) => {
                      settleEnrolledGoalRegistration(workspaceControl, enrollment, (key, role) => switching.has(externalSwitchKey(key, role)));
                  },
                  conversationMetadata: (identity) => ({ [CHATGPT_CONVERSATION_META_KEY]: identity }),
                  record: (event) => {
                      void (async () => {
                          try {
                              const telemetry = await loadSharedTelemetry();
                              telemetry.recordGoalBrowserContinuation(event);
                          } catch {
                              // Telemetry is best effort; the decision is already persisted.
                          }
                      })();
                  }
              })
            : null;
    browserContinuation?.start(options.browserContinuation?.intervalMs);

    const server = createServer((request, response) => {
        void (async () => {
            if (!isTimingSafeBearerMatch(request.headers.authorization, token)) {
                response.writeHead(401, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        error: { code: -32_000, message: "Unauthorized" },
                        id: null
                    })
                );
                return;
            }

            const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
            if (parsedUrl.pathname === "/readyz" && request.method === "GET") {
                response.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
                return;
            }

            const match = MCP_BACKEND_PATH_PATTERN.exec(parsedUrl.pathname);
            const controller = match?.[1] ? (surfaceRoutes.get(match[1]) ?? controllers.get(match[1])) : undefined;
            if (!controller) {
                response.writeHead(404, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        error: { code: -32_001, message: "Unknown MCP backend" },
                        id: null
                    })
                );
                return;
            }

            const rawSessionId = request.headers["mcp-session-id"];
            const sessionIdHeader = typeof rawSessionId === "string" && rawSessionId.trim() ? rawSessionId.trim() : null;

            if (request.method === "DELETE") {
                if (sessionIdHeader) controller.deleteSession(sessionIdHeader);
                response.writeHead(204).end();
                return;
            }

            if (request.method === "GET") {
                if (!sessionIdHeader) {
                    response.writeHead(400).end("Missing Mcp-Session-Id");
                    return;
                }
                const session = controller.getSession(sessionIdHeader);
                if (!session) {
                    response.writeHead(404).end("Session not found");
                    return;
                }
                controller.attachSse(session, response);
                return;
            }

            if (request.method !== "POST") {
                response.writeHead(405).end("Method not allowed");
                return;
            }

            let payload: unknown;
            try {
                const text = await readBody(request);
                payload = JSON.parse(text);
            } catch {
                response.writeHead(400, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        error: { code: -32_700, message: "Parse error" },
                        id: null
                    })
                );
                return;
            }

            const isBatch = Array.isArray(payload);
            const rawMessages: unknown[] = Array.isArray(payload) ? payload : [payload];
            if (rawMessages.length === 0 || !rawMessages.every(isRecord)) {
                response.writeHead(400, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        error: { code: -32_600, message: "Invalid JSON-RPC payload" },
                        id: null
                    })
                );
                return;
            }
            const messages: JsonRecord[] = rawMessages;

            const hasInitialize = messages.some((message) => message.method === "initialize");
            let session: LogicalSession | undefined;
            if (sessionIdHeader) {
                session = controller.getSession(sessionIdHeader);
                if (!session) {
                    response.writeHead(404, { "content-type": "application/json" }).end(
                        JSON.stringify({
                            jsonrpc: "2.0",
                            error: { code: -32_001, message: "Session not found" },
                            id: null
                        })
                    );
                    return;
                }
            } else if (hasInitialize) {
                session = controller.createSession();
            } else {
                response.writeHead(400, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        error: { code: -32_000, message: "Missing Mcp-Session-Id" },
                        id: null
                    })
                );
                return;
            }

            // The HTTP response owns this invocation, not the session's SSE
            // stream or another request with the same client JSON-RPC ID.
            const invocation = new AbortController();
            const onClose = () => {
                if (!response.writableFinished) invocation.abort();
            };
            response.once("close", onClose);
            if (response.destroyed) invocation.abort();
            const responses: JsonRecord[] = [];
            try {
                for (const message of messages) {
                    if (invocation.signal.aborted) break;
                    // Sequential per-POST message ordering matches JSON-RPC batch semantics.
                    // eslint-disable-next-line no-await-in-loop -- preserve message order within one POST batch
                    const reply = await controller.handleRequest(message, session.id, invocation.signal);
                    if (reply) responses.push(reply);
                }
            } finally {
                response.off("close", onClose);
            }
            if (invocation.signal.aborted) {
                if (hasInitialize) controller.deleteSession(session.id);
                return;
            }

            // If initialization failed, do not retain an uninitialized session entry.
            if (hasInitialize && responses.some((reply) => reply.error)) {
                controller.deleteSession(session.id);
            }

            if (responses.length === 0) {
                response.writeHead(202, { "mcp-session-id": session.id }).end();
                return;
            }

            const body = isBatch ? responses : responses[0];
            response
                .writeHead(200, {
                    "content-type": "application/json",
                    "mcp-session-id": session.id
                })
                .end(JSON.stringify(body));
        })().catch(() => {
            if (!response.headersSent) {
                response.writeHead(500, { "content-type": "application/json" }).end(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        error: { code: -32_603, message: "Internal backend pool error" },
                        id: null
                    })
                );
            }
        });
    });

    // Approved commands such as full regression or build suites can exceed
    // Node's default 300s HTTP request timeout. Per-request deadlines are
    // enforced explicitly by sendRawRequest / commandRequestTimeout.
    server.requestTimeout = 0;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
        server.close();
        throw new Error("Failed to bind loopback MCP backend pool");
    }

    return {
        port: address.port,
        token,
        server,
        nativeTaskEvidence: () =>
            collectNativeTaskEvidence(
                (function* () {
                    for (const controller of controllers.values()) yield* controller.taskObservations();
                })()
            ),
        stats: () => Object.fromEntries(Array.from(controllers, ([name, ctrl]) => [name, ctrl.stats()])),
        close: async () => {
            await browserContinuation?.stop();
            const serverClosed = new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
            server.closeAllConnections();
            await serverClosed;
            await Promise.all([...Array.from(controllers.values(), (controller) => controller.close()), cocoIndexDaemon?.close()]);
            const telemetryPromise = sharedTelemetryState.promise;
            if (!telemetryPromise) return;
            const flushTelemetry = async (): Promise<void> => {
                try {
                    const module_ = await telemetryPromise;
                    await module_.flushTelemetry();
                } catch {
                    // Telemetry flush is best-effort during pool shutdown.
                }
            };
            await didSettleWithin(flushTelemetry(), 400);
        }
    };
}
