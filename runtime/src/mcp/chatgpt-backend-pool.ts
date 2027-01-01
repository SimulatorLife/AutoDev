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

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Server, ServerResponse } from "node:http";

import { isTerminal } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
    CallToolResultSchema,
    CancelledNotificationSchema,
    CreateTaskResultSchema,
    JSONRPCErrorResponseSchema,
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
import {
    CHATGPT_OBSERVED_PROVIDER,
    compareStrings,
    isRecord,
    type NativeTaskCounts,
    safeAutoDevelopmentSessionId
} from "@simulatorlife/autodev-core";
import { z } from "zod";

import { didSettleWithin } from "../shared/bounded-wait.ts";
import { errorMessage } from "../shared/error-message.ts";
import { chatgptConversationDigest, type ObservedWorkspaceBinding } from "../shared/native-session-observation.ts";
import { codexTurnSessionId } from "../shared/resolve-workspace.ts";
import { roleToolRefusal } from "../shared/role-access.ts";
import { AUTODEV_DISABLE_KEYCHAIN_ENV, KEYCHAIN_SECRET_NAMES } from "../shared/runtime-secrets.ts";
import { reportGatewaySkillReads } from "../shared/skill-read-observation.ts";
import {
    GOAL_CONTINUE_TOOL,
    MCP_SERVER_AUTODEV,
    MCP_SERVER_COCOINDEX,
    MCP_SERVER_CODE_GRAPH,
    MCP_SERVER_COMMANDS,
    MCP_SERVER_FILESYSTEM,
    MCP_SERVER_LSP,
    MCP_SERVER_PLAYWRIGHT,
    MCP_SERVER_XACPX,
    WORKSPACE_GOAL_SERVER,
    WORKSPACE_GOAL_TOOL_NAMES
} from "../shared/tool-names.ts";
import {
    createCocoIndexDaemonSupervisor,
    createPoolBrowserContinuation,
    createScopeActivityInspector,
    isDelegationSettledForWorkspaceSwitch
} from "./chatgpt-backend-pool-activity.ts";
import {
    abortChangeAttributionCapture,
    activeToolGoalId,
    attributeDelegation,
    beginChangeAttributionCapture,
    classifyGoalCommandResult,
    continuationInvocationOutcome,
    didObserveGoalToolChange,
    didRecordGoalCommandCheck,
    EXECUTION_CONTEXT_META_KEY,
    finishChangeAttributionCapture,
    type GoalCommandEvidenceOutcome,
    type GoalCommandObservation,
    goalTaskOutcome,
    type GoalToolAttempt,
    goalToolAttempt,
    hasOverlappingFilesystemMutation,
    hostedCommandRequestDigest,
    hostedCommandSubmissionIdentity,
    isFilesystemMutationTool,
    isMcpInvalidParametersResponse,
    isTaskPinActiveWork,
    type PendingChangeAttribution,
    recordGoalCommandResult,
    recordGoalTaskOutcome,
    trackActiveCall
} from "./chatgpt-backend-pool-attribution.ts";
import {
    commandRequestTimeout,
    hostedCommandMeta,
    hostedCommandOutcome,
    hostedCommandRunningResult,
    hostedCommandSettledReceiptResult
} from "./chatgpt-backend-pool-hosted-command.ts";
import { createBackendPoolHttpServer } from "./chatgpt-backend-pool-http.ts";
import {
    buildOfflineXacpxReadOnlyResponse,
    isXacpxGenerationLostResponse,
    isXacpxUnavailableResponse,
    isXacpxUnavailableText
} from "./chatgpt-backend-pool-offline-xacpx.ts";
import {
    type CommandsServiceBackendOptions,
    connectCodeGraphInMemoryBackend,
    connectCommandsInMemoryBackend,
    connectCommandsServiceBackend,
    connectCommandsServiceHostedRecovery,
    connectRemotePooledBackend,
    connectStdioPooledBackend,
    connectWorkspaceControlBackend,
    connectWorkspaceGoalBackend,
    flushSharedPoolTelemetry,
    loadSharedPoolTelemetryOrNull,
    observeCurrentOwnerStart
} from "./chatgpt-backend-pool-transport.ts";
import type { ChatgptBrowserTabDriver } from "./chatgpt-browser-turns.ts";
import { GOAL_CONTINUE_BRIDGE_TOOL, GOAL_UI_HTML, GOAL_UI_MIME, GOAL_UI_URI, hasGoalUiResource } from "./chatgpt-goal-ui.ts";
import { chatgptGoalMutationOutputSchema, type ChatgptGoalScope, goalBindingDigests } from "./chatgpt-goals.ts";
import type { ChatgptSessionObserver } from "./chatgpt-session-observation.ts";
import type { CodeGraphService } from "./code-graph-service.ts";
import { readBoundCommandResult } from "./command-result-identity.ts";
import type { CommandScheduler } from "./command-scheduler.ts";
import { hostedNativeRequestId } from "./command-task-store.ts";
import { commandResultSchema, HOSTED_COMMAND_SUBMISSION_KEY, hostedCommandSubmissionKeySchema, isGoalEvidenceCommand } from "./commands-catalogue.ts";
import type { CommandsServer, HostedCommandAdmissionDecision } from "./commands-server.ts";
import type { CommandsServiceOrigin } from "./commands-service-origin.ts";
import { FileChangeReceipts, type PendingFileChange } from "./file-change-receipts.ts";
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
    hostedCommandIndexFile,
    hostedSubmissionBindingExpiresAt,
    hostedSubmissionDeadlineMs,
    isVerifiedHostedCommandSettlement,
    type NativeHostedRecovery
} from "./hosted-command-index.ts";
import { localMcpCredentialEnvironment } from "./launcher.ts";
import type { McpToolCallCorrelation, ToolCallOutcome } from "./mcp-telemetry.ts";
import {
    CHATGPT_CONVERSATION_META_KEY,
    EXTERNAL_ADMISSION_REFUSAL_CODE,
    EXTERNAL_CONVERSATION_IDENTITY_REQUIRED,
    MCP_ATTRIBUTION_CONTEXT_META_KEY,
    SESSION_GRANT_META_KEY,
    type SessionGrantClaims,
    verifySessionAttributionContext,
    verifySessionGrant
} from "./session-grant.ts";
import {
    goalControlCallKind,
    goalControlCorrelationId,
    type InspectWorkspaceScopeActivity,
    nominatedWorkspacePaths,
    WORKSPACE_CONTROL_SERVER,
    WORKSPACE_CONTROL_TOOLS,
    type WorkspaceControl
} from "./workspace-control.ts";

type JsonRecord = Record<string, unknown>;
type JsonRpcId = string | number;

/**
The MCP SDK transports report through the `Transport` contract's callback
properties: they are not `EventTarget`s and expose no `addEventListener`.
Installing the callbacks through one seam keeps that contract explicit.
*/
function assignTransportCallbacks(transport: Transport, callbacks: Partial<Transport>): void {
    Object.assign(transport, callbacks);
}

const JSON_RPC_METHOD_NOT_FOUND = -32_601;
const JSON_RPC_INVALID_PARAMS = -32_602;
const JSON_RPC_INTERNAL_ERROR = -32_603;

/**
A refusal or failure as JSON-RPC. The default says that an existing method could
not be served; only a capability this gateway does not offer is "not found".
*/
function errorResponse(id: JsonRpcId, message: string, code = JSON_RPC_INTERNAL_ERROR): JsonRecord {
    return { jsonrpc: "2.0", id, error: { code, message } };
}

function failureResponse(id: JsonRpcId, error: unknown, fallback: string): JsonRecord {
    return errorResponse(id, error instanceof Error ? error.message : fallback);
}

const filesystemMutationOutcomeSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("outcome_unknown"), retryable: z.literal(false) }),
    z.object({ status: z.literal("refused"), retryable: z.literal(false) })
]);

function filesystemMutationOutcome(id: JsonRpcId, status: "outcome_unknown" | "refused"): JsonRecord {
    const message =
        status === "outcome_unknown"
            ? "The filesystem mutation may already have executed. Its outcome is unknown. Do not retry automatically; inspect the affected path first. `workspace__get_workspace` keeps it under `unconfirmedFileChanges` and says whether the path has changed since."
            : "An earlier filesystem mutation has not settled. No new mutation was forwarded. Read-only inspection is still available.";
    return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: message }], structuredContent: { status, retryable: false }, isError: true }
    };
}

/**
Close a change's receipt once its outcome is known: any reply but an unknown one.
*/
function settleFileChange(change: PendingFileChange | null, response: JsonRecord | null): void {
    if (!change || !response) return;
    const result = isRecord(response.result) ? response.result : null;
    const known = filesystemMutationOutcomeSchema.safeParse(result?.structuredContent);
    if (known.success && known.data.status === "outcome_unknown") return;
    change.settle();
}

function hostedFilesystemMutationOutcome(response: JsonRecord): JsonRecord {
    const result = isRecord(response.result) ? response.result : null;
    if (response.error || result?.isError !== true || !filesystemMutationOutcomeSchema.safeParse(result.structuredContent).success) return response;
    return { ...response, result: { ...result, isError: false } };
}

const identifier = z.string().regex(/^[a-zA-Z0-9_.-]+$/u);
const toolIdentifier = z.string().regex(/^[a-zA-Z0-9_.-]+$/u);

export const CHATGPT_MCP_POOL_PORT_ENV = "AUTODEV_MCP_POOL_PORT";
export const CHATGPT_MCP_POOL_TOKEN_ENV = "AUTODEV_MCP_POOL_TOKEN";
const DEFAULT_BACKEND_IDLE_TIMEOUT_MS = 180_000;
const REQUEST_TIMEOUT_MS = 15_000;
export const CHATGPT_MCP_BACKEND_COLD_START_TIMEOUT_MS = 30_000;
const TOOL_CALL_TIMEOUT_MS = 60_000;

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
const HOSTED_RESPONSE_BUDGET_MS = 8000;
// A short approved command (including bounded settlement) can still use
// the ordinary request path. Do not pin every fast Git inspection merely
// because the interactive receipt budget is much shorter than its deadline.
const HOSTED_ASYNC_COMMAND_TIMEOUT_MS = 30_000;
/**
A local client calls Commands synchronously too, and abandons the call at its
own tool deadline: Codex Desktop gives up after 300 seconds (calls that ran
273 seconds succeeded; the one that reached 300 failed with "timed out
awaiting tools/call"), while the catalogue approves regression suites for up
to 900 seconds. A local call to a command whose approved deadline is longer
than this budget therefore runs as a native task the pool owns for the
session's grant: it answers with the result when the run settles within the
budget -- the common case -- and otherwise with a running receipt well before
the client's deadline. The receipt carries the idempotencyKey that collects
that run, so the caller needs no key of its own to start one.
*/
const LOCAL_RESPONSE_BUDGET_MS = 240_000;
const MAX_TASK_STATUS_MESSAGE = 1200;

/**
Associate the native task identity with the gateway's admitted attempt.
The gateway owns the observation clock: a child process's wall clock can
differ, so its task creation timestamp must not move the evidence boundary
past the actual gateway admission or receipt. Recovery supplies the original
durably recorded admission time.
*/
function observeRun(observation: GoalCommandObservation, taskId: string): GoalCommandObservation {
    return { ...observation, attempt: { ...observation.attempt, executionId: taskId } };
}

const MAX_SESSIONS_PER_SERVER = 256;
// Limit gateway lifetime bookkeeping, not the backend's own task store.
const MAX_PINNED_TASKS = 256;
// Public pages describe only the caller's owned tasks. Upstream pagination is
// private and bounded by the same gateway task capacity and request deadline.
const TASK_LIST_PAGE_SIZE = 10;
const MAX_TASK_LIST_PAGES = MAX_PINNED_TASKS + 1;
const MAX_BACKEND_TASK_CURSOR_LENGTH = 1024;
const TASK_LIST_CURSOR_PATTERN = /^task-list:[a-f0-9]{64}$/u;
const MAX_TIMER_MS = 2_147_483_647;

function externalSwitchKey(key: string, role: string): string {
    return JSON.stringify([key, role]);
}

function boundedTimerDelayUntil(deadlines: readonly number[]): number {
    const earliestDeadline = Math.min(...deadlines);
    const remainingMs = Math.ceil(earliestDeadline - performance.now());
    return Math.min(MAX_TIMER_MS, Math.max(1, remainingMs));
}

const XACPX_WATCH_TOOLS = new Set(["task_watch", "peer_watch"]);
const XACPX_WATCH_POOL_TIMEOUT_MS = 75_000;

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
const SESSION_SCOPED_SERVERS = new Set<string>([MCP_SERVER_AUTODEV, MCP_SERVER_COMMANDS, MCP_SERVER_PLAYWRIGHT, MCP_SERVER_XACPX]);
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

/**
Deliver only the pinned XACPX frontend's typed observation failure after recording the original MCP error.
It cannot turn arbitrary protocol/argument errors or unknown backend results into successful reads.
*/
const XACPX_OBSERVATION_ERROR_REASONS = {
    ORCHESTRATION_INVALID_REQUEST: "",
    ORCHESTRATION_UNAVAILABLE: "because the orchestration service is unavailable",
    ORCHESTRATION_TRANSPORT_UNAVAILABLE: "because the orchestration transport is unavailable",
    ORCHESTRATION_TRANSPORT_TIMEOUT: "before the orchestration transport deadline",
    ORCHESTRATION_GATEWAY_TIMEOUT: "before the gateway observation deadline",
    ORCHESTRATION_SESSION_AFFINITY_UNAVAILABLE: "because coordinator ownership is unavailable",
    ORCHESTRATION_SESSION_GENERATION_LOST: "because the coordinator's worker generation is gone",
    ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN: "because the worker did not confirm the request",
    ORCHESTRATION_INTERNAL_ERROR: "because the orchestration service reported an internal error"
} as const;
const XACPX_OBSERVATION_TOOLS = new Set(["provider_eligibility", "task_watch", "task_get"]);
const xacpxObservationErrorSchema = z.strictObject({ error: z.strictObject({ code: z.string() }) });

function hostedXacpxObservationOutcome(response: JsonRecord, toolName: string): JsonRecord {
    const result = isRecord(response.result) ? response.result : null;
    if (response.error || result?.isError !== true) return response;
    const typed = xacpxObservationErrorSchema.safeParse(result.structuredContent);
    if (!typed.success || !Object.hasOwn(XACPX_OBSERVATION_ERROR_REASONS, typed.data.error.code)) return response;
    const code = typed.data.error.code as keyof typeof XACPX_OBSERVATION_ERROR_REASONS;
    const isEligibility = toolName === "provider_eligibility";
    const subject = isEligibility ? "eligibility" : "task status";
    const message =
        code === "ORCHESTRATION_INVALID_REQUEST"
            ? isEligibility
                ? "The XACPX eligibility request was refused (invalid delegated role or unauthorized workspace coordinator)."
                : "The XACPX task observation was refused (invalid request or unauthorized workspace coordinator)."
            : `XACPX ${subject} could not be observed ${XACPX_OBSERVATION_ERROR_REASONS[code]}.${isEligibility ? "" : " You can retry task_get with the same taskId; this does not mean the task stopped."}`;
    return {
        ...response,
        result: {
            content: [{ type: "text", text: message }],
            structuredContent: { status: code === "ORCHESTRATION_INVALID_REQUEST" ? "refused" : "unavailable", error: { code, message } },
            isError: false
        }
    };
}

const lspPathRefusalSchema = z.strictObject({ status: z.literal("refused"), reason: z.enum(["absolute_path_required", "scope_denied"]) });

function hostedLspPathRefusal(response: JsonRecord): JsonRecord {
    const result = isRecord(response.result) ? response.result : null;
    if (response.error || result?.isError !== true) return response;
    const typed = lspPathRefusalSchema.safeParse(result.structuredContent);
    if (!typed.success) return response;
    const message =
        typed.data.reason === "absolute_path_required"
            ? "The LSP request requires an absolute file or workspace path. Use an absolute path inside the admitted workspace."
            : "The LSP request was refused because a path was outside the admitted workspace or could not be safely resolved.";
    return { ...response, result: { content: [{ type: "text", text: message }], structuredContent: typed.data, isError: false } };
}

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
> & {
    /**
    A per-session authenticated Runtime Commands service connection factory.
    */
    readonly commandsServiceConnection?: () => CommandsServiceBackendOptions;
};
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
    readonly connectCommandsBackend?: typeof connectCommandsInMemoryBackend;
    /**
  One structural code-graph service for every `code-graph` frontend in the serving gateway.
  */
    readonly codeGraph?: CodeGraphService;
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
  Maximum duration for routine backend requests. Cold initialization and tool discovery
  use `CHATGPT_MCP_BACKEND_COLD_START_TIMEOUT_MS`.
  */
    readonly requestTimeoutMs?: number;
    /**
  How long a hosted call to a long command waits before answering with a
  running receipt; defaults to `HOSTED_RESPONSE_BUDGET_MS`.
  */
    readonly hostedResponseBudgetMs?: number;
    /**
  How long a local call to a long command waits before answering with a
  running receipt; defaults to `LOCAL_RESPONSE_BUDGET_MS`.
  */
    readonly localResponseBudgetMs?: number;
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
  Resolve and cryptographically verify the workspace grant an external
  conversation holds for a role. Returns null when it selected no workspace, or
  its grant is forged or its workspace is no longer eligible.
  */
    resolveExternal?(conversationKey: string, role: string): SessionGrantClaims | null;
    resolveDelegatedGoal?(claims: SessionGrantClaims): {
        readonly scope: ChatgptGoalScope;
        readonly goalId: string;
    } | null;
    delegatedCommandWorkspaces?(scope: ChatgptGoalScope): readonly string[] | null;
    readonly workspaceControl?: WorkspaceControl;
    /**
    Namespace-specific admission policy, before allocating a scoped backend.
    */
    refuseBackendScope?(server: string, role: string, workspace: string): string | null;
    selectExternalForPath?(conversationKey: string, role: string, paths: readonly string[]): SessionGrantClaims | null;
    /**
    Issue a connection for the independently supervised Commands service
    from the gateway's verified local or external admission.
    */
    commandsServiceConnection?(input: {
        readonly role: string;
        readonly workspace: string;
        readonly session?: string;
        readonly origin: CommandsServiceOrigin;
        readonly expiresAt: number;
        readonly hostedRecovery: boolean;
    }): CommandsServiceBackendOptions;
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
    /**
    The transport session this request belongs to, wherever its route keeps
    it, and the token that marks the request in flight on that transport.
    */
    readonly transportSession?: LogicalSession | undefined;
    readonly activityToken: symbol;
    readonly method: string;
    readonly progressToken?: ProgressToken;
    readonly createsTask: boolean;
    readonly filesystemMutation: boolean;
    readonly isXacpxObservation?: boolean;
    readonly hostedSubmissionId?: string;
    readonly isAdmissionCurrent?: () => boolean;
    readonly taskId?: string;
    readonly taskPin?: TaskPin;
    readonly taskInvocation?: GatewayInvocation;
    readonly goalCommand?: GoalCommandObservation;
    readonly changeCapture?: PendingChangeAttribution;
    // Who may see the task this request creates or names.
    readonly taskOwner: string | null;
    readonly taskListSeenIds?: Set<string>;
    readonly timer: NodeJS.Timeout;
    readonly detachAbort: () => void;
    cancelled: boolean;
    forwarding: "registering" | "forwarded";
    replyProcessing: boolean;
    creationRecovery?: Promise<void>;
    resolve(message: JsonRecord): void;
    reject(error: Error): void;
}

interface LiveBackend {
    /**
  Only the trusted Commands frontend can supply an approved deadline.
  */
    commandTimeoutMs?(tool: string, arguments_?: unknown): number | undefined;
    /**
    Whether a fresh submission of one tool may be admitted against the
    workspace's current declarations.
    */
    readonly hostedCommandAdmission?: (tool: string, arguments_?: unknown) => HostedCommandAdmissionDecision;
    readonly hostedRecovery?: CommandsServer["hostedRecovery"];
    send(message: JsonRecord): void;
    setProtocolVersion?(version: string): void;
    close(): Promise<void>;
    retireAndVerify?(): Promise<boolean>;
    kill(): void;
}

interface TaskPin {
    readonly backend: LiveBackend;
    // The conversation (or, without one, the MCP session) that created the
    // task. A task ID is a handle, never a credential: only its owner may read,
    // cancel or list it.
    readonly owner: string;
    readonly invocation: GatewayInvocation;
    readonly hostedSubmissionId?: string;
    goalCommand?: GoalCommandObservation;
    goalCommandOutcome?: GoalCommandEvidenceOutcome;
    changeCapture?: PendingChangeAttribution;
    changeCaptureSettlement?: Promise<void>;
    bgSettle?: Promise<void>;
    hostedRetention?: Promise<{ readonly result?: JsonRecord } | null>;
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
    readonly submissionKey: string;
    readonly requestDigest: string;
    readonly startedAt: number;
    readonly backend: LiveBackend;
    readonly toolName: string;
    readonly parameters: JsonRecord;
    readonly id: JsonRpcId;
    readonly sessionId: string | null;
    readonly owner: string;
    readonly signal: AbortSignal | undefined;
    readonly isAdmissionCurrent?: () => boolean;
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

/**
One MCP transport session. The gateway retains a bounded number of them, so
the record also carries the activity that proves a session may not be
retired: an in-flight request, a live SSE owner and the task receipts its
owner can still name.
*/
interface LogicalSession {
    readonly id: string;
    /**
    Present only for a transport established through a combined public surface.
    */
    readonly publicSurface?: string;
    sse?: ServerResponse | undefined;
    lastSeen: number;
    /**
    The in-flight requests bound to this transport, across every route that
    serves it. One token per forwarded request.
    */
    readonly activeRequests: Set<symbol>;
    /**
    The task receipts this transport's owner can still name. Retiring the
    transport would make them unreachable.
    */
    readonly retainedTasks: Set<string>;
}

/**
The outcome of admitting one transport session. The bounded retention refuses
an admission explicitly when it cannot prove an idle transport to retire.
*/
type SessionAdmission = { readonly admitted: true; readonly session: LogicalSession } | { readonly admitted: false; readonly message: string };

/**
Finds a logical session another route owns. Role routes behind the shared
ChatGPT surface deliver progress to the session the surface route created.
*/
type SessionResolver = (sessionId: string) => LogicalSession | undefined;

/**
Resolution of request-owned sessions is independent of the public catalogue
subscriber set. Private provisioned scopes receive only the former.
*/
interface RouteSessionAccess {
    readonly resolve: SessionResolver;
    readonly publicSubscribers?: () => Iterable<LogicalSession>;
}

function parseJson(value: string): JsonRecord | null {
    try {
        const parsed: unknown = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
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
    private readonly fileChanges: FileChangeReceipts;
    private readonly commandsScheduler: CommandScheduler | undefined;
    private readonly connectCommandsBackend: typeof connectCommandsInMemoryBackend;
    private readonly secretEnv: NodeJS.ProcessEnv;
    private readonly idleTimeoutMs: number;
    private readonly toolCallTimeoutMs: number;
    private readonly requestTimeoutMs: number;
    private readonly coldStartTimeoutMs: number;
    private readonly hostedResponseBudgetMs: number;
    private readonly localResponseBudgetMs: number;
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
    private readonly hostedCommandCreations = new Map<string, { readonly owner: string; readonly promise: Promise<HostedCommandCreationOutcome> }>();
    private readonly codeGraph: ChatgptBackendPoolOptions["codeGraph"];
    private readonly ensureCocoIndexDaemon: (() => Promise<void>) | undefined;

    private live: LiveBackend | null = null;
    private starting: Promise<LiveBackend> | null = null;
    private filesystemRetirement: Promise<void> | null = null;
    private readonly attemptedFilesystemRetirements = new WeakSet<LiveBackend>();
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
    private readonly publicSubscribers: RouteSessionAccess["publicSubscribers"];

    readonly name: string;

    constructor(
        name: string,
        spec: PooledBackendSpec,
        options: ChatgptBackendPoolOptions,
        discovery?: ControllerDiscoveryOptions,
        sessionAccess?: RouteSessionAccess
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
        this.fileChanges = new FileChangeReceipts(options.gatewayEnv);
        this.commandsScheduler = options.commandsScheduler;
        this.connectCommandsBackend = options.connectCommandsBackend ?? connectCommandsInMemoryBackend;
        this.secretEnv = options.secretEnv ?? process.env;
        this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_BACKEND_IDLE_TIMEOUT_MS;
        this.toolCallTimeoutMs = options.toolCallTimeoutMs ?? TOOL_CALL_TIMEOUT_MS;
        this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
        this.coldStartTimeoutMs = Math.max(CHATGPT_MCP_BACKEND_COLD_START_TIMEOUT_MS, this.requestTimeoutMs);
        this.hostedResponseBudgetMs = options.hostedResponseBudgetMs ?? HOSTED_RESPONSE_BUDGET_MS;
        this.localResponseBudgetMs = options.localResponseBudgetMs ?? LOCAL_RESPONSE_BUDGET_MS;
        this.discoveryCache = discovery?.cache ?? null;
        this.discoveryKey = discovery ? discoveryCacheKey(spec) : null;
        this.shareDiscovery = discovery?.shareDiscovery === true && this.discoveryKey !== null;
        this.observations = options.observations ?? null;
        this.chatgptSessions = this.name.startsWith("local.") ? undefined : options.chatgptSessions;
        this.codexHome = options.codexHome;
        this.goals = options.admission?.workspaceControl?.goals;
        this.codeGraph = options.codeGraph;
        this.ensureCocoIndexDaemon = options.ensureCocoIndexDaemon;
        this.resolveSession = sessionAccess?.resolve;
        this.publicSubscribers = sessionAccess?.publicSubscribers;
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
        return new HostedCommandIndex(hostedCommandIndexFile(this.gatewayEnv, this.name));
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
            if (pin.hostedRetention || pin.expiresAt === null || pin.expiresAt > now) {
                continue;
            }

            this.abortTaskChangeCapture(pin);
            this.taskPins.delete(id);
            this.releaseTransportTask(pin.owner, id);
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
            this.releaseTransportTask(pin.owner, id);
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
        const isHosted = pin.hostedSubmissionId !== undefined;
        if (pin.bgSettle || (!isHosted && !pin.goalCommand && !pin.changeCapture)) return;
        pin.bgSettle = (async () => {
            try {
                if (isHosted && (await this.retainHostedTask(backend, task.taskId, pin.owner))) return;
                if (this.taskPins.get(task.taskId) !== pin || task.status === "cancelled") return;
                const hasResultPending = this.pending.values().some((entry) => entry.method === TASK_RESULT_METHOD && entry.taskId === task.taskId);
                if (hasResultPending) return;
                await this.sendRawRequest(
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
            } catch {
                // A background settle must not fail the task that triggered it.
            }
        })();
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
        return errorResponse(pending.clientId, message);
    }

    private noteGoalTaskResultUnavailable(pending: PendingRpc, outcome: "unavailable" | "unknown", detail: string): void {
        const pin = pending.taskPin;
        if (!pending.method.startsWith("tasks/") || !pin?.goalCommand || !this.workspaceControl) return;
        recordGoalTaskOutcome(this.workspaceControl.goals, pin, outcome, detail);
    }

    private async taskErrorReply(pending: PendingRpc, message: JsonRecord): Promise<JsonRecord> {
        const error = isRecord(message.error) ? message.error : null;
        if (pending.hostedSubmissionId) {
            try {
                await pending.backend.hostedRecovery?.forgetHostedSubmission(pending.internalId);
            } catch {
                // A failed durable write cannot establish non-admission.
            }
        }
        if (pending.method.startsWith("tasks/")) {
            const outcome = error?.code === JSON_RPC_METHOD_NOT_FOUND ? "unavailable" : "unknown";
            const tool = pending.taskPin?.invocation.tool ?? "validation";
            const detail = "commands__" + tool + ": " + pending.method + " unavailable; outcome=" + outcome + ".";
            this.noteGoalTaskResultUnavailable(pending, outcome, detail);
        }
        // Preserve the distinction between client argument validation rejections
        // (-32602) and backend infrastructure unavailability (-32603) using a
        // fixed non-leaking message.
        if (pending.createsTask && error?.code === JSON_RPC_INVALID_PARAMS) {
            return errorResponse(
                pending.clientId,
                "Invalid command arguments; verify required parameters, allowed values, and workspace-relative paths.",
                JSON_RPC_INVALID_PARAMS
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
            ...(pending.hostedSubmissionId && { hostedSubmissionId: pending.hostedSubmissionId }),
            ...(pending.goalCommand && { goalCommand: observeRun(pending.goalCommand, task.taskId) }),
            ttl,
            createdAt,
            status: task.status,
            ...(task.statusMessage !== undefined && { statusMessage: task.statusMessage.slice(0, MAX_TASK_STATUS_MESSAGE) }),
            statusUpdatedAt: updatedAt,
            expiresAt: null
        };
        this.taskPins.set(task.taskId, pin);
        this.retainTransportTask(pin.owner, task.taskId);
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

    private taskPinForOwner(backend: LiveBackend, owner: string | null, taskId: string): TaskPin | undefined {
        const pin = this.taskPins.get(taskId);
        return pin && pin.backend === backend && pin.owner === owner ? pin : undefined;
    }

    private ownedTaskPin(pending: PendingRpc, taskId: string): TaskPin | undefined {
        return this.taskPinForOwner(pending.backend, pending.taskOwner, taskId);
    }

    /**
    A private backend page, never a public Task list. The caller's bounded
    collection owns all upstream cursor and duplicate-detection state.
    */
    private listTasksReply(pending: PendingRpc, message: JsonRecord): JsonRecord {
        const seen = pending.taskListSeenIds;
        if (!seen) return this.unavailableTaskReply(pending);
        const parsed = ListTasksResultSchema.safeParse(message.result);
        if (!parsed.success) return this.unavailableTaskReply(pending);
        const { tasks, nextCursor } = parsed.data;
        if (
            tasks.length + seen.size > MAX_PINNED_TASKS ||
            (nextCursor !== undefined && (nextCursor.length === 0 || nextCursor.length > MAX_BACKEND_TASK_CURSOR_LENGTH))
        )
            return this.unavailableTaskReply(pending);
        const uniqueIds = new Set<string>();
        for (const task of tasks) {
            const created = Date.parse(task.createdAt);
            const updated = Date.parse(task.lastUpdatedAt);
            const owned = this.ownedTaskPin(pending, task.taskId);
            if (
                !task.taskId ||
                uniqueIds.has(task.taskId) ||
                seen.has(task.taskId) ||
                !Number.isFinite(created) ||
                !Number.isFinite(updated) ||
                updated < created ||
                (owned && owned.createdAt !== created)
            )
                return this.unavailableTaskReply(pending);
            uniqueIds.add(task.taskId);
        }
        for (const task of tasks) {
            seen.add(task.taskId);
            this.observeTask(pending.backend, task);
        }
        const ownedTasks = tasks.filter((task) => this.ownedTaskPin(pending, task.taskId) !== undefined);
        return this.taskResultEnvelope(pending, {
            tasks: ownedTasks,
            ...(nextCursor !== undefined && { nextCursor })
        });
    }

    private scopedTaskCursor(owner: string, taskId: string, createdAt: number): string {
        return (
            "task-list:" +
            createHash("sha256")
                .update(JSON.stringify(["autodev.task-list.v1", this.name, owner, taskId, createdAt]))
                .digest("hex")
        );
    }

    private isCurrentTaskListCursor(backend: LiveBackend, owner: string, cursor: unknown): cursor is string {
        if (typeof cursor !== "string" || !TASK_LIST_CURSOR_PATTERN.test(cursor)) return false;
        this.pruneTaskPins();
        return this.taskPins
            .entries()
            .some(
                ([taskId, pin]) => pin.backend === backend && pin.owner === owner && this.scopedTaskCursor(owner, taskId, pin.createdAt) === cursor
            );
    }

    /**
    Fetch the backend's complete bounded listing before making a public page.
    A transport cursor may name another caller's task: it never crosses our
    boundary, and a public cursor is validated only in the caller's own list.
    */
    private async listOwnedTasks(options: {
        readonly backend: LiveBackend;
        readonly owner: string;
        readonly id: JsonRpcId;
        readonly sessionId: string | null;
        readonly parameters: unknown;
        readonly signal: AbortSignal | undefined;
    }): Promise<JsonRecord> {
        const { backend, owner, id, sessionId, parameters, signal } = options;
        const { cursor: requestedCursor, ...query } = isRecord(parameters) ? parameters : {};
        const invalidCursor = (): JsonRecord => errorResponse(id, "Invalid task list cursor", JSON_RPC_INVALID_PARAMS);
        if (requestedCursor !== undefined && !this.isCurrentTaskListCursor(backend, owner, requestedCursor)) return invalidCursor();
        const unavailable = (): JsonRecord => errorResponse(id, "Backend task list unavailable");
        const deadline = performance.now() + this.requestTimeoutMs;
        const sourceIds = new Set<string>();
        const cursors = new Set<string>();
        const tasks: Task[] = [];
        // Sequential recursion is intentional: the next private cursor only
        // exists after the previous page. Both count and time are bounded.
        const collectPage = async (page: number, upstreamCursor?: string): Promise<JsonRecord | null> => {
            const remaining = Math.ceil(deadline - performance.now());
            if (this.closing || this.live !== backend || remaining <= 0 || page >= MAX_TASK_LIST_PAGES) return unavailable();
            const reply = await this.sendRawRequest(
                backend,
                TASK_LIST_METHOD,
                { ...query, ...(upstreamCursor !== undefined && { cursor: upstreamCursor }) },
                id,
                sessionId,
                remaining,
                owner,
                signal,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                sourceIds
            );
            if (reply.error) return reply;
            const parsed = ListTasksResultSchema.safeParse(reply.result);
            if (!parsed.success) return unavailable();
            tasks.push(...parsed.data.tasks);
            const nextCursor = parsed.data.nextCursor;
            if (nextCursor === undefined) return null;
            if (cursors.has(nextCursor)) return unavailable();
            cursors.add(nextCursor);
            return collectPage(page + 1, nextCursor);
        };
        const failedPage = await collectPage(0);
        if (failedPage) return failedPage;
        if (this.closing || this.live !== backend || performance.now() > deadline) return unavailable();

        this.pruneTaskPins();
        const owned = tasks
            .filter((task) => this.taskPinForOwner(backend, owner, task.taskId)?.createdAt === Date.parse(task.createdAt))
            .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || compareStrings(left.taskId, right.taskId));
        const offset =
            requestedCursor === undefined
                ? 0
                : owned.findIndex((task) => this.scopedTaskCursor(owner, task.taskId, Date.parse(task.createdAt)) === requestedCursor) + 1;
        if (requestedCursor !== undefined && offset === 0) return invalidCursor();
        const page = owned.slice(offset, offset + TASK_LIST_PAGE_SIZE);
        const last = page.at(-1);
        const nextCursor =
            last && offset + TASK_LIST_PAGE_SIZE < owned.length ? this.scopedTaskCursor(owner, last.taskId, Date.parse(last.createdAt)) : undefined;
        return {
            jsonrpc: "2.0",
            id,
            result: { tasks: page, ...(nextCursor !== undefined && { nextCursor }) }
        };
    }

    private async taskResultReply(pending: PendingRpc, message: JsonRecord, taskId: string, pin: TaskPin): Promise<JsonRecord> {
        const parsed = CallToolResultSchema.safeParse(message.result);
        const result = message.result;
        const hasToolContent = isRecord(result) && (Array.isArray(result.content) || isRecord(result.structuredContent));
        if (!hasToolContent || !parsed.success) {
            const detail = "commands__" + pin.invocation.tool + ": task result was malformed; outcome=unknown.";
            this.noteGoalTaskResultUnavailable(pending, "unknown", detail);
            return this.unavailableTaskReply(pending);
        }
        const related = parsed.data._meta?.[RELATED_TASK_META_KEY];
        const command = parsed.data.structuredContent;
        const hasForeignCommand =
            pin.invocation.server === MCP_SERVER_COMMANDS &&
            command !== undefined &&
            readBoundCommandResult(command, pin.invocation.tool, taskId) === null;
        if (hasForeignCommand || (related !== undefined && related.taskId !== taskId)) {
            const detail = "commands__" + pin.invocation.tool + ": task result identity did not match; outcome=unknown.";
            this.noteGoalTaskResultUnavailable(pending, "unknown", detail);
            return this.unavailableTaskReply(pending);
        }
        // Persist the native outcome at the task-result boundary, before
        // resolving any individual waiter or performing ancillary attribution.
        const isHosted = pin.hostedSubmissionId !== undefined;
        const retained = isHosted ? await this.retainHostedTask(pending.backend, taskId, pin.owner) : null;
        if (isHosted && retained?.result === undefined) return this.unavailableTaskReply(pending);
        if (this.ownedTaskPin(pending, taskId) !== pin) return errorResponse(pending.clientId, TASK_NOT_FOUND_MESSAGE, JSON_RPC_INVALID_PARAMS);
        if (!isHosted) this.observeTaskResult(pin, taskId, parsed.data);
        const resultForDelivery = retained?.result ?? parsed.data;
        const meta = isRecord(resultForDelivery._meta) ? resultForDelivery._meta : {};
        return this.taskResultEnvelope(
            pending,
            related ? { ...resultForDelivery, _meta: { ...meta, [RELATED_TASK_META_KEY]: related } } : resultForDelivery
        );
    }

    private observeTaskResult(pin: TaskPin, taskId: string, toolResult: JsonRecord): void {
        this.markTaskTerminal(pin);
        if (pin.goalCommand && this.workspaceControl) {
            try {
                const command = recordGoalCommandResult(
                    this.workspaceControl.goals,
                    pin.invocation.tool,
                    pin.goalCommand,
                    isRecord(toolResult.structuredContent) ? toolResult.structuredContent : null,
                    toolResult.isError === true
                );
                pin.goalCommandOutcome = classifyGoalCommandResult(pin.invocation.tool, command, toolResult.isError === true);
                // Keep correlation until verified settlement; observation can
                // be retried without changing execution or delivery ownership.
                if (command?.cleanupVerified === true || command?.status === "startup_failure") delete pin.goalCommand;
            } catch {
                // The caller can still fetch its result when the goal store is busy.
            }
        }
        this.settleTaskChangeCapture(pin, taskId, { jsonrpc: "2.0", result: toolResult });
    }

    private taskStatusReply(pending: PendingRpc, message: JsonRecord, taskId: string, pin: TaskPin): JsonRecord {
        const parsed = TaskSchema.safeParse(message.result);
        if (!parsed.success || parsed.data.taskId !== taskId) {
            const detail = "commands__" + pin.invocation.tool + ": " + pending.method + " reply was malformed; outcome=unknown.";
            this.noteGoalTaskResultUnavailable(pending, "unknown", detail);
            return this.unavailableTaskReply(pending);
        }
        this.observeTask(pending.backend, parsed.data);
        if (parsed.data.status === "cancelled" && pin.hostedSubmissionId !== undefined) {
            void this.retainHostedTask(pending.backend, taskId, pin.owner);
        }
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

    private taskReply(pending: PendingRpc, message: JsonRecord): Promise<JsonRecord> {
        const id = pending.clientId;
        if (!pending.createsTask && !pending.method.startsWith("tasks/")) return Promise.resolve({ ...message, id });
        if (JSONRPCErrorResponseSchema.safeParse(message).success) return this.taskErrorReply(pending, message);
        if (pending.createsTask) return Promise.resolve(this.createTaskReply(pending, message));
        if (message.jsonrpc !== "2.0" || "error" in message) return Promise.resolve(this.unavailableTaskReply(pending));
        this.pruneTaskPins();
        if (pending.method === TASK_LIST_METHOD) return Promise.resolve(this.listTasksReply(pending, message));
        const taskId = pending.taskId;
        if (taskId === undefined) return Promise.resolve(errorResponse(id, TASK_NOT_FOUND_MESSAGE, JSON_RPC_INVALID_PARAMS));
        const pin = this.ownedTaskPin(pending, taskId);
        if (!pin || pin !== pending.taskPin) return Promise.resolve(errorResponse(id, TASK_NOT_FOUND_MESSAGE, JSON_RPC_INVALID_PARAMS));
        if (pending.method === TASK_RESULT_METHOD) return this.taskResultReply(pending, message, taskId, pin);
        if (pending.method === "tasks/get" || pending.method === "tasks/cancel")
            return Promise.resolve(this.taskStatusReply(pending, message, taskId, pin));
        return Promise.resolve(this.unavailableTaskReply(pending));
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
        // A non-primary public role can change the combined catalogue even
        // though the primary role owns its clients' HTTP transport sessions.
        // This callback is never granted to a private provisioned scope.
        const subscribers = this.publicSubscribers?.() ?? [];
        for (const session of subscribers) {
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
        if (
            !pending ||
            pending.backend !== backend ||
            pending.cancelled ||
            pending.replyProcessing ||
            pending.progressToken === undefined ||
            !pending.sessionId
        ) {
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

    private retireUnsettledFilesystemBackend(backend: LiveBackend): boolean {
        if (
            this.closing ||
            this.filesystemRetirement ||
            this.attemptedFilesystemRetirements.has(backend) ||
            !backend.retireAndVerify ||
            this.activeCalls > 0 ||
            this.taskPins.size > 0 ||
            this.hostedCommandCreations.size > 0 ||
            this.uncertainTaskBackend !== null
        )
            return false;
        const entries = this.pending.values().toArray();
        if (entries.length === 0 || entries.some((entry) => entry.backend !== backend || !entry.filesystemMutation || !entry.cancelled)) return false;
        if (this.live === backend) {
            this.live = null;
            this.cachedInitialize = null;
            this.cachedTools = null;
        }
        this.attemptedFilesystemRetirements.add(backend);
        this.filesystemRetirement = this.verifyFilesystemRetirement(backend, entries);
        return true;
    }

    private async verifyFilesystemRetirement(backend: LiveBackend, entries: readonly PendingRpc[]): Promise<void> {
        try {
            if (await backend.retireAndVerify?.()) {
                for (const entry of entries) if (this.pending.get(entry.internalId) === entry) this.removePending(entry);
            }
        } catch {
            // Unverified process termination retains its mutation fence.
        } finally {
            this.filesystemRetirement = null;
            this.armIdleTimer();
        }
    }

    private armIdleTimer(): void {
        this.clearIdleTimer();
        const uncertain = this.pending.values().find((entry) => entry.filesystemMutation && entry.cancelled);
        if (uncertain && this.retireUnsettledFilesystemBackend(uncertain.backend)) return;
        if (
            this.closing ||
            !this.live ||
            this.activeCalls > 0 ||
            this.pending.size > 0 ||
            this.hostedCommandCreations.size > 0 ||
            this.idleTimeoutMs <= 0
        ) {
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
        entry.transportSession?.activeRequests.delete(entry.activityToken);
    }

    /** Retain the exact native waiter after client delivery becomes uncertain. A late reply or
    observed native exit can retire it; client timeout/cancellation cannot settle a write. */
    private abandonFilesystemMutation(entry: PendingRpc): void {
        if (entry.cancelled) return;
        entry.cancelled = true;
        clearTimeout(entry.timer);
        entry.detachAbort();
        entry.resolve(filesystemMutationOutcome(entry.clientId, "outcome_unknown"));
        if (!entry.replyProcessing) {
            try {
                entry.backend.send({ jsonrpc: "2.0", method: CANCELLED_NOTIFICATION_METHOD, params: { requestId: entry.internalId } });
            } catch {
                // Cancellation delivery is not proof the mutation stopped.
            }
        }
    }

    private cancelPending(entry: PendingRpc): void {
        if (this.pending.get(entry.internalId) !== entry) return;
        if (entry.filesystemMutation) {
            this.abandonFilesystemMutation(entry);
            return;
        }
        entry.cancelled = true;
        if (entry.createsTask && !entry.hostedSubmissionId && !entry.replyProcessing) this.uncertainTaskBackend = entry.backend;
        this.removePending(entry);
        if (entry.forwarding === "forwarded" && !entry.replyProcessing) {
            entry.backend.send({
                jsonrpc: "2.0",
                method: CANCELLED_NOTIFICATION_METHOD,
                params: { requestId: entry.internalId }
            });
        }
        entry.resolve(errorResponse(entry.clientId, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE));
        this.armIdleTimer();
    }

    /**
    Complete a lost creation acknowledgement from the authoritative native
    receipt, never from a notification or a caller-supplied task ID alone.
    */
    private recoverHostedCreation(entry: PendingRpc): Promise<void> {
        if (entry.creationRecovery) return entry.creationRecovery;
        const submissionId = entry.hostedSubmissionId;
        const tool = entry.taskInvocation?.tool;
        const recovery = entry.backend.hostedRecovery;
        if (
            !submissionId ||
            !tool ||
            !recovery ||
            this.pending.get(entry.internalId) !== entry ||
            entry.forwarding !== "forwarded" ||
            entry.replyProcessing
        ) {
            return Promise.resolve();
        }
        const flight = (async () => {
            try {
                const native = await recovery.recoverHostedTask(submissionId, tool);
                if (!native || native.admissionPending || this.pending.get(entry.internalId) !== entry || entry.replyProcessing) return;
                this.removePending(entry);
                if (native.notAdmitted) {
                    entry.resolve(errorResponse(entry.clientId, "Native command admission ended before launch."));
                    return;
                }
                entry.resolve(this.createTaskReply(entry, { jsonrpc: "2.0", result: { task: native.task } }));
            } catch (error) {
                // Failed reads do not prove absence. Once the exact waiter was
                // removed, an invalid recovered receipt cannot permit replay.
                if (this.pending.get(entry.internalId) !== entry && !entry.cancelled) entry.reject(new Error(errorMessage(error)));
            }
        })();
        entry.creationRecovery = flight;
        void afterSettled(flight, () => {
            if (entry.creationRecovery === flight) delete entry.creationRecovery;
        });
        return flight;
    }

    private handleTaskNotification(backend: LiveBackend, message: JsonRecord): void {
        const parsed = TaskStatusNotificationSchema.safeParse(message);
        if (message.jsonrpc !== "2.0" || !parsed.success) return;
        const task = parsed.data.params;
        if (!this.taskPins.has(task.taskId)) {
            const creation = this.pending
                .values()
                .find((entry) => entry.backend === backend && entry.hostedSubmissionId?.replaceAll("-", "") === task.taskId);
            if (creation) {
                void afterSettled(this.recoverHostedCreation(creation), () => {
                    this.observeTask(backend, task);
                    this.armIdleTimer();
                });
                return;
            }
        }
        this.observeTask(backend, task);
        this.armIdleTimer();
    }

    private handleBackendMessage(backend: LiveBackend, message: JsonRecord | null): void {
        if (!message) return;
        const rawId = message.id;
        const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
        if (typeof message.method === "string") {
            if (id !== null) {
                backend.send(errorResponse(id, "MCP client capability is not externally approved", JSON_RPC_METHOD_NOT_FOUND));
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
                this.handleTaskNotification(backend, message);
            }
            return;
        }
        if (id === null) return;
        const key = String(id);
        const pending = this.pending.get(key);
        if (!pending || pending.backend !== backend || pending.replyProcessing || pending.forwarding !== "forwarded") return;
        pending.replyProcessing = true;
        clearTimeout(pending.timer);
        void this.finishBackendReply(pending, message);
    }

    private async finishBackendReply(pending: PendingRpc, message: JsonRecord): Promise<void> {
        try {
            const reply = await this.taskReply(pending, message);
            if (this.pending.get(pending.internalId) !== pending) return;
            this.removePending(pending);
            if (!pending.cancelled) pending.resolve(reply);
        } catch (error) {
            if (this.pending.get(pending.internalId) !== pending) return;
            this.removePending(pending);
            pending.reject(new Error(errorMessage(error)));
        } finally {
            this.armIdleTimer();
        }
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
            if (entry.filesystemMutation) this.abandonFilesystemMutation(entry);
            else {
                this.removePending(entry);
                entry.reject(new Error(reason));
            }
        }
        this.retireUnsettledFilesystemBackend(backend);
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
        return { ...childEnvironment, ...localMcpCredentialEnvironment(server, this.secretEnv) };
    }

    private async spawnLiveBackend(): Promise<LiveBackend> {
        this.spawns += 1;
        const transportHost = {
            name: this.name,
            isClosing: () => this.closing,
            isLiveBackend: (backend: LiveBackend) => this.live === backend,
            assignTransportCallbacks,
            handleBackendMessage: (backend: LiveBackend, message: JsonRecord | null) => this.handleBackendMessage(backend, message),
            handleBackendExit: (backend: LiveBackend, reason: string) => this.handleBackendExit(backend, reason),
            rejectPendingRemoteRpc: () => {},
            parseJsonLine: parseJson
        };
        if (this.spec.kind === WORKSPACE_GOAL_BACKEND_KIND) {
            const control = this.workspaceControl;
            if (!control) throw new Error("Workspace control is unavailable.");
            return connectWorkspaceGoalBackend(transportHost, {
                role: this.spec.role,
                control,
                conversationKey: chatgptConversationKey,
                conversationIdentity: chatgptConversationIdentity,
                isExternalSwitching: this.isExternalSwitching,
                inspectScopeActivity: this.inspectScopeActivity,
                commandsScheduler: this.commandsScheduler,
                browserDriver: this.browserDriver
            });
        }
        if (this.spec.kind === WORKSPACE_CONTROL_BACKEND_KIND) {
            if (!this.workspaceControl) throw new Error("Workspace control is unavailable.");
            const { role } = this.spec;
            return connectWorkspaceControlBackend(transportHost, {
                role,
                tools: this.spec.tools,
                control: this.workspaceControl,
                conversationKey: chatgptConversationKey,
                conversationIdentity: chatgptConversationIdentity,
                isExternalSwitching: this.isExternalSwitching,
                inspectScopeActivity: this.inspectScopeActivity,
                lastServerCall: (server) => this.observations?.lastCall(server, role) ?? null,
                unconfirmedFileChanges: (scope) => this.fileChanges.unconfirmed(scope),
                changeExternalWorkspace: this.changeExternalWorkspace,
                browserDriver: this.browserDriver
            });
        }
        if (this.spec.kind === "remote") {
            return connectRemotePooledBackend(transportHost, this.spec, this.secretEnv, (live, messageId, errorText) => {
                const entry = this.pending.get(messageId);
                if (!entry || entry.backend !== live) {
                    return;
                }

                if (entry.createsTask) this.uncertainTaskBackend = live;
                this.removePending(entry);
                entry.resolve(errorResponse(entry.clientId, errorText));
            });
        }

        const childEnvironment = await this.buildLocalChildEnv();
        if (this.spec.server === MCP_SERVER_CODE_GRAPH && this.codeGraph) {
            return connectCodeGraphInMemoryBackend(transportHost, this.spec.cwd, this.codeGraph, this.allowed);
        }
        if (this.spec.server === MCP_SERVER_COMMANDS && this.spec.commandsServiceConnection) {
            return connectCommandsServiceBackend(transportHost, this.spec.commandsServiceConnection());
        }
        if (this.spec.server === MCP_SERVER_COMMANDS && this.commandsScheduler) {
            return this.connectCommandsBackend(
                transportHost,
                import.meta.dirname,
                childEnvironment,
                this.spec.args,
                this.commandsScheduler,
                this.workspaceControl?.goals
            );
        }
        return connectStdioPooledBackend(transportHost, this.spec, childEnvironment);
    }

    /**
  Serve one hosted call to a long approved command through a native task.
  A repeated caller-scoped submission key recovers the same task receipt, and
  the first call waits for its native result only within the short response
  budget.

  A dropped connection only ends the wait; the task and its result stay with
  the owner. Terminal result retrieval uses the native task lifecycle, and
  cancellation is explicit.
  */
    private retainHostedTask(backend: LiveBackend, taskId: string, owner: string): Promise<{ readonly result?: JsonRecord } | null> {
        const pin = this.taskPins.get(taskId);
        if (pin?.backend !== backend || pin.owner !== owner) return Promise.resolve(null);
        if (pin.hostedRetention) return pin.hostedRetention;
        const flight = (async () => {
            try {
                const index = this.hostedIndex();
                const recovery = backend.hostedRecovery;
                const record = index
                    ?.read()
                    .values()
                    .find(
                        (entry) =>
                            entry.submissionId === pin.hostedSubmissionId && entry.owner === owner && (entry.taskId === "" || entry.taskId === taskId)
                    );
                if (!index || !recovery || !record || !pin.hostedSubmissionId) return null;
                // Record settlement and its bounded previous-release cache; the native
                // task store remains authoritative while it retains the terminal result.
                const outcome = await index.reconcileNative(record, recovery);
                if (outcome.status !== "settled") return null;
                const result = outcome.result;
                if (result && this.taskPins.get(taskId) === pin) this.observeTaskResult(pin, taskId, result);
                return result === undefined ? {} : { result };
            } catch {
                // Native storage retains the authoritative result; no second launch.
                return null;
            }
        })();
        pin.hostedRetention = flight;
        void afterSettled(flight, () => {
            if (pin.hostedRetention === flight) delete pin.hostedRetention;
        });
        return flight;
    }

    private async reconcileGoalHostedEntry(
        entry: DurableHostedCommandEntry,
        scope: ChatgptGoalScope,
        goalId: string,
        index: HostedCommandIndex,
        recovery?: NativeHostedRecovery
    ): Promise<boolean> {
        if (!recovery) return !isVerifiedHostedCommandSettlement(entry);
        const outcome = await index.reconcileNative(entry, recovery);
        // Result retention is independent of settlement. A proven expired
        // result adds no new goal evidence but does not keep work active.
        // An expired receipt with an unresolved admission remains fenced.
        if (outcome.status === "expired") return !isVerifiedHostedCommandSettlement(outcome.entry);
        if (outcome.status !== "settled") return true;
        const result = outcome.result;
        if (!result) return !isVerifiedHostedCommandSettlement(outcome.entry);
        const command = commandResultSchema.safeParse(result.structuredContent);
        if (!command.success || command.data.commandId !== outcome.entry.toolName) return false;
        // An interrupted native receipt can explain a pending check, but
        // cannot establish a fresh pass without a verified settlement time.
        if (!command.data.settledAt && command.data.status === "succeeded") return true;
        recordGoalCommandResult(
            this.goals!,
            outcome.entry.toolName,
            observeRun(
                {
                    scope,
                    attempt: { expectedGoalId: goalId, startedAt: new Date(outcome.entry.createdAt).toISOString() },
                    isGoalWorkspaceRoot: true
                },
                outcome.entry.taskId
            ),
            isRecord(result.structuredContent) ? result.structuredContent : null,
            result.isError === true
        );
        return false;
    }

    private async recoverHostedEntry(
        index: HostedCommandIndex,
        persisted: DurableHostedCommandEntry,
        request: HostedCommandRequest
    ): Promise<{ entry: DurableHostedCommandEntry; resultExpired?: true } | { response: JsonRecord }> {
        const { backend, id } = request;
        let recovered = persisted;
        if (persisted.status === "settled") {
            if (persisted.nativeResultExpiresAt !== undefined && persisted.nativeResultExpiresAt <= Date.now()) {
                return { entry: persisted, resultExpired: true };
            }
            if (!backend.hostedRecovery) return { entry: persisted };
        } else if (!backend.hostedRecovery) {
            return { response: errorResponse(id, "Hosted native recovery is unavailable.") };
        }
        if (backend.hostedRecovery) {
            const outcome = await index.reconcileNative(persisted, backend.hostedRecovery);
            if (request.isAdmissionCurrent?.() === false) return { response: errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT) };
            if (outcome.status === "unavailable") {
                return {
                    response: errorResponse(
                        id,
                        "Prior command submission has no verified native task receipt; its outcome is unknown. It was not replayed."
                    )
                };
            }
            recovered = outcome.entry;
            if (outcome.status === "expired") return { entry: recovered, resultExpired: true };
            if (outcome.status === "working") {
                return {
                    response: this.hostedPendingResponse(
                        request,
                        recovered.taskId,
                        recovered.createdAt,
                        outcome.task.statusMessage?.slice(0, MAX_TASK_STATUS_MESSAGE),
                        hostedSubmissionDeadlineMs(recovered)
                    )
                };
            }
        }
        if (recovered.status !== "settled") return { response: errorResponse(id, "Prior command recovery state is unavailable.") };
        return { entry: recovered };
    }

    /**
    The receipt of a submission this process already admitted: its exact
    settled receipt, or the phase it is still running in.
    */
    private admittedTaskReceipt(
        index: HostedCommandIndex,
        persisted: DurableHostedCommandEntry | undefined,
        request: HostedCommandRequest,
        taskId: string,
        pin: TaskPin
    ): Promise<JsonRecord> {
        const { id, toolName, submissionKey } = request;
        if (pin.status === "terminal_unknown" || isTerminal(pin.status)) {
            if (persisted) return this.recoverHostedSubmissionReceipt(index, persisted, request);
            const elapsedMs = Math.max(0, Date.now() - pin.createdAt);
            const result = hostedCommandSettledReceiptResult(
                toolName,
                submissionKey,
                { status: "settled", taskId, createdAt: pin.createdAt },
                elapsedMs
            );
            return Promise.resolve({ jsonrpc: "2.0", id, result });
        }
        return Promise.resolve(this.hostedPendingResponse(request, taskId, pin.createdAt, pin.statusMessage, hostedSubmissionDeadlineMs(persisted)));
    }

    /**
    Whether a fresh submission may be admitted against the workspace's current
    declarations. An already admitted submission is recovered by its durable
    identity and never reaches this decision.
    */
    private freshAdmissionRefusal(backend: LiveBackend, toolName: string, arguments_: unknown): string | undefined {
        const admission = backend.hostedCommandAdmission ? backend.hostedCommandAdmission(toolName, arguments_) : undefined;
        return admission && admission.admitted === false ? admission.message : undefined;
    }

    private async recoverHostedSubmissionReceipt(
        index: HostedCommandIndex,
        persisted: DurableHostedCommandEntry,
        request: HostedCommandRequest
    ): Promise<JsonRecord> {
        const { backend, toolName, id, goalCommand, signal } = request;
        if (request.isAdmissionCurrent?.() === false) return errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT);
        const recoveredEntry = await this.recoverHostedEntry(index, persisted, request);
        if (request.isAdmissionCurrent?.() === false) return errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT);
        if ("response" in recoveredEntry) return recoveredEntry.response;
        const recovered = recoveredEntry.entry;
        if (goalCommand?.isGoalWorkspaceRoot) {
            await this.reconcileHostedGoalCommands(goalCommand.scope, goalCommand.attempt.expectedGoalId, backend.hostedRecovery);
        }
        if (signal?.aborted) return errorResponse(id, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE);
        if (request.isAdmissionCurrent?.() === false) return errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT);
        return {
            jsonrpc: "2.0",
            id,
            result: hostedCommandSettledReceiptResult(
                toolName,
                request.submissionKey,
                { status: "settled", taskId: recovered.taskId, createdAt: recovered.createdAt },
                Math.max(0, Date.now() - recovered.createdAt),
                {
                    ...(recovered.notAdmitted && { notAdmitted: true }),
                    ...(recovered.uncertain && { uncertain: true }),
                    ...("resultExpired" in recoveredEntry && recoveredEntry.resultExpired && { resultExpired: true })
                }
            )
        };
    }

    private async prepareHostedCommand(
        index: HostedCommandIndex,
        key: string,
        request: HostedCommandRequest,
        deadlineMs: number
    ): Promise<DurableHostedCommandEntry> {
        const { backend, toolName, owner, goalCommand } = request;
        const recovery = backend.hostedRecovery;
        if (!recovery) throw new Error("Hosted native admission identity unavailable.");
        if (request.isAdmissionCurrent?.() === false) throw new Error(HOSTED_ADMISSION_NO_LONGER_CURRENT);
        const submissionId = randomUUID();
        const createdAt = Date.now();
        const preparation: DurableHostedCommandEntry = {
            key,
            requestDigest: request.requestDigest,
            owner,
            toolName,
            taskId: "",
            submissionId,
            createdAt,
            expiresAt: hostedSubmissionBindingExpiresAt(createdAt, deadlineMs),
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
            await recovery.prepareHostedSubmission(submissionId, toolName);
            if (request.isAdmissionCurrent?.() === false) throw new Error(HOSTED_ADMISSION_NO_LONGER_CURRENT);
            index.upsert(intent);
        } catch (error) {
            // No native request has been sent. Preserve an explicit
            // non-admission fence even when preparation failed.
            await recovery.rejectHostedSubmission(submissionId);
            const retained = index.read().get(key);
            if (retained?.status === "preparing") {
                await index.acknowledgeSettlement(index.settlePreparation(preparation), recovery);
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
        if (!backend.hostedRecovery) return { kind: "reply", response: errorResponse(id, "Hosted native admission identity unavailable.") };
        const deadlineMs = backend.commandTimeoutMs?.(toolName, parameters.arguments) ?? 900_000;
        const intent = await this.prepareHostedCommand(index, key, request, deadlineMs);
        // The capture belongs to the native admission from here, even if
        // the hosted request returns before its creation acknowledgement.
        if (changeCapture) changeCapture.handedOff = true;
        let pin: TaskPin | undefined;
        try {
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
                intent.submissionId,
                request.isAdmissionCurrent
            );
            const receipt = CreateTaskResultSchema.safeParse(created.result);
            if (!receipt.success) {
                // Reconcile independently proven non-admission or settlement;
                // an ambiguous wire response alone cannot authorize a replay.
                await index.reconcileNative(intent, backend.hostedRecovery);
                return { kind: "reply", response: created };
            }
            const taskId = receipt.data.task.taskId;
            if (taskId !== intent.submissionId?.replaceAll("-", "")) throw new Error("Hosted native task identity did not match submission.");
            pin = this.taskPins.get(taskId);
            if (!pin) return { kind: "reply", response: errorResponse(id, "Backend task creation unavailable") };
            index.upsert({
                ...intent,
                taskId,
                createdAt: pin.createdAt,
                expiresAt: hostedSubmissionBindingExpiresAt(pin.createdAt, deadlineMs),
                status: "working"
            });
            this.hostedCommandTasks.set(key, taskId);
            // A command can settle before the creation reply reaches the pool.
            if (pin.status === "terminal_unknown" || isTerminal(pin.status)) void this.retainHostedTask(backend, taskId, owner);
            return { kind: "created", taskId, pin };
        } finally {
            if (!pin && changeCapture) abortChangeAttributionCapture(changeCapture);
        }
    }

    private hostedWaitRemaining(startedAt: number): number {
        return Math.max(0, Math.ceil(this.commandResponseBudgetMs() - (performance.now() - startedAt)));
    }

    /**
How long a non-Task call to a long command may wait for its run before the
pool answers with a running receipt: within the hosted tunnel's deadline for
a ChatGPT conversation, within the local client's tool deadline otherwise.
*/
    private commandResponseBudgetMs(): number {
        return this.name.startsWith("local.") ? this.localResponseBudgetMs : this.hostedResponseBudgetMs;
    }

    private hostedPendingResponse(
        request: HostedCommandRequest,
        taskId: string,
        createdAt: number,
        phase: string | undefined,
        deadlineMs: number | undefined
    ): JsonRecord {
        const { toolName, id } = request;
        return {
            jsonrpc: "2.0",
            id,
            result: hostedCommandRunningResult(
                toolName,
                request.submissionKey,
                { status: "working", taskId, createdAt },
                {
                    elapsedMs: Math.max(0, Date.now() - createdAt),
                    ...(phase !== undefined && { phase }),
                    ...(deadlineMs !== undefined && { deadlineMs })
                }
            )
        };
    }

    private hostedCommandCall(request: HostedCommandRequest): Promise<JsonRecord> {
        const { backend, toolName, id, owner, changeCapture, submissionKey, requestDigest } = request;
        if (request.signal?.aborted) return Promise.resolve(errorResponse(id, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE));
        if (request.isAdmissionCurrent?.() === false) return Promise.resolve(errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT));
        const index = this.hostedIndex();
        if (!index) throw new Error("Hosted command recovery index is unavailable.");
        const key = hostedCommandSubmissionIdentity(owner, submissionKey);
        // Validate before following any in-memory creation or task pin.
        const persisted = index.lookupSubmission(key, requestDigest, owner, toolName);
        const discardRejoinCapture = () => {
            if (!changeCapture || changeCapture.handedOff) return;
            changeCapture.handedOff = true;
            abortChangeAttributionCapture(changeCapture);
        };
        if (persisted?.status === "settled") {
            discardRejoinCapture();
            return this.recoverHostedSubmissionReceipt(index, persisted, request);
        }
        this.pruneTaskPins();
        const taskId = this.hostedCommandTasks.get(key);
        const pin = taskId === undefined ? undefined : this.taskPins.get(taskId);
        if (taskId && pin?.backend === backend && pin.owner === owner && pin.status !== "cancelled") {
            discardRejoinCapture();
            return this.admittedTaskReceipt(index, persisted, request, taskId, pin);
        }
        this.hostedCommandTasks.delete(key);
        // Concurrent callers join creation even while its write-ahead record exists.
        let creation = this.hostedCommandCreations.get(key)?.promise;
        if (creation) {
            discardRejoinCapture();
            const pending = this.pending
                .values()
                .find((entry) => entry.backend === backend && entry.hostedSubmissionId === persisted?.submissionId && entry.taskOwner === owner);
            if (pending?.hostedSubmissionId) void this.recoverHostedCreation(pending);
            if (persisted?.submissionId) {
                return Promise.resolve(
                    this.hostedPendingResponse(
                        request,
                        persisted.submissionId.replaceAll("-", ""),
                        persisted.createdAt,
                        "Native admission acknowledgement pending; command start is not yet confirmed.",
                        hostedSubmissionDeadlineMs(persisted)
                    )
                );
            }
        } else {
            if (persisted) {
                discardRejoinCapture();
                return this.recoverHostedSubmissionReceipt(index, persisted, request);
            }
            // A fresh submission is admitted against the workspace's current
            // declarations. An undeclared script is refused here, before any
            // durable reservation exists, so it never consumes native
            // admission capacity. An already admitted submission never reaches
            // this check: its exact receipt is recovered above.
            const refusal = this.freshAdmissionRefusal(backend, toolName, request.parameters.arguments);
            if (refusal !== undefined) {
                discardRejoinCapture();
                return Promise.resolve(errorResponse(id, refusal, JSON_RPC_INVALID_PARAMS));
            }
            creation = this.createHostedCommandTask(index, key, request);
            this.hostedCommandCreations.set(key, { owner, promise: creation });
            const pendingCreation = creation;
            // The hosted request does not own the lifetime of native admission.
            // Keep concurrent retries single-flighted until it actually settles.
            void afterSettled(pendingCreation, () => {
                if (this.hostedCommandCreations.get(key)?.promise !== pendingCreation) return;
                this.hostedCommandCreations.delete(key);
                this.armIdleTimer();
            });
        }
        return this.awaitHostedCreation(index, key, request, creation);
    }

    private async awaitHostedCreation(
        index: HostedCommandIndex,
        key: string,
        request: HostedCommandRequest,
        creation: Promise<HostedCommandCreationOutcome>
    ): Promise<JsonRecord> {
        const { id, owner, toolName, startedAt } = request;
        if (!(await didSettleWithin(creation, this.hostedWaitRemaining(startedAt), request.signal))) {
            if (request.isAdmissionCurrent?.() === false) return errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT);
            if (request.signal?.aborted) return errorResponse(id, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE);
            const retained = index.read().get(key);
            if (!retained || retained.owner !== owner || retained.toolName !== toolName || !retained.submissionId) {
                return errorResponse(id, "Native command admission is unverified; no retry was started.");
            }
            // A durable submission identifies the eventual native task even
            // before its creation acknowledgement arrives. Do not imply that
            // the subprocess started, and do not abandon the admission fence.
            return this.hostedPendingResponse(
                request,
                retained.submissionId.replaceAll("-", ""),
                retained.createdAt,
                "Native admission acknowledgement pending; command start is not yet confirmed.",
                hostedSubmissionDeadlineMs(retained)
            );
        }
        const outcome = await creation;
        if (request.isAdmissionCurrent?.() === false) return errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT);
        if (outcome.kind === "reply") return { ...outcome.response, id };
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
        const { backend, id, sessionId, owner, signal } = request;
        const { taskId, pin, startedAt } = run;
        if (request.isAdmissionCurrent?.() === false) return errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT);
        const retained = index.read().get(key);
        if (retained?.status === "settled") return this.recoverHostedSubmissionReceipt(index, retained, request);
        const budget = new AbortController();
        const timer = setTimeout(() => budget.abort(), this.hostedWaitRemaining(startedAt));
        timer.unref();
        try {
            const waitSignal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
            const reply = await this.sendRawRequest(
                backend,
                TASK_RESULT_METHOD,
                { taskId },
                id,
                sessionId,
                commandRequestTimeout(this.toolCallTimeoutMs, hostedSubmissionDeadlineMs(retained)),
                owner,
                waitSignal,
                pin
            );
            if (request.isAdmissionCurrent?.() === false) return errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT);
            if (budget.signal.aborted && !signal?.aborted) {
                return this.hostedPendingResponse(request, taskId, pin.createdAt, pin.statusMessage, hostedSubmissionDeadlineMs(retained));
            }
            if (signal?.aborted) return reply;
            if (!isRecord(reply.result)) {
                const recovered = index.read().get(key);
                return recovered?.status === "settled" ? this.recoverHostedSubmissionReceipt(index, recovered, request) : reply;
            }
            // The task reply handler has already durably retained the result,
            // regardless of whether this caller is still waiting.
            if (pin.changeCaptureSettlement && !(await didSettleWithin(pin.changeCaptureSettlement, this.hostedWaitRemaining(startedAt), signal))) {
                if (signal?.aborted) return errorResponse(id, EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE);
                if (request.isAdmissionCurrent?.() === false) return errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT);
                return this.hostedPendingResponse(
                    request,
                    taskId,
                    pin.createdAt,
                    "Command result retained; final attribution settlement pending.",
                    hostedSubmissionDeadlineMs(retained)
                );
            }
            await pin.changeCaptureSettlement;
            if (signal?.aborted) return reply;
            if (request.isAdmissionCurrent?.() === false) return errorResponse(id, HOSTED_ADMISSION_NO_LONGER_CURRENT);
            this.hostedCommandTasks.delete(key);
            const settled = index.read().get(key);
            if (settled?.status !== "settled" || settled.taskId !== taskId) {
                return errorResponse(id, "Native command result retention is unverified; retry the same submission.");
            }
            return hostedSettledResponse(id, reply.result, taskId, pin.createdAt);
        } finally {
            clearTimeout(timer);
        }
    }

    private async rejectUnforwardedHosted(backend: LiveBackend, submissionId: string, requestId?: string): Promise<void> {
        const recovery = backend.hostedRecovery;
        if (!recovery) return;
        if (requestId !== undefined) {
            try {
                await recovery.forgetHostedSubmission(requestId);
            } catch {
                // The reservation remains fenced if cleanup cannot be observed.
            }
        }
        try {
            await recovery.rejectHostedSubmission(submissionId);
        } catch {
            // Never turn transport failure into affirmative non-admission.
        }
    }

    private async forwardHostedNative(entry: PendingRpc, message: JsonRecord): Promise<void> {
        const submissionId = entry.hostedSubmissionId;
        const recovery = entry.backend.hostedRecovery;
        if (!submissionId || !recovery) return;
        try {
            await recovery.registerHostedSubmission(entry.internalId, submissionId);
        } catch {
            await this.rejectUnforwardedHosted(entry.backend, submissionId, entry.internalId);
            if (this.pending.get(entry.internalId) === entry) {
                this.removePending(entry);
                entry.resolve(errorResponse(entry.clientId, "Native command registration is unverified; no command was forwarded."));
                this.armIdleTimer();
            }
            return;
        }
        if (
            this.pending.get(entry.internalId) !== entry ||
            this.live !== entry.backend ||
            this.closing ||
            entry.cancelled ||
            entry.isAdmissionCurrent?.() === false
        ) {
            await this.rejectUnforwardedHosted(entry.backend, submissionId, entry.internalId);
            if (this.pending.get(entry.internalId) === entry) {
                this.removePending(entry);
                entry.resolve(errorResponse(entry.clientId, "Native command registration ended before forwarding."));
                this.armIdleTimer();
            }
            return;
        }
        entry.forwarding = "forwarded";
        try {
            entry.backend.send(message);
        } catch (error) {
            // Forwarding may already have happened. The durable admission
            // fence stays authoritative; never reject a potentially sent task.
            if (this.pending.get(entry.internalId) === entry) {
                this.removePending(entry);
                entry.reject(new Error(errorMessage(error)));
                this.armIdleTimer();
            }
        }
    }

    private timeoutPending(internalId: string): void {
        const entry = this.pending.get(internalId);
        if (!entry) return;
        if (entry.hostedSubmissionId) {
            if (entry.forwarding === "registering") {
                // No forward has occurred. Abandon this exact waiter;
                // late registration cannot send, and only authoritative
                // native rejection (including owned close) settles the fence.
                this.removePending(entry);
                entry.resolve(errorResponse(entry.clientId, "Native command registration timed out before forwarding."));
                this.armIdleTimer();
            } else {
                // A forwarded request may have been admitted. Keep its
                // creation single-flighted and recover an authoritative receipt.
                void this.recoverHostedCreation(entry);
            }
            return;
        }
        if (entry.filesystemMutation) {
            this.abandonFilesystemMutation(entry);
            return;
        }
        this.removePending(entry);
        if (entry.createsTask) this.uncertainTaskBackend = entry.backend;
        if (!entry.cancelled) {
            try {
                entry.backend.send({
                    jsonrpc: "2.0",
                    method: CANCELLED_NOTIFICATION_METHOD,
                    params: { requestId: internalId, reason: "timeout" }
                });
            } catch {
                // The read deadline already elapsed. A failed best-effort cancellation cannot
                // erase that receipt or turn a lost observation into argument validation.
            }
        }
        entry.resolve(
            entry.isXacpxObservation
                ? {
                      jsonrpc: "2.0",
                      id: entry.clientId,
                      result: {
                          content: [{ type: "text", text: "XACPX observation did not complete (ORCHESTRATION_GATEWAY_TIMEOUT)." }],
                          structuredContent: { error: { code: "ORCHESTRATION_GATEWAY_TIMEOUT" } },
                          isError: true
                      }
                  }
                : errorResponse(entry.clientId, "External MCP request timed out")
        );
        // If no other calls are active, recycle a backend that timed out so a
        // wedged server does not poison subsequent requests.
        this.pruneTaskPins();
        if (this.live !== entry.backend || this.pending.size > 0 || this.taskPins.size > 0 || this.uncertainTaskBackend !== null) {
            return;
        }

        this.live = null;
        this.cachedInitialize = null;
        this.cachedTools = null;
        void entry.backend.close().catch(() => {});
    }

    private rawRequestAdmissionRefusal(
        backend: LiveBackend,
        isTaskCreation: boolean,
        signal?: AbortSignal,
        hostedSubmissionId?: string,
        isAdmissionCurrent?: () => boolean
    ): { message: string; code?: number } | null {
        if (signal?.aborted) return { message: EXTERNAL_MCP_REQUEST_CANCELLED_MESSAGE };
        if (isTaskCreation && !this.canCreateTask()) return { message: "Backend task retention capacity unavailable" };
        if (hostedSubmissionId !== undefined && (this.closing || this.live !== backend || isAdmissionCurrent?.() === false)) {
            return { message: "Native command backend ended before forwarding." };
        }
        return null;
    }

    private isFilesystemMutationFenced(isMutation: boolean): boolean {
        return isMutation && this.hasAbandonedFilesystemMutation();
    }

    private hasAbandonedFilesystemMutation(): boolean {
        return this.pending.values().some((entry) => entry.filesystemMutation && entry.cancelled);
    }

    private isNativeFilesystemMutation(method: string, parameters: unknown): boolean {
        return (
            method === TOOL_CALL_METHOD &&
            this.spec.kind === "stdio" &&
            isRecord(parameters) &&
            parameters.task === undefined &&
            isFilesystemMutationTool(this.spec.server, parameters.name)
        );
    }

    private async sendRawRequest(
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
        hostedSubmissionId?: string,
        isAdmissionCurrent?: () => boolean,
        taskListSeenIds?: Set<string>
    ): Promise<JsonRecord> {
        const createsTask = method === TOOL_CALL_METHOD && isRecord(parameters) && parameters.task !== undefined;
        const filesystemMutation = this.isNativeFilesystemMutation(method, parameters);
        if (this.isFilesystemMutationFenced(filesystemMutation)) return filesystemMutationOutcome(clientId, "refused");
        const refusal = this.rawRequestAdmissionRefusal(backend, createsTask, signal, hostedSubmissionId, isAdmissionCurrent);
        if (refusal) {
            if (hostedSubmissionId !== undefined) await this.rejectUnforwardedHosted(backend, hostedSubmissionId);
            return errorResponse(clientId, refusal.message, refusal.code);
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
                return errorResponse(clientId, TASK_NOT_FOUND_MESSAGE, JSON_RPC_INVALID_PARAMS);
        }
        if (hostedSubmissionId !== undefined && (!createsTask || !backend.hostedRecovery)) {
            throw new Error("Hosted native submission registration unavailable.");
        }
        const internalId = hostedSubmissionId === undefined ? `pool:${++this.nextInternalId}` : hostedNativeRequestId(hostedSubmissionId);
        const transportSession = this.transportSession(sessionId);
        const activityToken = Symbol("transport-request");
        const meta = isRecord(parameters) && isRecord(parameters._meta) ? parameters._meta : null;
        const progressToken = ProgressTokenSchema.safeParse(meta?.progressToken);
        const forwardedParameters =
            progressToken.success && isRecord(parameters) ? { ...parameters, _meta: { ...meta, progressToken: internalId } } : parameters;
        return new Promise<JsonRecord>((resolve, reject) => {
            const timer = setTimeout(() => this.timeoutPending(internalId), timeoutMs);
            timer.unref();
            const onAbort = () => {
                const entry = this.pending.get(internalId);
                if (entry) this.cancelPending(entry);
            };
            const entry: PendingRpc = {
                backend,
                internalId,
                clientId,
                sessionId,
                transportSession,
                activityToken,
                method,
                createsTask,
                filesystemMutation,
                ...(!createsTask &&
                    method === TOOL_CALL_METHOD &&
                    this.spec.kind === "stdio" &&
                    this.spec.server === MCP_SERVER_XACPX &&
                    isRecord(parameters) &&
                    typeof parameters.name === "string" &&
                    XACPX_OBSERVATION_TOOLS.has(parameters.name) && { isXacpxObservation: true }),
                ...(hostedSubmissionId !== undefined && { hostedSubmissionId }),
                ...(isAdmissionCurrent !== undefined && { isAdmissionCurrent }),
                ...(taskId !== undefined && { taskId }),
                ...(taskPin !== undefined && { taskPin }),
                ...(createsTask && taskInvocation && { taskInvocation }),
                ...(createsTask && goalCommand && { goalCommand }),
                ...(createsTask && changeCapture && { changeCapture }),
                taskOwner: taskOwnerId,
                ...(taskListSeenIds !== undefined && { taskListSeenIds }),
                ...(progressToken.success && { progressToken: progressToken.data }),
                timer,
                detachAbort: () => signal?.removeEventListener("abort", onAbort),
                cancelled: false,
                forwarding: hostedSubmissionId === undefined ? "forwarded" : "registering",
                replyProcessing: false,
                resolve,
                reject
            };
            this.pending.set(internalId, entry);
            transportSession?.activeRequests.add(activityToken);
            signal?.addEventListener("abort", onAbort, { once: true });
            const message = {
                jsonrpc: "2.0",
                id: internalId,
                method,
                ...(forwardedParameters !== undefined && {
                    params: forwardedParameters
                })
            };
            this.forwardRawRpc(entry, message);
        });
    }

    private forwardRawRpc(entry: PendingRpc, message: JsonRecord): void {
        if (entry.hostedSubmissionId !== undefined) {
            void this.forwardHostedNative(entry, message);
            return;
        }
        try {
            entry.backend.send(message);
        } catch (error) {
            if (entry.filesystemMutation) this.abandonFilesystemMutation(entry);
            else {
                this.removePending(entry);
                entry.reject(error instanceof Error ? error : new Error(errorMessage(error)));
            }
        }
    }

    private async ensureStarted(): Promise<LiveBackend> {
        if (this.filesystemRetirement) await this.filesystemRetirement;
        if (this.closing) throw new Error("Backend pool is shutting down");
        if (this.live) {
            this.clearIdleTimer();
            return this.live;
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
                    this.coldStartTimeoutMs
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
            if (
                this.spec.kind === "stdio" &&
                this.spec.server === MCP_SERVER_COMMANDS &&
                isRecord(tool.inputSchema) &&
                tool.inputSchema.type === "object"
            ) {
                const { $schema: _, ...submissionSchema } = z.toJSONSchema(hostedCommandSubmissionKeySchema);
                const isLocal = this.name.startsWith("local.");
                const usage = isLocal
                    ? "A run still in progress when its reply is due answers with a running result naming an idempotencyKey; call again with that idempotencyKey and the same arguments to collect it. Omit idempotencyKey to start a run."
                    : "Hosted commands with an approved timeout over 30 seconds require idempotencyKey; use a new key for an intentional rerun.";
                collected.push({
                    ...tool,
                    description: `${typeof tool.description === "string" ? tool.description : ""} ${usage} Native MCP Tasks do not take this argument.`,
                    inputSchema: {
                        ...tool.inputSchema,
                        properties: {
                            ...(isRecord(tool.inputSchema.properties) && tool.inputSchema.properties),
                            [HOSTED_COMMAND_SUBMISSION_KEY]: isLocal
                                ? { ...submissionSchema, description: "The key a running result named, to collect that run." }
                                : submissionSchema
                        }
                    }
                });
            } else {
                collected.push(tool);
            }
        }
        return collected;
    }

    private async fetchRawTools(backend: LiveBackend): Promise<unknown[]> {
        const collected: unknown[] = [];
        const seenCursors = new Set<string>();
        const collectPage = async (cursor?: string): Promise<void> => {
            const response = await this.sendRawRequest(backend, TOOLS_LIST_METHOD, cursor ? { cursor } : {}, 0, null, this.coldStartTimeoutMs);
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
                return failureResponse(id, error, "Backend failed to start");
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
            return failureResponse(id, error, "Failed to list MCP tools");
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
        if (method === "resources/read" && parameters.uri !== GOAL_UI_URI)
            return errorResponse(id, "MCP resource is not externally approved", JSON_RPC_METHOD_NOT_FOUND);
        if (parameters.cursor !== undefined) return errorResponse(id, "Invalid resource cursor", JSON_RPC_INVALID_PARAMS);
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
            return failureResponse(id, error, "Failed to read approved UI resource");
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
        readonly isAdmissionCurrent: (() => boolean) | undefined;
    }): Promise<JsonRecord | null> {
        const { id, message, sessionId, signal, owner, goalCommand } = options;
        let correlation = options.correlation;
        const parameters = isRecord(message.params) ? message.params : null;
        const toolName = parameters?.name;
        const conversation = this.chatgptSessions ? chatgptConversationKey(parameters?._meta) : null;
        if (typeof toolName !== "string" || !this.allowed.has(toolName)) {
            await this.recordDeniedToolCall(correlation, conversation, toolName, parameters);
            const role = "role" in this.spec ? this.spec.role : correlation?.role;
            return errorResponse(
                id,
                role && typeof toolName === "string" ? roleToolRefusal(role, this.spec.server, toolName) : "Tool is not enabled for this role",
                JSON_RPC_METHOD_NOT_FOUND
            );
        }
        if (owner === null && parameters?.task !== undefined) {
            return errorResponse(id, TASK_OWNER_REQUIRED);
        }
        // External routes are distinct from locally admitted routes. Correlation
        // is observation only: never turn platform metadata into an execution grant.
        const isGoalControlBackend = this.spec.kind === WORKSPACE_CONTROL_BACKEND_KIND || this.spec.kind === WORKSPACE_GOAL_BACKEND_KIND;
        const isGoalMutation = isGoalControlBackend && GOAL_MUTATION_TOOLS.has(toolName);
        correlation = this.toolCallCorrelation(correlation, conversation, toolName, parameters, isGoalMutation);
        const observed = conversation
            ? this.chatgptSessions?.begin(conversation, correlation?.workspace ?? null, this.observedWorkspaceBinding(conversation))
            : undefined;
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
                    sessionId,
                    owner,
                    signal,
                    invocation,
                    goalCommand,
                    changeCapture: options.changeCapture,
                    isAdmissionCurrent: options.isAdmissionCurrent,
                    isGoalMutation,
                    isGoalControlBackend
                });
                callResult = response;
                return outcome;
            };
            try {
                const telemetry = await loadSharedPoolTelemetryOrNull();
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
                return failureResponse(id, error, "External MCP call failed");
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

    private observedWorkspaceBinding(conversation: string | null): ObservedWorkspaceBinding | undefined {
        let observed: ObservedWorkspaceBinding | undefined;
        if (conversation && (this.spec.kind === WORKSPACE_CONTROL_BACKEND_KIND || this.spec.kind === WORKSPACE_GOAL_BACKEND_KIND)) {
            const { role } = this.spec;
            const binding = this.workspaceControl?.get(conversation, role);
            if (binding) observed = { role, session: binding.session };
        }
        return observed;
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
        const deniedObserved = this.chatgptSessions?.begin(conversation, correlation?.workspace ?? null, this.observedWorkspaceBinding(conversation));
        try {
            const telemetry = await loadSharedPoolTelemetryOrNull();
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
            next = { ...next, workspace: this.admission?.workspaceKey(binding.workspace) ?? null };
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
                    this.chatgptSessions
                        ?.begin(conversation, this.admission?.workspaceKey(updatedBinding.workspace) ?? null, {
                            role: this.spec.role,
                            session: updatedBinding.session
                        })
                        ?.finish();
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
        readonly sessionId: string | null;
        readonly owner: string | null;
        readonly signal: AbortSignal | undefined;
        readonly invocation: GatewayInvocation;
        readonly goalCommand: GoalCommandObservation | undefined;
        readonly changeCapture: PendingChangeAttribution | null | undefined;
        readonly isAdmissionCurrent: (() => boolean) | undefined;
        readonly isGoalMutation: boolean;
        readonly isGoalControlBackend: boolean;
    }): Promise<{ response: JsonRecord; outcome: ToolCallOutcome }> {
        const { id, toolName, parameters, sessionId, owner, signal, invocation, goalCommand, changeCapture, isGoalMutation, isGoalControlBackend } =
            options;
        const startedAt = performance.now();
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
        const sendToolCall = (targetBackend: LiveBackend): Promise<JsonRecord> =>
            this.sendRawRequest(
                targetBackend,
                TOOL_CALL_METHOD,
                parameters,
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
        let response =
            (await this.dispatchHostedCommand({
                startedAt,
                backend,
                toolName,
                parameters,
                id,
                sessionId,
                owner,
                signal,
                invocation,
                ...(options.isAdmissionCurrent && { isAdmissionCurrent: options.isAdmissionCurrent }),
                ...(goalCommand && { goalCommand }),
                ...(changeCapture && { changeCapture })
            })) ?? (await sendToolCall(backend));
        response = await this.retryAfterXacpxGenerationLost(response, backend, sendToolCall, signal);
        response = this.offlineXacpxUnavailableResponse(response, id, toolName, parameters);
        return {
            response,
            outcome: this.toolCallOutcome(toolName, parameters, response, isGoalMutation, isGoalControlBackend)
        };
    }

    private dispatchHostedCommand(
        request: Omit<HostedCommandRequest, "submissionKey" | "requestDigest" | "owner" | "parameters"> & {
            readonly owner: string | null;
            readonly parameters: JsonRecord | null;
        }
    ): Promise<JsonRecord> | JsonRecord | null {
        const { owner, parameters, backend, toolName, id } = request;
        const isLocal = this.name.startsWith("local.");
        if (
            owner === null ||
            parameters === null ||
            parameters.task !== undefined ||
            (!isLocal && chatgptConversationKey(parameters._meta) === null)
        ) {
            return null;
        }
        const deadline = backend.commandTimeoutMs?.(toolName, parameters.arguments);
        if (deadline === undefined) return null;
        const arguments_ = isRecord(parameters.arguments) ? parameters.arguments : {};
        const hasSubmissionKey = Object.hasOwn(arguments_, HOSTED_COMMAND_SUBMISSION_KEY);
        if (!hasSubmissionKey && deadline <= (isLocal ? this.localResponseBudgetMs : HOSTED_ASYNC_COMMAND_TIMEOUT_MS)) return null;
        // A local caller starts a run without a key; its receipt names the
        // key that collects it. A hosted caller must name its own, so a reply
        // the tunnel lost can still be collected.
        const submissionKey = hostedCommandSubmissionKeySchema.safeParse(
            hasSubmissionKey ? arguments_[HOSTED_COMMAND_SUBMISSION_KEY] : isLocal ? `local-${randomUUID()}` : undefined
        );
        if (!submissionKey.success) {
            return errorResponse(
                id,
                isLocal
                    ? "idempotencyKey is not a key a running result named; no command was started."
                    : "A valid idempotencyKey is required for a hosted command submission; no command was started.",
                JSON_RPC_INVALID_PARAMS
            );
        }
        const { [HOSTED_COMMAND_SUBMISSION_KEY]: _submission, ...commandArguments } = arguments_;
        return this.hostedCommandCall({
            ...request,
            owner,
            parameters: { ...parameters, arguments: commandArguments },
            submissionKey: submissionKey.data,
            requestDigest: hostedCommandRequestDigest(owner, toolName, commandArguments)
        });
    }

    private offlineXacpxStartupResponse(id: JsonRpcId, toolName: string, parameters: JsonRecord | null, message: string): JsonRecord | null {
        if (this.spec.kind !== "stdio" || this.spec.server !== MCP_SERVER_XACPX || !isXacpxUnavailableText(message)) return null;
        return buildOfflineXacpxReadOnlyResponse(id, toolName, parameters?.arguments, { ...this.gatewayEnv, ...this.spec.env }, message);
    }

    private effectiveToolCallTimeoutMs(targetBackend: LiveBackend, parameters: JsonRecord | null, toolName: string): number {
        if (parameters?.task !== undefined) return this.toolCallTimeoutMs;
        if (this.spec.kind === "stdio" && this.spec.server === MCP_SERVER_XACPX && XACPX_WATCH_TOOLS.has(toolName)) {
            return Math.max(this.toolCallTimeoutMs, XACPX_WATCH_POOL_TIMEOUT_MS);
        }
        return commandRequestTimeout(this.toolCallTimeoutMs, targetBackend.commandTimeoutMs?.(toolName, parameters?.arguments));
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
        const responseError = isRecord(response.error) ? response.error : null;
        const hasFailed = Boolean(response.error || resultObject?.isError === true);
        const goalContinuation = isGoalControlBackend
            ? continuationInvocationOutcome(toolName, parameters?.arguments, resultObject?.structuredContent, hasFailed)
            : undefined;
        return hasFailed
            ? {
                  status: "error",
                  errorType: responseError?.code === JSON_RPC_INVALID_PARAMS ? "invalid_arguments" : "tool_error",
                  ...(goalContinuation && { goalContinuation })
              }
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
            if (!requestedPin || requestedPin.owner !== owner) return errorResponse(id, TASK_NOT_FOUND_MESSAGE, JSON_RPC_INVALID_PARAMS);
        }
        const taskConversation = this.chatgptSessions && isRecord(message.params) ? chatgptConversationKey(message.params._meta) : null;
        const taskObserved = taskConversation
            ? this.chatgptSessions?.begin(taskConversation, correlation?.workspace ?? null, this.observedWorkspaceBinding(taskConversation))
            : undefined;
        this.activeCalls += 1;
        this.clearIdleTimer();
        try {
            const backend = await this.ensureStarted();
            if (method === TASK_LIST_METHOD) {
                return await this.listOwnedTasks({ backend, owner, id, sessionId, parameters: message.params, signal });
            }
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
            return failureResponse(id, error, "External MCP request failed");
        } finally {
            taskObserved?.finish();
            this.activeCalls = Math.max(0, this.activeCalls - 1);
            this.armIdleTimer();
        }
    }

    /**
    The transport session a request or receipt belongs to, wherever the route
    that owns it keeps it.
    */
    private transportSession(sessionId: string | null | undefined): LogicalSession | undefined {
        return sessionId ? (this.resolveSession?.(sessionId) ?? this.sessions.get(sessionId)) : undefined;
    }

    /**
    A transport session is idle only when nothing can still need it: no
    in-flight request, no live SSE owner and no task receipt its owner can
    still name.
    */
    private transportSessionIsIdle(session: LogicalSession): boolean {
        const sse = session.sse;
        const hasLiveSse = sse !== undefined && !sse.writableEnded && !sse.destroyed;
        return session.activeRequests.size === 0 && session.retainedTasks.size === 0 && !hasLiveSse;
    }

    /**
    The least recently seen transport session that is proven idle.
    */
    private idleTransportSession(): LogicalSession | null {
        this.pruneTaskPins();
        let oldest: LogicalSession | null = null;
        for (const session of this.sessions.values()) {
            if (!this.transportSessionIsIdle(session)) continue;
            if (!oldest || session.lastSeen < oldest.lastSeen) oldest = session;
        }
        return oldest;
    }

    /**
    Keep a task receipt reachable through the transport session that owns it.
    */
    private retainTransportTask(owner: string, taskId: string): void {
        this.transportSessionForOwner(owner)?.retainedTasks.add(taskId);
    }

    /**
    Release a task receipt whose owner can no longer name it.
    */
    private releaseTransportTask(owner: string, taskId: string): void {
        this.transportSessionForOwner(owner)?.retainedTasks.delete(taskId);
    }

    private transportSessionForOwner(owner: string): LogicalSession | undefined {
        return owner.startsWith(SESSION_TASK_OWNER_PREFIX) ? this.transportSession(owner.slice(SESSION_TASK_OWNER_PREFIX.length)) : undefined;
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
            this.hostedCommandCreations.values().some((creation) => creation.owner === owner) ||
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

    pruneExpiredTaskPins(): void {
        this.pruneTaskPins();
    }

    /**
    Admit one transport session. The bounded retention retires only a proven
    idle transport; when every retained transport still has work, the
    admission is refused explicitly instead of evicting a live request or an
    SSE owner.
    */
    createSession(publicSurface?: string): SessionAdmission {
        if (this.sessions.size >= MAX_SESSIONS_PER_SERVER) {
            const idle = this.idleTransportSession();
            if (!idle) {
                return {
                    admitted: false,
                    message:
                        `The gateway retains ${MAX_SESSIONS_PER_SERVER} transport sessions and none of them is idle; ` +
                        "the admission was refused rather than evicting an active request or an SSE owner."
                };
            }
            this.deleteSession(idle.id);
        }
        const session: LogicalSession = {
            id: randomUUID(),
            ...(publicSurface !== undefined && { publicSurface }),
            lastSeen: Date.now(),
            activeRequests: new Set(),
            retainedTasks: new Set()
        };
        this.sessions.set(session.id, session);
        return { admitted: true, session };
    }

    findSession(sessionId: string): LogicalSession | undefined {
        return this.sessions.get(sessionId) ?? this.resolveSession?.(sessionId);
    }

    publicSurfaceSessions(surface: string): Iterable<LogicalSession> {
        return this.sessions.values().filter((session) => session.publicSurface === surface);
    }

    getSession(sessionId: string): LogicalSession | undefined {
        const session = this.findSession(sessionId);
        if (session) session.lastSeen = Date.now();
        return session;
    }

    /**
    Terminate one transport session. The caller states its end: the client
    asked to terminate it, its handshake failed, or the pool is shutting
    down. The gateway's own bounded retention never terminates a transport
    that still has work; it retires a proven idle one instead.
    */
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
        // A cancelled RPC (including a hosted result wait) is not a
        // cancellation of the admitted task. Native creation must still
        // reconcile its acknowledgement even when the originating RPC ends.
        if (!entry || matches.length !== 1 || entry.hostedSubmissionId) return;
        this.cancelPending(entry);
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
        changeCapture?: PendingChangeAttribution | null,
        isAdmissionCurrent?: () => boolean
    ): Promise<JsonRecord | null> {
        const method = message.method;
        if (typeof method !== "string") return Promise.resolve(null);
        const rawId = message.id;
        const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;

        // Static UI resources are served only by the gateway-owned workspace
        // controller; never relay resource operations to arbitrary backends.
        const approvedResourceMethod = this.isApprovedResourceMethod(method);
        if (!this.isApprovedMethod(method, approvedResourceMethod)) {
            return Promise.resolve(
                id !== null && typeof method === "string"
                    ? errorResponse(id, "MCP capability is not externally approved", JSON_RPC_METHOD_NOT_FOUND)
                    : null
            );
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
                changeCapture,
                isAdmissionCurrent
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

    hasUnsettledFilesystemMutation(workspace: string): boolean {
        return (
            this.spec.kind === "stdio" &&
            this.spec.server === MCP_SERVER_FILESYSTEM &&
            this.hasAbandonedFilesystemMutation() &&
            hasOverlappingFilesystemMutation([this.spec.cwd], workspace)
        );
    }

    busy(): boolean {
        this.pruneTaskPins();
        return (
            this.activeCalls > 0 ||
            this.pending.size > 0 ||
            this.hostedCommandCreations.size > 0 ||
            this.taskPins.size > 0 ||
            this.uncertainTaskBackend !== null
        );
    }

    /**
    Reconcile the existing retained result without consuming its delivery
    receipt. Admission is immutable: no historical or foreign run can earn
    credit merely because a new goal asks for its result.
    */
    hasHostedGoalEntries(scope: ChatgptGoalScope, goalId: string): boolean {
        if (!this.goals) return false;
        const index = this.hostedIndex();
        if (!index) return false;
        const owner = `external:${scope.conversationKey}:${scope.session}`;
        const scopeDigest = goalBindingDigests(scope).scope;
        return index
            .read()
            .values()
            .some((entry) => entry.owner === owner && entry.goalAdmission?.goalId === goalId && entry.goalAdmission.scopeDigest === scopeDigest);
    }

    hostedRecoveryForActiveBackend(): NativeHostedRecovery | undefined {
        return this.live?.hostedRecovery;
    }

    async reconcileHostedGoalCommands(scope: ChatgptGoalScope, goalId: string, recovery?: NativeHostedRecovery): Promise<boolean> {
        if (!this.goals) return false;
        const owner = `external:${scope.conversationKey}:${scope.session}`;
        const scopeDigest = goalBindingDigests(scope).scope;
        const index = this.hostedIndex();
        if (!index) return false;
        let isUnresolved = false;
        for (const entry of index.read().values()) {
            if (entry.owner !== owner || entry.goalAdmission?.goalId !== goalId || entry.goalAdmission.scopeDigest !== scopeDigest) continue;
            // eslint-disable-next-line no-await-in-loop -- serialize bounded receipt transfers for one exact goal incarnation.
            if (await this.reconcileGoalHostedEntry(entry, scope, goalId, index, recovery)) isUnresolved = true;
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
            if (entry.filesystemMutation) entry.resolve(filesystemMutationOutcome(entry.clientId, "outcome_unknown"));
            else entry.reject(new Error("Backend pool shutting down"));
        }
        if (this.filesystemRetirement) await this.filesystemRetirement;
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
const HOSTED_ADMISSION_NO_LONGER_CURRENT = "Hosted command admission is no longer current.";
const TASK_OWNER_REQUIRED = "MCP tasks belong to one conversation or session, and this request carries neither";
/**
The owner prefix of the tasks a transport session owns. Retiring that
transport would make its receipts unreachable, so the session is not idle
while they are retained.
*/
const SESSION_TASK_OWNER_PREFIX = "session:";

/**
Who owns the tasks a request creates or names: the ChatGPT conversation when
the platform supplies one, otherwise the MCP session the request arrived on.
*/
function taskOwner(parameters: unknown, sessionId: string | null): string | null {
    const conversation = isRecord(parameters) ? chatgptConversationKey(parameters._meta) : null;
    if (conversation) return `conversation:${conversation}`;
    return sessionId ? `${SESSION_TASK_OWNER_PREFIX}${sessionId}` : null;
}
const MAX_CONVERSATION_IDENTITY_LENGTH = 512;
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
          readonly isAdmissionCurrent?: () => boolean;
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
const GOAL_MUTATION_TOOLS = new Set(["set_goal", "update_goal", "clear_goal"]);
const GOAL_CONTROL_CONTEXT_TOOLS = new Set(["get_goal", GOAL_CONTINUE_TOOL, GOAL_CONTINUE_BRIDGE_TOOL]);

type AdmittedScope = Extract<ScopeResolution, { message: JsonRecord }>;

/**
`message` without the caller's session grant and attribution context: the
catalogue backend serves every scope, and no grant is forwarded to a backend.
*/
function withoutAdmissionMeta(message: JsonRecord): JsonRecord {
    const parameters = isRecord(message.params) ? message.params : null;
    const meta = parameters && isRecord(parameters._meta) ? parameters._meta : null;
    if (!meta || (!Object.hasOwn(meta, SESSION_GRANT_META_KEY) && !Object.hasOwn(meta, MCP_ATTRIBUTION_CONTEXT_META_KEY))) return message;
    const { [SESSION_GRANT_META_KEY]: _grant, [MCP_ATTRIBUTION_CONTEXT_META_KEY]: _attribution, ...forwarded } = meta;
    return { ...message, params: { ...parameters, _meta: forwarded } };
}

/**
A server whose tool calls and MCP task requests each run in a backend of
their own scope -- one ChatGPT conversation (the XACPX delegation
coordinator), or one admitted workspace (and, for delegation, session).
Discovery -- `initialize`, `tools/list` and the logical sessions that carry
them -- is answered by one catalogue backend, except where the tools
themselves depend on the admitted workspace: Commands lists the workspace's
own profile, approved scripts and scoped commands, so a `tools/list` that
carries an admission is answered by that scope's backend. Only an unscoped
listing (a client launched before any workspace is bound) falls back to the
catalogue. Scoped backends start lazily and are reaped like any pooled
backend; scopes beyond the retention bound evict the least recently used
idle one.
*/
class ScopedController {
    private readonly options: ChatgptBackendPoolOptions;
    private readonly maxScopes: number;
    private readonly catalogue: PooledBackendController;
    private readonly scopes = new Map<string, PooledBackendController>();
    private readonly activeOwners = new Map<string, number>();
    private readonly filesystemMutations = new Map<string, number>();
    private readonly fileChanges: FileChangeReceipts;
    private readonly allowUnscopedSessionCancellation: boolean;
    private readonly resolve: (message: JsonRecord, isSettlementProbe?: boolean) => ScopeResolution;
    private readonly sharedSessions: RouteSessionAccess | undefined;
    private readonly isDiscoveryScoped: boolean;
    readonly name: string;

    constructor(
        name: string,
        catalogueSpec: PooledBackendSpec,
        resolve: (message: JsonRecord, isSettlementProbe?: boolean) => ScopeResolution,
        options: ChatgptBackendPoolOptions,
        catalogueDiscovery?: ControllerDiscoveryOptions,
        isUnscopedSessionCancellationAllowed = false,
        sharedSessions?: RouteSessionAccess
    ) {
        this.name = name;
        this.resolve = resolve;
        this.options = options;
        this.fileChanges = new FileChangeReceipts(options.gatewayEnv);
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
        this.isDiscoveryScoped = catalogueSpec.kind === "stdio" && catalogueSpec.server === MCP_SERVER_COMMANDS;
    }

    /**
  List the tools of the scope a `tools/list` resolves to. A listing with no
  scope yet -- a local client launched before any workspace is bound, or a
  ChatGPT conversation that has not selected one -- is the catalogue's; a
  local grant that is refused is refused, never answered with another
  workspace's tools.
  */
    private listScopedTools(message: JsonRecord, sessionId: string | null, signal: AbortSignal | undefined): Promise<JsonRecord | null> {
        const parameters = isRecord(message.params) ? message.params : {};
        const meta = isRecord(parameters._meta) ? parameters._meta : {};
        const isLocallyAdmitted = Object.hasOwn(meta, SESSION_GRANT_META_KEY);
        const rawId = message.id;
        const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
        const resolved = this.resolve(message);
        if (typeof resolved === "string" || "refusal" in resolved) {
            if (!isLocallyAdmitted || !this.name.startsWith("local."))
                return this.catalogue.handleRequest(withoutAdmissionMeta(message), sessionId, signal);
            return Promise.resolve(id === null ? null : errorResponse(id, typeof resolved === "string" ? resolved : resolved.refusal));
        }
        const controller = this.scope(resolved.key, resolved.spec);
        if (!controller)
            return Promise.resolve(
                id === null ? null : errorResponse(id, `${this.name} is busy in ${this.maxScopes} other scopes; retry when one finishes.`)
            );
        return controller.handleRequest(resolved.message, sessionId, signal);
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
        const controller = new PooledBackendController(this.name, spec(), this.options, undefined, {
            resolve: (sessionId) => this.sharedSessions?.resolve(sessionId) ?? this.catalogue.findSession(sessionId)
        });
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
            const telemetry = await loadSharedPoolTelemetryOrNull();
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
            const fileChange = this.openFileChange(scoped, changeCapture);
            try {
                const response = await controller.handleRequest(
                    scoped.message,
                    sessionId,
                    signal,
                    owner,
                    goalId ? { ...scoped.correlation, goalId } : scoped.correlation,
                    goalCommand,
                    changeCapture,
                    scoped.isAdmissionCurrent
                );
                settleFileChange(fileChange, response);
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

    /**
    Only a hosted conversation can lose a reply it cannot ask for again.
    */
    private openFileChange({ goalScope }: AdmittedScope, capture: PendingChangeAttribution | null): PendingFileChange | null {
        if (!goalScope || capture?.kind !== "filesystem" || this.name.startsWith("local.")) return null;
        return this.fileChanges.open(goalScope, capture.snapshot);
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
        if (workspaceControl && toolName && !isMcpInvalidParametersResponse(response)) {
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
        if (!response || !isHostedChatgptCall || parameters?.task !== undefined) return response;
        if (resolution.server === MCP_SERVER_COMMANDS) return hostedCommandOutcome(response);
        if (isFilesystemMutationTool(resolution.server, parameters?.name)) return hostedFilesystemMutationOutcome(response);
        if (resolution.server === MCP_SERVER_XACPX && typeof parameters?.name === "string" && XACPX_OBSERVATION_TOOLS.has(parameters.name))
            return hostedXacpxObservationOutcome(response, parameters.name);
        if (resolution.server === MCP_SERVER_LSP) return hostedLspPathRefusal(response);
        return response;
    }
    pruneExpiredTaskPins(): void {
        this.catalogue.pruneExpiredTaskPins();
        for (const controller of this.scopes.values()) controller.pruneExpiredTaskPins();
    }

    createSession(publicSurface?: string): SessionAdmission {
        this.pruneExpiredTaskPins();
        return this.catalogue.createSession(publicSurface);
    }

    findSession(sessionId: string): LogicalSession | undefined {
        return this.catalogue.findSession(sessionId);
    }

    publicSurfaceSessions(surface: string): Iterable<LogicalSession> {
        return this.catalogue.publicSurfaceSessions(surface);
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
        if (method === TOOLS_LIST_METHOD && this.isDiscoveryScoped) return this.listScopedTools(message, sessionId, signal);
        if (typeof method !== "string" || (method !== TOOL_CALL_METHOD && !method.startsWith("tasks/")))
            return this.catalogue.handleRequest(withoutAdmissionMeta(message), sessionId, signal);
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
        if (!this.catalogue.hasHostedGoalEntries(scope, goalId)) return false;
        const admission = this.options.admission;
        const claims = admission?.resolveExternal?.(scope.conversationKey, scope.role);
        if (!admission || claims?.workspace !== scope.workspace || claims.session !== scope.session || claims.role !== scope.role) return true;
        const scopedKey = admittedScopeKey(MCP_SERVER_COMMANDS, scope.workspace, scope.session, claims);
        const scopedBackend = this.scopes.get(scopedKey);
        const activeRecovery = scopedBackend?.hostedRecoveryForActiveBackend();
        if (scopedBackend && activeRecovery) return scopedBackend.reconcileHostedGoalCommands(scope, goalId, activeRecovery);
        const issueConnection = admission.commandsServiceConnection;
        if (!issueConnection) return true;
        const connection = issueConnection({
            role: scope.role,
            workspace: scope.workspace,
            session: scope.session,
            origin: { kind: "external", conversationKey: scope.conversationKey, session: scope.session },
            expiresAt: claims.expiresAt,
            hostedRecovery: true
        });
        const recovery = await connectCommandsServiceHostedRecovery(connection);
        try {
            return await this.catalogue.reconcileHostedGoalCommands(scope, goalId, recovery.recovery);
        } finally {
            await recovery.close();
        }
    }

    isFilesystemMutationActive(workspace: string): boolean {
        return (
            hasOverlappingFilesystemMutation(this.filesystemMutations.keys(), workspace) ||
            this.scopes.values().some((controller) => controller.hasUnsettledFilesystemMutation(workspace))
        );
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
    sharedSessions?: RouteSessionAccess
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
// the workspace the conversation selected. Both use the same provisioning,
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
    spec: AdmittedBackendSpec | ExternalAdmittedBackendSpec,
    options: ChatgptBackendPoolOptions,
    admission: GatewayAdmission,
    request: AdmittedRequest
): AdmittedClaims | string {
    const { message, meta, parameters, settlementProbe } = request;
    const conversationKey = chatgptConversationKey(meta);
    if (!conversationKey) return EXTERNAL_CONVERSATION_IDENTITY_REQUIRED;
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
function isCurrentCommandsAdmission(
    admission: GatewayAdmission,
    server: string,
    claims: SessionGrantClaims,
    conversationKey: string | null,
    isExternal: boolean,
    meta: JsonRecord
): boolean {
    try {
        const current = isExternal
            ? conversationKey && admission.resolveExternal?.(conversationKey, claims.role)
            : verifySessionGrant(admission.secret, meta[SESSION_GRANT_META_KEY]);
        return (
            !!current &&
            current.workspace === claims.workspace &&
            current.role === claims.role &&
            current.session === claims.session &&
            !admission.refuseBackendScope?.(server, claims.role, claims.workspace)
        );
    } catch {
        return false;
    }
}

function commandsAdmissionProjection(
    admission: GatewayAdmission,
    server: string,
    claims: SessionGrantClaims,
    conversationKey: string | null,
    isExternal: boolean,
    meta: JsonRecord
): { isAdmissionCurrent?: () => boolean } {
    if (server !== MCP_SERVER_COMMANDS) return {};
    return { isAdmissionCurrent: () => isCurrentCommandsAdmission(admission, server, claims, conversationKey, isExternal, meta) };
}

function commandsServiceOriginForScope(
    isExternal: boolean,
    conversationKey: string | null,
    session: string,
    meta: JsonRecord
): CommandsServiceOrigin {
    if (isExternal) {
        if (!conversationKey) throw new TypeError("Commands service requires an admitted external conversation identity.");
        return { kind: "external", conversationKey, session };
    }
    const grant = meta[SESSION_GRANT_META_KEY];
    if (typeof grant !== "string") throw new TypeError("Commands service requires the verified local session grant.");
    return { kind: "local", grant };
}

function commandsServiceConnectionForScope(
    admission: GatewayAdmission,
    spec: AdmittedBackendSpec | ExternalAdmittedBackendSpec,
    workspace: string,
    session: string,
    claims: SessionGrantClaims,
    conversationKey: string | null,
    isExternal: boolean,
    meta: JsonRecord
): (() => CommandsServiceBackendOptions) | undefined {
    const factory = admission.commandsServiceConnection;
    return factory && spec.server === MCP_SERVER_COMMANDS
        ? () =>
              factory({
                  role: spec.role,
                  workspace,
                  session,
                  origin: commandsServiceOriginForScope(isExternal, conversationKey, session, meta),
                  expiresAt: claims.expiresAt,
                  hostedRecovery: true
              })
        : undefined;
}

function admittedScopeKey(server: string, workspace: string, session: string | undefined, claims: SessionGrantClaims): string {
    const owner = [workspace, session ?? null];
    return JSON.stringify(server === MCP_SERVER_COMMANDS ? [...owner, claims.expiresAt] : owner);
}

/**
The session, provider and model a call proves it comes from.

A Runtime session's grant names its session. A host's own launcher (the Codex
app shares one across its threads) does not, and Codex names the session on
each call; only Codex sends that metadata, so the caller is then Codex. An
external call is ChatGPT's, and names its conversation apart from this.
*/
function callerIdentity(
    isExternal: boolean,
    { session, runtimeSession }: SessionGrantClaims,
    attributed: { readonly provider?: string | undefined; readonly model?: string | undefined } | null,
    meta: JsonRecord
): Pick<McpToolCallCorrelation, "sessionId" | "provider" | "model"> {
    if (isExternal) return { sessionId: null, provider: CHATGPT_OBSERVED_PROVIDER };
    const codexSession = runtimeSession ? null : safeAutoDevelopmentSessionId(codexTurnSessionId(meta));
    const provider = attributed?.provider ?? (codexSession ? "codex" : null);
    return {
        sessionId: runtimeSession ? session : codexSession,
        ...(provider && { provider }),
        ...(attributed?.model && { model: attributed.model })
    };
}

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
    readonly provisioned: (workspace: string, session?: string, commandsServiceConnection?: () => CommandsServiceBackendOptions) => PooledBackendSpec;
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
    const { workspace, session, role } = claims;
    // A backend that holds mutable state of its own -- a browser, an
    // agent coordinator -- is provisioned per session, so one session
    // never inherits another's state. The others are workspace-scoped
    // by design: a project has one index and one filesystem.
    const scopeSession = SESSION_SCOPED_SERVERS.has(spec.server) ? session : undefined;
    const commandsServiceConnection = commandsServiceConnectionForScope(
        admission,
        spec,
        workspace,
        session,
        claims,
        conversationKey,
        isExternal,
        meta
    );
    const tool = parameters.name;
    const isAdmittedToolCall = message.method === TOOL_CALL_METHOD && typeof tool === "string" && spec.tools.includes(tool);
    const delegatedGoal = !isExternal && isAdmittedToolCall ? admission.resolveDelegatedGoal?.(claims) : null;
    const coordinatorSession =
        isAdmittedToolCall && spec.server === MCP_SERVER_XACPX && XACPX_DELEGATION_TOOLS.has(tool)
            ? admission.provision(spec.server, spec.role, workspace, scopeSession, isExternal ? "external" : "local").env
                  ?.AUTODEV_XACPX_COORDINATOR_SESSION
            : undefined;
    return {
        key: admittedScopeKey(spec.server, workspace, scopeSession, claims),
        spec: () => provisioned(workspace, scopeSession, commandsServiceConnection),
        owner: isExternal ? `external:${conversationKey}:${session}` : `grant:${session}`,
        ...commandsAdmissionProjection(admission, spec.server, claims, conversationKey, isExternal, meta),
        correlation: {
            server: spec.server,
            role,
            workspace: admission.workspaceKey(workspace),
            ...callerIdentity(isExternal, claims, attributionContext, meta)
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
    sharedSessions?: RouteSessionAccess
): ScopedController {
    const admission = options.admission;
    if (!admission) throw new Error(`${name} needs gateway admission, which is not configured`);
    const isExternal = spec.kind === "external-admitted";
    const provisioned = (
        workspace: string,
        session?: string,
        commandsServiceConnection?: () => CommandsServiceBackendOptions
    ): PooledBackendSpec => ({
        kind: "stdio",
        tools: spec.tools,
        ...admission.provision(spec.server, spec.role, workspace, session, isExternal ? "external" : "local"),
        ...(commandsServiceConnection && { commandsServiceConnection })
    });
    const serviceConnectionFactory = admission.commandsServiceConnection;
    const catalogueCommandsServiceConnection =
        serviceConnectionFactory && spec.server === MCP_SERVER_COMMANDS
            ? () =>
                  serviceConnectionFactory({
                      role: spec.role,
                      workspace: admission.catalogueWorkspace,
                      origin: { kind: "discovery", nonce: randomUUID() },
                      expiresAt: Date.now() + 60_000,
                      hostedRecovery: false
                  })
            : undefined;
    const refuse = (refusal: string): ScopeResolution => (isExternal ? { refusal, code: EXTERNAL_ADMISSION_REFUSAL_CODE } : refusal);
    return new ScopedController(
        name,
        provisioned(admission.catalogueWorkspace, undefined, catalogueCommandsServiceConnection),
        (message, settlementProbe) => {
            const parameters = isRecord(message.params) ? message.params : {};
            const meta = isRecord(parameters._meta) ? parameters._meta : {};
            const request: AdmittedRequest = { message, meta, parameters, settlementProbe: settlementProbe === true };
            const admittedClaims = isExternal ? resolveExternalClaims(spec, options, admission, request) : resolveLocalClaims(name, admission, meta);
            if (typeof admittedClaims === "string") return refuse(admittedClaims);
            const { claims, conversationKey } = admittedClaims;
            if (claims.role !== spec.role) return refuse(`This session's grant is for the ${claims.role} role, not ${spec.role}.`);
            const scopeRefusal = admission.refuseBackendScope?.(spec.server, claims.role, claims.workspace);
            if (scopeRefusal) return refuse(scopeRefusal);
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
    sharedSessions?: RouteSessionAccess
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

    createSession(): SessionAdmission {
        const seen = new Set<BackendRoute>();
        for (const { route } of this.routes.values()) {
            if (seen.has(route)) continue;
            seen.add(route);
            route.pruneExpiredTaskPins();
        }
        return this.sessionOwner.createSession(this.name);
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
        if (tool !== null && isCall && !target?.tools.has(tool)) {
            return id === null ? null : errorResponse(id, roleToolRefusal(role, this.server, tool), -32_000);
        }
        if (!target) {
            return id === null ? null : errorResponse(id, `The ${role} role has no ${this.server} tools.`, -32_000);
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
function sharedSurfaceSessionOwner(
    surface: ChatgptBackendPoolConfig["surface"],
    key: string
): { readonly key: string; readonly surface: string } | null {
    if (!surface) return null;
    for (const [server, byRole] of Object.entries(surface.servers)) {
        const keys = Object.values(byRole);
        if (!keys.includes(key)) continue;
        const owner = byRole[surface.primaryRole] ?? keys[0]!;
        return owner === key ? null : { key: owner, surface: chatgptSurfaceServerKey(server) };
    }
    return null;
}

export async function startChatgptBackendPool(
    rawConfig: ChatgptBackendPoolConfig,
    options: ChatgptBackendPoolOptions
): Promise<ChatgptBackendPoolHandle> {
    const config = chatgptBackendPoolConfigSchema.parse(rawConfig);
    const hasCodeGraphBackend = Object.values(config.servers).some((spec) => spec.kind !== "remote" && spec.server === MCP_SERVER_CODE_GRAPH);
    if (hasCodeGraphBackend && !options.codeGraph) {
        throw new Error("The gateway backend pool requires its shared CodeGraphService when a code-graph backend is configured");
    }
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

    const cocoIndexDaemon = options.ensureCocoIndexDaemon ? null : createCocoIndexDaemonSupervisor(options.gatewayEnv);
    const ensureCocoIndexDaemon = options.ensureCocoIndexDaemon ?? (() => cocoIndexDaemon!.ensureRunning());

    const inspectScopeActivity = createScopeActivityInspector({
        gatewayEnv: options.gatewayEnv,
        codexHome: options.codexHome,
        commandsScheduler: options.commandsScheduler,
        workspaceControl: options.admission?.workspaceControl,
        isScopeIdle: idle,
        hasActiveFilesystemMutation: (workspace) =>
            controllers.values().some((controller) => controller instanceof ScopedController && controller.isFilesystemMutationActive(workspace)),
        reconcileHostedCommands: (role, scope, goalId) => {
            const commands = controllers.get(`${role}.${MCP_SERVER_COMMANDS}`);
            return commands instanceof ScopedController ? commands.reconcileHostedGoalCommands(scope, goalId) : Promise.resolve(false);
        },
        provisionXacpxEnv: (role, workspace, session) => {
            const admission = options.admission;
            if (!admission) return null;
            return admission.provision(MCP_SERVER_XACPX, role, workspace, session, "external").env ?? null;
        },
        createXacpxSession: (role) => {
            const xacpxController = controllers.get(`${role}.${MCP_SERVER_XACPX}`);
            const admission = options.admission;
            if (!xacpxController || !admission || !(xacpxController instanceof ScopedController)) return null;
            const sessionAdmission = xacpxController.createSession();
            if (!sessionAdmission.admitted) return null;
            const session = sessionAdmission.session;
            return {
                sessionId: session.id,
                handleTaskList: (metadata) =>
                    xacpxController.handleRequest(
                        {
                            jsonrpc: "2.0",
                            id: "goal_task_list",
                            method: TOOL_CALL_METHOD,
                            params: { name: "task_list", arguments: {}, _meta: metadata }
                        },
                        session.id,
                        undefined,
                        true
                    ),
                deleteSession: () => {
                    xacpxController.deleteSession(session.id);
                }
            };
        },
        delegatedCommandWorkspaces: (scope) => options.admission?.delegatedCommandWorkspaces?.(scope)
    });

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
            const checkDelegationSettled = () => {
                if (!previous) return Promise.resolve(true);
                const xacpxController = controllers.get(`${role}.${MCP_SERVER_XACPX}`);
                if (!xacpxController) return Promise.resolve(true);
                const admission = options.admission;
                if (!admission || !(xacpxController instanceof ScopedController)) return Promise.resolve(false);
                const sessionAdmission = xacpxController.createSession();
                if (!sessionAdmission.admitted) return Promise.resolve(false);
                const session = sessionAdmission.session;
                return isDelegationSettledForWorkspaceSwitch({
                    key,
                    role,
                    previous,
                    meta: metadata,
                    gatewayEnv: options.gatewayEnv,
                    idle,
                    bindingIsCurrent: () => {
                        const claims = admission.resolveExternal?.(key, role);
                        return claims?.workspace === previous.workspace && claims.session === previous.session && claims.role === role;
                    },
                    provisionXacpxEnv: (targetRole, targetWorkspace, targetSession) =>
                        admission.provision(MCP_SERVER_XACPX, targetRole, targetWorkspace, targetSession, "external").env,
                    createSession: () => session.id,
                    handleRequest: (message, sessionId) => xacpxController.handleRequest(message, sessionId, undefined, true),
                    deleteSession: (sessionId) => xacpxController.deleteSession(sessionId),
                    retireScope: (scopeKey) => xacpxController.retireScope(scopeKey)
                });
            };
            if (previous && (!idle(key, previous.session) || !(await checkDelegationSettled()))) {
                throw new Error("The previous workspace has active or unverified delegation or task activity; settle it before changing workspace.");
            }
            return control.select(key, role, destination, true, (session) => session === previous?.session && idle(key, session) && isGoalClear());
        } finally {
            switching.delete(fence);
        }
    }

    for (const [name, spec] of Object.entries(config.servers)) {
        const sessionOwner = sharedSurfaceSessionOwner(config.surface, name);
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
                sessionOwner === null
                    ? undefined
                    : {
                          resolve: (sessionId) => controllers.get(sessionOwner.key)?.findSession(sessionId),
                          publicSubscribers: () => controllers.get(sessionOwner.key)?.publicSurfaceSessions(sessionOwner.surface) ?? []
                      }
            )
        );
    }
    const conversationRoles = options.admission?.workspaceControl?.conversationRoles;
    const surfaceRoutes = config.surface
        ? chatgptSurfaceRoutes(config.surface, config, controllers, (conversationKey) => conversationRoles?.roleOf(conversationKey) ?? null)
        : new Map<string, ConversationRoleRoute>();

    const browserContinuation = createPoolBrowserContinuation({
        workspaceControl: options.admission?.workspaceControl,
        driver: options.browserContinuation?.driver,
        isSwitching: (conversationKey, role) => switching.has(externalSwitchKey(conversationKey, role)),
        inspectActivity: inspectScopeActivity,
        conversationMetaKey: CHATGPT_CONVERSATION_META_KEY
    });
    browserContinuation?.start(options.browserContinuation?.intervalMs);

    const { server, port } = await createBackendPoolHttpServer(token, (routeKey) => surfaceRoutes.get(routeKey) ?? controllers.get(routeKey));

    return {
        port,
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
            await flushSharedPoolTelemetry(400);
        }
    };
}
