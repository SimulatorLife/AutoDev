/**
Owner-scoped Commands service native Tasks adapter and actor-bound `operator`
origin authority tests.
*/
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, CreateTaskResultSchema, ListToolsResultSchema, type Task } from "@modelcontextprotocol/sdk/types.js";

import { CommandScheduler, type ScheduledCommand } from "../src/mcp/command-scheduler.ts";
import { parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { commandWorkspaceKey } from "../src/mcp/commands-execution.ts";
import type { ResolvedCommandsScope } from "../src/mcp/commands-main.ts";
import { issueCommandsServiceGrantToken, startRuntimeCommandsService } from "../src/mcp/commands-service.ts";
import {
    commandsServiceOriginSchema,
    createCommandsServiceOriginAuthority,
    OPERATOR_ORIGIN_MAX_LIFETIME_MS
} from "../src/mcp/commands-service-origin.ts";
import { CommandsServiceClientTransport } from "../src/mcp/commands-service-transport.ts";
import { admitExternalWorkspaceLocked, revokeExternalWorkspaceLocked } from "../src/mcp/external-workspace-state.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { issueSessionGrant, SESSION_GRANT_META_KEY } from "../src/mcp/session-grant.ts";
import { COMMANDS_SERVICE_HOST_LABEL, type CommandsServiceHostState } from "../src/platform/commands-service-host.ts";
import {
    type CommandsServiceTaskClient,
    createCommandsServiceTaskAdapter,
    createCommandsServiceTaskSessionFromClient,
    DEFAULT_OPERATOR_GRANT_TTL_MS
} from "../src/platform/commands-service-task-adapter.ts";
import { readLocalAdmission } from "../src/shared/local-admission.ts";
import { chatgptConversationDigest } from "../src/shared/native-session-observation.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";

const SERVICE_SECRET = "a".repeat(64);
const CATALOGUE_DIGEST = "sha256:" + "b".repeat(64);
const PRINTF = process.platform === "win32" ? process.execPath : realpathSync("/usr/bin/printf");

interface FixtureEnvironment {
    readonly root: string;
    readonly home: string;
    readonly codexHome: string;
    readonly repositoryRoot: string;
    readonly workspace: string;
    readonly secondWorkspace: string;
    readonly socketPath: string;
    readonly hostState: CommandsServiceHostState;
    readonly cleanup: () => void;
}

function createFixtureEnvironment(): FixtureEnvironment {
    const root = createShortTemporaryDirectory("adta-", Buffer.byteLength("/commands.sock"));
    const home = path.join(root, "home");
    const codexHome = path.join(root, "codex");
    const repositoryRoot = path.join(root, "repo");
    const workspace = path.join(root, "workspace");
    const secondWorkspace = path.join(root, "workspace-two");
    for (const directory of [home, codexHome, repositoryRoot, workspace, secondWorkspace]) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    ensureLocalAdmission(codexHome);
    const socketPath = path.join(root, "commands.sock");
    const hostState: CommandsServiceHostState = {
        version: 1,
        label: COMMANDS_SERVICE_HOST_LABEL,
        socketPath,
        node: process.execPath,
        runner: path.join(repositoryRoot, "cli", "commands-service.ts"),
        repositoryRoot,
        codexHome,
        home,
        generation: "gen-test-1",
        servicePath: "/usr/bin:/bin",
        logDirectory: path.join(codexHome, "commands-service", "logs")
    };
    return {
        root,
        home,
        codexHome,
        repositoryRoot,
        workspace,
        secondWorkspace,
        socketPath,
        hostState,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

function createScopeFixture(
    root: string,
    workspace: string,
    role = "worker",
    isAuthorized: () => boolean = () => true,
    commands?: Record<string, { readonly executable: string; readonly args: readonly string[]; readonly timeoutMs: number }>
): ResolvedCommandsScope {
    const scratch = path.join(root, `scratch-${role}`);
    const cache = path.join(root, `cache-${role}`);
    const runDirectory = path.join(root, `run-${role}`);
    for (const directory of [scratch, cache, runDirectory]) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    const configuredCommands = commands ?? {
        test: { executable: "printf", args: ["%s", "adapter-fixture"], timeoutMs: 5000 }
    };
    const catalogueCommands: Record<
        string,
        {
            readonly description: string;
            readonly executable: string;
            readonly args: readonly string[];
            readonly parameters: Record<string, never>;
            readonly timeoutMs: number;
            readonly executionClass: "validation";
            readonly concurrency: "exclusive";
        }
    > = {};
    for (const [name, command] of Object.entries(configuredCommands)) {
        catalogueCommands[name] = {
            description: `Fixture ${name}`,
            executable: command.executable,
            args: command.args,
            parameters: {},
            timeoutMs: command.timeoutMs,
            executionClass: "validation",
            concurrency: "exclusive"
        };
    }
    return {
        role,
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
            toolchainRoots: [path.dirname(PRINTF), path.dirname(process.execPath)],
            executables: { printf: PRINTF, node: process.execPath }
        },
        catalogue: parseCommandCatalogue({ version: 1, commands: catalogueCommands }),
        digest: CATALOGUE_DIGEST,
        isAuthorized,
        workspaceKey: commandWorkspaceKey(workspace),
        runDirectory,
        taskDirectory: path.join(runDirectory, "tasks"),
        currentScripts: () => new Map(),
        scopedCommands: new Map(),
        currentScopedCommands: () => new Map(),
        startPostSettle: () => {
            throw new Error("No post-settle action is configured in this fixture.");
        }
    };
}

test("operator CommandsServiceOrigin derives stable actor+role+workspace sessions with no cross-actor or cross-origin bleed", (t) => {
    const fixture = createFixtureEnvironment();
    t.after(fixture.cleanup);
    const now = Date.now();
    const authority = createCommandsServiceOriginAuthority({
        repositoryRoot: fixture.repositoryRoot,
        home: fixture.home,
        codexHome: fixture.codexHome,
        catalogueWorkspace: fixture.workspace
    });

    const aliceFirst = authority.sessionFor(
        { role: "orchestrator", workspace: fixture.workspace, expiresAt: now + 30_000, origin: { kind: "operator", actor: "operator:alice" } },
        now
    );
    const aliceRepeat = authority.sessionFor(
        {
            role: "orchestrator",
            workspace: fixture.workspace,
            expiresAt: now + 45_000,
            origin: { kind: "operator", actor: "operator:alice" }
        },
        now + 5000
    );
    const bobSameScope = authority.sessionFor(
        { role: "orchestrator", workspace: fixture.workspace, expiresAt: now + 30_000, origin: { kind: "operator", actor: "operator:bob" } },
        now
    );
    const aliceOtherRole = authority.sessionFor(
        { role: "worker", workspace: fixture.workspace, expiresAt: now + 30_000, origin: { kind: "operator", actor: "operator:alice" } },
        now
    );
    const aliceOtherWorkspace = authority.sessionFor(
        {
            role: "orchestrator",
            workspace: fixture.secondWorkspace,
            expiresAt: now + 30_000,
            origin: { kind: "operator", actor: "operator:alice" }
        },
        now
    );

    assert.match(aliceFirst ?? "", /^[a-f0-9]{64}$/u);
    assert.equal(aliceFirst, aliceRepeat, "identical actor+role+workspace must produce a stable session identity");
    assert.notEqual(aliceFirst, bobSameScope, "different actors must never share a session identity");
    assert.notEqual(aliceFirst, aliceOtherRole, "different roles must never share a session identity");
    assert.notEqual(aliceFirst, aliceOtherWorkspace, "different workspaces must never share a session identity");

    // Local and discovery origins retain their existing semantics and never collide with operator sessions.
    const admission = readLocalAdmission(fixture.codexHome);
    assert.ok(admission);
    const localGrant = issueSessionGrant(admission.secret, {
        role: "orchestrator",
        workspace: fixture.workspace,
        session: "operator:alice"
    });
    const localSession = authority.sessionFor(
        { role: "orchestrator", workspace: fixture.workspace, expiresAt: now + 30_000, origin: { kind: "local", grant: localGrant } },
        now
    );
    const discoverySession = authority.sessionFor(
        { role: "orchestrator", workspace: fixture.workspace, expiresAt: now + 30_000, origin: { kind: "discovery", nonce: randomUUID() } },
        now
    );
    assert.match(localSession ?? "", /^[a-f0-9]{64}$/u);
    assert.match(discoverySession ?? "", /^[a-f0-9]{64}$/u);
    assert.notEqual(aliceFirst, localSession);
    assert.notEqual(aliceFirst, discoverySession);

    // Expired, overlong, unknown-role, and invalid-actor operator origins fail closed.
    assert.equal(
        authority.sessionFor(
            { role: "orchestrator", workspace: fixture.workspace, expiresAt: now, origin: { kind: "operator", actor: "operator:alice" } },
            now
        ),
        null
    );
    assert.equal(
        authority.sessionFor(
            {
                role: "orchestrator",
                workspace: fixture.workspace,
                expiresAt: now + OPERATOR_ORIGIN_MAX_LIFETIME_MS + 1,
                origin: { kind: "operator", actor: "operator:alice" }
            },
            now
        ),
        null
    );
    assert.equal(
        authority.sessionFor(
            { role: "unknown-role", workspace: fixture.workspace, expiresAt: now + 30_000, origin: { kind: "operator", actor: "operator:alice" } },
            now
        ),
        null
    );
    assert.equal(commandsServiceOriginSchema.safeParse({ kind: "operator", actor: "" }).success, false);
    assert.equal(commandsServiceOriginSchema.safeParse({ kind: "operator", actor: " alice " }).success, false);
    assert.equal(commandsServiceOriginSchema.safeParse({ kind: "operator", actor: "alice\nbob" }).success, false);
});

test("commands service task adapter invokes exact native methods, preserves shapes, and binds signed grants solely to trusted scope", async (t) => {
    const fixture = createFixtureEnvironment();
    t.after(fixture.cleanup);
    const fixedNow = 1_800_000_000_000;
    const scope = createScopeFixture(fixture.root, fixture.workspace, "orchestrator");
    const authority = createCommandsServiceOriginAuthority({
        repositoryRoot: fixture.repositoryRoot,
        home: fixture.home,
        codexHome: fixture.codexHome,
        catalogueWorkspace: fixture.workspace
    });

    const recordedConnections: Array<{ readonly socketPath: string; readonly token: string }> = [];
    const recordedRequests: Array<{ readonly method: string; readonly params: Record<string, unknown> | undefined }> = [];
    let closedClients = 0;

    const sampleTask: Task = {
        taskId: "a".repeat(32),
        status: "working",
        statusMessage: "Running command.",
        ttl: 60_000,
        createdAt: "2026-12-28T00:00:00.000Z",
        lastUpdatedAt: "2026-12-28T00:00:01.000Z",
        pollInterval: 150
    };
    const cancelledTask: Task = {
        ...sampleTask,
        status: "cancelled",
        statusMessage: "Client cancelled task execution.",
        lastUpdatedAt: "2026-12-28T00:00:02.000Z"
    };
    const sampleResult = {
        content: [{ type: "text" as const, text: "done" }],
        structuredContent: { commandId: "test", status: "succeeded", exitCode: 0 },
        isError: false
    };

    const adapter = createCommandsServiceTaskAdapter(
        {
            repositoryRoot: fixture.repositoryRoot,
            home: fixture.home,
            codexHome: fixture.codexHome,
            catalogueWorkspace: fixture.workspace
        },
        {
            readHostState: () => fixture.hostState,
            readHostSecret: () => SERVICE_SECRET,
            resolveScope: () => scope,
            now: () => fixedNow,
            connectClient: async (connection): Promise<CommandsServiceTaskClient> => {
                recordedConnections.push({ socketPath: connection.socketPath, token: connection.token });
                return {
                    request: async (request, schema) => {
                        recordedRequests.push({ method: request.method, params: request.params });
                        if (request.method === "tasks/get") return schema.parse({ _meta: { ignored: true }, ...sampleTask });
                        if (request.method === "tasks/result") return schema.parse(sampleResult);
                        if (request.method === "tasks/list") {
                            return schema.parse({
                                _meta: {},
                                tasks: [sampleTask],
                                ...(request.params?.cursor === undefined && { nextCursor: sampleTask.taskId })
                            });
                        }
                        if (request.method === "tasks/cancel") return schema.parse({ _meta: {}, ...cancelledTask });
                        throw new Error(`Unexpected method: ${request.method}`);
                    },
                    close: async () => {
                        closedClients += 1;
                    }
                };
            }
        }
    );

    const session = adapter.forScope({
        role: "orchestrator",
        workspace: fixture.workspace,
        actor: "console:alice"
    });

    const got = await session.get("role=worker;actor=bob;workspace=/tmp;" + sampleTask.taskId);
    const result = await session.result(sampleTask.taskId);
    const firstPage = await session.list();
    const secondPage = await session.list(sampleTask.taskId);
    const cancelled = await session.cancel(sampleTask.taskId);

    assert.deepEqual(got, sampleTask);
    assert.deepEqual(result, sampleResult);
    assert.deepEqual(firstPage, { tasks: [sampleTask], nextCursor: sampleTask.taskId });
    assert.deepEqual(secondPage, { tasks: [sampleTask] });
    assert.deepEqual(cancelled, cancelledTask);
    assert.equal(closedClients, 5);

    assert.deepEqual(recordedRequests, [
        { method: "tasks/get", params: { taskId: "role=worker;actor=bob;workspace=/tmp;" + sampleTask.taskId } },
        { method: "tasks/result", params: { taskId: sampleTask.taskId } },
        { method: "tasks/list", params: {} },
        { method: "tasks/list", params: { cursor: sampleTask.taskId } },
        { method: "tasks/get", params: { taskId: sampleTask.taskId } },
        { method: "tasks/cancel", params: { taskId: sampleTask.taskId } }
    ]);

    assert.equal(recordedConnections.length, 5);
    const expectedToken = issueCommandsServiceGrantToken(
        SERVICE_SECRET,
        {
            role: "orchestrator",
            workspace: fixture.workspace,
            workspaceId: null,
            commandProfile: null,
            catalogueRevision: CATALOGUE_DIGEST,
            origin: { kind: "operator", actor: "console:alice" },
            generation: fixture.hostState.generation,
            taskLifecycleOnly: true,
            expiresAt: fixedNow + DEFAULT_OPERATOR_GRANT_TTL_MS
        },
        authority,
        fixedNow
    );
    for (const entry of recordedConnections) {
        assert.equal(entry.socketPath, fixture.socketPath);
        assert.equal(entry.token, expectedToken, "adapter must mint the exact signed Commands service grant");
    }
});

test("commands service task adapter fails closed on missing service, missing secret, revoked grant, scope mismatch, or invalid inputs", async (t) => {
    const fixture = createFixtureEnvironment();
    t.after(fixture.cleanup);
    let isAuthorized = true;
    let isConnectCalled = false;
    let currentState: CommandsServiceHostState | undefined = fixture.hostState;
    let currentSecret: string | null = SERVICE_SECRET;
    let resolvedRole = "orchestrator";

    const adapter = createCommandsServiceTaskAdapter(
        {
            repositoryRoot: fixture.repositoryRoot,
            home: fixture.home,
            codexHome: fixture.codexHome,
            catalogueWorkspace: fixture.workspace
        },
        {
            readHostState: () => currentState,
            readHostSecret: () => currentSecret,
            resolveScope: () => createScopeFixture(fixture.root, fixture.workspace, resolvedRole, () => isAuthorized),
            connectClient: async () => {
                isConnectCalled = true;
                throw new Error("connectClient should not be reached on fail-closed errors");
            }
        }
    );

    const session = adapter.forScope({ role: "orchestrator", workspace: fixture.workspace, actor: "cli:operator" });

    // Missing host state
    currentState = undefined;
    await assert.rejects(session.list(), /unavailable/u);
    currentState = fixture.hostState;

    // Missing service secret
    currentSecret = null;
    await assert.rejects(session.list(), /key is unavailable/u);
    currentSecret = SERVICE_SECRET;

    // Revoked authorization
    isAuthorized = false;
    await assert.rejects(session.list(), /revoked/u);
    isAuthorized = true;

    // Scope mismatch between trusted binding and resolved scope
    resolvedRole = "worker";
    await assert.rejects(session.list(), /does not match/u);
    resolvedRole = "orchestrator";

    // Aborted signal fails closed before connecting
    const controller = new AbortController();
    controller.abort(new Error("Caller aborted."));
    const abortedSession = adapter.forScope({
        role: "orchestrator",
        workspace: fixture.workspace,
        actor: "cli:operator",
        signal: controller.signal
    });
    await assert.rejects(abortedSession.list(), /Caller aborted/u);

    // Invalid adapter/binding parameters fail closed immediately
    assert.throws(
        () =>
            createCommandsServiceTaskAdapter({
                repositoryRoot: fixture.repositoryRoot,
                home: fixture.home,
                codexHome: fixture.codexHome,
                catalogueWorkspace: fixture.workspace,
                grantTtlMs: OPERATOR_ORIGIN_MAX_LIFETIME_MS + 1
            }),
        /outside its bound/u
    );
    assert.throws(() => adapter.forScope({ role: "invalid-role", workspace: fixture.workspace, actor: "cli:operator" }), /admitted role/u);
    assert.throws(() => adapter.forScope({ role: "orchestrator", workspace: "relative/path", actor: "cli:operator" }), /absolute workspace/u);
    assert.throws(() => adapter.forScope({ role: "orchestrator", workspace: fixture.workspace, actor: " ".repeat(3) }), /actor/u);

    assert.equal(isConnectCalled, false);
});

test("createCommandsServiceTaskSessionFromClient handles idempotent cancel, terminal races, and cleanup failures without closing the owner client", async () => {
    const taskId = "c".repeat(32);
    const workingTask: Task = {
        taskId,
        status: "working",
        ttl: 60_000,
        createdAt: "2026-12-28T00:00:00.000Z",
        lastUpdatedAt: "2026-12-28T00:00:01.000Z"
    };
    const completedTask: Task = {
        ...workingTask,
        status: "completed",
        statusMessage: "Command completed.",
        lastUpdatedAt: "2026-12-28T00:00:02.000Z"
    };

    const calls: string[] = [];
    let currentTask: Task = completedTask;
    let cancelOutcome: "terminal-race" | "cleanup-error" | "missing-after-cancel" = "terminal-race";
    let doesGetFailAfterCancel = false;
    let isClosed = false;

    const client: CommandsServiceTaskClient = {
        request: async (request, schema) => {
            calls.push(request.method);
            if (request.method === "tasks/get") {
                if (doesGetFailAfterCancel) throw new Error(`Task not found: ${taskId}`);
                return schema.parse({ _meta: {}, ...currentTask });
            }
            if (request.method === "tasks/cancel") {
                if (cancelOutcome === "terminal-race") {
                    currentTask = completedTask;
                    throw new Error("MCP error -32602: Cannot cancel task in terminal status: completed");
                }
                if (cancelOutcome === "missing-after-cancel") doesGetFailAfterCancel = true;
                throw new Error("Cleanup uncertain.");
            }
            throw new Error(`Unexpected method: ${request.method}`);
        },
        close: async () => {
            isClosed = true;
        }
    };

    const session = createCommandsServiceTaskSessionFromClient(client);

    // 1. Already-terminal task returns without calling tasks/cancel.
    assert.deepEqual(await session.cancel(taskId), completedTask);
    assert.deepEqual(calls, ["tasks/get"]);

    // 2. Race where completion wins between tasks/get and tasks/cancel: re-reads and returns completed task.
    calls.length = 0;
    currentTask = workingTask;
    cancelOutcome = "terminal-race";
    assert.deepEqual(await session.cancel(taskId), completedTask);
    assert.deepEqual(calls, ["tasks/get", "tasks/cancel", "tasks/get"]);

    // 3. A cancellation that fails and leaves the task unproven rethrows the original failure.
    calls.length = 0;
    currentTask = workingTask;
    cancelOutcome = "cleanup-error";
    await assert.rejects(session.cancel(taskId), /Cleanup uncertain/u);
    assert.deepEqual(calls, ["tasks/get", "tasks/cancel", "tasks/get"]);

    // 4. A re-read that cannot prove terminality never masks the original cancellation failure.
    calls.length = 0;
    currentTask = workingTask;
    cancelOutcome = "missing-after-cancel";
    await assert.rejects(session.cancel(taskId), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Cleanup uncertain/u);
        assert.doesNotMatch(error.message, /Task not found/u);
        return true;
    });
    assert.deepEqual(calls, ["tasks/get", "tasks/cancel", "tasks/get"]);

    assert.equal(isClosed, false, "wrapper must never close the caller's live owner client");
});

test("commands service task adapter cancels a native task physically at most once and reports the terminal task on a repeated cancellation", async () => {
    const taskId = "d".repeat(32);
    const workingTask: Task = {
        taskId,
        status: "working",
        ttl: 60_000,
        createdAt: "2026-12-28T00:00:00.000Z",
        lastUpdatedAt: "2026-12-28T00:00:01.000Z"
    };
    const cancelledTask: Task = {
        ...workingTask,
        status: "cancelled",
        statusMessage: "Client cancelled task execution.",
        lastUpdatedAt: "2026-12-28T00:00:02.000Z"
    };

    const calls: string[] = [];
    let currentTask: Task = workingTask;
    let physicalCancels = 0;

    const client: CommandsServiceTaskClient = {
        request: async (request, schema) => {
            calls.push(request.method);
            if (request.method === "tasks/get") return schema.parse({ _meta: {}, ...currentTask });
            if (request.method === "tasks/cancel") {
                physicalCancels += 1;
                currentTask = cancelledTask;
                return schema.parse({ _meta: {}, ...cancelledTask });
            }
            throw new Error(`Unexpected method: ${request.method}`);
        }
    };

    const session = createCommandsServiceTaskSessionFromClient(client);

    const first = await session.cancel(taskId);
    assert.deepEqual(first, cancelledTask, "the first cancellation reports the settled task");
    assert.equal(physicalCancels, 1, "the first cancellation settles the task physically");

    const second = await session.cancel(taskId);
    assert.deepEqual(second, cancelledTask, "a repeated cancellation reports the same terminal task");
    assert.equal(physicalCancels, 1, "a repeated cancellation never reaches the native cancel again");
    assert.deepEqual(calls, ["tasks/get", "tasks/cancel", "tasks/get"], "the repeated cancellation only reads the settled task");
});

test("commands service task adapter decides a terminal race from the observed task, not from the cancellation failure text", async () => {
    const taskId = "e".repeat(32);
    const workingTask: Task = {
        taskId,
        status: "working",
        ttl: 60_000,
        createdAt: "2026-12-28T00:00:00.000Z",
        lastUpdatedAt: "2026-12-28T00:00:01.000Z"
    };
    const completedTask: Task = {
        ...workingTask,
        status: "completed",
        statusMessage: "Command completed.",
        lastUpdatedAt: "2026-12-28T00:00:02.000Z"
    };

    const calls: string[] = [];
    let currentTask: Task = workingTask;
    let physicalCancels = 0;

    const client: CommandsServiceTaskClient = {
        request: async (request, schema) => {
            calls.push(request.method);
            if (request.method === "tasks/get") return schema.parse({ _meta: {}, ...currentTask });
            if (request.method === "tasks/cancel") {
                physicalCancels += 1;
                // Another caller settled the task between the adapter's read and
                // this cancellation. The refusal text is neither the SDK's own
                // terminal-status wording nor the durable store's transition
                // guard, so only the re-read can decide the outcome.
                currentTask = completedTask;
                throw new Error("MCP error -32600: Failed to cancel task: Task was settled by another caller.");
            }
            throw new Error(`Unexpected method: ${request.method}`);
        }
    };

    const session = createCommandsServiceTaskSessionFromClient(client);

    const settled = await session.cancel(taskId);
    assert.deepEqual(settled, completedTask, "the terminal task observed after the race is returned");
    assert.equal(physicalCancels, 1, "the physical native cancel is attempted at most once");
    assert.deepEqual(calls, ["tasks/get", "tasks/cancel", "tasks/get"], "the race is decided by a re-read");
});

test(
    "commands service task adapter enforces actor isolation and live revocation against the real CommandsServiceClientTransport",
    { timeout: 10_000 },
    async (t) => {
        const fixture = createFixtureEnvironment();
        t.after(fixture.cleanup);
        let isGrantActive = true;
        const scope = createScopeFixture(fixture.root, fixture.workspace, "worker", () => true, {
            test: { executable: "printf", args: ["%s", "hello-operator"], timeoutMs: 5000 },
            lint: { executable: "node", args: ["-e", "setTimeout(() => {}, 60_000);"], timeoutMs: 30_000 }
        });

        const scheduler = new CommandScheduler();
        const slowStarted = Promise.withResolvers<void>();
        const slowSettled = Promise.withResolvers<void>();
        let isSlowAborted = false;
        t.mock.method(scheduler, "submit", async (request: ScheduledCommand) => {
            if (request.commandId === "test") {
                return {
                    cleanupVerified: true,
                    result: {
                        commandId: "test",
                        status: "succeeded" as const,
                        exitCode: 0,
                        durationMs: 1,
                        stdout: "hello-operator",
                        stderr: "",
                        outputTruncated: false
                    }
                };
            }
            slowStarted.resolve();
            if (!request.signal.aborted) await once(request.signal, "abort");
            isSlowAborted = true;
            slowSettled.resolve();
            return {
                cleanupVerified: true,
                result: {
                    commandId: request.commandId,
                    status: "cancelled" as const,
                    exitCode: null,
                    durationMs: 1,
                    stdout: "",
                    stderr: "",
                    outputTruncated: false
                }
            };
        });

        const service = await startRuntimeCommandsService({
            codexHome: fixture.codexHome,
            originContext: {
                repositoryRoot: fixture.repositoryRoot,
                home: fixture.home,
                catalogueWorkspace: fixture.workspace
            },
            socketPath: fixture.socketPath,
            secret: SERVICE_SECRET,
            scheduler,
            resolveScope: () => scope,
            isGrantCurrent: () => isGrantActive
        });
        t.after(async () => {
            await service.close();
        });

        const authority = createCommandsServiceOriginAuthority({
            repositoryRoot: fixture.repositoryRoot,
            home: fixture.home,
            codexHome: fixture.codexHome,
            catalogueWorkspace: fixture.workspace
        });

        // Create two native tasks as actor "alice" using the same operator origin.
        const aliceToken = issueCommandsServiceGrantToken(
            SERVICE_SECRET,
            {
                role: "worker",
                workspace: fixture.workspace,
                workspaceId: null,
                commandProfile: null,
                catalogueRevision: CATALOGUE_DIGEST,
                origin: { kind: "operator", actor: "operator:alice" },
                generation: fixture.hostState.generation,
                expiresAt: Date.now() + 30_000
            },
            authority
        );
        // Keep the primary owner connection LIVE while auxiliary task-lifecycle connections run.
        const seedTransport = new CommandsServiceClientTransport({ socketPath: fixture.socketPath, token: aliceToken });
        const seedClient = new Client({ name: "seed-operator", version: "1.0.0" });
        await seedClient.connect(seedTransport);
        t.after(async () => {
            await seedClient.close();
            await seedTransport.close();
        });
        const quickCreated = await seedClient.request(
            { method: "tools/call", params: { name: "test", arguments: {}, task: {} } },
            CreateTaskResultSchema
        );
        const slowCreated = await seedClient.request(
            { method: "tools/call", params: { name: "lint", arguments: {}, task: {} } },
            CreateTaskResultSchema
        );
        await slowStarted.promise;
        assert.equal(service.snapshot().activeConnections, 1);

        // Use the real default connectClient (CommandsServiceClientTransport + SDK Client)
        // with taskLifecycleOnly: true while seedClient still holds activeSessionSockets.
        const adapter = createCommandsServiceTaskAdapter(
            {
                repositoryRoot: fixture.repositoryRoot,
                home: fixture.home,
                codexHome: fixture.codexHome,
                catalogueWorkspace: fixture.workspace
            },
            {
                readHostState: () => fixture.hostState,
                readHostSecret: () => SERVICE_SECRET,
                resolveScope: () => scope
            }
        );

        const alice = adapter.forScope({ role: "worker", workspace: fixture.workspace, actor: "operator:alice" });
        const bob = adapter.forScope({ role: "worker", workspace: fixture.workspace, actor: "operator:bob" });

        // Alice's auxiliary task-lifecycle calls succeed while her primary owner connection is live.
        const [aliceList, aliceQuickTask] = await Promise.all([alice.list(), alice.get(quickCreated.task.taskId)]);
        assert.deepEqual(new Set(aliceList.tasks.map((task) => task.taskId)), new Set([quickCreated.task.taskId, slowCreated.task.taskId]));
        assert.equal(aliceQuickTask.taskId, quickCreated.task.taskId);
        assert.equal(service.snapshot().activeConnections, 1);

        // A second ordinary (non-taskLifecycleOnly) owner connection for Alice is still rejected.
        const competingTransport = new CommandsServiceClientTransport({ socketPath: fixture.socketPath, token: aliceToken });
        const competingClient = new Client({ name: "competing-owner", version: "1.0.0" });
        await assert.rejects(competingClient.connect(competingTransport));
        await competingTransport.close();

        // A taskLifecycleOnly connection exposes only native Tasks methods, never tools/list or tools/call.
        const auxToken = issueCommandsServiceGrantToken(
            SERVICE_SECRET,
            {
                role: "worker",
                workspace: fixture.workspace,
                workspaceId: null,
                commandProfile: null,
                catalogueRevision: CATALOGUE_DIGEST,
                origin: { kind: "operator", actor: "operator:alice" },
                generation: fixture.hostState.generation,
                taskLifecycleOnly: true,
                expiresAt: Date.now() + 30_000
            },
            authority
        );
        const auxTransport = new CommandsServiceClientTransport({ socketPath: fixture.socketPath, token: auxToken });
        const auxClient = new Client({ name: "aux-tasks-only", version: "1.0.0" });
        await auxClient.connect(auxTransport);
        try {
            await assert.rejects(auxClient.request({ method: "tools/list", params: {} }, ListToolsResultSchema), /Method not found|-32601/u);
            await assert.rejects(
                auxClient.request({ method: "tools/call", params: { name: "test", arguments: {} } }, CallToolResultSchema),
                /Method not found|-32601/u
            );
        } finally {
            await auxClient.close();
            await auxTransport.close();
        }

        // Incompatible grant flag combinations fail closed at issuance.
        assert.throws(() =>
            issueCommandsServiceGrantToken(
                SERVICE_SECRET,
                {
                    role: "worker",
                    workspace: fixture.workspace,
                    workspaceId: null,
                    commandProfile: null,
                    catalogueRevision: CATALOGUE_DIGEST,
                    origin: { kind: "discovery", nonce: randomUUID() },
                    generation: fixture.hostState.generation,
                    taskLifecycleOnly: true,
                    expiresAt: Date.now() + 30_000
                },
                authority
            )
        );
        assert.throws(() =>
            issueCommandsServiceGrantToken(
                SERVICE_SECRET,
                {
                    role: "worker",
                    workspace: fixture.workspace,
                    workspaceId: null,
                    commandProfile: null,
                    catalogueRevision: CATALOGUE_DIGEST,
                    origin: { kind: "operator", actor: "operator:alice" },
                    generation: fixture.hostState.generation,
                    hostedRecovery: true,
                    taskLifecycleOnly: true,
                    expiresAt: Date.now() + 30_000
                },
                authority
            )
        );

        // Bob has zero visibility into Alice's tasks (actor isolation).
        assert.deepEqual((await bob.list()).tasks, []);
        await assert.rejects(bob.get(quickCreated.task.taskId), /not found/u);
        await assert.rejects(bob.result(quickCreated.task.taskId), /not found/u);
        await assert.rejects(bob.cancel(slowCreated.task.taskId), /not found/u);

        // Alice collects the quick task's native CallToolResult and cancels both the active and already-terminal tasks idempotently
        // while seedClient remains connected.
        const quickResult = await alice.result(quickCreated.task.taskId);
        assert.equal(quickResult.isError, false);
        assert.match(JSON.stringify(quickResult.content), /hello-operator/u);

        const completedCancel = await alice.cancel(quickCreated.task.taskId);
        assert.equal(completedCancel.status, "completed");

        const cancelledSlow = await alice.cancel(slowCreated.task.taskId);
        await slowSettled.promise;
        assert.equal(isSlowAborted, true);
        assert.equal(cancelledSlow.taskId, slowCreated.task.taskId);
        assert.equal(cancelledSlow.status, "cancelled");

        // Repeated cancel of an already-cancelled task returns the durable cancelled task against the pinned SDK.
        const repeatedCancel = await alice.cancel(slowCreated.task.taskId);
        assert.deepEqual(repeatedCancel, cancelledSlow);

        // The live primary owner connection was never replaced or disrupted and can also be wrapped directly.
        assert.equal(service.snapshot().activeConnections, 1);
        const attached = createCommandsServiceTaskSessionFromClient(seedClient);
        assert.equal((await attached.get(slowCreated.task.taskId)).status, "cancelled");
        assert.equal((await attached.cancel(slowCreated.task.taskId)).status, "cancelled");

        // An operator session never sees a separate local agent session's tasks in the same role+workspace.
        const admission = readLocalAdmission(fixture.codexHome);
        assert.ok(admission);
        const localToken = issueCommandsServiceGrantToken(
            SERVICE_SECRET,
            {
                role: "worker",
                workspace: fixture.workspace,
                workspaceId: null,
                commandProfile: null,
                catalogueRevision: CATALOGUE_DIGEST,
                origin: {
                    kind: "local",
                    grant: issueSessionGrant(admission.secret, {
                        role: "worker",
                        workspace: fixture.workspace,
                        session: "agent-session-1"
                    })
                },
                generation: fixture.hostState.generation,
                expiresAt: Date.now() + 30_000
            },
            authority
        );
        const localTransport = new CommandsServiceClientTransport({ socketPath: fixture.socketPath, token: localToken });
        const localClient = new Client({ name: "local-agent", version: "1.0.0" });
        await localClient.connect(localTransport);
        const localCreated = await localClient.request(
            { method: "tools/call", params: { name: "test", arguments: {}, task: {} } },
            CreateTaskResultSchema
        );
        await localClient.close();
        await localTransport.close();
        await assert.rejects(alice.get(localCreated.task.taskId), /not found/u);

        // Revoking grants causes the real service to reject the adapter fail-closed.
        isGrantActive = false;
        await assert.rejects(alice.list());
    }
);

test("forTransportContext fails closed on forged, expired, foreign, or conflicting transport credentials and falls back to operator only with no transport context", async (t) => {
    const fixture = createFixtureEnvironment();
    t.after(fixture.cleanup);
    const now = Date.now();
    const admission = readLocalAdmission(fixture.codexHome);
    assert.ok(admission);
    const scope = createScopeFixture(fixture.root, fixture.workspace, "worker");
    const authority = createCommandsServiceOriginAuthority({
        repositoryRoot: fixture.repositoryRoot,
        home: fixture.home,
        codexHome: fixture.codexHome,
        catalogueWorkspace: fixture.workspace
    });

    const recordedTokens: string[] = [];
    const adapter = createCommandsServiceTaskAdapter(
        {
            repositoryRoot: fixture.repositoryRoot,
            home: fixture.home,
            codexHome: fixture.codexHome,
            catalogueWorkspace: fixture.workspace
        },
        {
            readHostState: () => fixture.hostState,
            readHostSecret: () => SERVICE_SECRET,
            resolveScope: () => scope,
            now: () => now,
            connectClient: async (connection): Promise<CommandsServiceTaskClient> => {
                recordedTokens.push(connection.token);
                return {
                    request: async (_request, schema) => schema.parse({ _meta: {}, tasks: [] }),
                    close: async () => {}
                };
            }
        }
    );

    const validLocalGrant = issueSessionGrant(admission.secret, { role: "worker", workspace: fixture.workspace, session: "local-session-1" }, now);
    const expiredLocalGrant = issueSessionGrant(
        admission.secret,
        { role: "worker", workspace: fixture.workspace, session: "local-session-expired" },
        now - 60_000,
        1000
    );
    const foreignRoleGrant = issueSessionGrant(
        admission.secret,
        { role: "orchestrator", workspace: fixture.workspace, session: "local-session-role" },
        now
    );
    const foreignWorkspaceGrant = issueSessionGrant(
        admission.secret,
        { role: "worker", workspace: fixture.secondWorkspace, session: "local-session-ws" },
        now
    );

    // Forged, expired, foreign-role, foreign-workspace, and conflicting credentials fail closed (never fall back to operator).
    await assert.rejects(
        adapter
            .forTransportContext({
                role: "worker",
                workspace: fixture.workspace,
                actor: "cli:operator",
                metadata: { [SESSION_GRANT_META_KEY]: "forged-grant" }
            })
            .list(),
        /valid "autodev\/grant" session grant/u
    );
    await assert.rejects(
        adapter
            .forTransportContext({
                role: "worker",
                workspace: fixture.workspace,
                actor: "cli:operator",
                metadata: { [SESSION_GRANT_META_KEY]: expiredLocalGrant }
            })
            .list(),
        /valid "autodev\/grant" session grant/u
    );
    await assert.rejects(
        adapter
            .forTransportContext({
                role: "worker",
                workspace: fixture.workspace,
                actor: "cli:operator",
                metadata: { [SESSION_GRANT_META_KEY]: foreignRoleGrant }
            })
            .list(),
        /does not match/u
    );
    await assert.rejects(
        adapter
            .forTransportContext({
                role: "worker",
                workspace: fixture.workspace,
                actor: "cli:operator",
                metadata: { [SESSION_GRANT_META_KEY]: foreignWorkspaceGrant }
            })
            .list(),
        /does not match/u
    );
    await assert.rejects(
        adapter
            .forTransportContext({
                role: "worker",
                workspace: fixture.workspace,
                actor: "cli:operator",
                metadata: { [SESSION_GRANT_META_KEY]: validLocalGrant, "openai/session": "conv-conflict" }
            })
            .list(),
        /both local and external/u
    );
    await assert.rejects(
        adapter
            .forTransportContext({
                role: "worker",
                workspace: fixture.workspace,
                actor: "cli:operator",
                metadata: { "openai/session": " ".repeat(3) }
            })
            .list(),
        /invalid "openai\/session"/u
    );
    await assert.rejects(
        adapter
            .forTransportContext({
                role: "worker",
                workspace: fixture.workspace,
                actor: "cli:operator",
                metadata: { "openai/session": "unadmitted-conversation" }
            })
            .list(),
        /unavailable, expired, or revoked/u
    );

    // Admitted external binding for a different workspace fails closed.
    admitExternalWorkspaceLocked({
        codexHome: fixture.codexHome,
        env: { HOME: fixture.home, CODEX_HOME: fixture.codexHome },
        conversationKey: chatgptConversationDigest("conv-other-workspace"),
        role: "worker",
        workspace: fixture.secondWorkspace,
        admittedBy: "fixture-operator"
    });
    await assert.rejects(
        adapter
            .forTransportContext({
                role: "worker",
                workspace: fixture.workspace,
                actor: "cli:operator",
                metadata: { "openai/session": "conv-other-workspace" }
            })
            .list(),
        /does not match/u
    );

    // No transport context without an operator actor fails closed.
    await assert.rejects(
        adapter.forTransportContext({ role: "worker", workspace: fixture.workspace, metadata: {} }).list(),
        /requires an operator actor/u
    );
    assert.equal(recordedTokens.length, 0, "fail-closed checks must reject before opening any connection");

    // No transport context with a valid operator actor binds to { kind: "operator", actor }.
    await adapter.forTransportContext({ role: "worker", workspace: fixture.workspace, actor: "cli:operator", metadata: {} }).list();
    assert.equal(recordedTokens.length, 1);
    const expectedOperatorToken = issueCommandsServiceGrantToken(
        SERVICE_SECRET,
        {
            role: "worker",
            workspace: fixture.workspace,
            workspaceId: null,
            commandProfile: null,
            catalogueRevision: CATALOGUE_DIGEST,
            origin: { kind: "operator", actor: "cli:operator" },
            generation: fixture.hostState.generation,
            taskLifecycleOnly: true,
            expiresAt: now + DEFAULT_OPERATOR_GRANT_TTL_MS
        },
        authority,
        now
    );
    assert.equal(recordedTokens[0], expectedOperatorToken);
});

test(
    "forTransportContext rejoins live local and external SessionState owners with taskLifecycleOnly and enforces foreign isolation and revocation",
    { timeout: 10_000 },
    async (t) => {
        const fixture = createFixtureEnvironment();
        t.after(fixture.cleanup);
        const admission = readLocalAdmission(fixture.codexHome);
        assert.ok(admission);
        const scope = createScopeFixture(fixture.root, fixture.workspace, "worker", () => true, {
            test: { executable: "printf", args: ["%s", "same-owner"], timeoutMs: 5000 },
            lint: { executable: "node", args: ["-e", "setTimeout(() => {}, 60_000);"], timeoutMs: 30_000 }
        });

        const scheduler = new CommandScheduler();
        const slowStarted = Promise.withResolvers<void>();
        const slowSettled = Promise.withResolvers<void>();
        t.mock.method(scheduler, "submit", async (request: ScheduledCommand) => {
            if (request.commandId === "test") {
                return {
                    cleanupVerified: true,
                    result: {
                        commandId: "test",
                        status: "succeeded" as const,
                        exitCode: 0,
                        durationMs: 1,
                        stdout: "same-owner",
                        stderr: "",
                        outputTruncated: false
                    }
                };
            }
            slowStarted.resolve();
            if (!request.signal.aborted) await once(request.signal, "abort");
            slowSettled.resolve();
            return {
                cleanupVerified: true,
                result: {
                    commandId: request.commandId,
                    status: "cancelled" as const,
                    exitCode: null,
                    durationMs: 1,
                    stdout: "",
                    stderr: "",
                    outputTruncated: false
                }
            };
        });

        const service = await startRuntimeCommandsService({
            codexHome: fixture.codexHome,
            originContext: {
                repositoryRoot: fixture.repositoryRoot,
                home: fixture.home,
                catalogueWorkspace: fixture.workspace
            },
            socketPath: fixture.socketPath,
            secret: SERVICE_SECRET,
            scheduler,
            resolveScope: () => scope,
            isGrantCurrent: () => true
        });
        t.after(async () => {
            await service.close();
        });

        const authority = createCommandsServiceOriginAuthority({
            repositoryRoot: fixture.repositoryRoot,
            home: fixture.home,
            codexHome: fixture.codexHome,
            catalogueWorkspace: fixture.workspace
        });
        const adapter = createCommandsServiceTaskAdapter(
            {
                repositoryRoot: fixture.repositoryRoot,
                home: fixture.home,
                codexHome: fixture.codexHome,
                catalogueWorkspace: fixture.workspace
            },
            {
                readHostState: () => fixture.hostState,
                readHostSecret: () => SERVICE_SECRET,
                resolveScope: () => scope
            }
        );

        // 1. Live local owner creates tasks and stays connected while forTransportContext rejoins via SESSION_GRANT_META_KEY.
        const localGrant = issueSessionGrant(admission.secret, { role: "worker", workspace: fixture.workspace, session: "local-owner-1" });
        const foreignLocalGrant = issueSessionGrant(admission.secret, { role: "worker", workspace: fixture.workspace, session: "local-owner-2" });
        const localToken = issueCommandsServiceGrantToken(
            SERVICE_SECRET,
            {
                role: "worker",
                workspace: fixture.workspace,
                workspaceId: null,
                commandProfile: null,
                catalogueRevision: CATALOGUE_DIGEST,
                origin: { kind: "local", grant: localGrant },
                generation: fixture.hostState.generation,
                expiresAt: Date.now() + 30_000
            },
            authority
        );
        const localTransport = new CommandsServiceClientTransport({ socketPath: fixture.socketPath, token: localToken });
        const localClient = new Client({ name: "local-owner", version: "1.0.0" });
        await localClient.connect(localTransport);
        t.after(async () => {
            await localClient.close();
            await localTransport.close();
        });
        const localQuick = await localClient.request(
            { method: "tools/call", params: { name: "test", arguments: {}, task: {} } },
            CreateTaskResultSchema
        );
        const localSlow = await localClient.request(
            { method: "tools/call", params: { name: "lint", arguments: {}, task: {} } },
            CreateTaskResultSchema
        );
        await slowStarted.promise;
        assert.equal(service.snapshot().activeConnections, 1);

        const localLifecycle = adapter.forTransportContext({
            role: "worker",
            workspace: fixture.workspace,
            metadata: { [SESSION_GRANT_META_KEY]: localGrant }
        });
        const foreignLocalLifecycle = adapter.forTransportContext({
            role: "worker",
            workspace: fixture.workspace,
            metadata: { [SESSION_GRANT_META_KEY]: foreignLocalGrant }
        });
        const operatorLifecycle = adapter.forTransportContext({
            role: "worker",
            workspace: fixture.workspace,
            actor: "cli:operator"
        });

        assert.deepEqual(
            new Set((await localLifecycle.list()).tasks.map((task) => task.taskId)),
            new Set([localQuick.task.taskId, localSlow.task.taskId])
        );
        assert.equal((await localLifecycle.get(localQuick.task.taskId)).taskId, localQuick.task.taskId);
        assert.match(JSON.stringify((await localLifecycle.result(localQuick.task.taskId)).content), /same-owner/u);
        assert.equal((await localLifecycle.cancel(localSlow.task.taskId)).status, "cancelled");
        await slowSettled.promise;
        assert.equal(service.snapshot().activeConnections, 1);

        // Foreign local session and pure operator session have zero visibility into local-owner-1's tasks.
        assert.deepEqual((await foreignLocalLifecycle.list()).tasks, []);
        await assert.rejects(foreignLocalLifecycle.get(localQuick.task.taskId), /not found/u);
        assert.deepEqual((await operatorLifecycle.list()).tasks, []);
        await assert.rejects(operatorLifecycle.get(localQuick.task.taskId), /not found/u);

        // 2. Live external ChatGPT owner creates a task; forTransportContext rejoins via "openai/session" and fails closed on revocation.
        const conversationOne = "chatgpt-conv-1";
        const conversationTwo = "chatgpt-conv-2";
        const conversationOneKey = chatgptConversationDigest(conversationOne);
        const conversationTwoKey = chatgptConversationDigest(conversationTwo);
        const bindingOne = admitExternalWorkspaceLocked({
            codexHome: fixture.codexHome,
            env: { HOME: fixture.home, CODEX_HOME: fixture.codexHome },
            conversationKey: conversationOneKey,
            role: "worker",
            workspace: fixture.workspace,
            admittedBy: "fixture-operator"
        }).binding;
        admitExternalWorkspaceLocked({
            codexHome: fixture.codexHome,
            env: { HOME: fixture.home, CODEX_HOME: fixture.codexHome },
            conversationKey: conversationTwoKey,
            role: "worker",
            workspace: fixture.workspace,
            admittedBy: "fixture-operator"
        });

        const externalToken = issueCommandsServiceGrantToken(
            SERVICE_SECRET,
            {
                role: "worker",
                workspace: fixture.workspace,
                workspaceId: null,
                commandProfile: null,
                catalogueRevision: CATALOGUE_DIGEST,
                origin: { kind: "external", conversationKey: conversationOneKey, session: bindingOne.session },
                generation: fixture.hostState.generation,
                expiresAt: Date.now() + 30_000
            },
            authority
        );
        const externalTransport = new CommandsServiceClientTransport({ socketPath: fixture.socketPath, token: externalToken });
        const externalClient = new Client({ name: "external-owner", version: "1.0.0" });
        await externalClient.connect(externalTransport);
        t.after(async () => {
            await externalClient.close();
            await externalTransport.close();
        });
        const externalQuick = await externalClient.request(
            { method: "tools/call", params: { name: "test", arguments: {}, task: {} } },
            CreateTaskResultSchema
        );
        assert.equal(service.snapshot().activeConnections, 2);

        const externalLifecycle = adapter.forTransportContext({
            role: "worker",
            workspace: fixture.workspace,
            actor: "cli:operator",
            metadata: { "openai/session": conversationOne }
        });
        const foreignExternalLifecycle = adapter.forTransportContext({
            role: "worker",
            workspace: fixture.workspace,
            metadata: { "openai/session": conversationTwo }
        });

        assert.deepEqual(
            (await externalLifecycle.list()).tasks.map((task) => task.taskId),
            [externalQuick.task.taskId]
        );
        assert.equal((await externalLifecycle.get(externalQuick.task.taskId)).taskId, externalQuick.task.taskId);
        assert.match(JSON.stringify((await externalLifecycle.result(externalQuick.task.taskId)).content), /same-owner/u);
        assert.equal((await externalLifecycle.cancel(externalQuick.task.taskId)).status, "completed");

        // Foreign external conversation cannot observe conversationOne's task.
        assert.deepEqual((await foreignExternalLifecycle.list()).tasks, []);
        await assert.rejects(foreignExternalLifecycle.get(externalQuick.task.taskId), /not found/u);

        // Revoking the external binding fails closed on the next call (never falls back to operator).
        assert.equal(
            revokeExternalWorkspaceLocked({ codexHome: fixture.codexHome, conversationKey: conversationOneKey, role: "worker" }).revoked,
            true
        );
        await assert.rejects(externalLifecycle.list(), /unavailable, expired, or revoked/u);
    }
);
