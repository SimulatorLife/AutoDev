import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { connectCommandsInMemoryBackend, type PooledLiveBackend } from "../src/mcp/chatgpt-backend-pool-transport.ts";
import { CommandScheduler } from "../src/mcp/command-scheduler.ts";
import { commandResultSchema } from "../src/mcp/commands-catalogue.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { issueSessionGrant, newGrantSession, SESSION_GRANT_META_KEY } from "../src/mcp/session-grant.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const ROUTE = "local.orchestrator.commands";

interface CommandReply {
    readonly isError?: boolean;
    readonly content?: unknown;
    readonly structuredContent?: {
        readonly status?: string;
        readonly executionId?: string;
        readonly cleanupVerified?: boolean;
        readonly exitCode?: number | null;
    };
    readonly _meta?: Record<string, { readonly status?: string; readonly taskId?: string; readonly idempotencyKey?: string } | undefined>;
}

function assertSettledReceipt(reply: CommandReply, expectedTaskId?: string): string {
    assert.notEqual(reply.isError, true, JSON.stringify(reply));
    const meta = reply._meta?.["autodev/hosted-command"];
    assert.equal(meta?.status, "settled", JSON.stringify(reply));
    assert.ok(meta?.taskId, JSON.stringify(reply));
    const parsed = commandResultSchema.parse(reply.structuredContent);
    assert.equal(parsed.status, "settled", JSON.stringify(reply));
    assert.equal(parsed.executionId, meta.taskId, JSON.stringify(reply));
    assert.equal(parsed.exitCode, null, JSON.stringify(reply));
    assert.equal(parsed.stdout, "", JSON.stringify(reply));
    assert.equal(parsed.stderr, "", JSON.stringify(reply));
    assert.equal(parsed.outputTruncated, false, JSON.stringify(reply));
    assert.equal(parsed.cleanupVerified, undefined, JSON.stringify(reply));
    if (expectedTaskId !== undefined) assert.equal(meta.taskId, expectedTaskId, JSON.stringify(reply));
    assert.equal(
        JSON.stringify(reply).includes("approved-command-completed"),
        false,
        `settled receipt must not return terminal command output inline: ${JSON.stringify(reply)}`
    );
    return meta.taskId;
}

async function readTaskResult(client: Client, grant: string, taskId: string, timeout = 30_000): Promise<CommandReply> {
    return (await client.request(
        {
            method: "tasks/result",
            params: { taskId, _meta: { [SESSION_GRANT_META_KEY]: grant } }
        },
        CallToolResultSchema,
        { timeout }
    )) as CommandReply;
}

/**
A pnpm workspace whose `test` script records each run and, while `.task-gate`
exists, outlasts the pool's local response budget.
*/
function commandWorkspace(root: string): string {
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages: []\n");
    writeFileSync(
        path.join(workspace, "package.json"),
        JSON.stringify({ name: "local-deadline-fixture", private: true, scripts: { test: "node fixture.mjs" } })
    );
    writeFileSync(
        path.join(workspace, "fixture.mjs"),
        [
            'import { appendFileSync, existsSync } from "node:fs";',
            'import { setTimeout as delay } from "node:timers/promises";',
            String.raw`appendFileSync("runs.log", "run\n");`,
            'await delay(existsSync(".task-gate") ? 25_000 : 300);',
            'console.log("approved-command-completed");',
            ""
        ].join("\n")
    );
    execFileSync("/usr/bin/git", ["init", "--quiet"], { cwd: workspace });
    return workspace;
}

test(
    "[host] a local call to a command outlasting the client's deadline answers with a keyed receipt that collects the one run",
    { skip: process.platform !== "darwin", timeout: 120_000 },
    async () => {
        const temporaryDirectory = path.join(tmpdir(), "autodev-local-command-deadline-");
        const root = realpathSync(mkdtempSync(temporaryDirectory));
        const codexHome = path.join(root, ".codex");
        mkdirSync(codexHome, { mode: 0o700 });
        const workspace = commandWorkspace(root);
        ensureLocalAdmission(codexHome);
        const admission = createGatewayAdmission({
            repositoryRoot: repository,
            node: process.execPath,
            home: homedir(),
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource: path.join(repository, "runtime", "src")
        });
        const pool = await startChatgptBackendPool(
            { version: 1, servers: { [ROUTE]: { kind: "admitted", role: "orchestrator", server: "commands", tools: ["test"] } } },
            {
                gatewayEnv: {
                    HOME: homedir(),
                    CODEX_HOME: codexHome,
                    PATH: process.env.PATH ?? "/usr/bin:/bin",
                    ...(process.env.PNPM_HOME && { PNPM_HOME: process.env.PNPM_HOME })
                },
                commandsScheduler: new CommandScheduler(),
                admission,
                // Stands in for Codex Desktop's 300-second tool deadline.
                localResponseBudgetMs: 10_000
            }
        );
        const client = new Client({ name: "local-command-deadline", version: "1" });
        try {
            await client.connect(
                new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/${ROUTE}`), {
                    requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
                })
            );
            const grant = issueSessionGrant(readLocalAdmission(codexHome)!.secret, { workspace, role: "orchestrator", session: newGrantSession() });
            const call = async (arguments_: Record<string, unknown> = {}) =>
                (await client.callTool({ name: "test", arguments: arguments_, _meta: { [SESSION_GRANT_META_KEY]: grant } }, undefined, {
                    timeout: 30_000
                })) as CommandReply;
            const runs = () => readFileSync(path.join(workspace, "runs.log"), "utf8").split("\n").filter(Boolean).length;

            const listed = (await client.listTools({ _meta: { [SESSION_GRANT_META_KEY]: grant } })).tools.find((tool) => tool.name === "test");
            assert.ok(listed, "the pnpm-node profile's test command is not listed; is pnpm installed in $PNPM_HOME?");
            assert.ok(listed.inputSchema.properties && "idempotencyKey" in listed.inputSchema.properties);

            // A run that settles within the budget answers inline, with no key.
            const quick = await call();
            assert.notEqual(quick.isError, true, JSON.stringify(quick));
            assert.match(JSON.stringify(quick), /approved-command-completed/u);
            assert.equal(runs(), 1);

            // A run that outlasts the budget answers with a running receipt that
            // names the key and taskId; the run continues without the call.
            writeFileSync(path.join(workspace, ".task-gate"), "");
            const receipt = await call();
            assert.equal(receipt.isError ?? false, false, JSON.stringify(receipt));
            assert.equal(receipt.structuredContent?.status, "running", JSON.stringify(receipt));
            const hosted = receipt._meta?.["autodev/hosted-command"];
            const key = hosted?.idempotencyKey;
            const taskId = hosted?.taskId;
            assert.ok(key?.startsWith("local-"), JSON.stringify(receipt));
            assert.ok(taskId, JSON.stringify(receipt));
            assert.ok(JSON.stringify(receipt.content).includes(String.raw`idempotencyKey \"${key}\"`), JSON.stringify(receipt.content));

            // Repeating the key while still running returns the running receipt
            // for the same task and never starts a second run.
            const stillRunning = await call({ idempotencyKey: key });
            assert.equal(stillRunning.isError ?? false, false, JSON.stringify(stillRunning));
            assert.equal(stillRunning.structuredContent?.status, "running", JSON.stringify(stillRunning));
            assert.equal(stillRunning.structuredContent?.executionId, taskId);
            assert.equal(runs(), 2);

            // Terminal result retrieval goes through native tasks/result and is repeatable.
            const collected = await readTaskResult(client, grant, taskId);
            assert.notEqual(collected.isError, true, JSON.stringify(collected));
            assert.match(JSON.stringify(collected), /approved-command-completed/u);
            assert.equal(collected.structuredContent?.status, "succeeded", JSON.stringify(collected));
            assert.deepEqual((await readTaskResult(client, grant, taskId)).structuredContent, collected.structuredContent);

            // Repeating the same key after settlement returns a schema-valid settled
            // receipt without returning the terminal result inline or replaying the run.
            const settledReceipt = await call({ idempotencyKey: key });
            assertSettledReceipt(settledReceipt, taskId);
            assert.match(JSON.stringify(settledReceipt.content), /tasks\/result/u);
            assert.equal(runs(), 2);

            await assert.rejects(call({ idempotencyKey: "not a key" }), /not a key a running result named; no command was started/u);
            assert.equal(runs(), 2);
        } finally {
            await client.close();
            await pool.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);

/**
Actual in-memory Commands owner with controllably delayed private receipts.
No command, scheduler, index, or authorization decision is mocked.
*/
test(
    "[host] gateway async hosted recovery fences lost grants, admission and settlement acknowledgements",
    { skip: process.platform !== "darwin", timeout: 30_000 },
    async (t) => {
        const directory = mkdtempSync(path.join(tmpdir(), "ad-async-hosted-gateway-"));
        const root = realpathSync(directory);
        const codexHome = path.join(root, ".codex");
        mkdirSync(codexHome, { mode: 0o700 });
        const workspace = commandWorkspace(root);
        ensureLocalAdmission(codexHome);
        const baseAdmission = createGatewayAdmission({
            repositoryRoot: repository,
            node: process.execPath,
            home: homedir(),
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource: path.join(repository, "runtime", "src")
        });
        let isAdmitted = true;
        const admission = {
            ...baseAdmission,
            refuseBackendScope: (...arguments_: Parameters<NonNullable<typeof baseAdmission.refuseBackendScope>>) =>
                isAdmitted ? (baseAdmission.refuseBackendScope?.(...arguments_) ?? null) : "Fixture scope was revoked."
        };
        type Operation = "prepare" | "register" | "recover" | "acknowledge";
        function deferredReceipt(isLost: boolean) {
            return { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), isLost };
        }
        const gates = new Map<Operation, ReturnType<typeof deferredReceipt>>();
        let forwards = 0;
        let duplicateReplies = 0;
        let currentBackend: PooledLiveBackend | undefined;
        let disconnectCurrentBackend: (() => Promise<void>) | undefined;
        let currentBackendClosed: Promise<void> | undefined;
        let isCleanupUnavailable = false;
        const allGates: ReturnType<typeof deferredReceipt>[] = [];
        function pause(operation: Operation, isLost = false) {
            assert.ok(!gates.has(operation));
            const gate = deferredReceipt(isLost);
            gates.set(operation, gate);
            allGates.push(gate);
            return gate;
        }
        async function delay(operation: Operation): Promise<void> {
            const gate = gates.get(operation);
            if (!gate) return;
            gates.delete(operation);
            gate.entered.resolve();
            await gate.release.promise;
            if (gate.isLost) throw new Error("Fixture lost private recovery acknowledgement.");
        }
        const connector: typeof connectCommandsInMemoryBackend = async (host, ...arguments_) => {
            const route: { frontend?: PooledLiveBackend } = {};
            const backend = await connectCommandsInMemoryBackend(
                {
                    ...host,
                    handleBackendMessage(native, message) {
                        host.handleBackendMessage(route.frontend ?? native, message);
                        if (
                            !message ||
                            !("result" in message) ||
                            typeof message.result !== "object" ||
                            message.result === null ||
                            (!("task" in message.result) && !("structuredContent" in message.result))
                        ) {
                            return;
                        }

                        duplicateReplies += 1;
                        host.handleBackendMessage(route.frontend ?? native, message);
                    },
                    handleBackendExit(native, reason) {
                        host.handleBackendExit(route.frontend ?? native, reason);
                    }
                },
                ...arguments_
            );
            const recovery = backend.hostedRecovery!;
            const closed = Promise.withResolvers<void>();
            route.frontend = {
                ...backend,
                hostedRecovery: {
                    ...recovery,
                    async prepareHostedSubmission(...parameters) {
                        await recovery.prepareHostedSubmission(...parameters);
                        await delay("prepare");
                    },
                    async registerHostedSubmission(...parameters) {
                        await recovery.registerHostedSubmission(...parameters);
                        await delay("register");
                    },
                    async forgetHostedSubmission(...parameters) {
                        if (isCleanupUnavailable) throw new Error("Fixture private cleanup unavailable.");
                        await recovery.forgetHostedSubmission(...parameters);
                    },
                    async rejectHostedSubmission(...parameters) {
                        if (isCleanupUnavailable) throw new Error("Fixture private cleanup unavailable.");
                        await recovery.rejectHostedSubmission(...parameters);
                    },
                    async recoverHostedTask(...parameters) {
                        const receipt = await recovery.recoverHostedTask(...parameters);
                        if (receipt?.result) await delay("recover");
                        return receipt;
                    }
                },
                async close() {
                    await backend.close();
                    closed.resolve();
                },
                send(message) {
                    if (message.method === "tools/call" && typeof message.params === "object" && message.params !== null && "task" in message.params)
                        forwards += 1;
                    backend.send(message);
                }
            };
            const frontend = route.frontend;
            currentBackend = frontend;
            currentBackendClosed = closed.promise;
            disconnectCurrentBackend = async () => {
                // Simulate the same notification as unexpected transport
                // loss, then close the actual in-memory native owner.
                host.handleBackendExit(frontend, "Fixture backend disconnected.");
                await frontend.close();
            };
            return frontend;
        };
        const startPool = (toolCallTimeoutMs?: number) =>
            startChatgptBackendPool(
                { version: 1, servers: { [ROUTE]: { kind: "admitted", role: "orchestrator", server: "commands", tools: ["test"] } } },
                {
                    gatewayEnv: {
                        HOME: homedir(),
                        CODEX_HOME: codexHome,
                        PATH: process.env.PATH ?? "/usr/bin:/bin",
                        ...(process.env.PNPM_HOME && { PNPM_HOME: process.env.PNPM_HOME })
                    },
                    commandsScheduler: new CommandScheduler(),
                    connectCommandsBackend: connector,
                    admission,
                    localResponseBudgetMs: 4000,
                    idleTimeoutMs: 100,
                    ...(toolCallTimeoutMs !== undefined && { toolCallTimeoutMs })
                }
            );
        const pool = await startPool();
        const client = new Client({ name: "async-hosted-recovery-fixture", version: "1" });
        let isClosed = false;
        t.after(async () => {
            for (const gate of allGates) gate.release.resolve();
            await client.close();
            if (!isClosed) await pool.close();
            rmSync(root, { recursive: true, force: true });
        });
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/${ROUTE}`), {
                requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
            })
        );
        const session = newGrantSession();
        const grant = issueSessionGrant(readLocalAdmission(codexHome)!.secret, { workspace, role: "orchestrator", session });
        await client.listTools({ _meta: { [SESSION_GRANT_META_KEY]: grant } });
        const call = (key: string) =>
            client.callTool({ name: "test", arguments: { idempotencyKey: key }, _meta: { [SESSION_GRANT_META_KEY]: grant } }, undefined, {
                timeout: 10_000
            }) as Promise<CommandReply>;
        async function maybeCall(key: string): Promise<CommandReply | null> {
            try {
                return await call(key);
            } catch {
                return null;
            }
        }
        const runsFile = path.join(workspace, "runs.log");
        const runs = () => (existsSync(runsFile) ? readFileSync(runsFile, "utf8").split("\n").filter(Boolean).length : 0);

        for (const operation of ["prepare", "register"] as const) {
            const gate = pause(operation, true);
            const key = `fixture-lost-${operation}`;
            const attempt = maybeCall(key);
            await gate.entered.promise;
            assert.equal(forwards, 0);
            assert.equal(runs(), 0);
            if (operation === "prepare") {
                // The caller's finite wait ends before a native registration
                // exists. Pending preparation must still own the backend
                // and prevent idle recycling after the receipt is returned.
                const pendingReceipt = await attempt;
                assert.equal(pendingReceipt?.structuredContent?.status, "running");
                const preparingBackend = currentBackend;
                await new Promise((resolve) => setTimeout(resolve, 250));
                assert.equal(pool.stats()[ROUTE]?.running, true);
                assert.equal(currentBackend, preparingBackend);
            }
            gate.release.resolve();
            await attempt;
            await new Promise<void>((resolve) => setImmediate(resolve));
            const recovered = await call(key);
            assertSettledReceipt(recovered);
            assert.equal(forwards, 0);
            assert.equal(runs(), 0);
        }

        const uncertainGate = pause("register", true);
        isCleanupUnavailable = true;
        const uncertain = maybeCall("fixture-unknown-cleanup");
        await uncertainGate.entered.promise;
        uncertainGate.release.resolve();
        await uncertain;
        await assert.rejects(call("fixture-unknown-cleanup"), /unknown.*not replayed/u);
        assert.equal(forwards, 0);
        assert.equal(runs(), 0);
        isCleanupUnavailable = false;

        // Revoke canonical scope while the native registration receipt is
        // pending. Late successful registration cannot forward admitted work.
        const revokedGate = pause("register");
        const revoked = maybeCall("fixture-revoked-register");
        await revokedGate.entered.promise;
        isAdmitted = false;
        revokedGate.release.resolve();
        await revoked;
        isAdmitted = true;
        const revokedReceipt = await call("fixture-revoked-register");
        assertSettledReceipt(revokedReceipt);
        assert.equal(forwards, 0);

        const recoverGate = pause("recover");
        const key = "fixture-successful-once";
        const first = call(key);
        await recoverGate.entered.promise;
        const second = call(key);
        assert.equal(forwards, 1);
        recoverGate.release.resolve();
        const [firstResult, secondReceipt] = await Promise.all([first, second]);
        assert.equal(firstResult.structuredContent?.status, "succeeded");
        const firstTaskId = firstResult.structuredContent?.executionId;
        assert.ok(firstTaskId);
        // Repeated submission key resolves promptly to the original task receipt without starting a second run.
        const secondMeta = secondReceipt._meta?.["autodev/hosted-command"];
        assert.equal(secondMeta?.taskId, firstTaskId);
        const secondStructured = commandResultSchema.parse(secondReceipt.structuredContent);
        assert.equal(secondStructured.executionId, firstTaskId);
        const repeatedReceipt = await call(key);
        assertSettledReceipt(repeatedReceipt, firstTaskId);
        const nativeResult = await readTaskResult(client, grant, firstTaskId, 10_000);
        assert.equal(nativeResult.structuredContent?.status, "succeeded");
        assert.match(JSON.stringify(nativeResult), /approved-command-completed/u);
        assert.equal(forwards, 1);
        assert.equal(runs(), 1);
        assert.ok(duplicateReplies > 0);

        // Loss of a terminal recovery read, unlike command failure, cannot
        // erase the authoritative native result or authorize a second launch.
        const readLoss = pause("recover", true);
        const lossKey = "fixture-lost-terminal-read";
        const lost = maybeCall(lossKey);
        await readLoss.entered.promise;
        readLoss.release.resolve();
        await lost;
        const regained = await call(lossKey);
        const regainedTaskId = assertSettledReceipt(regained);
        const regainedResult = await readTaskResult(client, grant, regainedTaskId, 10_000);
        assert.equal(regainedResult.structuredContent?.status, "succeeded");
        assert.match(JSON.stringify(regainedResult), /approved-command-completed/u);
        assert.equal(forwards, 2);
        assert.equal(runs(), 2);

        // Close only the old pooled frontend while its native registration
        // acknowledgement is held. A new scoped frontend reads the original
        // durable non-admission; the late old acknowledgement must not send.
        const supersededGate = pause("register");
        const superseded = maybeCall("fixture-superseded-backend");
        await supersededGate.entered.promise;
        const previousBackend = currentBackend;
        assert.ok(previousBackend && disconnectCurrentBackend);
        await disconnectCurrentBackend();
        await superseded;
        const supersededReceipt = await call("fixture-superseded-backend");
        assertSettledReceipt(supersededReceipt);
        assert.notEqual(currentBackend, previousBackend);
        supersededGate.release.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(forwards, 2);
        assert.equal(runs(), 2);

        // Stop the old gateway while registering. Releasing a late receipt
        // after close must not forward a request to that backend.
        const closeGate = pause("register");
        const abandoned = maybeCall("fixture-closed-registration");
        await closeGate.entered.promise;
        await pool.close();
        isClosed = true;
        closeGate.release.resolve();
        await abandoned;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(forwards, 2);
        assert.equal(runs(), 2);

        // A separate gateway instance sees the old durable admission fence,
        // not an opportunity to submit again after explicit shutdown.
        const restored = await startPool(500);
        const restoredClient = new Client({ name: "async-recovery-restored-gateway", version: "1" });
        try {
            await restoredClient.connect(
                new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${restored.port}/mcp/${ROUTE}`), {
                    requestInit: { headers: { Authorization: `Bearer ${restored.token}` } }
                })
            );
            await restoredClient.listTools({ _meta: { [SESSION_GRANT_META_KEY]: grant } });
            const recovered = (await restoredClient.callTool({
                name: "test",
                arguments: { idempotencyKey: "fixture-closed-registration" },
                _meta: { [SESSION_GRANT_META_KEY]: grant }
            })) as CommandReply;
            assertSettledReceipt(recovered);
            assert.equal(forwards, 2);
            assert.equal(runs(), 2);

            // This time the native registration deadline itself (500ms),
            // rather than the caller's 4s response budget, expires. The
            // old registration acknowledgement is still withheld.
            const timeoutGate = pause("register");
            const timeoutKey = "fixture-native-register-timeout";
            const timedCall = () =>
                restoredClient.callTool({
                    name: "test",
                    arguments: { idempotencyKey: timeoutKey },
                    _meta: { [SESSION_GRANT_META_KEY]: grant }
                }) as Promise<CommandReply>;
            const timed = assert.rejects(timedCall(), /registration timed out before forwarding/u);
            await timeoutGate.entered.promise;
            const timedBackend = currentBackend;
            const timedBackendClosed = currentBackendClosed;
            assert.ok(timedBackend && timedBackendClosed);
            await timed;
            assert.equal(forwards, 2);
            assert.equal(runs(), 2);
            // Only an actual owned native close writes the durable
            // non-admission settlement. A timer alone is not that receipt.
            await timedBackendClosed;
            assert.equal(restored.stats()[ROUTE]?.running, false);
            const timedReceipt = await timedCall();
            assert.notEqual(currentBackend, timedBackend);
            const timedTaskId = assertSettledReceipt(timedReceipt);
            timeoutGate.release.resolve();
            await new Promise<void>((resolve) => setImmediate(resolve));
            assertSettledReceipt(await timedCall(), timedTaskId);
            assert.equal(forwards, 2);
            assert.equal(runs(), 2);
        } finally {
            await restoredClient.close();
            await restored.close();
        }
    }
);
