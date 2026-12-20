import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema, CancelTaskResultSchema, CreateTaskResultSchema, ListTasksResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { CommandScheduler, type ScheduledCommand } from "../src/mcp/command-scheduler.ts";
import { parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { commandWorkspaceKey } from "../src/mcp/commands-execution.ts";
import type { ResolvedCommandsScope } from "../src/mcp/commands-main.ts";
import {
    type CommandsServiceGrantInput,
    issueCommandsServiceGrantToken,
    startRuntimeCommandsService,
    verifyCommandsServiceGrantToken
} from "../src/mcp/commands-service.ts";
import { CommandsServiceClientTransport } from "../src/mcp/commands-service-transport.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";

const secret = "a".repeat(64);
const digest = "b".repeat(64);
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
        scripts: new Map(),
        currentScripts: () => new Map(),
        scopedCommands: new Map(),
        currentScopedCommands: () => new Map(),
        startPostSettle: () => {
            throw new Error("No post-settle action is configured in this fixture.");
        }
    };
}

function grant(scope: ResolvedCommandsScope, sessionId: string, expiresAt = Date.now() + 60_000): CommandsServiceGrantInput {
    return {
        role: scope.role,
        workspace: scope.workspace,
        workspaceId: scope.workspaceId,
        commandProfile: scope.commandProfile,
        catalogueRevision: scope.digest,
        sessionId,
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

    let scopeResolutions = 0;
    const service = await startRuntimeCommandsService({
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
    const token = issueCommandsServiceGrantToken(secret, grant(scope, sessionId));
    const forged = clientFor(socketPath, "forged-token");
    await assert.rejects(forged.client.connect(forged.transport));
    await forged.transport.close();

    const revokedToken = issueCommandsServiceGrantToken(secret, {
        ...grant(scope, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        generation: "generation-revoked"
    });
    const revoked = clientFor(socketPath, revokedToken);
    await assert.rejects(revoked.client.connect(revoked.transport));
    await revoked.transport.close();

    const expiredToken = issueCommandsServiceGrantToken(secret, grant(scope, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 5000), 0);
    assert.equal(verifyCommandsServiceGrantToken(secret, expiredToken, 5000), null);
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

    const foreignToken = issueCommandsServiceGrantToken(secret, grant(scope, "fedcba9876543210fedcba9876543210"));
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
    assert.equal(service.snapshot().retainedSessions, 2);
    assert.equal(scopeResolutions, 3);
});
