/**
Transport constructors and shared telemetry loader for pooled MCP backends
(in-memory workspace-goals / workspace-control / commands, remote Streamable HTTP,
and confined stdio child processes).
*/
import { spawn } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import { isRecord } from "@simulatorlife/autodev-core";

import { createWorkspaceGoalOperations, type WorkspaceGoalOperationsContext } from "../operations/workspace-goals.ts";
import { didSettleWithin, didStopChild, signalChild } from "../shared/bounded-wait.ts";
import { createSerialQueue } from "../shared/serial-queue.ts";
import { MCP_SERVER_XACPX } from "../shared/tool-names.ts";
import { readOtlpHeaders, readOtlpTraceEndpoint } from "../telemetry/otlp-config.ts";
import { describeMcpBackendStartupFailure, MCP_STARTUP_STDERR_LIMIT } from "./backend-startup-diagnostics.ts";
import { classifyXacpxStartupFailure } from "./chatgpt-backend-pool-offline-xacpx.ts";
import { requestGoalTabEnrollment } from "./chatgpt-browser-continuation.ts";
import type { ChatgptBrowserTabDriver } from "./chatgpt-browser-turns.ts";
import { CODE_GRAPH_TOOLS, type CodeGraphTool } from "./code-graph-protocol.ts";
import type { CodeGraphService } from "./code-graph-service.ts";
import { observeCommandWorkspaceRevision } from "./command-input-revision.ts";
import type { CommandScheduler } from "./command-scheduler.ts";
import { type HostedRecovery, isHostedNativeRequestId } from "./command-task-store.ts";
import type { CommandInputCoverage } from "./commands-catalogue.ts";
import type { CommandsServer, HostedCommandAdmissionDecision } from "./commands-server.ts";
import { type CommandsServiceRecoveryRequest, type CommandsServiceRecoveryResponse } from "./commands-service-recovery.ts";
import { CommandsServiceClientTransport } from "./commands-service-transport.ts";
import type { FileChangeScope, UnconfirmedFileChange } from "./file-change-receipts.ts";
import type { GatewayLastCall } from "./gateway-observations.ts";
import type * as McpTelemetry from "./mcp-telemetry.ts";
import { createRemoteMcpTransport, publicRemoteMcpMessage, remoteTransportErrorMessage } from "./remote-transport.ts";
import { createWorkspaceControlOperations, type InspectWorkspaceScopeActivity, type WorkspaceControl } from "./workspace-control.ts";

export { observeCurrentOwnerStart } from "./command-task-store.ts";

type JsonRecord = Record<string, unknown>;

const PROCESS_KILL_GRACE_MS = 5000;

export interface PooledLiveBackend {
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

export interface ConnectPooledTransportHost {
    readonly name: string;
    readonly isClosing: () => boolean;
    readonly isLiveBackend: (backend: PooledLiveBackend) => boolean;
    readonly assignTransportCallbacks: (transport: Transport, callbacks: Partial<Transport>) => void;
    readonly handleBackendMessage: (backend: PooledLiveBackend, message: JsonRecord | null) => void;
    readonly handleBackendExit: (backend: PooledLiveBackend, reason: string) => void;
    readonly rejectPendingRemoteRpc: (live: PooledLiveBackend, messageId: string, error: unknown, createsTask: (entryId: string) => void) => void;
    readonly parseJsonLine: (line: string) => JsonRecord | null;
}

const sharedTelemetryState: { promise: Promise<typeof McpTelemetry> | null } = { promise: null };

/**
Lazily import and configure the pooled MCP OpenTelemetry module.
*/
export function loadSharedPoolTelemetry(): Promise<typeof McpTelemetry> {
    sharedTelemetryState.promise ??= (async () => {
        const module_ = await import("./mcp-telemetry.ts");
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

/**
Best-effort wrapper around {@link loadSharedPoolTelemetry}, returning null on failure.
*/
export async function loadSharedPoolTelemetryOrNull(): Promise<typeof McpTelemetry | null> {
    try {
        return await loadSharedPoolTelemetry();
    } catch {
        return null;
    }
}

/**
Best-effort bounded flush of shared pooled MCP OpenTelemetry spans if telemetry was initialized.
*/
export async function flushSharedPoolTelemetry(timeoutMs = 400): Promise<void> {
    const telemetryPromise = sharedTelemetryState.promise;
    if (!telemetryPromise) return;
    const flush = async (): Promise<void> => {
        try {
            const module_ = await telemetryPromise;
            await module_.flushTelemetry();
        } catch {
            // Telemetry flush is best-effort during pool shutdown.
        }
    };
    await didSettleWithin(flush(), timeoutMs);
}

/**
Wrap an MCP SDK {@link Transport} into a pooled {@link PooledLiveBackend}.
*/
async function connectSdkTransportBackend(
    host: Pick<ConnectPooledTransportHost, "assignTransportCallbacks" | "handleBackendMessage" | "handleBackendExit">,
    client: Transport,
    closeServer: () => Promise<void>,
    failureMessage: string,
    commandTimeoutMs?: (tool: string, arguments_?: unknown) => number | undefined,
    hostedRecovery?: CommandsServer["hostedRecovery"],
    hostedCommandAdmission?: (tool: string, arguments_?: unknown) => HostedCommandAdmissionDecision
): Promise<PooledLiveBackend> {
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
            host.handleBackendExit(live, failureMessage);
            try {
                await close();
            } catch {
                // The original send failure already initiated backend cleanup.
            }
        }
    };
    const live: PooledLiveBackend = {
        ...(commandTimeoutMs && { commandTimeoutMs }),
        ...(hostedRecovery && { hostedRecovery }),
        ...(hostedCommandAdmission && { hostedCommandAdmission }),
        send: (message) => {
            if (closing) return;
            void sendToClient(message);
        },
        close,
        kill: () => {
            void close().catch(() => {});
        }
    };
    host.assignTransportCallbacks(client, {
        onmessage: (message) => host.handleBackendMessage(live, message as unknown as JsonRecord),
        onclose: () => {
            if (closing) return;
            host.handleBackendExit(live, failureMessage);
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

/**
Start an in-process Workspace Goals Incur transport backend.
*/
export function connectWorkspaceGoalBackend(
    host: Pick<ConnectPooledTransportHost, "assignTransportCallbacks" | "handleBackendMessage" | "handleBackendExit">,
    options: {
        readonly role: string;
        readonly control: WorkspaceControl;
        readonly conversationKey: (meta: unknown) => string | null;
        readonly conversationIdentity: (meta: unknown) => string | null;
        readonly isExternalSwitching?: ((key: string, role: string) => boolean) | undefined;
        readonly inspectScopeActivity?: InspectWorkspaceScopeActivity | undefined;
        readonly commandsScheduler?: CommandScheduler | undefined;
        readonly browserDriver?: ChatgptBrowserTabDriver | undefined;
    }
): Promise<PooledLiveBackend> {
    const context: WorkspaceGoalOperationsContext = {
        role: options.role,
        control: options.control,
        conversationKey: options.conversationKey,
        conversationIdentity: options.conversationIdentity,
        continuationWidget: true,
        ...(options.isExternalSwitching && { isWorkspaceChanging: options.isExternalSwitching }),
        ...(options.inspectScopeActivity && { inspectScopeActivity: options.inspectScopeActivity }),
        ...(options.commandsScheduler && {
            observeWorkspaceRevision: (workspace: string, signal: AbortSignal, coverage: CommandInputCoverage) =>
                observeCommandWorkspaceRevision(workspace, signal, true, coverage)
        }),
        ...(options.browserDriver &&
            options.control.browserTabs && {
                browserDriver: options.browserDriver,
                requestGoalEnrollment: requestGoalTabEnrollment.bind(undefined, {
                    enrollments: options.control.browserTabs,
                    driver: options.browserDriver
                })
            })
    };
    const cli = createWorkspaceGoalOperations(context);
    const transport = new StreamableHTTPClientTransport(new URL("http://autodev-workspace-goals.local/mcp"), {
        fetch: (input, init) => cli.fetch(init === undefined && input instanceof Request ? input : new Request(input, init))
    });
    return connectSdkTransportBackend(host, transport, async () => {}, "Workspace goal Incur transport closed");
}

/**
Start an in-process Workspace Control Incur transport backend.
*/
export function connectWorkspaceControlBackend(
    host: Pick<ConnectPooledTransportHost, "assignTransportCallbacks" | "handleBackendMessage" | "handleBackendExit">,
    options: {
        readonly role: string;
        readonly tools: readonly string[];
        readonly control: WorkspaceControl;
        readonly conversationKey: (meta: unknown) => string | null;
        readonly conversationIdentity: (meta: unknown) => string | null;
        readonly isExternalSwitching?: ((key: string, role: string) => boolean) | undefined;
        readonly inspectScopeActivity?: InspectWorkspaceScopeActivity | undefined;
        readonly lastServerCall?: ((server: string) => GatewayLastCall | null) | undefined;
        readonly unconfirmedFileChanges?: ((scope: FileChangeScope) => UnconfirmedFileChange[]) | undefined;
        readonly changeExternalWorkspace?:
            ((key: string, role: string, nomination: string, metadata: unknown) => Promise<{ workspace: string; session: string }>) | undefined;
        readonly browserDriver?: ChatgptBrowserTabDriver | undefined;
    }
): Promise<PooledLiveBackend> {
    const cli = createWorkspaceControlOperations({
        role: options.role,
        tools: [...options.tools] as Parameters<typeof createWorkspaceControlOperations>[0]["tools"],
        control: options.control,
        conversationKey: options.conversationKey,
        conversationIdentity: options.conversationIdentity,
        ...(options.isExternalSwitching && { isWorkspaceChanging: options.isExternalSwitching }),
        ...(options.inspectScopeActivity && { inspectScopeActivity: options.inspectScopeActivity }),
        ...(options.lastServerCall && { lastServerCall: options.lastServerCall }),
        ...(options.unconfirmedFileChanges && { unconfirmedFileChanges: options.unconfirmedFileChanges }),
        changeWorkspace: options.changeExternalWorkspace ?? (() => Promise.reject(new Error("Workspace switching is unavailable."))),
        ...(options.browserDriver && { browserDriver: options.browserDriver })
    });
    const transport = new StreamableHTTPClientTransport(new URL("http://autodev-workspace-control.local/mcp"), {
        fetch: (input, init) => cli.fetch(init === undefined && input instanceof Request ? input : new Request(input, init))
    });
    return connectSdkTransportBackend(host, transport, async () => {}, "Workspace control Incur transport closed");
}

/**
Connect a remote Streamable HTTP MCP backend with queued requests and redacted error messages.
*/
export function connectRemotePooledBackend(
    host: Pick<ConnectPooledTransportHost, "name" | "assignTransportCallbacks" | "handleBackendMessage" | "handleBackendExit">,
    spec: {
        readonly server: string;
        readonly url: string;
        readonly bearer_token_env_var?: string | undefined;
        readonly http_headers?: Record<string, string> | undefined;
    },
    secretEnvironment: NodeJS.ProcessEnv,
    onSendError: (live: PooledLiveBackend, messageId: string, errorMessageText: string) => void
): PooledLiveBackend {
    const transport = createRemoteMcpTransport(spec, spec.server, secretEnvironment);
    let isClosed = false;
    const sendQueue = createSerialQueue();
    const live: PooledLiveBackend = {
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
                    if (messageId) onSendError(live, messageId, remoteTransportErrorMessage(error));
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
    host.assignTransportCallbacks(transport, {
        onmessage: (message) => {
            host.handleBackendMessage(live, publicRemoteMcpMessage(message) as unknown as JsonRecord);
        },
        onerror: () => {
            /*
        Surface errors through pending requests rather than leaking URLs/headers.
        */
        },
        onclose: () => {
            if (isClosed) return;
            isClosed = true;
            host.handleBackendExit(live, `Remote MCP "${host.name}" closed`);
        }
    });
    return live;
}

function recoveryResponseFor<T extends CommandsServiceRecoveryRequest["operation"]>(
    response: CommandsServiceRecoveryResponse,
    operation: T
): Extract<CommandsServiceRecoveryResponse, { operation: T }> {
    if (response.operation !== operation) throw new Error("Commands service recovery response did not match its request.");
    return response as Extract<CommandsServiceRecoveryResponse, { operation: T }>;
}

function hostedServiceRequestId(requestId: RequestId): string {
    if (typeof requestId !== "string" || !isHostedNativeRequestId(requestId)) throw new Error("Commands service hosted request identity is invalid.");
    return requestId;
}

function commandsServiceHostedRecovery(transport: CommandsServiceClientTransport): HostedRecovery {
    return {
        async prepareHostedSubmission(submissionId, commandId) {
            recoveryResponseFor(await transport.requestHostedRecovery({ operation: "prepare", submissionId, commandId }), "prepare");
        },
        async rejectHostedSubmission(submissionId) {
            recoveryResponseFor(await transport.requestHostedRecovery({ operation: "reject", submissionId }), "reject");
        },
        async registerHostedSubmission(requestId, submissionId) {
            recoveryResponseFor(
                await transport.requestHostedRecovery({ operation: "register", requestId: hostedServiceRequestId(requestId), submissionId }),
                "register"
            );
        },
        async forgetHostedSubmission(requestId) {
            recoveryResponseFor(
                await transport.requestHostedRecovery({ operation: "forget", requestId: hostedServiceRequestId(requestId) }),
                "forget"
            );
        },
        async acknowledgeHostedSettlement(submissionId, commandId) {
            recoveryResponseFor(await transport.requestHostedRecovery({ operation: "acknowledge", submissionId, commandId }), "acknowledge");
        },
        async recoverHostedTask(submissionId, commandId) {
            const receipt = recoveryResponseFor(
                await transport.requestHostedRecovery({ operation: "recover", submissionId, commandId }),
                "recover"
            ).receipt;
            if (!receipt) return null;
            return {
                task: receipt.task,
                ...(receipt.result && { result: receipt.result }),
                ...(receipt.admissionPending && { admissionPending: true }),
                ...(receipt.notAdmitted && { notAdmitted: true }),
                ...(receipt.expired && { expired: true }),
                ...(receipt.expiresAt !== undefined && { expiresAt: receipt.expiresAt })
            };
        }
    };
}

export interface CommandsServiceBackendOptions {
    readonly socketPath: string;
    readonly token: string;
    readonly commandTimeoutMs?: (tool: string, arguments_?: unknown) => number | undefined;
    /**
    The current admission decision for a fresh submission, resolved from the
    workspace's current script declarations.
    */
    readonly hostedCommandAdmission?: (tool: string, arguments_?: unknown) => HostedCommandAdmissionDecision;
}

/**
Connect the gateway to the independently supervised Runtime Commands owner.
The socket and scoped authentication token come from trusted service composition.
*/
export function connectCommandsServiceBackend(
    host: Pick<ConnectPooledTransportHost, "assignTransportCallbacks" | "handleBackendMessage" | "handleBackendExit">,
    options: CommandsServiceBackendOptions
): Promise<PooledLiveBackend> {
    const transport = new CommandsServiceClientTransport({ socketPath: options.socketPath, token: options.token });
    return connectSdkTransportBackend(
        host,
        transport,
        async () => {},
        "Runtime Commands service connection closed",
        options.commandTimeoutMs,
        commandsServiceHostedRecovery(transport),
        options.hostedCommandAdmission
    );
}

/**
Start an in-process Commands server linked via {@link InMemoryTransport}.
*/
export async function connectCommandsInMemoryBackend(
    host: Pick<ConnectPooledTransportHost, "assignTransportCallbacks" | "handleBackendMessage" | "handleBackendExit">,
    moduleDirectory: string,
    childEnvironment: NodeJS.ProcessEnv,
    arguments_: readonly string[],
    commandsScheduler: CommandScheduler,
    goals: WorkspaceControl["goals"] | undefined
): Promise<PooledLiveBackend> {
    const [{ resolveCommandsScope, startCommandsServer }, { commandsScopeHostedAdmission, commandsScopeTimeoutMs }] = await Promise.all([
        import("./commands-main.ts"),
        import("./commands-server.ts")
    ]);
    const resolved = resolveCommandsScope({
        moduleDirectory,
        env: childEnvironment,
        args: [...arguments_]
    });
    const [client, server] = InMemoryTransport.createLinkedPair();
    const running = await startCommandsServer(resolved, server, {
        scheduler: commandsScheduler,
        environment: childEnvironment,
        ...(goals && { workspaceGoals: goals })
    });
    return connectSdkTransportBackend(
        host,
        client,
        () => running.close(),
        "Commands transport closed",
        commandsScopeTimeoutMs(resolved),
        running.server.hostedRecovery,
        commandsScopeHostedAdmission(resolved)
    );
}

/**
Serve a role's `code-graph` backend in memory from the gateway's one shared
code-graph service, offering only the tools the role is granted. The
workspace is the backend's admitted working directory.
*/
export async function connectCodeGraphInMemoryBackend(
    host: Pick<ConnectPooledTransportHost, "assignTransportCallbacks" | "handleBackendMessage" | "handleBackendExit">,
    workspace: string,
    service: CodeGraphService,
    allowed: ReadonlySet<string>
): Promise<PooledLiveBackend> {
    const { startCodeGraphServer } = await import("./code-graph-server.ts");
    const tools = CODE_GRAPH_TOOLS.filter((tool): tool is CodeGraphTool => allowed.has(tool));
    const [client, server] = InMemoryTransport.createLinkedPair();
    const running = await startCodeGraphServer(workspace, service, server, tools);
    return connectSdkTransportBackend(host, client, () => running.close(), "Code graph transport closed");
}

/**
Spawn a confined stdio MCP child process and bridge newline-delimited JSON-RPC.
*/
export function connectStdioPooledBackend(
    host: Pick<ConnectPooledTransportHost, "name" | "isLiveBackend" | "handleBackendMessage" | "handleBackendExit" | "parseJsonLine">,
    spec: { readonly server: string; readonly command: string; readonly args: readonly string[]; readonly cwd: string },
    childEnvironment: NodeJS.ProcessEnv
): PooledLiveBackend {
    const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: childEnvironment,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"]
    });
    const lines: Interface = createInterface({ input: child.stdout! });
    let isClosed = false;
    let stopping: Promise<boolean> | undefined;
    const didStop = (): Promise<boolean> => {
        if (stopping) return stopping;
        if (isClosed) return Promise.resolve(child.exitCode !== null || child.signalCode !== null);
        isClosed = true;
        lines.close();
        stopping = didStopChild(child, { termGraceMs: PROCESS_KILL_GRACE_MS, killGraceMs: 1000, group: true });
        return stopping;
    };
    const live: PooledLiveBackend = {
        send: (message) => {
            if (isClosed || !child.stdin || child.stdin.destroyed) return;
            child.stdin.write(`${JSON.stringify(message)}\n`);
        },
        close: async () => {
            await didStop();
        },
        retireAndVerify: async () => {
            if (!(await didStop()) || process.platform === "win32" || typeof child.pid !== "number") return false;
            // Observing the leader exit alone does not rule out a surviving native descendant.
            // Never signal a group again after its leader has exited; only observe absence.
            try {
                process.kill(-child.pid, 0);
                return false;
            } catch (error) {
                return isRecord(error) && error.code === "ESRCH";
            }
        },
        kill: () => {
            if (isClosed) return;
            isClosed = true;
            lines.close();
            signalChild(child, "SIGKILL", true);
        }
    };
    lines.on("line", (line) => {
        host.handleBackendMessage(live, host.parseJsonLine(line));
    });
    let startupStderr = "";
    const isXacpx = spec.server === MCP_SERVER_XACPX;
    child.stderr?.on("data", (chunk: Buffer) => {
        const remaining = MCP_STARTUP_STDERR_LIMIT - startupStderr.length;
        if (remaining > 0) startupStderr += chunk.subarray(0, remaining).toString("utf8");
    });
    child.once("error", (error) => {
        if (isClosed) return;
        isClosed = true;
        lines.close();
        host.handleBackendExit(live, `External MCP backend "${host.name}" failed to start; ${describeMcpBackendStartupFailure(error.message)}`);
    });
    child.once("close", (code, signal) => {
        if (isClosed) return;
        isClosed = true;
        lines.close();
        let startupFailure = "";
        if (isXacpx && code === 2) {
            startupFailure = `; ${classifyXacpxStartupFailure(startupStderr)}`;
        } else if (code !== 0 && !host.isLiveBackend(live)) {
            startupFailure = `; ${describeMcpBackendStartupFailure(startupStderr)}`;
        }
        host.handleBackendExit(live, `External MCP backend "${host.name}" exited (code=${code}, signal=${signal})${startupFailure}`);
    });
    return live;
}

export async function connectCommandsServiceHostedRecovery(options: CommandsServiceBackendOptions) {
    const transport = new CommandsServiceClientTransport({ socketPath: options.socketPath, token: options.token });
    try {
        await transport.start();
        return {
            recovery: commandsServiceHostedRecovery(transport),
            close: () => transport.close()
        };
    } catch (error) {
        await transport.close();
        throw error;
    }
}
