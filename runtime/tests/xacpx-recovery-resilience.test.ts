import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
    appendFileSync,
    chmodSync,
    closeSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
    writeSync
} from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, connect as connectUnixSocket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AGENT_METHODS, AgentApp, CLIENT_METHODS, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { compareStrings, CONTROL_API_OPERATIONS_PATH, delegatedRoleEligibilitySchema } from "@simulatorlife/autodev-core";

import type { AcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { createXacpxRecoveryCommandBackend } from "../src/cli/xacpx-recovery.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { CommandProcessTree, readProcessStartIdentitySync, startProcessTreeObserver } from "../src/mcp/command-process-tree.ts";
import { CommandScheduler } from "../src/mcp/command-scheduler.ts";
import { createWorkspaceLease, readCommandLeaseDirectory } from "../src/mcp/commands-main.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { createXacpxRecoveryCli } from "../src/operations/host/lifecycle.ts";
import { createOpencliHealthServer } from "../src/providers/opencli.ts";
import { OpencliExecutionStore } from "../src/providers/opencli-executions.ts";
import {
    buildOpencliRoleTaskSpec,
    cancelOpencliRoleTurn,
    OPENCLI_ROUTER_AUTH_VARIABLE,
    queryOpencliRoleTurn,
    runOpencliRoleTurn
} from "../src/providers/opencli-role.ts";
import { OpencliCommandError } from "../src/providers/opencli-turn.ts";
import { COOLDOWNS } from "../src/router/cooldown/index.ts";
import { RoutingPolicy } from "../src/router/routing.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { type ProcessRecord } from "../src/shared/os-observation.ts";
import { writeAndSyncPrivateRecord } from "../src/shared/private-record.ts";
import {
    findCoordinatorForPeerRequest,
    listCoordinatorJournals,
    openXacpxCoordinatorJournal,
    readXacpxCheckpointSuccession,
    readXacpxCoordinatorCheckpoint,
    reconcileUnleasedCoordinatorJournals
} from "../src/xacpx/coordinator-journal.ts";
import { ACP_EXECUTOR_SETTLED, ExecutorCleanupFailure } from "../src/xacpx/executor-supervisor.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";
import { installControlApiCredential, makeRequest, responseBody, responseRecorder } from "./support/control-api-harness.ts";
import { issueTestDelegationContext } from "./support/xacpx-ipc.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
if (process.env.CODEX_HOME) {
    ensureLocalAdmission(process.env.CODEX_HOME);
}

interface RpcReply {
    readonly id: string;
    readonly ok: boolean;
    readonly result?: unknown;
    readonly error?: { readonly code: string; readonly message: string };
}

async function sendIpc(socketPath: string, method: string, parameters: Record<string, unknown>): Promise<RpcReply> {
    return new Promise<RpcReply>((resolve, reject) => {
        const socket = connectUnixSocket(socketPath);
        socket.setEncoding("utf8");
        let buffer = "";
        const id = `req-${randomUUID().slice(0, 8)}`;
        socket.once("error", reject);
        socket.once("connect", () => {
            socket.write(`${JSON.stringify({ id, method, params: parameters })}\n`);
        });
        socket.on("data", (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf("\n");
            if (newline === -1) return;
            const line = buffer.slice(0, newline);
            socket.end();
            resolve(JSON.parse(line) as RpcReply);
        });
    });
}

async function rpcOk<T>(socketPath: string, method: string, parameters: Record<string, unknown>): Promise<T> {
    const reply = await sendIpc(socketPath, method, parameters);
    assert.equal(reply.ok, true, `${method} failed: ${reply.error?.message}`);
    return reply.result as T;
}

function createScriptedAcpTransport(
    onPrompt: (
        promptText: string,
        index: number
    ) => Promise<{
        readonly text: string;
        readonly failClose?: boolean;
    }>
) {
    let launches = 0;
    let prompts = 0;
    return {
        get launches() {
            return launches;
        },
        get prompts() {
            return prompts;
        },
        factory: async (launch: AcpProviderLaunchSpec, receipt?: number) => {
            const config = acpAdapterSessionConfig(launch);
            launches += 1;
            const launchNumber = launches;
            let shouldFailClose = false;
            const ownedReceipt = receipt === undefined ? undefined : openSync(`/dev/fd/${receipt}`, "a");
            const agent = new AgentApp({
                name: "scripted-acp"
            });
            agent.onRequest(AGENT_METHODS.initialize, () => ({
                protocolVersion: PROTOCOL_VERSION,
                agentCapabilities: { loadSession: false }
            }));
            agent.onRequest(AGENT_METHODS.session_new, () => ({
                sessionId: `acp-sess-${launchNumber}`,
                configOptions: config.options()
            }));
            agent.onRequest(AGENT_METHODS.session_set_config_option, ({ params }) => ({ configOptions: config.confirm(params) }));
            agent.onRequest(AGENT_METHODS.session_prompt, async (context) => {
                prompts += 1;
                const textBlock = context.params.prompt.find((block): block is { type: "text"; text: string } => block.type === "text");
                const outcome = await onPrompt(textBlock?.text ?? "", prompts);
                shouldFailClose = outcome.failClose === true;
                if (outcome.text) {
                    await context.client.notify(CLIENT_METHODS.session_update, {
                        sessionId: context.params.sessionId,
                        update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: outcome.text }
                        }
                    });
                }
                return { stopReason: "end_turn" as const };
            });
            let isClosed = false;
            return {
                target: agent,
                isAlive: () => !isClosed,
                close: async () => {
                    if (shouldFailClose) {
                        throw new ExecutorCleanupFailure("supervisor_exit_timeout");
                    }
                    if (isClosed) return;
                    isClosed = true;
                    if (ownedReceipt !== undefined) {
                        try {
                            writeSync(ownedReceipt, ACP_EXECUTOR_SETTLED);
                        } finally {
                            closeSync(ownedReceipt);
                        }
                    }
                }
            };
        }
    };
}

/**
A fresh temporary directory for one test, with symlinks resolved so the
path the runtime sees is the path the test asserts on.
*/
function makeTemporaryRoot(prefix: string): string {
    const directory = tmpdir();
    return realpathSync(mkdtempSync(path.join(directory, prefix)));
}

const RECOVERY_TEST_MODELS: Readonly<Record<string, string>> = {
    claude: "sonnet",
    codex: "gpt-6-luna",
    minimax: "MiniMax-M3",
    "antigravity-gemini": "gemini-3.8-flash-medium",
    "antigravity-claude-gpt": "claude-sonnet-5-5-medium",
    copilot: "copilot",
    lattice: "lattice-auto",
    "opencli-chatgpt": "opencli-chatgpt-balanced",
    "opencli-gemini": "opencli-gemini-4-hydrogen"
};

function makeSubagentPolicy(providers: readonly string[]): RoutingPolicy {
    const policy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
    for (const id of policy.providerIds()) {
        const index = providers.indexOf(id);
        policy.setProviderAssignment(id, "subagent", {
            priority: index === -1 ? "disabled" : index === 0 ? 1 : 2,
            model: null
        });
        const model = RECOVERY_TEST_MODELS[id];
        if (index !== -1 && model) {
            policy.setDiscoveredProviderModels(id, [{ id: model, displayName: model, routeability: { status: "supported" } }], {
                status: "observed"
            });
        }
    }
    return policy;
}

test("[host] process-tree observer tolerates isolated transient snapshot glitches and fails closed on persistent failures", async () => {
    const selfPid = process.pid;
    const selfStart = readProcessStartIdentitySync(selfPid);
    assert.ok(selfStart, "current process must report an OS start identity");
    assert.equal(readProcessStartIdentitySync(999_999), null);

    let callCount = 0;
    let transientCount = 0;
    let recoveredCount = 0;
    let persistentCount = 0;
    const fakeSnapshot = async (): Promise<Map<number, ProcessRecord>> => {
        callCount += 1;
        // Fail calls 2 and 3 (transient), recover on call 4, then fail persistently from call 5 onward.
        if (callCount === 2 || callCount === 3 || callCount >= 5) {
            throw new Error("simulated ps timeout");
        }
        return new Map<number, ProcessRecord>([
            [selfPid, { parent: 1, group: selfPid, state: "S", started: selfStart! }],
            [424_242, { parent: selfPid, group: 424_242, state: "S", started: "Wed Dec  2 10:00:00 2026" }]
        ]);
    };
    const tree = new CommandProcessTree(424_242, {
        snapshot: fakeSnapshot,
        signal: () => {},
        now: () => performance.now(),
        pause: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    });
    await tree.observe(); // call 1 succeeds
    const persistentFailure = Promise.withResolvers<void>();
    const observer = startProcessTreeObserver(tree, {
        intervalMs: 10,
        maxConsecutiveFailures: 3,
        isActive: () => persistentCount === 0,
        onTransientFailure: () => {
            transientCount += 1;
        },
        onRecovered: () => {
            recoveredCount += 1;
        },
        onPersistentFailure: () => {
            persistentCount += 1;
            persistentFailure.resolve();
        }
    });
    const deadline = setTimeout(() => {
        persistentFailure.reject(new Error("The observer did not report a persistent failure."));
    }, 5000);
    try {
        await persistentFailure.promise;
    } finally {
        clearTimeout(deadline);
        await observer.stop();
    }
    assert.equal(recoveredCount, 1, "transient failures must recover without poisoning");
    assert.equal(persistentCount, 1, "persistent failures must still fail closed");
    assert.ok(transientCount >= 2);
});

test("[host] CommandProcessTree.terminate retries transient snapshot failures within budget", async () => {
    const selfPid = process.pid;
    const selfStart = readProcessStartIdentitySync(selfPid)!;
    let calls = 0;
    const tree = new CommandProcessTree(424_243, {
        snapshot: async () => {
            calls += 1;
            if (calls === 1) {
                return new Map<number, ProcessRecord>([
                    [selfPid, { parent: 1, group: selfPid, state: "S", started: selfStart }],
                    [424_243, { parent: selfPid, group: 424_243, state: "S", started: "Wed Dec  2 10:00:00 2026" }]
                ]);
            }
            if (calls === 2) {
                throw new Error("transient ps timeout during terminate");
            }
            return new Map<number, ProcessRecord>([[selfPid, { parent: 1, group: selfPid, state: "S", started: selfStart }]]);
        },
        signal: () => {},
        now: () => performance.now(),
        pause: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    });
    await tree.observe();
    await tree.terminate();
    assert.ok(calls >= 3);
});

test("mid-turn Antigravity quota banner cools provider, preserves partial output, settles cleanly, and reallocates next task", async () => {
    const root = makeTemporaryRoot("autodev-ag-quota-");
    const journalDirectory = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    const policy = makeSubagentPolicy(["antigravity-gemini", "copilot"]);
    COOLDOWNS.clear("antigravity-gemini");
    COOLDOWNS.clear("copilot");
    const scripted = createScriptedAcpTransport(async (_prompt, index) => {
        if (index === 1) {
            return {
                text: "I started reading the repository files.\n⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h15m."
            };
        }
        return { text: "FALLBACK_SUCCEEDED" };
    });
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: scripted.factory
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: journalDirectory,
        repositoryRoot: REPO_ROOT
    });
    try {
        const coordinatorSession = "coord-ag-quota";
        await rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession,
            workspace: root
        });
        const first = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: "inspect repo",
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        const firstWatch = await rpcOk<{ task: { status: string; resultText: string; summary: string } }>(socketPath, "task.watch", {
            coordinatorSession,
            taskId: first.taskId,
            timeoutMs: 5000
        });
        assert.equal(firstWatch.task.status, "failed");
        assert.match(firstWatch.task.resultText, /I started reading/u);
        assert.match(firstWatch.task.summary, /Individual quota reached/u);
        assert.equal(
            COOLDOWNS.isCooling("antigravity-gemini", Date.now()),
            true,
            "antigravity-gemini must be cooled down after mid-turn quota banner"
        );
        assert.equal(
            manager.hasUncertainCoordinatorCleanup(coordinatorSession),
            false,
            "cleanly settled quota failure must not leave coordinator cleanup uncertain"
        );
        // Next delegation should proceed immediately without ORCHESTRATION_RECOVERY_REQUIRED
        // and route to the eligible fallback provider (copilot).
        const second = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: "retry on eligible provider",
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        const secondWatch = await rpcOk<{ task: { status: string; resultText: string; summary: string } }>(socketPath, "task.watch", {
            coordinatorSession,
            taskId: second.taskId,
            timeoutMs: 5000
        });
        assert.equal(secondWatch.task.status, "completed");
        assert.equal(secondWatch.task.resultText, "FALLBACK_SUCCEEDED");
        assert.match(secondWatch.task.summary, /copilot\//u);
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        COOLDOWNS.clear("antigravity-gemini");
        COOLDOWNS.clear("copilot");
        rmSync(root, { recursive: true, force: true });
    }
});

for (const parallel of [false, true]) {
    test(`delegated turns report running worker operations until their ${parallel ? "ephemeral" : "persistent"} turn settles`, async () => {
        const root = makeTemporaryRoot("autodev-ops-");
        const socketPath = path.join(root, "ipc.sock");
        const policy = makeSubagentPolicy(["copilot"]);
        COOLDOWNS.clear("copilot");
        const release = Promise.withResolvers<void>();
        const scripted = createScriptedAcpTransport(async () => {
            await release.promise;
            return { text: "DONE" };
        });
        const manager = new XacpxSessionManager({
            policy,
            acpTransportFactory: scripted.factory
        });
        const reported: number[] = [];
        let isAdmissionClosed = false;
        const coordinatorSession = "coord-active-ops";
        const checkpointsAtZero: Array<ReturnType<typeof readXacpxCoordinatorCheckpoint>> = [];
        const ipc = await startXacpxOrchestrationIpcServer({
            socketPath,
            manager,
            authorizedWorkspaceRoot: root,
            coordinatorJournalDirectory: path.join(root, "journal"),
            repositoryRoot: REPO_ROOT,
            isAdmissionClosed: () => isAdmissionClosed,
            onActiveOperationsChanged: (count) => {
                reported.push(count);
                if (count === 0) checkpointsAtZero.push(readXacpxCoordinatorCheckpoint(path.join(root, "journal"), coordinatorSession, root));
            }
        });
        try {
            await rpcOk(socketPath, "coordinator.register_external", {
                coordinatorSession,
                workspace: root
            });
            const delegated = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
                sourceHandle: coordinatorSession,
                targetAgent: "explorer",
                parallel,
                cwd: root,
                task: "hold until released",
                executionContext: issueTestDelegationContext(coordinatorSession, root)
            });
            assert.deepEqual(reported, [1]);
            assert.equal(ipc.hasOutstandingOperations(), true);
            assert.equal(manager.hasOutstandingOperations(), true);
            release.resolve();
            const watched = await rpcOk<{ task: { status: string } }>(socketPath, "task.watch", {
                coordinatorSession,
                taskId: delegated.taskId,
                timeoutMs: 5000
            });
            assert.equal(watched.task.status, "completed");
            // The operation ends after the turn's settlement, not with the RPC.
            for (let attempt = 0; attempt < 50 && reported.at(-1) !== 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
            assert.deepEqual(reported, [1, 0]);
            assert.equal(ipc.hasOutstandingOperations(), false, "accepted turn and terminal watch have settled");
            assert.equal(manager.hasOutstandingOperations(), false, "parked persistent executor is not an active turn");
            isAdmissionClosed = true;
            const refused = await sendIpc(socketPath, "delegate.request", {
                sourceHandle: coordinatorSession,
                targetAgent: "explorer",
                parallel,
                cwd: root,
                task: "must not start after worker's retirement fence",
                executionContext: issueTestDelegationContext(coordinatorSession, root)
            });
            assert.equal(refused.error?.code, "ORCHESTRATION_UNAVAILABLE");
            assert.deepEqual(reported, [1, 0]);
            const checkpoint = checkpointsAtZero[0];
            assert.ok(checkpoint && checkpoint !== "unavailable");
            assert.equal(
                checkpoint.mayHaveExecuted,
                !parallel,
                "zero activity must follow clean publication for settled ephemeral owners but never certify a live persistent owner"
            );
        } finally {
            await ipc.close();
            await manager.closeAllSessions();
            COOLDOWNS.clear("copilot");
            rmSync(root, { recursive: true, force: true });
        }
    });
}

test("[host] OpenCLI durable execution store handles lost responses, idempotency, graceful shutdown, and crash fail-closed", async (t) => {
    const root = makeTemporaryRoot("autodev-opencli-store-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const storeDirectory = path.join(root, "opencli-executions");
    const store = new OpencliExecutionStore(storeDirectory, "instance-1");
    const token = "opencli-resilience-token";
    let runInvocations = 0;
    let isDropResponseOnce = false;
    let blockTurn: (() => void) | null = null;
    let nextMode: "ok" | "provider_fail" | "hang" = "ok";

    const service = createOpencliHealthServer({
        roleTurnToken: token,
        executionStore: store,
        run: async ({ signal, onSpawned }) => {
            runInvocations += 1;
            onSpawned?.(process.pid, readProcessStartIdentitySync(process.pid));
            if (nextMode === "provider_fail") {
                throw new OpencliCommandError("Gemini quota exhausted", "MODEL_LIMIT", 1, {
                    settled: true,
                    settlementReason: "provider_failed"
                });
            }
            if (nextMode === "hang") {
                return new Promise((_resolve, reject) => {
                    signal.addEventListener("abort", () => {
                        reject(
                            new OpencliCommandError("turn cancelled", "CANCELLED", null, {
                                settled: true,
                                settlementReason: "cancelled"
                            })
                        );
                    });
                    blockTurn = () => {};
                });
            }
            return [{ response: "OPENCLI_OK", conversationId: "conv-123" }];
        }
    });

    const roleTurnRequests: Array<{ readonly method: string; readonly url: string }> = [];
    const server = createServer((request, response) => {
        const url = request.url ?? "";
        if (url.startsWith("/internal/role-turns/")) {
            roleTurnRequests.push({ method: request.method ?? "", url });
        }
        if (isDropResponseOnce && request.url === "/internal/role-turn") {
            isDropResponseOnce = false;
            // Let the handler complete and record terminal settlement, then destroy the
            // socket before the client can read the response body.
            const originalEnd = response.end.bind(response);
            response.end = ((..._arguments: unknown[]) => {
                response.socket?.destroy();
                return response;
            }) as typeof response.end;
            void service.handle(request, response).finally(() => {
                response.end = originalEnd;
            });
            return;
        }
        void service.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        await service.close();
        store.close();
        server.closeAllConnections();
        server.close();
    });

    const port = (server.address() as AddressInfo).port;
    const previousEnvironment = {
        [OPENCLI_ROUTER_AUTH_VARIABLE]: process.env[OPENCLI_ROUTER_AUTH_VARIABLE],
        CODEX_OPENCLI_PROXY_HOST: process.env.CODEX_OPENCLI_PROXY_HOST,
        CODEX_OPENCLI_PROXY_PORT: process.env.CODEX_OPENCLI_PROXY_PORT
    };
    process.env[OPENCLI_ROUTER_AUTH_VARIABLE] = token;
    process.env.CODEX_OPENCLI_PROXY_HOST = "127.0.0.1";
    process.env.CODEX_OPENCLI_PROXY_PORT = String(port);
    t.after(() => {
        for (const [k, v] of Object.entries(previousEnvironment)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });

    // 1. Lost HTTP response after execution completes recovers via GET /internal/role-turns/:id without replaying!
    const exec1 = randomUUID();
    isDropResponseOnce = true;
    const task1 = buildOpencliRoleTaskSpec({
        executionId: exec1,
        role: "explorer",
        provider: "opencli-chatgpt",
        model: "opencli-chatgpt-balanced",
        sessionId: "s1",
        // A resumed conversation is already bound to its role.
        conversationId: "conv-123",
        workspace: REPO_ROOT,
        mcpApp: "AutoDev",
        systemPrompt: "",
        task: "Reply OK"
    });
    const recovered = await runOpencliRoleTurn(task1);
    assert.deepEqual(recovered, {
        outputText: "OPENCLI_OK",
        exitCode: 0,
        conversationId: "conv-123",
        phases: null
    });
    assert.equal(runInvocations, 1, "lost HTTP response must recover without replaying");

    // 2. Re-sending the same executionId is idempotent (no second run), and digest conflict returns 409.
    const duplicate = await runOpencliRoleTurn(task1);
    assert.equal(duplicate.outputText, "OPENCLI_OK");
    assert.equal(runInvocations, 1, "idempotent executionId must never replay");
    await assert.rejects(
        runOpencliRoleTurn({ ...task1, prompt: "Different prompt!" }),
        (error: unknown) => error instanceof OpencliCommandError && error.code === "EXECUTION_CONFLICT" && error.settled === true
    );
    assert.equal(runInvocations, 1);

    // 3. Authoritative provider failure returns settled: true.
    const exec2 = randomUUID();
    nextMode = "provider_fail";
    await assert.rejects(
        runOpencliRoleTurn({ ...task1, executionId: exec2 }),
        (error: unknown) =>
            error instanceof OpencliCommandError &&
            error.code === "MODEL_LIMIT" &&
            error.settled === true &&
            error.settlementReason === "provider_failed"
    );
    const queried = await queryOpencliRoleTurn(exec2);
    assert.equal(queried.status, "found");
    assert.equal(queried.execution.settled, true);
    assert.equal(queried.execution.state, "failed");
    assert.deepEqual(roleTurnRequests.at(-1), {
        method: "GET",
        url: `/internal/role-turns/${exec2}`
    });

    // 4. Cancellation endpoint settles an in-flight turn cleanly.
    const exec3 = randomUUID();
    nextMode = "hang";
    const inFlight = (async () => {
        try {
            return await runOpencliRoleTurn({ ...task1, executionId: exec3 });
        } catch (error) {
            return error;
        }
    })();
    await new Promise<void>((resolve) => {
        const waitForBlock = (): void => {
            if (blockTurn) {
                resolve();
                return;
            }
            setTimeout(waitForBlock, 10);
        };
        waitForBlock();
    });
    const cancelled = await cancelOpencliRoleTurn(exec3);
    assert.equal(cancelled.status, "found");
    assert.equal(cancelled.execution.settled, true);
    assert.equal(cancelled.execution.state, "cancelled");
    assert.deepEqual(roleTurnRequests.at(-1), {
        method: "POST",
        url: `/internal/role-turns/${exec3}/cancel`
    });
    const error3 = await inFlight;
    assert.ok(error3 instanceof OpencliCommandError && error3.settled === true);

    // 5. Durable SQLite file has 0600 permissions and startup reconciliation marks crashed running turns unsettled.
    const sqliteFile = path.join(storeDirectory, "executions.sqlite");
    assert.ok(existsSync(sqliteFile));
    assert.equal(statSync(sqliteFile).mode & 0o077, 0);

    const crashAdmittedId = randomUUID();
    const crashRunningId = randomUUID();
    store.admit({
        executionId: crashAdmittedId,
        role: "explorer",
        provider: "opencli-chatgpt",
        model: "opencli-chatgpt-balanced",
        conversationId: null,
        requestDigest: "digest-admitted"
    });
    store.admit({
        executionId: crashRunningId,
        role: "explorer",
        provider: "opencli-chatgpt",
        model: "opencli-chatgpt-balanced",
        conversationId: null,
        requestDigest: "digest-running"
    });
    store.markRunning(crashRunningId, 999_998, "Wed Dec  2 10:00:00 2026");

    // Reopen store as a new service instance simulating a crash restart.
    const restarted = new OpencliExecutionStore(storeDirectory, "instance-2");
    try {
        const recAdmitted = restarted.get(crashAdmittedId);
        assert.equal(recAdmitted?.settled, true);
        assert.equal(recAdmitted?.settlementReason, "rejected_before_start");
        const recRunning = restarted.get(crashRunningId);
        assert.equal(recRunning?.settled, false);
        assert.equal(recRunning?.settlementReason, "cleanup_unverified");
    } finally {
        restarted.close();
    }
});

test("scoped autonomous recovery isolates unresolved paths, preserves healthy persistent workers, and auto-reconciles OpenCLI and ACP settlement", async () => {
    const root = makeTemporaryRoot("autodev-scoped-rec-");
    const packageA = path.join(root, "pkg-a");
    const packageB = path.join(root, "pkg-b");
    mkdirSync(packageA);
    mkdirSync(packageB);
    const journalDirectory = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    const policy = makeSubagentPolicy(["copilot"]);
    COOLDOWNS.clear("copilot");

    const scripted = createScriptedAcpTransport(async (prompt) => {
        if (prompt.includes("FAIL_CLEANUP_A")) {
            return { text: "partial-a", failClose: true };
        }
        return { text: `DONE:${prompt}` };
    });
    const manager = new XacpxSessionManager({
        policy,
        acpTransportFactory: scripted.factory
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: journalDirectory,
        repositoryRoot: REPO_ROOT
    });
    try {
        const coord = "coord-scoped";
        const otherCoord = "coord-independent";
        await rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession: coord,
            workspace: root
        });
        await rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession: otherCoord,
            workspace: root
        });

        // 1. Establish a healthy persistent worker in pkg-b.
        const healthyTask = await rpcOk<{ taskId: string; workerSession: string }>(socketPath, "delegate.request", {
            sourceHandle: coord,
            targetAgent: "worker",
            cwd: packageB,
            task: "ESTABLISH_B",
            executionContext: issueTestDelegationContext(coord, root)
        });
        const healthyWatch = await rpcOk<{ task: { status: string } }>(socketPath, "task.watch", {
            coordinatorSession: coord,
            taskId: healthyTask.taskId,
            timeoutMs: 5000
        });
        assert.equal(healthyWatch.task.status, "completed");

        // 2. Run a parallel worker in pkg-a whose cleanup fails (uncertain receipt).
        const brokenTask = await rpcOk<{ taskId: string; workerSession: string }>(socketPath, "delegate.request", {
            sourceHandle: coord,
            targetAgent: "worker",
            cwd: packageA,
            parallel: true,
            task: "FAIL_CLEANUP_A",
            executionContext: issueTestDelegationContext(coord, root)
        });
        const brokenWatch = await rpcOk<{ task: { status: string } }>(socketPath, "task.watch", {
            coordinatorSession: coord,
            taskId: brokenTask.taskId,
            timeoutMs: 5000
        });
        assert.equal(brokenWatch.task.status, "failed");

        // 3. Overlapping work in pkg-a MUST be blocked with ORCHESTRATION_RECOVERY_REQUIRED!
        const blockedA = await sendIpc(socketPath, "delegate.request", {
            sourceHandle: coord,
            targetAgent: "worker",
            cwd: packageA,
            task: "MUST_BLOCK_A",
            executionContext: issueTestDelegationContext(coord, root)
        });
        assert.equal(blockedA.error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");
        assert.match(blockedA.error?.message ?? "", /pkg-a/u);

        // The coordinator can read why, for its own executions only, before it
        // delegates: work over the whole workspace overlaps pkg-a.
        const readRecovery = async (coordinatorSession: string) =>
            delegatedRoleEligibilitySchema.parse(await rpcOk(socketPath, "provider.eligibility", { coordinatorSession, role: "worker" })).recovery;
        const recovery = await readRecovery(coord);
        assert.equal(recovery?.delegation, "blocked");
        assert.match(recovery.reason ?? "", /pkg-a/u);
        assert.ok(recovery.requiredEvidence);
        assert.equal(recovery.blockerCount, 1, "the healthy worker in pkg-b is not a blocker");
        assert.equal(recovery.blockers[0]?.cwd, packageA);
        assert.equal(recovery.blockers[0]?.taskId, brokenTask.taskId);
        assert.equal(await readRecovery(otherCoord), null, "another coordinator's executions are never disclosed");

        // 4. Disjoint work in pkg-b AND messaging the healthy persistent worker in pkg-b MUST SUCCEED!
        const followUpB = await rpcOk<{ status: string; messageId: string }>(socketPath, "agent.send", {
            coordinatorSession: coord,
            to: healthyTask.workerSession,
            message: "FOLLOWUP_B",
            messageId: "scoped-recovery-followup-b",
            completion: "result"
        });
        assert.equal(followUpB.status, "queued");
        const followUpResult = await rpcOk<{ status: string; resultText: string }>(socketPath, "agent.message.get", {
            coordinatorSession: coord,
            messageId: followUpB.messageId,
            timeoutMs: 5000
        });
        assert.equal(followUpResult.status, "completed");
        assert.match(followUpResult.resultText, /FOLLOWUP_B/u);

        // 5. Concurrent independent conversation MUST SUCCEED without interference!
        const otherTask = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: otherCoord,
            targetAgent: "explorer",
            cwd: packageA,
            task: "OTHER_CONVERSATION",
            executionContext: issueTestDelegationContext(otherCoord, root)
        });
        const otherWatch = await rpcOk<{ task: { status: string } }>(socketPath, "task.watch", {
            coordinatorSession: otherCoord,
            taskId: otherTask.taskId,
            timeoutMs: 5000
        });
        assert.equal(otherWatch.task.status, "completed");

        // 6. Inspect reports structured blockingScopes and uncertainWorkers.
        const inspection = ipc.operatorRecovery({
            action: "inspect",
            coordinatorSession: coord,
            workspace: root
        }) as {
            recoveryState: string;
            blockingScopes: Array<{ cwd?: string; workerSession?: string }>;
            uncertainWorkers: string[];
            executorReceipts: Array<{ ticketId: string; state: string }>;
        };
        assert.equal(inspection.recoveryState, "active_cleanup");
        assert.ok(inspection.blockingScopes.some((scope) => scope.cwd === packageA && scope.workerSession === brokenTask.workerSession));
        assert.deepEqual(inspection.uncertainWorkers, [brokenTask.workerSession]);

        // 7. Write settled=1\n for the broken pkg-a worker's receipt; verify pkg-a unblocks
        // while the healthy persistent worker in pkg-b stays pinned and reusable!
        const brokenScope = inspection.blockingScopes.find((s) => s.workerSession === brokenTask.workerSession) as { ticketId?: string } | undefined;
        assert.ok(brokenScope?.ticketId);
        const brokenTicketId = brokenScope.ticketId;
        const coordHash = readdirSync(journalDirectory).find((entry) =>
            existsSync(path.join(journalDirectory, entry, `executor-${brokenTicketId}.receipt`))
        )!;
        appendFileSync(path.join(journalDirectory, coordHash, `executor-${brokenTicketId}.receipt`), ACP_EXECUTOR_SETTLED);

        // Delegation in pkg-a should now automatically reconcile and succeed!
        const unblockedA = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coord,
            targetAgent: "worker",
            cwd: packageA,
            task: "UNBLOCKED_A",
            executionContext: issueTestDelegationContext(coord, root)
        });
        const unblockedWatch = await rpcOk<{ task: { status: string } }>(socketPath, "task.watch", {
            coordinatorSession: coord,
            taskId: unblockedA.taskId,
            timeoutMs: 5000
        });
        assert.equal(unblockedWatch.task.status, "completed");
        assert.equal(await readRecovery(coord), null, "a settled receipt leaves nothing to report");
        // Healthy persistent worker in pkg-b is STILL pinned!
        assert.ok(
            manager.getPinnedSession(healthyTask.workerSession),
            "healthy persistent worker must survive recovery of an unrelated uncertain worker"
        );
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("idle workers settle on request, running ones are untouched, and a finally failed one passes to the successor", async () => {
    const root = makeTemporaryRoot("autodev-settle-idle-");
    const journalDirectory = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    COOLDOWNS.clear("copilot");
    const held = Promise.withResolvers<void>();
    const scripted = createScriptedAcpTransport(async (prompt) => {
        if (prompt.includes("HOLD")) await held.promise;
        return { text: "done", failClose: prompt.includes("FAIL_CLEANUP") };
    });
    const manager = new XacpxSessionManager({ policy: makeSubagentPolicy(["copilot"]), acpTransportFactory: scripted.factory });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: journalDirectory,
        repositoryRoot: REPO_ROOT
    });
    const delegate = (session: string, task: string, isParallel = false) =>
        rpcOk<{ taskId: string; workerSession: string }>(socketPath, "delegate.request", {
            sourceHandle: session,
            targetAgent: "worker",
            cwd: root,
            parallel: isParallel,
            task,
            executionContext: issueTestDelegationContext(session, root)
        });
    const finish = async (session: string, taskId: string) =>
        (await rpcOk<{ task: { status: string } }>(socketPath, "task.watch", { coordinatorSession: session, taskId, timeoutMs: 5000 })).task.status;
    const succession = (session: string) => readXacpxCheckpointSuccession(journalDirectory, session);
    try {
        for (const coordinatorSession of ["finished", "busy", "uncertain"])
            await rpcOk(socketPath, "coordinator.register_external", { coordinatorSession, workspace: root });
        const finished = await delegate("finished", "WORK");
        assert.equal(await finish("finished", finished.taskId), "completed");
        assert.equal(succession("finished"), "settling", "a worker kept for follow-ups never ends by itself");
        const busy = await delegate("busy", "HOLD");
        const healthy = await delegate("uncertain", "WORK");
        assert.equal(await finish("uncertain", healthy.taskId), "completed");
        const broken = await delegate("uncertain", "FAIL_CLEANUP", true);
        assert.equal(await finish("uncertain", broken.taskId), "failed");

        await ipc.settleIdleCoordinators();
        assert.equal(succession("finished"), "restorable");
        assert.equal(manager.getPinnedSession(finished.workerSession), null);
        assert.equal(succession("busy"), "settling");
        assert.ok(manager.getPinnedSession(busy.workerSession));
        assert.equal(manager.getPinnedSession(healthy.workerSession), null, "an uncertain sibling does not hold back a healthy idle worker");
        assert.equal(succession("uncertain"), "settling", "the supervisor may still write its receipt");
        held.resolve();
        assert.equal(await finish("busy", busy.taskId), "completed");

        const { blockingScopes } = ipc.operatorRecovery({ action: "inspect", coordinatorSession: "uncertain", workspace: root }) as {
            blockingScopes: Array<{ ticketId: string }>;
        };
        assert.equal(blockingScopes.length, 1);
        const receipt = `executor-${blockingScopes[0]!.ticketId}.receipt`;
        const directory = readdirSync(journalDirectory).find((entry) => existsSync(path.join(journalDirectory, entry, receipt)))!;
        assert.equal(manager.hasOutstandingOperations(ipc.isRecoveryInherited), true);
        appendFileSync(path.join(journalDirectory, directory, receipt), "failed=termination_failed\n");
        assert.equal(succession("uncertain"), "inherited");
        assert.equal(manager.hasOutstandingOperations(ipc.isRecoveryInherited), false);
        assert.equal(ipc.hasOutstandingOperations(), false, "a hold only an operator can end must not keep this process forever");

        const next = await delegate("finished", "MORE");
        assert.equal(await finish("finished", next.taskId), "completed", "a settled coordinator takes new work when the drain is abandoned");
    } finally {
        held.resolve();
        await ipc.close();
        // The broken worker's transport refuses to close by design.
        await Promise.allSettled([manager.closeAllSessions()]);
        rmSync(root, { recursive: true, force: true });
    }
});

test("startup unleased journal reconciliation clears settled journals and preserves genuinely failed ones", async () => {
    const root = makeTemporaryRoot("autodev-unleased-");
    const journalDirectory = path.join(root, "journal");
    const ws = path.join(root, "ws");
    mkdirSync(ws);
    try {
        // Journal 1: OpenCLI ticket confirmed settled by authority.
        let ticketOpencli = "";
        const index1 = openXacpxCoordinatorJournal(journalDirectory, "coord-opencli-settled", ws);
        index1.save({
            version: 1,
            coordinatorSession: "coord-opencli-settled",
            workspaceRoot: ws,
            createdAt: new Date().toISOString(),
            mayHaveExecuted: true,
            recoveryTickets: [],
            tasks: [],
            groups: [],
            peers: []
        });
        const t1 = index1.createAttributedTicket(
            (id) => {
                ticketOpencli = id;
                index1.save({
                    version: 1,
                    coordinatorSession: "coord-opencli-settled",
                    workspaceRoot: ws,
                    createdAt: new Date().toISOString(),
                    mayHaveExecuted: true,
                    recoveryTickets: [id],
                    tasks: [],
                    groups: [],
                    peers: []
                });
            },
            {
                workerSession: "child-1",
                taskId: "task-1",
                role: "explorer",
                provider: "opencli-chatgpt",
                model: "opencli-chatgpt-balanced",
                transport: "opencli"
            }
        );
        closeSync(t1.receipt);
        if (t1.diagnostics !== undefined) closeSync(t1.diagnostics);
        // A live journal must not even reach a potentially mutating
        // authority call. After owner loss the sweep can reconcile it.
        let queries = 0;
        await reconcileUnleasedCoordinatorJournals(journalDirectory, {
            reconcileOpencli: async () => {
                queries += 1;
                return { settled: true };
            }
        });
        assert.equal(queries, 0);
        index1.close();

        // Journal 2: ACP ticket with failed=termination_failed (must stay dirty!).
        const index2 = openXacpxCoordinatorJournal(journalDirectory, "coord-acp-failed", ws);
        const t2 = index2.createAttributedTicket(
            (id) => {
                index2.save({
                    version: 1,
                    coordinatorSession: "coord-acp-failed",
                    workspaceRoot: ws,
                    createdAt: new Date().toISOString(),
                    mayHaveExecuted: true,
                    recoveryTickets: [id],
                    tasks: [],
                    groups: [],
                    peers: []
                });
            },
            {
                workerSession: "child-2",
                taskId: "task-2",
                role: "worker",
                provider: "codex",
                model: "gpt-6-luna",
                transport: "acp"
            }
        );
        writeSync(t2.receipt, "failed=termination_failed\n");
        closeSync(t2.receipt);
        if (t2.diagnostics !== undefined) closeSync(t2.diagnostics);
        index2.close();

        const result = await reconcileUnleasedCoordinatorJournals(journalDirectory, {
            reconcileOpencli: async (executionId) => {
                assert.equal(executionId, ticketOpencli);
                assert.throws(() => openXacpxCoordinatorJournal(journalDirectory, "coord-opencli-settled", ws), /lease|owned/u);
                return { settled: true, reason: "service_shutdown_settled" };
            }
        });
        assert.deepEqual(result.reconciled, ["coord-opencli-settled"]);
        assert.deepEqual(result.remainingDirty, ["coord-acp-failed"]);

        const listed = listCoordinatorJournals(journalDirectory);
        const opencliSummary = listed.find((entry) => entry.coordinatorSession === "coord-opencli-settled");
        const failedSummary = listed.find((entry) => entry.coordinatorSession === "coord-acp-failed");
        assert.equal(opencliSummary?.recoveryState, "none");
        assert.equal(failedSummary?.recoveryState, "genuinely_unresolved");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

/**
A dirty coordinator journal with one ACP ticket whose receipt holds `receipt`
and whose diagnostics carry `events` after admission, as a supervisor that
died would have left it.
*/
function journalWithAcpTicket(journalDirectory: string, workspace: string, session: string, receipt: string, events: readonly object[]): string {
    const journal = openXacpxCoordinatorJournal(journalDirectory, session, workspace);
    let ticketId = "";
    const ticket = journal.createAttributedTicket(
        (id) => {
            ticketId = id;
            journal.save({
                version: 1,
                coordinatorSession: session,
                workspaceRoot: workspace,
                createdAt: new Date().toISOString(),
                mayHaveExecuted: true,
                recoveryTickets: [id],
                tasks: [],
                groups: [],
                peers: []
            });
        },
        {
            workerSession: `child-${session}`,
            taskId: `task-${session}`,
            role: "validator",
            provider: "minimax",
            model: "MiniMax-M3.1-Flash",
            transport: "acp"
        }
    );
    if (receipt) writeSync(ticket.receipt, receipt);
    closeSync(ticket.receipt);
    if (ticket.diagnostics !== undefined) {
        for (const event of events) writeSync(ticket.diagnostics, JSON.stringify(event) + "\n");
        closeSync(ticket.diagnostics);
    }
    journal.close();
    return ticketId;
}

test("unleased ACP recovery with missing diagnostics is missing evidence, not active cleanup", () => {
    const root = makeTemporaryRoot("autodev-missing-executor-diagnostics-");
    const journalDirectory = path.join(root, "journal");
    const workspace = path.join(root, "ws");
    mkdirSync(workspace);
    try {
        for (const mode of ["empty", "invalid", "absent", "valid", "opencli"] as const) {
            const coordinator = "fixture-" + mode;
            const journal = openXacpxCoordinatorJournal(journalDirectory, coordinator, workspace);
            const at = new Date().toISOString();
            const attribution = {
                workerSession: "child-" + mode,
                taskId: null,
                role: "worker",
                provider: mode === "opencli" ? "opencli-chatgpt" : "codex",
                model: "fixture",
                transport: mode === "opencli" ? ("opencli" as const) : ("acp" as const)
            };
            try {
                const ticket = journal.createAttributedTicket(
                    (id) =>
                        journal.save({
                            version: 1,
                            coordinatorSession: coordinator,
                            workspaceRoot: workspace,
                            createdAt: at,
                            mayHaveExecuted: true,
                            recoveryTickets: [id],
                            ticketMetadata: { [id]: { ...attribution, ticketId: id, cwd: workspace, readOnly: false, admittedAt: at } },
                            tasks: [],
                            groups: [],
                            peers: []
                        }),
                    attribution
                );
                closeSync(ticket.receipt);
                if (ticket.diagnostics !== undefined) closeSync(ticket.diagnostics);
                const directory = readdirSync(journalDirectory).find((entry) =>
                    existsSync(path.join(journalDirectory, entry, `executor-${ticket.ticketId}.receipt`))
                )!;
                const diagnosticFile = path.join(journalDirectory, directory, `executor-${ticket.ticketId}.receipt.diagnostics`);
                if (mode === "empty" || mode === "opencli") writeFileSync(diagnosticFile, "");
                else if (mode === "invalid") writeFileSync(diagnosticFile, "{not-json");
                else if (mode === "absent") rmSync(diagnosticFile);
                const live = listCoordinatorJournals(journalDirectory).find((entry) => entry.coordinatorSession === coordinator);
                assert.ok(live?.liveOwner);
                assert.equal(live.recoveryState, mode === "opencli" ? "recoverable_interruption" : "active_cleanup");
                const before = readFileSync(path.join(journalDirectory, directory, "checkpoint.json"), "utf8");
                journal.close();
                const offline = listCoordinatorJournals(journalDirectory).find((entry) => entry.coordinatorSession === coordinator);
                assert.equal(offline?.liveOwner, false);
                assert.equal(offline?.recoveryState, mode === "opencli" ? "recoverable_interruption" : "missing_evidence");
                assert.equal(offline?.mayHaveExecuted, true);
                assert.equal(offline?.blockingScopes[0]?.settlementState, "unrecorded");
                assert.equal(readFileSync(path.join(journalDirectory, directory, "checkpoint.json"), "utf8"), before);
                assert.equal(offline?.checkpointDigest, live.checkpointDigest, "classification never changes operator attestation");
            } finally {
                journal.close();
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("offline ACP recovery requires a durable settlement receipt, not process diagnostics", async () => {
    const root = makeTemporaryRoot("autodev-acp-incomplete-proof-");
    const journalDirectory = path.join(root, "journal");
    const ws = path.join(root, "ws");
    mkdirSync(ws);
    const at = new Date().toISOString();
    const identity = {
        event: "process_identity",
        at,
        supervisorPid: 41_001,
        supervisorStart: "supervisor-start",
        executorPid: 41_002,
        executorStart: "executor-start"
    };
    const roots = [{ event: "supervisor_started", at, supervisorPid: 41_001 }, { event: "executor_spawned", at, executorPid: 41_002 }, identity];
    try {
        journalWithAcpTicket(journalDirectory, ws, "coord-admitted-only", "", []);
        journalWithAcpTicket(journalDirectory, ws, "coord-supervisor-only", "", [roots[0]!]);
        journalWithAcpTicket(journalDirectory, ws, "coord-contradictory", "", [
            roots[0]!,
            { event: "executor_spawned", at, executorPid: 42_002 },
            identity
        ]);
        journalWithAcpTicket(journalDirectory, ws, "coord-double-identity", "failed=observation_failed\n", [
            roots[0]!,
            identity,
            { ...identity, executorPid: 42_002, executorStart: "other-start" }
        ]);
        journalWithAcpTicket(journalDirectory, ws, "coord-observed-roots", "", roots);
        journalWithAcpTicket(journalDirectory, ws, "coord-failed-observation", "failed=observation_failed\n", roots);
        journalWithAcpTicket(journalDirectory, ws, "coord-termination-failed", "failed=termination_failed\n", roots);
        journalWithAcpTicket(journalDirectory, ws, "coord-terminal-receipt", ACP_EXECUTOR_SETTLED, roots);
        journalWithAcpTicket(journalDirectory, ws, "coord-unspawned-receipt", ACP_EXECUTOR_SETTLED, []);
        const inferred = { event: "settlement", at, outcome: "settled", source: "process_exit", reason: "processes_exited" };
        const supervisor = { event: "settlement", at, outcome: "settled" };
        const definiteUnspawned = { ...supervisor, source: "acp", reason: "executable_not_found" };
        const legacyTicket = journalWithAcpTicket(journalDirectory, ws, "coord-legacy-inferred", ACP_EXECUTOR_SETTLED, [...roots, inferred]);
        journalWithAcpTicket(journalDirectory, ws, "coord-legacy-supervisor-proof", ACP_EXECUTOR_SETTLED, [...roots, inferred, supervisor]);
        journalWithAcpTicket(journalDirectory, ws, "coord-legacy-unspawned-proof", ACP_EXECUTOR_SETTLED, [inferred, definiteUnspawned]);
        const before = new Map(listCoordinatorJournals(journalDirectory).map((entry) => [entry.coordinatorSession, entry]));
        assert.equal(before.get("coord-legacy-inferred")?.blockingScopes[0]?.settlementState, "unverified");
        const legacyOwner = openXacpxCoordinatorJournal(journalDirectory, "coord-legacy-inferred", ws);
        try {
            assert.equal(legacyOwner.ticketsSettled([legacyTicket]), false);
            assert.equal(legacyOwner.inspectTickets([legacyTicket])?.[0]?.reason, "legacy_process_exit");
        } finally {
            legacyOwner.close();
        }
        const result = await reconcileUnleasedCoordinatorJournals(journalDirectory);
        assert.deepEqual([...result.reconciled].sort(compareStrings), [
            "coord-legacy-supervisor-proof",
            "coord-legacy-unspawned-proof",
            "coord-terminal-receipt",
            "coord-unspawned-receipt"
        ]);
        assert.deepEqual([...result.remainingDirty].sort(compareStrings), [
            "coord-admitted-only",
            "coord-contradictory",
            "coord-double-identity",
            "coord-failed-observation",
            "coord-legacy-inferred",
            "coord-observed-roots",
            "coord-supervisor-only",
            "coord-termination-failed"
        ]);
        const after = new Map(listCoordinatorJournals(journalDirectory).map((entry) => [entry.coordinatorSession, entry]));
        for (const session of result.remainingDirty) {
            assert.equal(after.get(session)?.mayHaveExecuted, true);
            assert.equal(
                after.get(session)?.checkpointDigest,
                before.get(session)?.checkpointDigest,
                "no inferred terminal receipt or altered checkpoint"
            );
        }
        for (const session of ["coord-admitted-only", "coord-supervisor-only", "coord-contradictory", "coord-observed-roots"]) {
            assert.equal(after.get(session)?.recoveryState, "missing_evidence");
            assert.equal(after.get(session)?.blockingScopes[0]?.settlementState, "unrecorded");
        }
        for (const session of ["coord-double-identity", "coord-failed-observation"]) {
            assert.equal(after.get(session)?.recoveryState, "failed_process_observation");
            assert.equal(after.get(session)?.blockingScopes[0]?.failureReason, "observation_failed");
        }
        assert.equal(after.get("coord-legacy-inferred")?.recoveryState, "missing_evidence");
        assert.equal(after.get("coord-legacy-inferred")?.blockingScopes[0]?.settlementState, "unverified");
        assert.equal(after.get("coord-legacy-inferred")?.blockingScopes[0]?.failureReason, "legacy_process_exit");
        assert.equal(after.get("coord-legacy-supervisor-proof")?.recoveryState, "none");
        assert.equal(after.get("coord-legacy-unspawned-proof")?.recoveryState, "none");
        assert.equal(after.get("coord-termination-failed")?.recoveryState, "genuinely_unresolved");
        assert.equal(after.get("coord-terminal-receipt")?.recoveryState, "none");
        assert.equal(after.get("coord-unspawned-receipt")?.recoveryState, "none");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("unleased reconciliation waits for a durable receipt even after its original descriptor closes", async () => {
    const root = makeTemporaryRoot("autodev-receipt-held-");
    const journalDirectory = path.join(root, "journal");
    const ws = path.join(root, "ws");
    mkdirSync(ws);
    journalWithAcpTicket(journalDirectory, ws, "coord-host-receipt", "", []);

    let descriptor: number | undefined;
    try {
        const coordinatorDirectory = path.join(journalDirectory, readdirSync(journalDirectory)[0]!);
        const receiptName = readdirSync(coordinatorDirectory).find((name) => name.startsWith("executor-") && name.endsWith(".receipt"));
        assert.ok(receiptName, "the coordinator ticket has a receipt");
        const receiptPath = path.join(coordinatorDirectory, receiptName);
        descriptor = openSync(receiptPath, "a");

        assert.deepEqual((await reconcileUnleasedCoordinatorJournals(journalDirectory)).remainingDirty, ["coord-host-receipt"]);
        closeSync(descriptor);
        descriptor = undefined;
        assert.deepEqual((await reconcileUnleasedCoordinatorJournals(journalDirectory)).remainingDirty, ["coord-host-receipt"]);
        assert.equal(readFileSync(receiptPath, "utf8"), "");
        // Simulate an authoritative receipt writer, not a successful lsof
        // observation: only the durable settlement marker unblocks recovery.
        descriptor = openSync(receiptPath, "a");
        writeAndSyncPrivateRecord(descriptor, ACP_EXECUTOR_SETTLED);
        closeSync(descriptor);
        descriptor = undefined;
        assert.deepEqual((await reconcileUnleasedCoordinatorJournals(journalDirectory)).reconciled, ["coord-host-receipt"]);
    } finally {
        if (descriptor !== undefined) closeSync(descriptor);
        rmSync(root, { recursive: true, force: true });
    }
});

test("offline recovery periodically reconciles a late durable browser settlement without another caller", { timeout: 20_000 }, async () => {
    const root = makeTemporaryRoot("autodev-unleased-late-");
    const journalDirectory = path.join(root, "journal");
    const ws = path.join(root, "ws");
    mkdirSync(ws);
    const journal = openXacpxCoordinatorJournal(journalDirectory, "coord-late", ws);
    let executionId = "";
    const ticket = journal.createAttributedTicket(
        (id) => {
            executionId = id;
            journal.save({
                version: 1,
                coordinatorSession: "coord-late",
                workspaceRoot: ws,
                createdAt: new Date().toISOString(),
                mayHaveExecuted: true,
                recoveryTickets: [id],
                tasks: [],
                groups: [],
                peers: []
            });
        },
        {
            workerSession: "child-late",
            taskId: "task-late",
            role: "explorer",
            provider: "opencli-chatgpt",
            model: "opencli-chatgpt-balanced",
            transport: "opencli"
        }
    );
    closeSync(ticket.receipt);
    if (ticket.diagnostics !== undefined) closeSync(ticket.diagnostics);
    journal.close();
    let isDurable = false;
    const first = Promise.withResolvers<void>();
    const manager = new XacpxSessionManager({
        opencliReconciler: async (id) => {
            assert.equal(id, executionId);
            const date = new Date().toISOString();
            first.resolve();
            return {
                status: "found",
                durable: isDurable,
                execution: {
                    executionId: id,
                    role: "explorer",
                    provider: "opencli-chatgpt",
                    model: "opencli-chatgpt-balanced",
                    conversationId: null,
                    state: "cancelled",
                    settled: true,
                    settlementReason: "cancelled",
                    result: null,
                    error: null,
                    createdAt: date,
                    updatedAt: date,
                    settledAt: date
                }
            };
        }
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath: path.join(root, "ipc.sock"),
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: journalDirectory,
        repositoryRoot: REPO_ROOT
    });
    try {
        await first.promise;
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(listCoordinatorJournals(journalDirectory).find((entry) => entry.coordinatorSession === "coord-late")?.mayHaveExecuted, true);
        isDurable = true;
        const deadline = Date.now() + 12_000;
        while (listCoordinatorJournals(journalDirectory).find((entry) => entry.coordinatorSession === "coord-late")?.mayHaveExecuted !== false) {
            assert.ok(Date.now() < deadline, "late settlement never reconciled");
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] Commands MCP lease detects PID reuse via OS start identity and scheduler auto-reconciles late supervisor settlement", async () => {
    const root = makeTemporaryRoot("autodev-cmd-lease-");
    const runDirectory = path.join(root, "run");
    mkdirSync(runDirectory, { mode: 0o700 });
    try {
        // 1. PID reuse: write a lock pointing to our own live PID, but with an old start time.
        const lockFile = path.join(runDirectory, "command-reuse0123456789ab.lock");
        writeFileSync(
            lockFile,
            [
                `holder=${process.pid}`,
                "holder-start=Mon Jan  1 00:00:00 2020",
                "prepared=1",
                `command=${process.pid}`,
                "command-start=Mon Jan  1 00:00:00 2020",
                "supervised-settled=1"
            ].join("\n") + "\n",
            { mode: 0o600 }
        );
        const reports = readCommandLeaseDirectory(runDirectory)?.leases ?? [];
        assert.equal(reports.length, 1);
        assert.equal(reports[0]?.isHolderAlive, false, "PID with mismatched start identity must not look alive");
        assert.equal(reports[0]?.isCommandAlive, false, "command PID with mismatched start identity must not look alive");
        assert.equal(reports[0]?.state, "abandoned");

        // 2. Late supervisor settlement clears uncertain workspace in CommandScheduler
        // and createWorkspaceLease.reconcileSettled() clears settled abandoned locks.
        const lateWsKey = "abcd0123456789ef";
        const lateLock = path.join(runDirectory, `command-${lateWsKey}.lock`);
        writeFileSync(
            lateLock,
            [
                "holder=999997",
                "holder-start=Mon Jan  1 00:00:00 2020",
                "prepared=1",
                "command=999996",
                "command-start=Mon Jan  1 00:00:00 2020",
                "uncertain=1"
            ].join("\n") + "\n",
            { mode: 0o600 }
        );
        const lateLease = createWorkspaceLease(runDirectory, lateWsKey);
        assert.equal(lateLease.reconcileSettled(), false, "unsettled uncertain lease must remain locked");
        const scheduler = new CommandScheduler();
        const makeLease = () => ({
            descriptor: -1,
            markPrepared: () => {},
            markSupervised: () => {},
            markCommand: () => {},
            noteCommand: () => {},
            markUncertain: () => {},
            release: () => {}
        });
        const firstOutcome = await scheduler.submit({
            workspace: root,
            commandId: "echo",
            signal: new AbortController().signal,
            timeoutMs: 5000,
            authorize: () => {},
            acquire: () => makeLease(),
            reconcileSettled: () => lateLease.reconcileSettled(),
            run: async (_signal, _lease, cleanupUncertain) => {
                cleanupUncertain();
                return {
                    commandId: "echo",
                    status: "failed",
                    exitCode: null,
                    durationMs: 10,
                    stdout: "",
                    stderr: "cleanup timeout",
                    outputTruncated: false
                };
            }
        });
        assert.equal(firstOutcome.cleanupVerified, false);

        // While lock is still unsettled, scheduler refuses new work for the workspace.
        const blockedOutcome = await scheduler.submit({
            workspace: root,
            commandId: "echo",
            signal: new AbortController().signal,
            timeoutMs: 5000,
            authorize: () => {},
            acquire: () => makeLease(),
            reconcileSettled: () => lateLease.reconcileSettled(),
            run: async () => {
                throw new Error("must not execute while uncertain");
            }
        });
        assert.equal(blockedOutcome.result.status, "infrastructure_error");
        assert.match(blockedOutcome.result.stderr, /reconcil|uncertain/iu);

        // Detached supervisor writes supervised-settled=1 and exits: next run reconciles automatically!
        appendFileSync(lateLock, "supervised-settled=1\n");
        const recoveredOutcome = await scheduler.submit({
            workspace: root,
            commandId: "echo",
            signal: new AbortController().signal,
            timeoutMs: 5000,
            authorize: () => {},
            acquire: () => makeLease(),
            reconcileSettled: () => lateLease.reconcileSettled(),
            run: async () => ({
                commandId: "echo",
                status: "succeeded",
                exitCode: 0,
                durationMs: 5,
                stdout: "recovered\n",
                stderr: "",
                outputTruncated: false
            })
        });
        assert.equal(recoveredOutcome.result.status, "succeeded");
        assert.equal(recoveredOutcome.result.stdout, "recovered\n");
        assert.equal(existsSync(lateLock), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

const generationLossCode = "ORCHESTRATION_SESSION_GENERATION_LOST";
const generationLossMessage = "The Router worker that owned this XACPX coordinator is gone.";
const generationLossText = `${generationLossCode}: ${generationLossMessage}`;
const unknownOutcomeText = "ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN: The XACPX worker did not reply. The request may have executed.";

for (const { label, texts, structuredCode, shouldReplay } of [
    { label: "recovers exact generation-loss proof", texts: [generationLossText], shouldReplay: true },
    {
        label: "recovers pinned typed generation-loss proof",
        texts: [`XACPX observation did not complete (${generationLossCode}).`],
        structuredCode: generationLossCode,
        shouldReplay: true
    },
    {
        label: "does not replay contradictory generation lost and unknown outcome",
        texts: [generationLossText, unknownOutcomeText],
        shouldReplay: false
    },
    {
        label: "does not replay contradictory typed unknown outcome",
        texts: [generationLossMessage],
        structuredCode: "ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN",
        shouldReplay: false
    },
    { label: "does not replay arbitrary generation-loss prose", texts: [`Upstream reported: ${generationLossMessage}`], shouldReplay: false }
]) {
    test(`ChatGPT backend pool ${label}`, async (t) => {
        const root = makeTemporaryRoot("autodev-pool-recycle-");
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const counterFile = path.join(root, "spawns.txt");
        const fakeXacpx = path.join(root, "fake-xacpx.mjs");
        writeFileSync(
            fakeXacpx,
            String.raw`import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const counterFile = ${JSON.stringify(counterFile)};
appendFileSync(counterFile, "1\n");
const spawnNumber = readFileSync(counterFile, "utf8").trim().split("\n").length;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-xacpx", version: "1.0.0" }
      }
    }) + "\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{ name: "task_list", description: "list", inputSchema: { type: "object" } }]
      }
    }) + "\n");
  } else if (msg.method === "tools/call") {
    if (spawnNumber === 1) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: ${JSON.stringify(texts.map((text) => ({ type: "text", text })))},
          ...${JSON.stringify(structuredCode ? { structuredContent: { error: { code: structuredCode } } } : {})}
        }
      }) + "\n");
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: "RECOVERED_ON_SPAWN_" + spawnNumber }]
        }
      }) + "\n");
    }
  }
});
`,
            { mode: 0o755 }
        );

        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    xacpx: {
                        kind: "stdio",
                        server: "xacpx",
                        command: process.execPath,
                        args: [fakeXacpx],
                        cwd: root,
                        tools: ["task_list"]
                    }
                }
            },
            {
                token: "pool-recycle-token",
                gatewayEnv: {
                    HOME: root,
                    PATH: process.env.PATH ?? "/usr/bin:/bin"
                }
            }
        );
        t.after(() => pool.close());

        const headers = {
            authorization: `Bearer ${pool.token}`,
            "content-type": "application/json",
            accept: "application/json"
        };
        const initResponse = await fetch(`http://127.0.0.1:${pool.port}/mcp/xacpx`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    clientInfo: { name: "test", version: "1.0" }
                }
            })
        });
        assert.equal(initResponse.status, 200);
        const mcpSession = initResponse.headers.get("mcp-session-id")!;

        const callResponse = await fetch(`http://127.0.0.1:${pool.port}/mcp/xacpx`, {
            method: "POST",
            headers: { ...headers, "mcp-session-id": mcpSession },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "task_list", arguments: {} }
            })
        });
        assert.equal(callResponse.status, 200);
        const payload = (await callResponse.json()) as {
            result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        if (shouldReplay) {
            assert.notEqual(payload.result?.isError, true);
            assert.equal(payload.result?.content?.[0]?.text, "RECOVERED_ON_SPAWN_2");
            assert.equal(readFileSync(counterFile, "utf8"), "1\n1\n");
        } else {
            assert.equal(payload.result?.isError, true);
            assert.deepEqual(
                payload.result?.content?.map(({ text }) => text),
                texts
            );
            assert.equal(readFileSync(counterFile, "utf8"), "1\n", "uncertain operation was never replayed");
        }
    });
}

test("the Incur recovery operation and CLI xacpx list expose actionable recovery status", async (t) => {
    const root = makeTemporaryRoot("autodev-diag-rec-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const codexHome = path.join(root, "codex");
    const runDirectory = path.join(codexHome, "run");
    const journalDirectory = path.join(runDirectory, "xacpx-coordinators");
    const ws = path.join(root, "ws");
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(ws);
    chmodSync(runDirectory, 0o700);

    const journal = openXacpxCoordinatorJournal(journalDirectory, "diag-coord", ws);
    const ticket = journal.createAttributedTicket(
        (id) => {
            journal.save({
                version: 1,
                coordinatorSession: "diag-coord",
                workspaceRoot: ws,
                createdAt: new Date().toISOString(),
                mayHaveExecuted: true,
                recoveryTickets: [id],
                tasks: [],
                groups: [],
                peers: []
            });
        },
        {
            workerSession: "child-diag",
            taskId: "task-diag",
            role: "explorer",
            provider: "copilot",
            model: "copilot",
            transport: "acp"
        }
    );
    writeSync(ticket.receipt, "failed=observation_failed\n");
    closeSync(ticket.receipt);
    assert.ok(ticket.diagnostics !== undefined);
    for (const event of [
        { event: "observation_warning", at: "2026-12-29T20:00:00.000Z", consecutiveFailures: 1 },
        { event: "observation_recovered", at: "2026-12-29T20:00:02.000Z", priorFailures: 1 },
        { event: "observation_warning", at: "2026-12-30T03:09:45.000Z", consecutiveFailures: 1, cause: "timeout" },
        { event: "observation_warning", at: "2026-12-30T03:10:05.000Z", consecutiveFailures: 5, cause: "timeout" }
    ])
        writeSync(ticket.diagnostics, `${JSON.stringify(event)}\n`);
    closeSync(ticket.diagnostics);
    journal.close();

    // The canonical Incur CLI exposes the dirty journal summary.
    const cliOutput: string[] = [];
    const cli = createXacpxRecoveryCli(createXacpxRecoveryCommandBackend(journalDirectory));
    await cli.serve(["list", "--dirty", "--json"], {
        stdout: (chunk) => {
            cliOutput.push(chunk);
        }
    });
    assert.match(cliOutput.join(""), /diag-coord/u);

    // Authenticated Control API request through the canonical Incur route
    const token = "r".repeat(64);
    const restoreCredential = installControlApiCredential({ token, operators: "recovery-test" });
    try {
        const route = `${CONTROL_API_OPERATIONS_PATH}/get-recovery-diagnostics`;
        const request = makeRequest("GET", `${route}?dirtyOnly=true`);
        Object.assign(request.headers, {
            host: "127.0.0.1",
            authorization: `Bearer ${token}`,
            "x-autodev-actor": "recovery-test"
        });
        const response = responseRecorder();
        await didHandleControlApiRequest(request, response, route, { codexHome });
        assert.equal(response.statusCode, 200);
        const body = responseBody(response)?.data as {
            summary: { blockedCoordinators: number };
            xacpxCoordinators: Array<{
                coordinatorSession: string;
                recoveryState: string;
                blockingScopes: Array<{ failureReason?: string; observationGap?: unknown }>;
            }>;
        };
        assert.equal(body.summary.blockedCoordinators, 1);
        assert.equal(body.xacpxCoordinators[0]?.coordinatorSession, "diag-coord");
        assert.equal(body.xacpxCoordinators[0]?.recoveryState, "failed_process_observation");
        assert.equal(body.xacpxCoordinators[0]?.blockingScopes[0]?.failureReason, "observation_failed");
        assert.deepEqual(
            body.xacpxCoordinators[0]?.blockingScopes[0]?.observationGap,
            { at: "2026-12-30T03:10:05.000Z", consecutiveFailures: 5, cause: "timeout" },
            "the report says when observation was lost and why"
        );
    } finally {
        restoreCredential();
    }
});

test("XACPX OpenCLI settled failures do not quarantine and unsettled OpenCLI turns auto-reconcile via authority", async () => {
    const root = makeTemporaryRoot("autodev-xacpx-opencli-");
    const journalDirectory = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    const policy = makeSubagentPolicy(["opencli-chatgpt"]);
    COOLDOWNS.clear("opencli-chatgpt");

    let mode: "settled_fail" | "unsettled_disconnect" | "ok" = "settled_fail";
    let isAuthoritySettled = false;
    let capturedExecutionId: string | undefined;

    const manager = new XacpxSessionManager({
        policy,
        opencliRunner: async (task) => {
            capturedExecutionId = task.executionId;
            if (mode === "settled_fail") {
                throw new OpencliCommandError("temporary site error", "COMMAND_EXEC", 1, {
                    settled: true,
                    settlementReason: "provider_failed",
                    executionId: task.executionId
                });
            }
            if (mode === "unsettled_disconnect") {
                throw new OpencliCommandError("OpenCLI browser service unavailable", "COMMAND_EXEC", null, {
                    settled: false,
                    executionId: task.executionId
                });
            }
            return { outputText: "OPENCLI_DELEGATED_OK", exitCode: 0, conversationId: "chat-ok-1", phases: null };
        },
        opencliReconciler: async (executionId) => {
            if (!isAuthoritySettled || executionId !== capturedExecutionId) {
                return {
                    status: "found",
                    durable: true,
                    execution: {
                        executionId,
                        role: "github-worker",
                        provider: "opencli-chatgpt",
                        model: "opencli-chatgpt-balanced",
                        conversationId: null,
                        state: "running",
                        settled: false,
                        settlementReason: null,
                        result: null,
                        error: null,
                        createdAt: new Date().toISOString(),
                        updatedAt: new Date().toISOString(),
                        settledAt: null
                    }
                };
            }
            return {
                status: "found",
                durable: true,
                execution: {
                    executionId,
                    role: "github-worker",
                    provider: "opencli-chatgpt",
                    model: "opencli-chatgpt-balanced",
                    conversationId: null,
                    state: "cancelled",
                    settled: true,
                    settlementReason: "cancelled",
                    result: null,
                    error: { message: "turn cancelled", code: "CANCELLED", exitCode: null },
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    settledAt: new Date().toISOString()
                }
            };
        }
    });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: journalDirectory,
        repositoryRoot: REPO_ROOT
    });
    try {
        const coord = "coord-opencli-rec";
        await rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession: coord,
            workspace: root
        });

        // 1. Clean settled OpenCLI provider failure does NOT quarantine the coordinator.
        const t1 = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coord,
            targetAgent: "github-worker",
            cwd: root,
            task: "first opencli turn",
            executionContext: issueTestDelegationContext(coord, root)
        });
        const w1 = await rpcOk<{ task: { status: string } }>(socketPath, "task.watch", {
            coordinatorSession: coord,
            taskId: t1.taskId,
            timeoutMs: 5000
        });
        assert.equal(w1.task.status, "failed");
        assert.equal(manager.hasUncertainCoordinatorCleanup(coord), false);
        COOLDOWNS.clear("opencli-chatgpt");

        // 2. Unsettled transport disconnect blocks overlapping scope until OpenCLI authority settles.
        mode = "unsettled_disconnect";
        const t2 = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coord,
            targetAgent: "github-worker",
            cwd: root,
            task: "disconnect opencli turn",
            executionContext: issueTestDelegationContext(coord, root)
        });
        const w2 = await rpcOk<{ task: { status: string } }>(socketPath, "task.watch", {
            coordinatorSession: coord,
            taskId: t2.taskId,
            timeoutMs: 5000
        });
        assert.equal(w2.task.status, "failed");
        assert.ok(capturedExecutionId);
        COOLDOWNS.clear("opencli-chatgpt");

        const blocked = await sendIpc(socketPath, "delegate.request", {
            sourceHandle: coord,
            targetAgent: "github-worker",
            cwd: root,
            task: "blocked while running",
            executionContext: issueTestDelegationContext(coord, root)
        });
        assert.equal(blocked.error?.code, "ORCHESTRATION_RECOVERY_REQUIRED");

        // 3. Once OpenCLI authority reports settled: true, next delegation reconciles automatically!
        isAuthoritySettled = true;
        mode = "ok";
        const t3 = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coord,
            targetAgent: "github-worker",
            cwd: root,
            task: "recovered opencli turn",
            executionContext: issueTestDelegationContext(coord, root)
        });
        const w3 = await rpcOk<{ task: { status: string; resultText: string } }>(socketPath, "task.watch", {
            coordinatorSession: coord,
            taskId: t3.taskId,
            timeoutMs: 5000
        });
        assert.equal(w3.task.status, "completed");
        assert.equal(w3.task.resultText, "OPENCLI_DELEGATED_OK");
    } finally {
        await ipc.close();
        await manager.closeAllSessions();
        COOLDOWNS.clear("opencli-chatgpt");
        rmSync(root, { recursive: true, force: true });
    }
});

test("findCoordinatorForPeerRequest recovers peer coordinator routing affinity from persisted journals", (t) => {
    const root = makeTemporaryRoot("autodev-peer-affinity-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const journalDirectory = path.join(root, "xacpx-coordinators");
    const ws = path.join(root, "ws");
    mkdirSync(journalDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(ws);

    const nowIso = new Date().toISOString();
    const journal = openXacpxCoordinatorJournal(journalDirectory, "coord-peer-1", ws);
    journal.save({
        version: 1,
        coordinatorSession: "coord-peer-1",
        workspaceRoot: ws,
        createdAt: nowIso,
        mayHaveExecuted: false,
        tasks: [],
        groups: [],
        peers: [
            {
                requestId: "peer-req-42",
                originator: { alias: "orchestrator", workspace: ws },
                target: { alias: "validator", workspace: ws },
                coordinator: "coord-peer-1",
                task: "verify diff",
                status: "completed",
                createdAt: nowIso,
                updatedAt: nowIso,
                result: "verified"
            }
        ]
    });
    journal.close();

    assert.equal(findCoordinatorForPeerRequest(journalDirectory, "peer-req-42"), "coord-peer-1");
    assert.equal(findCoordinatorForPeerRequest(journalDirectory, "peer-req-missing"), null);
});

test("offline XACPX read-only fallback serves retained journal evidence when live worker is unavailable while keeping activityOnly fail-closed", async (t) => {
    const root = makeTemporaryRoot("autodev-xacpx-offline-fallback-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const codexHome = path.join(root, ".codex");
    const journalDirectory = path.join(codexHome, "run", "xacpx-coordinators");
    const ws = path.join(root, "ws");
    mkdirSync(journalDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(ws);

    const coordSession = "offline-coord-session";
    const journal = openXacpxCoordinatorJournal(journalDirectory, coordSession, ws);
    const now = Date.now();
    const message = {
        coordinatorSession: coordSession,
        sourceHandle: coordSession,
        targetSession: "worker-1",
        targetRole: "validator",
        targetWorkspace: ws,
        contentHash: "fixture-hash",
        contentLength: 12,
        requestedMode: "queue",
        mode: "queue",
        completion: "result",
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString()
    } as const;
    journal.save({
        version: 1,
        coordinatorSession: coordSession,
        workspaceRoot: ws,
        createdAt: new Date(now).toISOString(),
        mayHaveExecuted: true,
        recoveryTickets: [],
        tasks: [
            {
                taskId: "task-completed-1",
                sourceHandle: coordSession,
                sourceKind: "coordinator",
                coordinatorSession: coordSession,
                workerSession: "worker-1",
                workspace: ws,
                cwd: ws,
                targetAgent: "validator",
                role: "validator",
                task: "verify build",
                status: "completed",
                summary: "all checks green",
                resultText: "all checks green",
                createdAt: new Date(now - 5000).toISOString(),
                updatedAt: new Date(now - 1000).toISOString(),
                eventSeq: 1,
                events: []
            },
            {
                taskId: "task-running-2",
                sourceHandle: coordSession,
                sourceKind: "coordinator",
                coordinatorSession: coordSession,
                workerSession: "worker-2",
                workspace: ws,
                cwd: ws,
                targetAgent: "explorer",
                role: "explorer",
                task: "scan files",
                status: "running",
                summary: "scanning",
                resultText: "",
                createdAt: new Date(now - 2000).toISOString(),
                updatedAt: new Date(now - 500).toISOString(),
                eventSeq: 1,
                events: []
            }
        ],
        groups: [],
        peers: [],
        messages: [
            { ...message, messageId: "complete-message", status: "completed", resultText: "done", completedAt: message.updatedAt },
            { ...message, messageId: "pending-message", status: "delivering", deliveredAt: message.updatedAt }
        ]
    });
    journal.close();

    const fakeXacpx = path.join(root, "fake-xacpx-unavailable.mjs");
    writeFileSync(
        fakeXacpx,
        String.raw`import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "xacpx", version: "1.0.0" } }
    }) + "\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "task_list", description: "list", inputSchema: { type: "object" } },
          { name: "task_get", description: "get", inputSchema: { type: "object" } },
          { name: "agent_message_get", description: "get message", inputSchema: { type: "object" } }
        ]
      }
    }) + "\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        isError: true,
        content: [{ type: "text", text: "ORCHESTRATION_UNAVAILABLE: Router has no live XACPX worker generation." }]
      }
    }) + "\n");
  }
});
`,
        { mode: 0o755 }
    );

    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                xacpx: {
                    kind: "stdio",
                    server: "xacpx",
                    command: process.execPath,
                    args: [fakeXacpx],
                    cwd: ws,
                    tools: ["task_list", "task_get", "agent_message_get"],
                    env: {
                        AUTODEV_XACPX_COORDINATOR_SESSION: coordSession,
                        AUTODEV_XACPX_WORKSPACE: ws
                    }
                }
            }
        },
        {
            token: "offline-fallback-token",
            gatewayEnv: {
                HOME: root,
                CODEX_HOME: codexHome,
                PATH: process.env.PATH ?? "/usr/bin:/bin"
            }
        }
    );
    t.after(() => pool.close());

    const headers = {
        authorization: `Bearer ${pool.token}`,
        "content-type": "application/json",
        accept: "application/json"
    };
    const init = await fetch(`http://127.0.0.1:${pool.port}/mcp/xacpx`, {
        method: "POST",
        headers,
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } }
        })
    });
    const mcpSession = init.headers.get("mcp-session-id")!;

    // task_list returns authoritative retained checkpoint data with liveWorkerUnavailable & liveStatusUnverified.
    const listResponse = await fetch(`http://127.0.0.1:${pool.port}/mcp/xacpx`, {
        method: "POST",
        headers: { ...headers, "mcp-session-id": mcpSession },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "task_list", arguments: {} }
        })
    });
    const listBody = (await listResponse.json()) as {
        result?: {
            isError?: boolean;
            structuredContent?: {
                source: string;
                liveWorkerUnavailable: boolean;
                tasks: Array<{ taskId: string; status: string; liveStatusUnverified?: boolean }>;
            };
        };
    };
    assert.notEqual(listBody.result?.isError, true);
    const listData = listBody.result!.structuredContent!;
    assert.equal(listData.source, "retained_coordinator_journal");
    assert.equal(listData.liveWorkerUnavailable, true);
    assert.equal(listData.tasks.find((task) => task.taskId === "task-completed-1")?.liveStatusUnverified, undefined);
    assert.equal(listData.tasks.find((task) => task.taskId === "task-running-2")?.liveStatusUnverified, true);

    for (const [index, messageId] of ["complete-message", "pending-message", "missing-message"].entries()) {
        const response = await fetch(`http://127.0.0.1:${pool.port}/mcp/xacpx`, {
            method: "POST",
            headers: { ...headers, "mcp-session-id": mcpSession },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 10 + index,
                method: "tools/call",
                params: { name: "agent_message_get", arguments: { messageId, timeoutMs: 5000 } }
            })
        });
        const body = (await response.json()) as {
            result?: {
                isError?: boolean;
                structuredContent?: {
                    liveWorkerUnavailable: boolean;
                    liveStatusUnverified?: boolean;
                    message: { status: string; resultText?: string; liveStatusUnverified?: boolean } | null;
                };
            };
        };
        assert.notEqual(body.result?.isError, true);
        const data = body.result!.structuredContent!;
        assert.equal(data.liveWorkerUnavailable, true);
        if (messageId === "complete-message") {
            assert.equal(data.message?.status, "completed");
            assert.equal(data.message.resultText, "done");
            assert.equal(data.liveStatusUnverified, undefined);
        } else if (messageId === "pending-message") {
            assert.equal(data.message?.status, "delivering");
            assert.equal(data.message.liveStatusUnverified, true);
            assert.equal(data.liveStatusUnverified, true);
        } else {
            assert.equal(data.message, null);
            assert.equal(data.liveStatusUnverified, true);
        }
    }

    // task_list with activityOnly: true must remain fail-closed when no live worker exists.
    const activeResponse = await fetch(`http://127.0.0.1:${pool.port}/mcp/xacpx`, {
        method: "POST",
        headers: { ...headers, "mcp-session-id": mcpSession },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "task_list", arguments: { activityOnly: true } }
        })
    });
    const activeBody = (await activeResponse.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    assert.equal(activeBody.result?.isError, true);
    assert.match(activeBody.result?.content?.[0]?.text ?? "", /ORCHESTRATION_UNAVAILABLE/u);
});

test("missing ACP executable settles its pre-spawn recovery ticket without blocking the coordinator", async (t) => {
    const root = makeTemporaryRoot("autodev-missing-acp-bin-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const journalDirectory = path.join(root, "journal");
    const socketPath = path.join(root, "ipc.sock");
    const policy = makeSubagentPolicy(["copilot"]);
    COOLDOWNS.clear("copilot");
    // Copilot resolves from the Runtime's dependency tree, so only an
    // operator override naming a missing file leaves it uninstalled.
    const previousCopilotBin = process.env.COPILOT_BIN;
    process.env.COPILOT_BIN = path.join(root, "missing-copilot");
    const manager = new XacpxSessionManager({ policy });
    const ipc = await startXacpxOrchestrationIpcServer({
        socketPath,
        manager,
        authorizedWorkspaceRoot: root,
        coordinatorJournalDirectory: journalDirectory,
        repositoryRoot: REPO_ROOT
    });
    try {
        const coordinatorSession = "coord-missing-bin";
        await rpcOk(socketPath, "coordinator.register_external", {
            coordinatorSession,
            workspace: root
        });
        const created = await rpcOk<{ taskId: string }>(socketPath, "delegate.request", {
            sourceHandle: coordinatorSession,
            targetAgent: "explorer",
            cwd: root,
            task: "verify missing executable settles recovery ticket",
            executionContext: issueTestDelegationContext(coordinatorSession, root)
        });
        const watched = await rpcOk<{ task: { status: string; summary: string } }>(socketPath, "task.watch", {
            coordinatorSession,
            taskId: created.taskId,
            timeoutMs: 5000
        });
        assert.equal(watched.task.status, "failed");
        assert.match(watched.task.summary, /not installed/u);
        assert.equal(manager.hasUncertainCoordinatorCleanup(coordinatorSession), false);
    } finally {
        if (previousCopilotBin === undefined) delete process.env.COPILOT_BIN;
        else process.env.COPILOT_BIN = previousCopilotBin;
        await ipc.close();
        await manager.closeAllSessions();
        COOLDOWNS.clear("copilot");
    }
    const summaries = listCoordinatorJournals(journalDirectory);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]?.recoveryState, "none");
    assert.deepEqual(summaries[0]?.blockingScopes, []);
});
