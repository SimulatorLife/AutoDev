import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, CancelTaskResultSchema, CreateTaskResultSchema, ListTasksResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { chatgptGoalSetInputSchema } from "../src/mcp/chatgpt-goals.ts";
import { isRecordedProcessAlive, readProcessStartIdentitySync } from "../src/mcp/command-process-tree.ts";
import { CommandScheduler, type ScheduledCommand } from "../src/mcp/command-scheduler.ts";
import { parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { commandWorkspaceKey } from "../src/mcp/commands-execution.ts";
import { type ResolvedCommandsScope, startCommandsServer } from "../src/mcp/commands-main.ts";
import { type CommandsServiceGrantInput, issueCommandsServiceGrantToken, startRuntimeCommandsService } from "../src/mcp/commands-service.ts";
import { COMMANDS_SERVICE_RECOVERY_ID_PREFIX, COMMANDS_SERVICE_RECOVERY_METHOD } from "../src/mcp/commands-service-recovery.ts";
import {
    COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH,
    COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS,
    CommandsServiceClientTransport
} from "../src/mcp/commands-service-transport.ts";
import { admitExternalWorkspaceLocked, revokeExternalWorkspaceLocked } from "../src/mcp/external-workspace-state.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { createGatewayGoalStore } from "../src/mcp/gateway-goal-store.ts";
import { issueSessionGrant } from "../src/mcp/session-grant.ts";
import { sleep } from "../src/platform/sleep.ts";
import { didSettleWithin, didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { mcpGatewayDirectory, readLocalAdmission } from "../src/shared/local-admission.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";
import {
    createProcessFixtureScope,
    FIXTURE_GENERATION,
    FIXTURE_SECRET,
    fixtureLocalOrigin,
    fixtureOriginAuthority,
    fixtureOriginContext,
    type FixtureProcessAssignment
} from "./support/commands-service-process-fixture.ts";
import { externalWorkspacesStorePath } from "./support/external-workspace-store.ts";

const secret = "a".repeat(64);
const digest = "sha256:" + "b".repeat(64);
const PRINTF = process.platform === "win32" ? process.execPath : realpathSync("/usr/bin/printf");

const fixture = {
    description: "Harmless service fixture",
    executable: "printf",
    args: ["%s", "literal; $HOME"],
    parameters: {},
    timeoutMs: 3000,
    executionClass: "validation",
    concurrency: "exclusive"
} as const;

function scopeFixture(root: string): ResolvedCommandsScope {
    const workspace = path.join(root, "workspace");
    const scratch = path.join(root, "scratch");
    const cache = path.join(root, "cache");
    const runDirectory = path.join(root, "run");
    for (const directory of [workspace, scratch, cache, runDirectory]) {
        mkdirSync(directory, { mode: 0o700 });
    }
    const taskDirectory = path.join(runDirectory, "tasks");
    return {
        role: "worker",
        workspace,
        workspaceId: null,
        isGithubWorkspace: false,
        delivery: "local",
        observedProjectId: null,
        commandProfile: null,
        scope: {
            workspace,
            scratch,
            cache,
            toolchainRoots: [path.dirname(PRINTF)],
            executables: { printf: PRINTF }
        },
        catalogue: parseCommandCatalogue({ version: 1, commands: { test: fixture } }),
        digest,
        isAuthorized: () => true,
        workspaceKey: commandWorkspaceKey(workspace),
        runDirectory,
        taskDirectory,
        currentScripts: () => new Map(),
        scopedCommands: new Map(),
        currentScopedCommands: () => new Map(),
        startPostSettle: () => {
            throw new Error("No post-settle action is configured in this fixture.");
        }
    };
}

function grant(scope: ResolvedCommandsScope, sessionId: string, expiresAt = Date.now() + 60_000, now = Date.now()): CommandsServiceGrantInput {
    return {
        role: scope.role,
        workspace: scope.workspace,
        workspaceId: scope.workspaceId,
        commandProfile: scope.commandProfile,
        catalogueRevision: scope.digest,
        origin: fixtureLocalOrigin(scope, sessionId, expiresAt, now),
        generation: "generation-test",
        expiresAt
    };
}

function clientFor(socketPath: string, token: string): { client: Client; transport: CommandsServiceClientTransport } {
    const transport = new CommandsServiceClientTransport({ socketPath, token });
    return {
        transport,
        client: new Client({ name: "commands-service-test", version: "1.0.0" })
    };
}

test("authenticated Runtime Commands service reuses its scheduler and session task store across reconnects", { timeout: 10_000 }, async (t) => {
    const fixturePrefix = path.join(tmpdir(), "autodev-commands-service-");
    const root = realpathSync(mkdtempSync(fixturePrefix));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scope = scopeFixture(root);
    // A Unix socket path must fit `sun_path`, so the socket lives in its own
    // short private directory rather than below the workspace fixture.
    const socketDirectory = createShortTemporaryDirectory("adcs-", Buffer.byteLength("/commands.sock"));
    t.after(() => rmSync(socketDirectory, { recursive: true, force: true }));
    const socketPath = path.join(socketDirectory, "commands.sock");
    const scheduler = new CommandScheduler();
    const entered = Promise.withResolvers<AbortSignal>();
    let submissions = 0;
    t.mock.method(scheduler, "submit", async (request: ScheduledCommand) => {
        submissions += 1;
        // An unreadable external binding store cannot authorize goal input
        // observation, but the signed native fixture grant still owns its task.
        assert.equal(request.inputObservation, undefined);
        entered.resolve(request.signal);
        if (!request.signal.aborted) await once(request.signal, "abort");
        return {
            cleanupVerified: true,
            result: {
                commandId: request.commandId,
                status: "cancelled",
                exitCode: null,
                durationMs: 1,
                stdout: "",
                stderr: "",
                outputTruncated: false
            }
        };
    });

    const codexHome = path.join(root, ".codex");
    mkdirSync(codexHome, { mode: 0o700 });
    ensureLocalAdmission(codexHome);
    writeFileSync(externalWorkspacesStorePath(codexHome), "invalid binding store", { mode: 0o600 });
    let scopeResolutions = 0;
    const originAuthority = fixtureOriginAuthority(root, scope.workspace);
    const service = await startRuntimeCommandsService({
        codexHome,
        originContext: fixtureOriginContext(root, scope.workspace),
        socketPath,
        secret,
        scheduler,
        resolveScope: () => {
            scopeResolutions += 1;
            return scope;
        },
        isGrantCurrent: (claims) => claims.generation === "generation-test"
    });
    t.after(async () => {
        await service.close();
        await scheduler.close();
    });

    const sessionId = "0123456789abcdef0123456789abcdef";
    const token = issueCommandsServiceGrantToken(secret, grant(scope, sessionId), originAuthority);
    const forged = clientFor(socketPath, "forged-token");
    await assert.rejects(forged.client.connect(forged.transport));
    await forged.transport.close();

    const revokedToken = issueCommandsServiceGrantToken(
        secret,
        {
            ...grant(scope, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            generation: "generation-revoked"
        },
        originAuthority
    );
    const revoked = clientFor(socketPath, revokedToken);
    await assert.rejects(revoked.client.connect(revoked.transport));
    await revoked.transport.close();

    const expiredToken = issueCommandsServiceGrantToken(secret, grant(scope, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 5000, 0), originAuthority, 0);
    const expired = clientFor(socketPath, expiredToken);
    await assert.rejects(expired.client.connect(expired.transport));
    await expired.transport.close();
    assert.equal(scopeResolutions, 0);

    const first = clientFor(socketPath, token);
    await first.client.connect(first.transport);
    const created = await first.client.request({ method: "tools/call", params: { name: "test", arguments: {}, task: {} } }, CreateTaskResultSchema);
    assert.ok(created.task.taskId);
    const executionSignal = await entered.promise;
    assert.equal(submissions, 1);

    await first.client.close();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(service.snapshot().activeConnections, 0);
    assert.equal(service.snapshot().activeTasks, 1);
    assert.equal(executionSignal.aborted, false);
    assert.equal(service.snapshot().retainedFrontends, 1);

    const reconnected = clientFor(socketPath, token);
    await reconnected.client.connect(reconnected.transport);
    const { tasks } = await reconnected.client.request({ method: "tasks/list", params: {} }, ListTasksResultSchema);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.taskId, created.task.taskId);
    assert.equal(tasks[0]!.status, "working");

    const foreignToken = issueCommandsServiceGrantToken(secret, grant(scope, "fedcba9876543210fedcba9876543210"), originAuthority);
    const foreign = clientFor(socketPath, foreignToken);
    await foreign.client.connect(foreign.transport);
    const foreignTasks = await foreign.client.request({ method: "tasks/list", params: {} }, ListTasksResultSchema);
    assert.deepEqual(foreignTasks.tasks, []);
    await foreign.client.close();

    const cancelled = await reconnected.client.request({ method: "tasks/cancel", params: { taskId: created.task.taskId } }, CancelTaskResultSchema);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(service.snapshot().activeTasks, 0);
    assert.equal(executionSignal.aborted, true);
    const result = await reconnected.client.request({ method: "tasks/result", params: { taskId: created.task.taskId } }, CallToolResultSchema);
    assert.equal((result.structuredContent as { status?: string }).status, "cancelled");
    assert.equal(submissions, 1);

    await reconnected.client.close();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(service.snapshot().retainedFrontends, 0);
    assert.equal(service.snapshot().scheduler.executionStarts, 0);
    // A quiescent execution session is released once its last owner is gone.
    assert.equal(service.snapshot().retainedSessions, 0);
    // Its durable receipt stays on disk, so a later connection still reads it.
    assert.equal(existsSync(path.join(scope.taskDirectory, `${created.task.taskId}.json`)), true);
    assert.equal(scopeResolutions, 3);
});

/**
A real native task runs under a separate service process. The frontend may
disappear before collection without owning either the command or its result.
*/
describe("[host] Commands service processes", { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") }, () => {
    const children = new Map<ChildProcess, Promise<unknown>>();
    const idle: ChildProcess[] = [];

    async function stopChildren(): Promise<void> {
        for (const [child, exited] of children) {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await exited;
        }
    }

    function nextMessage(child: ChildProcess, signal?: AbortSignal): Promise<unknown[]> {
        const prematureExit = async (): Promise<never> => {
            await children.get(child);
            throw new Error(`Fixture process exited before answering: ${child.exitCode ?? child.signalCode}`);
        };
        return Promise.race([once(child, "message", { signal }), prematureExit()]);
    }

    // Loading four Node processes takes as long as the host needs, so it happens
    // before the clock below starts. Its limits are about the service alone.
    before(async () => {
        for (let count = 0; count < 4; count += 1) {
            const child = fork(new URL("support/commands-service-process-fixture.ts", import.meta.url), [], {
                execArgv: [],
                stdio: ["ignore", "ignore", "inherit", "ipc"]
            });
            children.set(child, once(child, "exit"));
            idle.push(child);
        }
        await Promise.all(idle.map((child) => nextMessage(child)));
    });
    after(stopChildren);

    test("retains real native execution across frontend death and fences service-owner loss", { timeout: 35_000 }, async (t) => {
        const directory = mkdtempSync(path.join(tmpdir(), "ad-command-process-"));
        const root = realpathSync(directory);
        const socketDirectory = createShortTemporaryDirectory("adcs-", Buffer.byteLength("/commands.sock"));
        const socketPath = path.join(socketDirectory, "commands.sock");
        const scope = createProcessFixtureScope(root);
        const commands = new Map<number, string>();
        const clients = new Set<Client>();
        t.after(async () => {
            await Promise.allSettled(Array.from(clients, (client) => client.close()));
            await stopChildren();
            for (const [pid, identity] of commands) {
                if (isRecordedProcessAlive(pid, identity)) process.kill(pid, "SIGKILL");
            }
            rmSync(root, { recursive: true, force: true });
            rmSync(socketDirectory, { recursive: true, force: true });
        });

        async function startProcess(
            mode: FixtureProcessAssignment["mode"],
            options: Pick<FixtureProcessAssignment, "token" | "submissionId" | "serviceFence"> = {}
        ) {
            const child = idle.pop();
            assert.ok(child, "a loaded fixture process is waiting");
            const assignment: FixtureProcessAssignment = { mode, root, socketPath, ...options };
            const answer = nextMessage(child, AbortSignal.timeout(8000));
            child.send(assignment);
            const [message] = await answer;
            return { child, message: message as { ready?: boolean; taskId?: string }, exited: children.get(child) };
        }

        const marker = path.join(scope.workspace, "started");
        const release = path.join(scope.workspace, "release");
        function readStarts(): number[] {
            return existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").filter(Boolean).map(Number) : [];
        }
        async function observeStart(count: number): Promise<number> {
            const controller = new AbortController();
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
            const changes = watch(scope.workspace, { signal });
            try {
                const ready = (): number | undefined => readStarts()[count - 1];
                let pid = ready();
                if (pid === undefined) {
                    for await (const _event of changes) {
                        pid = ready();
                        if (pid !== undefined) break;
                    }
                }
                assert.ok(pid && Number.isSafeInteger(pid));
                const start = readProcessStartIdentitySync(pid);
                assert.ok(start, "actual command process identity must be observed");
                commands.set(pid, start);
                assert.equal(readStarts().length, count, "one physical command start per native task");
                return pid;
            } finally {
                controller.abort();
                await changes.return?.(undefined);
            }
        }

        const originAuthority = fixtureOriginAuthority(root, scope.workspace);
        function issue(sessionId: string, generation = FIXTURE_GENERATION): string {
            return issueCommandsServiceGrantToken(FIXTURE_SECRET, { ...grant(scope, sessionId), generation }, originAuthority);
        }
        async function connect(token: string) {
            const peer = clientFor(socketPath, token);
            clients.add(peer.client);
            await peer.client.connect(peer.transport);
            return peer.client;
        }

        const codexHome = path.join(root, ".codex");
        const nested = path.join(scope.workspace, "nested");
        const disjoint = path.join(root, "disjoint");
        mkdirSync(nested);
        mkdirSync(disjoint);
        const binding = (workspace: string, conversationKey: string) =>
            admitExternalWorkspaceLocked({
                codexHome,
                env: { HOME: root, CODEX_HOME: codexHome },
                role: "orchestrator",
                workspace,
                conversationKey,
                admittedBy: "fixture-operator"
            }).binding;
        const ownGoal = binding(scope.workspace, "a".repeat(24));
        const nestedGoal = binding(nested, "b".repeat(24));
        const disjointGoal = binding(disjoint, "c".repeat(24));
        const goals = createGatewayGoalStore(codexHome);
        const goalInput = chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "fixture-goal-set",
            title: "Fixture physical command goal",
            description: "Observe the physical workspace mutation",
            acceptanceCriteria: ["Tests pass"]
        });
        for (const goal of [ownGoal, nestedGoal, disjointGoal]) {
            const { goalId } = goals.set(goal, goalInput);
            assert.ok(goalId);
            assert.equal(
                goals.recordObservedCheck(goal, { source: "gateway_command", name: "test", outcome: "passed", expectedGoalId: goalId }),
                true
            );
        }
        const pending = () => goals.pendingWorkspaceCommands(scope.workspace);
        writeFileSync(path.join(scope.workspace, "hold-start"), "");
        const sessionId = "0123456789abcdef0123456789abcdef";
        const token = issue(sessionId);
        const service = await startProcess("service");
        assert.equal(service.message.ready, true);
        await assert.rejects(connect(issue("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "revoked-generation")));
        assert.deepEqual(pending(), []);
        assert.equal(readStarts().length, 0);
        const journalDirectory = path.join(mcpGatewayDirectory(codexHome), "goals");
        const journalWatch = watch(journalDirectory, { signal: AbortSignal.timeout(10_000) });
        const frontend = await startProcess("frontend", { token });
        const taskId = frontend.message.taskId;
        assert.ok(taskId);
        try {
            if (pending().length === 0) {
                for await (const _event of journalWatch) {
                    if (pending().length > 0) break;
                }
            }
        } finally {
            await journalWatch.return?.(undefined);
        }
        const admittedMutation = pending();
        assert.equal(admittedMutation.length, 1);
        assert.equal(admittedMutation[0]?.workspace, scope.workspace);
        assert.equal(readStarts().length, 0, "durable mutation journal precedes the permitted fixture marker");
        assert.deepEqual(goals.pendingWorkspaceCommands(nested), admittedMutation);
        assert.deepEqual(goals.pendingWorkspaceCommands(disjoint), []);
        const revision = goals.get(ownGoal).revision;
        assert.throws(() => goals.clear(ownGoal, { expectedRevision: revision, idempotencyKey: "fixture-clear-pending" }), /Commands.*still active/u);
        const completion = goals.update(
            ownGoal,
            {
                expectedRevision: revision,
                idempotencyKey: "fixture-complete-pending",
                status: "completion_requested",
                completionReport: {
                    summary: "Fixture complete",
                    criteria: [{ criterion: "Tests pass", status: "met", evidence: "Fixture" }],
                    failures: [],
                    limitations: []
                }
            },
            { hasActiveWork: false }
        );
        assert.equal(completion.goalStatus, "open");
        assert.match(completion.completionHeldBy ?? "", /workspace command/u);
        writeFileSync(path.join(scope.workspace, "allow-start"), "");
        const pid = await observeStart(1);
        frontend.child.kill("SIGKILL");
        await frontend.exited;
        assert.equal(isRecordedProcessAlive(pid, commands.get(pid)), true);
        assert.deepEqual(pending(), admittedMutation);

        const reconnected = await connect(token);
        const listed = await reconnected.request({ method: "tasks/list", params: {} }, ListTasksResultSchema);
        assert.deepEqual(
            listed.tasks.map((task) => task.taskId),
            [taskId]
        );
        const foreign = await connect(issue("fedcba9876543210fedcba9876543210"));
        assert.deepEqual((await foreign.request({ method: "tasks/list", params: {} }, ListTasksResultSchema)).tasks, []);
        await assert.rejects(foreign.request({ method: "tasks/result", params: { taskId } }, CallToolResultSchema));
        await foreign.close();
        await assert.rejects(connect(issue("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "revoked-generation")));
        const expiredToken = issueCommandsServiceGrantToken(
            FIXTURE_SECRET,
            { ...grant(scope, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 5000, 0), generation: FIXTURE_GENERATION },
            originAuthority,
            0
        );
        await assert.rejects(connect(expiredToken));

        writeFileSync(release, "");
        const first = await reconnected.request({ method: "tasks/result", params: { taskId } }, CallToolResultSchema);
        assert.equal(first.structuredContent?.status, "succeeded");
        assert.equal(first.structuredContent?.exitCode, 0);
        assert.equal(first.structuredContent?.cleanupVerified, true);
        assert.equal(first.structuredContent?.inputFreshness, "changed");
        assert.deepEqual(pending(), []);
        for (const goal of [ownGoal, nestedGoal]) assert.equal(goals.get(goal).goal?.observedChecks[0]?.stale, true);
        assert.equal(goals.get(disjointGoal).goal?.observedChecks[0]?.stale, false);
        const settledGoals = [ownGoal, nestedGoal, disjointGoal].map((goal) => goals.get(goal));
        assert.match(String(first.structuredContent?.stdout), /fixture completed/u);
        assert.deepEqual(await reconnected.request({ method: "tasks/result", params: { taskId } }, CallToolResultSchema), first);
        assert.equal(readStarts().length, 1);
        assert.deepEqual(
            [ownGoal, nestedGoal, disjointGoal].map((goal) => goals.get(goal)),
            settledGoals
        );
        assert.equal(isRecordedProcessAlive(pid, commands.get(pid)), false);
        await reconnected.close();

        // The independent execution owner, unlike a frontend, can die while
        // work is admitted. Retained evidence must say interrupted/unknown,
        // not claim successful settlement or start a replacement task.
        rmSync(release);
        const hostedToken = issueCommandsServiceGrantToken(
            FIXTURE_SECRET,
            {
                ...grant(scope, sessionId),
                generation: FIXTURE_GENERATION,
                hostedRecovery: true
            },
            originAuthority
        );
        const submissionId = randomUUID();
        const secondFrontend = await startProcess("hosted-frontend", { token: hostedToken, submissionId });
        const secondId = secondFrontend.message.taskId;
        assert.equal(secondId, submissionId.replaceAll("-", ""));
        const secondPid = await observeStart(2);
        const interruptedMutation = pending();
        assert.equal(interruptedMutation.length, 1);
        assert.notDeepEqual(interruptedMutation, admittedMutation);
        service.child.kill("SIGKILL");
        await service.exited;
        secondFrontend.child.kill("SIGKILL");
        await secondFrontend.exited;

        // A killed Unix socket owner can leave its own pathname behind. This
        // path is inside the private test-only directory, never a live socket.
        rmSync(socketPath, { force: true });
        const restoredScope = { ...scope, digest: "sha256:" + "e".repeat(64) };
        const nextGeneration = "fixture-generation-after-restart";
        const restored = await startProcess("service", { serviceFence: { generation: nextGeneration, catalogueRevision: restoredScope.digest } });
        assert.equal(restored.message.ready, true);
        await assert.rejects(connect(token));
        await assert.rejects(connect(hostedToken));
        const renewedHostedToken = issueCommandsServiceGrantToken(
            FIXTURE_SECRET,
            { ...grant(restoredScope, sessionId), generation: nextGeneration, hostedRecovery: true },
            originAuthority
        );
        const recoveredPeer = clientFor(socketPath, renewedHostedToken);
        clients.add(recoveredPeer.client);
        await recoveredPeer.client.connect(recoveredPeer.transport);
        const recovered = recoveredPeer.client;
        assert.deepEqual(await recovered.request({ method: "tasks/result", params: { taskId } }, CallToolResultSchema), first);
        assert.equal(readStarts().length, 2, "new generation reads the old terminal receipt without launching");
        const recovery = await recoveredPeer.transport.requestHostedRecovery({ operation: "recover", submissionId, commandId: "test" });
        assert.equal(recovery.operation, "recover");
        assert.equal(recovery.receipt?.task.taskId, secondId);
        assert.equal(recovery.receipt?.task.status, "failed");
        const result = await recovered.request({ method: "tasks/result", params: { taskId: secondId } }, CallToolResultSchema);
        assert.equal(result.structuredContent?.status, "infrastructure_error");
        assert.equal(result.structuredContent?.exitCode, null);
        assert.notEqual(result.structuredContent?.cleanupVerified, true);
        assert.match(JSON.stringify(result.content), /unknown.*not replayed/u);
        assert.deepEqual(await recovered.request({ method: "tasks/result", params: { taskId: secondId } }, CallToolResultSchema), result);
        assert.equal(readStarts().length, 2);
        assert.deepEqual(pending(), interruptedMutation);
        const { _meta: relatedTask, ...nativeOutcome } = result;
        assert.deepEqual(relatedTask?.["io.modelcontextprotocol/related-task"], { taskId: secondId });
        assert.deepEqual(recovery.receipt?.result, nativeOutcome);
        assert.deepEqual(await recoveredPeer.transport.requestHostedRecovery({ operation: "recover", submissionId, commandId: "test" }), recovery);
        // Existing supervisor owns actual cleanup after its broker disappears;
        // the task report intentionally does not infer verified cleanup from
        // owner death. Wait for that independent cleanup itself.
        assert.equal(
            await didWaitForProbe({ probe: async () => !isRecordedProcessAlive(secondPid, commands.get(secondPid)), sleep }, 8000),
            true,
            "the supervisor stops the orphaned command"
        );
        assert.deepEqual(pending(), interruptedMutation, "owner loss and receipt reads do not fabricate physical goal settlement");

        writeFileSync(path.join(root, "revoked"), "");
        await assert.rejects(connect(renewedHostedToken));
        await recovered.close();
        restored.child.send("close");
        await restored.exited;
    });
});

test("Commands service binds verified origins, refuses stale scope and restricts discovery protocol", { timeout: 15_000 }, async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "ad-command-origin-"));
    const root = realpathSync(directory);
    const scope = createProcessFixtureScope(root);
    const codexHome = path.join(root, ".codex");
    const originAuthority = fixtureOriginAuthority(root, scope.workspace);
    const socketDirectory = createShortTemporaryDirectory("adco-", Buffer.byteLength("/commands.sock"));
    const socketPath = path.join(socketDirectory, "commands.sock");
    const service = await startRuntimeCommandsService({
        codexHome,
        originContext: fixtureOriginContext(root, scope.workspace),
        socketPath,
        secret: FIXTURE_SECRET,
        resolveScope: () => scope,
        isGrantCurrent: (claims) => claims.generation === FIXTURE_GENERATION
    });
    const clients: Client[] = [];
    t.after(async () => {
        await Promise.allSettled(clients.map((client) => client.close()));
        await service.close();
        rmSync(root, { recursive: true, force: true });
        rmSync(socketDirectory, { recursive: true, force: true });
    });
    async function connect(token: string, purpose = "unspecified") {
        const peer = clientFor(socketPath, token);
        clients.push(peer.client);
        try {
            await peer.client.connect(peer.transport);
        } catch (error) {
            throw new Error(`Commands service connection failed for ${purpose}`, { cause: error });
        }
        return peer;
    }
    const expiresAt = Date.now() + 30_000;
    const local = { ...grant(scope, "short:session.of-source", expiresAt), generation: FIXTURE_GENERATION, hostedRecovery: true as const };
    const issue = (input: CommandsServiceGrantInput) => issueCommandsServiceGrantToken(FIXTURE_SECRET, input, originAuthority);
    const localToken = issue(local);
    const localPeer = await connect(localToken, "local grant");
    await localPeer.client.listTools();
    assert.equal(service.snapshot().retainedSessions, 1);
    await localPeer.client.close();
    const renewed = issue({ ...local, origin: fixtureLocalOrigin(scope, "short:session.of-source", expiresAt + 1000), expiresAt: expiresAt + 1000 });
    const renewedPeer = await connect(renewed, "renewed local grant");
    await renewedPeer.client.listTools();
    assert.equal(service.snapshot().retainedSessions, 1, "a renewed grant for the same source reuses its authorized session");
    await renewedPeer.client.close();
    assert.throws(() => issue({ ...local, role: "orchestrator" }), /origin.*unauthorized/u);
    assert.throws(() => issue({ ...local, workspace: root }), /origin.*unauthorized/u);
    assert.throws(() => issue({ ...local, expiresAt: expiresAt + 1000 }), /origin.*unauthorized/u);
    assert.throws(() => issue({ ...local, origin: { kind: "local", grant: "forged-source" } }), /origin.*unauthorized/u);
    await assert.rejects(connect(localToken + "x"));

    const conversationKey = "a".repeat(24);
    const bind = (shouldRebind = false) =>
        admitExternalWorkspaceLocked({
            codexHome,
            env: { HOME: root, CODEX_HOME: codexHome },
            conversationKey,
            role: scope.role,
            workspace: scope.workspace,
            admittedBy: "fixture-operator",
            rebind: shouldRebind
        }).binding;
    const first = bind();
    const external = (session: string) => ({ ...local, origin: { kind: "external" as const, conversationKey, session } });
    const externalToken = issue(external(first.session));
    const sessionsBeforeExternal = service.snapshot().retainedSessions;
    const externalPeer = await connect(externalToken, "external workspace grant");
    await externalPeer.client.listTools();
    assert.equal(service.snapshot().retainedSessions, sessionsBeforeExternal + 1, "a different verified source gets a separate session");
    assert.throws(() => issue(external("foreign-session")), /origin.*unauthorized/u);
    assert.throws(
        () => issue({ ...external(first.session), origin: { kind: "external", conversationKey: "b".repeat(24), session: first.session } }),
        /origin.*unauthorized/u
    );
    for (const mismatch of [
        { catalogueRevision: "sha256:" + "c".repeat(64) },
        { workspaceId: "another-project" },
        { commandProfile: "wrong-profile" },
        { generation: "stale-generation" }
    ])
        await assert.rejects(connect(issue({ ...local, ...mismatch })));

    const detached = Promise.withResolvers<void>();
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP SDK Client is not an EventTarget.
    externalPeer.client.onclose = detached.resolve;
    const preparedId = randomUUID();
    await externalPeer.transport.requestHostedRecovery({ operation: "prepare", submissionId: preparedId, commandId: "test" });
    const rebound = bind(true);
    assert.notEqual(first.session, rebound.session);
    // Durable rebind is observed by the service's own lease monitor even
    // without subsequent frontend traffic.
    assert.equal(await didSettleWithin(detached.promise, 4000), true);
    assert.equal(service.snapshot().activeConnections, 0);
    await assert.rejects(externalPeer.transport.requestHostedRecovery({ operation: "recover", submissionId: preparedId, commandId: "test" }));
    await assert.rejects(connect(externalToken));
    const reboundToken = issue(external(rebound.session));
    const reboundPeer = await connect(reboundToken, "rebound external workspace grant");
    const revoked = Promise.withResolvers<void>();
    // eslint-disable-next-line unicorn/prefer-add-event-listener -- MCP SDK Client is not an EventTarget.
    reboundPeer.client.onclose = revoked.resolve;
    assert.equal(
        (
            (await reboundPeer.transport.requestHostedRecovery({ operation: "recover", submissionId: preparedId, commandId: "test" })) as {
                receipt: unknown;
            }
        ).receipt,
        null
    );
    assert.equal(revokeExternalWorkspaceLocked({ codexHome, conversationKey, role: scope.role }).revoked, true);
    await assert.rejects(connect(reboundToken));
    assert.equal(await didSettleWithin(revoked.promise, 4000), true);
    assert.equal(service.snapshot().activeConnections, 0);
    await assert.rejects(reboundPeer.client.listTools());

    const { hostedRecovery: _recovery, ...base } = local;
    const discovery = { ...base, origin: { kind: "discovery" as const, nonce: randomUUID() } };
    assert.throws(() => issue({ ...discovery, hostedRecovery: true }));
    assert.throws(() => issue({ ...discovery, expiresAt: Date.now() + 120_000 }), /origin.*unauthorized/u);
    const retainedBeforeDiscovery = service.snapshot().retainedSessions;
    const catalogue = await connect(issue(discovery), "discovery grant");
    assert.equal(service.snapshot().retainedSessions, retainedBeforeDiscovery + 1);
    assert.ok((await catalogue.client.listTools()).tools.some((tool) => tool.name === "test"));
    await catalogue.client.ping();
    await assert.rejects(catalogue.client.callTool({ name: "test", arguments: {} }), /discovery cannot execute or recover tasks/u);
    await assert.rejects(
        catalogue.client.request({ method: "tools/call", params: { name: "test", arguments: {}, task: {} } }, CreateTaskResultSchema),
        /discovery cannot execute or recover tasks/u
    );
    await assert.rejects(
        catalogue.client.request({ method: "tasks/list", params: {} }, ListTasksResultSchema),
        /discovery cannot execute or recover tasks/u
    );
    await assert.rejects(
        catalogue.client.request({ method: "tasks/get", params: { taskId: preparedId.replaceAll("-", "") } }, CreateTaskResultSchema),
        /discovery cannot execute or recover tasks/u
    );
    await assert.rejects(
        catalogue.client.request({ method: "tasks/result", params: { taskId: preparedId.replaceAll("-", "") } }, CallToolResultSchema),
        /discovery cannot execute or recover tasks/u
    );
    await assert.rejects(
        catalogue.client.request({ method: "tasks/cancel", params: { taskId: preparedId.replaceAll("-", "") } }, CancelTaskResultSchema),
        /discovery cannot execute or recover tasks/u
    );
    await assert.rejects(catalogue.transport.requestHostedRecovery({ operation: "prepare", submissionId: randomUUID(), commandId: "test" }));
    assert.equal(service.snapshot().scheduler.executionStarts, 0);
    assert.equal(existsSync(path.join(scope.workspace, "started")), false);
    await catalogue.client.close();
    // One discovery session has no task retention identity to keep.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    assert.equal(service.snapshot().retainedSessions, retainedBeforeDiscovery);
});

test("Commands service bounds authentication and gates the actual SDK projection until ready ownership", { timeout: 15_000 }, async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "ad-command-ready-"));
    const root = realpathSync(directory);
    const scope = createProcessFixtureScope(root);
    const codexHome = path.join(root, ".codex");
    const originAuthority = fixtureOriginAuthority(root, scope.workspace);
    const socketDirectory = createShortTemporaryDirectory("adcrdy-", Buffer.byteLength("/commands.sock"));
    const socketPath = path.join(socketDirectory, "commands.sock");
    function heldProjection() {
        return { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    }
    const holds: ReturnType<typeof heldProjection>[] = [];
    let nextHold: ReturnType<typeof heldProjection> | undefined;
    function holdNext() {
        assert.equal(nextHold, undefined);
        const hold = heldProjection();
        holds.push(hold);
        nextHold = hold;
        return hold;
    }
    const service = await startRuntimeCommandsService({
        codexHome,
        originContext: fixtureOriginContext(root, scope.workspace),
        socketPath,
        secret: FIXTURE_SECRET,
        resolveScope: () => scope,
        isGrantCurrent: (claims) => claims.generation === FIXTURE_GENERATION,
        async startProjection(...arguments_) {
            const hold = nextHold;
            nextHold = undefined;
            // This is the real SDK projection and its real private
            // recovery handler, not a transport or scheduler mock.
            const running = await startCommandsServer(...arguments_);
            if (hold) {
                hold.entered.resolve();
                await hold.release.promise;
            }
            return running;
        }
    });
    const rawPeers = new Set<Socket>();
    const transports: CommandsServiceClientTransport[] = [];
    t.after(async () => {
        for (const hold of holds) hold.release.resolve();
        for (const raw of rawPeers) raw.destroy();
        await Promise.allSettled(transports.map((transport) => transport.close()));
        await service.close();
        rmSync(root, { recursive: true, force: true });
        rmSync(socketDirectory, { recursive: true, force: true });
    });
    async function rawPeer() {
        const raw = createConnection(socketPath);
        rawPeers.add(raw);
        await once(raw, "connect", { signal: AbortSignal.timeout(3000) });
        raw.setEncoding("utf8");
        const received: string[] = [];
        const closed = Promise.withResolvers<void>();
        raw.on("data", (chunk: string) => {
            received.push(chunk);
        });
        raw.on("close", () => closed.resolve());
        raw.on("error", () => {});
        return { raw, received, closed: closed.promise };
    }
    const expiresAt = Date.now() + 60_000;
    const session = "fixture-ready-owner";
    const token = issueCommandsServiceGrantToken(
        FIXTURE_SECRET,
        { ...grant(scope, session, expiresAt), generation: FIXTURE_GENERATION, hostedRecovery: true },
        originAuthority
    );
    function newTransport() {
        const transport = new CommandsServiceClientTransport({ socketPath, token });
        transports.push(transport);
        return transport;
    }
    async function noOpeningOwner() {
        assert.equal(
            await didWaitForProbe(
                {
                    probe: async () => {
                        const status = service.snapshot();
                        return status.activeConnections === 0 && status.retainedFrontends === 0;
                    },
                    sleep
                },
                3000
            ),
            true
        );
    }

    // Silent auth is bounded by the service even when the caller sends no
    // framing bytes at all. Let its fixed timer run alongside the fixtures.
    const silent = await rawPeer();
    const silentStartedAt = performance.now();

    const early = await rawPeer();
    const earlyHold = holdNext();
    const earlyId = randomUUID();
    early.raw.write(JSON.stringify({ type: "autodev.commands.authenticate", version: 1, token }) + "\n");
    assert.equal(await didSettleWithin(earlyHold.entered.promise, 3000), true);
    assert.equal(service.snapshot().activeConnections, 1);
    assert.equal(service.snapshot().retainedFrontends, 0);
    // Send the private frame in a separate chunk after the real projection
    // started, but before the service attached its owner or published ready.
    early.raw.write(
        JSON.stringify({
            jsonrpc: "2.0",
            id: COMMANDS_SERVICE_RECOVERY_ID_PREFIX + randomUUID(),
            method: COMMANDS_SERVICE_RECOVERY_METHOD,
            params: { operation: "prepare", submissionId: earlyId, commandId: "test" }
        }) + "\n"
    );
    assert.equal(await didSettleWithin(early.closed, 1500), true);
    assert.deepEqual(early.received, []);
    assert.equal(service.snapshot().activeConnections, 1, "the abandoned startup still owns its reservation until actual closure");
    earlyHold.release.resolve();
    await noOpeningOwner();

    const closeHold = holdNext();
    const pending = newTransport();
    const refused = assert.rejects(pending.start(), /closed before readiness/u);
    assert.equal(await didSettleWithin(closeHold.entered.promise, 3000), true);
    await pending.close();
    await refused;
    // Exact pending projection ownership is not released by a caller close.
    const contender = newTransport();
    await assert.rejects(contender.start());
    closeHold.release.resolve();
    await noOpeningOwner();

    const renewed = newTransport();
    const client = new Client({ name: "commands-ready-fixture", version: "1" });
    await client.connect(renewed);
    assert.ok((await client.listTools()).tools.some(({ name }) => name === "test"));
    const deniedReceipt = await renewed.requestHostedRecovery({ operation: "recover", submissionId: earlyId, commandId: "test" });
    assert.equal(deniedReceipt.operation, "recover");
    assert.equal(deniedReceipt.receipt, null, "the actual early frame created no durable reservation");
    const acceptedId = randomUUID();
    await renewed.requestHostedRecovery({ operation: "prepare", submissionId: acceptedId, commandId: "test" });
    await renewed.requestHostedRecovery({ operation: "reject", submissionId: acceptedId });
    const acceptedReceipt = await renewed.requestHostedRecovery({ operation: "recover", submissionId: acceptedId, commandId: "test" });
    assert.equal(acceptedReceipt.operation, "recover");
    assert.equal(acceptedReceipt.receipt?.notAdmitted, true);
    await client.close();
    await noOpeningOwner();

    assert.equal(await didSettleWithin(silent.closed, COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS + 1000), true);
    assert.ok(performance.now() - silentStartedAt >= COMMANDS_SERVICE_HANDSHAKE_TIMEOUT_MS - 100);
    assert.deepEqual(silent.received, []);
    assert.equal(service.snapshot().scheduler.executionStarts, 0);
    assert.equal(existsSync(path.join(scope.workspace, "started")), false);

    // A valid signed local source can still expand beyond the outer private
    // authentication frame's token capacity. Refuse issuance, not just send.
    const longWorkspace = path.join(root, ...Array.from({ length: 9 }, (_, index) => String(index) + "w".repeat(49)));
    mkdirSync(longWorkspace, { recursive: true });
    const admission = readLocalAdmission(codexHome);
    assert.ok(admission);
    const now = Date.now();
    const sourceGrant = issueSessionGrant(
        admission.secret,
        {
            role: scope.role,
            workspace: longWorkspace,
            session: "s".repeat(128),
            runtimeSession: true,
            parentCoordinator: "p".repeat(1024)
        },
        now,
        30_000
    );
    assert.ok(sourceGrant.length < COMMANDS_SERVICE_AUTH_TOKEN_MAX_LENGTH);
    assert.throws(
        () =>
            issueCommandsServiceGrantToken(
                FIXTURE_SECRET,
                {
                    ...grant(scope, session),
                    workspace: longWorkspace,
                    workspaceId: "w".repeat(256),
                    commandProfile: "p".repeat(128),
                    origin: { kind: "local", grant: sourceGrant },
                    expiresAt: now + 30_000,
                    generation: FIXTURE_GENERATION
                },
                originAuthority,
                now
            ),
        (error: unknown) => error instanceof Error && error.message === "Commands service authentication token exceeds capacity."
    );
});

/**
A long-lived service must not refuse new sessions because idle ones are
still retained. A quiescent execution session is released, while a session
that still owns running work keeps its state and its durable receipt.
*/
test("Commands service retires quiescent execution sessions and keeps active sessions", { timeout: 300_000 }, async (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-commands-retire-"));
    const root = realpathSync(directory);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scope = scopeFixture(root);
    const socketDirectory = createShortTemporaryDirectory("adcret-", Buffer.byteLength("/commands.sock"));
    t.after(() => rmSync(socketDirectory, { recursive: true, force: true }));
    const socketPath = path.join(socketDirectory, "commands.sock");
    const scheduler = new CommandScheduler();
    const entered = Promise.withResolvers<AbortSignal>();
    t.mock.method(scheduler, "submit", async (request: ScheduledCommand) => {
        entered.resolve(request.signal);
        if (!request.signal.aborted) await once(request.signal, "abort");
        return {
            cleanupVerified: true,
            result: {
                commandId: request.commandId,
                status: "cancelled",
                exitCode: null,
                durationMs: 1,
                stdout: "",
                stderr: "",
                outputTruncated: false
            }
        };
    });
    const codexHome = path.join(root, ".codex");
    mkdirSync(codexHome, { mode: 0o700 });
    ensureLocalAdmission(codexHome);
    writeFileSync(externalWorkspacesStorePath(codexHome), "invalid binding store", { mode: 0o600 });
    const originAuthority = fixtureOriginAuthority(root, scope.workspace);
    const service = await startRuntimeCommandsService({
        codexHome,
        originContext: fixtureOriginContext(root, scope.workspace),
        socketPath,
        secret,
        scheduler,
        resolveScope: () => scope,
        isGrantCurrent: (claims) => claims.generation === "generation-test"
    });
    t.after(async () => {
        await service.close();
        await scheduler.close();
    });

    const clients: Client[] = [];
    async function connect(session: string) {
        const token = issueCommandsServiceGrantToken(secret, grant(scope, session), originAuthority);
        const peer = clientFor(socketPath, token);
        clients.push(peer.client);
        await peer.client.connect(peer.transport);
        return peer;
    }
    async function settleRetainedSessions(expected: number) {
        assert.equal(
            await didWaitForProbe(
                {
                    probe: async () => service.snapshot().retainedSessions === expected,
                    sleep
                },
                10_000
            ),
            true
        );
    }

    // One session owns running work while many others come and go.
    const active = await connect("retirement.active.session");
    const created = await active.client.request({ method: "tools/call", params: { name: "test", arguments: {}, task: {} } }, CreateTaskResultSchema);
    assert.ok(created.task.taskId);
    const executionSignal = await entered.promise;

    for (let index = 0; index < 300; index++) {
        const peer = await connect(`retirement.quiescent.${index}`);
        await peer.client.close();
    }
    // More sessions than the retained-session capacity were served, because
    // an idle session is released instead of exhausting that capacity.
    await settleRetainedSessions(1);
    assert.equal(service.snapshot().activeTasks, 1);

    // The session that owns running work keeps its state while its frontend
    // is gone, and a later connection still reads its task.
    await active.client.close();
    await settleRetainedSessions(1);
    assert.equal(service.snapshot().activeTasks, 1);
    assert.equal(executionSignal.aborted, false);
    const reconnected = await connect("retirement.active.session");
    const { tasks } = await reconnected.client.request({ method: "tasks/list", params: {} }, ListTasksResultSchema);
    assert.deepEqual(
        tasks.map((task) => task.taskId),
        [created.task.taskId]
    );
    await reconnected.client.close();

    const cancelled = await connect("retirement.active.session");
    const outcome = await cancelled.client.request({ method: "tasks/cancel", params: { taskId: created.task.taskId } }, CancelTaskResultSchema);
    assert.equal(outcome.status, "cancelled");
    assert.equal(executionSignal.aborted, true);
    await cancelled.client.close();
    await settleRetainedSessions(0);
    assert.equal(service.snapshot().activeTasks, 0);
    // The released session's durable receipt stays on disk.
    assert.equal(existsSync(path.join(scope.taskDirectory, `${created.task.taskId}.json`)), true);
});
