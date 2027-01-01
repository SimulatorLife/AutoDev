/**
Real-service integration test for canonical Commands execution lifecycle
operations (`execution_get`, `execution_result`, `execution_list`,
`execution_cancel`) across CLI, HTTP, and MCP surfaces.

Uses the real `startRuntimeCommandsService`, real `CommandsServiceClientTransport`,
real `createCommandsServiceTaskAdapter`, canonical `createCommandExecutionTaskOperations`,
and real child-process commands isolated under `createShortTemporaryDirectory`.
*/
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { type CallToolResult, CreateTaskResultSchema, type Task } from "@modelcontextprotocol/sdk/types.js";

import { isRecordedProcessAlive } from "../src/mcp/command-process-tree.ts";
import { parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { commandWorkspaceKey } from "../src/mcp/commands-execution.ts";
import type { ResolvedCommandsScope } from "../src/mcp/commands-main.ts";
import { issueCommandsServiceGrantToken, startRuntimeCommandsService } from "../src/mcp/commands-service.ts";
import { createCommandsServiceOriginAuthority } from "../src/mcp/commands-service-origin.ts";
import { CommandsServiceClientTransport } from "../src/mcp/commands-service-transport.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { createCommandExecutionTaskOperations } from "../src/operations/command-execution-tasks.ts";
import { COMMANDS_SERVICE_HOST_LABEL, type CommandsServiceHostState } from "../src/platform/commands-service-host.ts";
import { type CommandsServiceTaskClient, createCommandsServiceTaskAdapter } from "../src/platform/commands-service-task-adapter.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";

const SERVICE_SECRET = "a".repeat(64);
const CATALOGUE_DIGEST = "sha256:" + "b".repeat(64);
const MCP_PROTOCOL_VERSION = "2026-07-28";
const MCP_CLIENT_METADATA = {
    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "autodev-real-service-tests", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {}
};

function mcpRequest(parameters: Record<string, unknown>, id: number): Request {
    const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        "mcp-method": "tools/call"
    };
    if (typeof parameters.name === "string") headers["mcp-name"] = parameters.name;
    return new Request("http://autodev.test/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { ...parameters, _meta: MCP_CLIENT_METADATA }
        })
    });
}

async function captureCli(
    cli: ReturnType<typeof createCommandExecutionTaskOperations>,
    argv: string[]
): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    let exitCode: number | undefined;
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
        await cli.serve(argv, {
            exit: (code) => {
                exitCode = code;
            },
            stdout: (chunk) => {
                chunks.push(chunk);
            }
        });
        return { output: chunks.join(""), status: exitCode ?? process.exitCode ?? 0 };
    } finally {
        process.exitCode = previousExitCode;
    }
}

function cliData(output: string): unknown {
    const envelope = JSON.parse(output) as { readonly ok?: boolean; readonly data?: unknown };
    return envelope.ok === true ? envelope.data : envelope;
}

function httpData(body: unknown): unknown {
    assert.ok(body && typeof body === "object" && "data" in body, "HTTP surface must return canonical data envelope");
    return (body as { readonly data: unknown }).data;
}

function mcpData(body: unknown): unknown {
    const result = (
        body as {
            readonly result?: {
                readonly structuredContent?: unknown;
                readonly content?: readonly { readonly type?: string; readonly text?: string }[];
            };
        }
    ).result;
    assert.ok(result, "MCP surface must return a tool result");
    if (result.structuredContent !== undefined) return result.structuredContent;
    const text = result.content?.find((entry) => entry.type === "text")?.text;
    assert.ok(text, "MCP tool result must carry textual data");
    return JSON.parse(text) as unknown;
}

function createRealProcessScope(root: string): ResolvedCommandsScope {
    const workspace = path.join(root, "workspace");
    const scratch = path.join(root, "scratch");
    const cache = path.join(root, "cache");
    const runDirectory = path.join(root, "run");
    for (const directory of [workspace, scratch, cache, runDirectory]) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    const node = realpathSync(process.execPath);
    const nodeDirectory = path.dirname(node);

    const emitScript = [
        'const fs = require("node:fs");',
        String.raw`fs.appendFileSync("launches.log", String(process.pid) + "\n");`,
        String.raw`process.stdout.write("real-stdout-payload\n");`,
        String.raw`process.stderr.write("real-stderr-payload\n");`
    ].join(" ");

    const waitForCancelScript = [
        'const fs = require("node:fs");',
        'fs.writeFileSync("cancel-target.pid", String(process.pid));',
        "setInterval(() => {}, 1000);"
    ].join(" ");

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
            toolchainRoots: [nodeDirectory, path.dirname(nodeDirectory)],
            executables: { node }
        },
        catalogue: parseCommandCatalogue({
            version: 1,
            commands: {
                test: {
                    description: "Real child-process stdout/stderr/launch fixture",
                    executable: "node",
                    args: ["-e", emitScript],
                    parameters: {},
                    timeoutMs: 15_000,
                    executionClass: "workspace_mutation",
                    concurrency: "exclusive"
                },
                lint: {
                    description: "Real child-process cancellable wait fixture",
                    executable: "node",
                    args: ["-e", waitForCancelScript],
                    parameters: {},
                    timeoutMs: 30_000,
                    executionClass: "workspace_mutation",
                    concurrency: "exclusive"
                }
            }
        }),
        digest: CATALOGUE_DIGEST,
        isAuthorized: () => true,
        workspaceKey: commandWorkspaceKey(workspace),
        runDirectory,
        taskDirectory: path.join(runDirectory, "tasks"),
        currentScripts: () => new Map(),
        scopedCommands: new Map(),
        currentScopedCommands: () => new Map(),
        refusePostSettle: () => Promise.resolve(null),
        startPostSettle: () => {
            throw new Error("No post-settle action is configured in this fixture.");
        }
    };
}

function readLaunchCount(workspace: string): number {
    const file = path.join(workspace, "launches.log");
    if (!existsSync(file)) return 0;
    return readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0).length;
}

test(
    "canonical execution_get/result/list/cancel exercise real child processes across CLI, HTTP, and MCP with lost-reply recovery, intentional rerun, and active cancel",
    { timeout: 30_000 },
    async (t) => {
        const root = realpathSync(createShortTemporaryDirectory("ad-exec-", Buffer.byteLength("/commands.sock")));
        t.after(() => rmSync(root, { recursive: true, force: true }));

        const home = path.join(root, "home");
        const codexHome = path.join(root, "codex");
        const repositoryRoot = path.join(root, "repo");
        for (const directory of [home, codexHome, repositoryRoot]) {
            mkdirSync(directory, { recursive: true, mode: 0o700 });
        }
        ensureLocalAdmission(codexHome);
        const scope = createRealProcessScope(root);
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
            generation: "gen-real-service-1",
            servicePath: "/usr/bin:/bin",
            logDirectory: path.join(codexHome, "commands-service", "logs")
        };

        const service = await startRuntimeCommandsService({
            codexHome,
            originContext: {
                repositoryRoot,
                home,
                catalogueWorkspace: scope.workspace
            },
            socketPath,
            secret: SERVICE_SECRET,
            resolveScope: () => scope,
            isGrantCurrent: () => true
        });
        t.after(async () => {
            await service.close();
        });

        const authority = createCommandsServiceOriginAuthority({
            repositoryRoot,
            home,
            codexHome,
            catalogueWorkspace: scope.workspace
        });

        // Open a real primary owner connection for operator:alice and keep it live
        // while the adapter serves CLI, HTTP, and MCP operations via taskLifecycleOnly.
        const ownerToken = issueCommandsServiceGrantToken(
            SERVICE_SECRET,
            {
                role: "worker",
                workspace: scope.workspace,
                workspaceId: null,
                commandProfile: null,
                catalogueRevision: CATALOGUE_DIGEST,
                origin: { kind: "operator", actor: "operator:alice" },
                generation: hostState.generation,
                expiresAt: Date.now() + 30_000
            },
            authority
        );
        const ownerTransport = new CommandsServiceClientTransport({ socketPath, token: ownerToken });
        const ownerClient = new Client({ name: "real-service-owner", version: "1.0.0" });
        await ownerClient.connect(ownerTransport);
        t.after(async () => {
            await ownerClient.close();
            await ownerTransport.close();
        });

        let shouldDropNextResult = false;
        let droppedResultReplies = 0;

        const adapter = createCommandsServiceTaskAdapter(
            {
                repositoryRoot,
                home,
                codexHome,
                catalogueWorkspace: scope.workspace
            },
            {
                readHostState: () => hostState,
                readHostSecret: () => SERVICE_SECRET,
                resolveScope: () => scope,
                connectClient: async (connection): Promise<CommandsServiceTaskClient> => {
                    const transport = new CommandsServiceClientTransport({
                        socketPath: connection.socketPath,
                        token: connection.token
                    });
                    const client = new Client({ name: "real-service-adapter", version: "1.0.0" });
                    try {
                        await client.connect(transport);
                    } catch (error) {
                        await transport.close();
                        throw error;
                    }
                    return {
                        request: async (request, resultSchema, options) => {
                            const reply = await client.request(request, resultSchema, options);
                            if (shouldDropNextResult && request.method === "tasks/result") {
                                shouldDropNextResult = false;
                                droppedResultReplies += 1;
                                throw new Error("Injected lost tasks/result reply after service settlement.");
                            }
                            return reply;
                        },
                        close: async () => {
                            try {
                                await client.close();
                            } finally {
                                await transport.close();
                            }
                        }
                    };
                }
            }
        );

        const cli = createCommandExecutionTaskOperations(({ signal }) =>
            adapter.forScope({
                role: "worker",
                workspace: scope.workspace,
                actor: "operator:alice",
                ...(signal !== undefined && { signal })
            })
        );
        const foreignCli = createCommandExecutionTaskOperations(({ signal }) =>
            adapter.forScope({
                role: "worker",
                workspace: scope.workspace,
                actor: "operator:bob",
                ...(signal !== undefined && { signal })
            })
        );

        // 1. Launch the first real child-process command.
        const submissionStartedAt = performance.now();
        const firstCreated = await ownerClient.request(
            { method: "tools/call", params: { name: "test", arguments: {}, task: {} } },
            CreateTaskResultSchema
        );
        const submissionLatencyMs = performance.now() - submissionStartedAt;
        assert.ok(submissionLatencyMs < 10_000, `native task admission should return promptly (observed ${Math.round(submissionLatencyMs)}ms)`);
        const firstId = firstCreated.task.taskId;

        // Wait until the real child process completes via execution_get.
        const didFirstComplete = await didWaitForProbe(
            {
                probe: async () => {
                    const response = await cli.fetch(new Request(`http://autodev.test/execution_get?executionId=${firstId}`));
                    if (response.status !== 200) return false;
                    const task = httpData(await response.json()) as Task;
                    return task.status === "completed";
                },
                sleep: (ms) => delay(ms),
                intervalMs: 25
            },
            10_000
        );
        assert.equal(didFirstComplete, true, "first real child-process command must complete");
        assert.equal(readLaunchCount(scope.workspace), 1);

        // 2. Verify execution_get and execution_list across CLI, HTTP, and MCP.
        const getCli = await captureCli(cli, ["execution_get", "--execution-id", firstId, "--json"]);
        assert.equal(getCli.status, 0, getCli.output);
        const getHttp = await cli.fetch(new Request(`http://autodev.test/execution_get?executionId=${firstId}`));
        assert.equal(getHttp.status, 200);
        const getMcp = await cli.fetch(mcpRequest({ name: "execution_get", arguments: { executionId: firstId } }, 1));
        assert.equal(getMcp.status, 200);
        const firstTaskCli = cliData(getCli.output) as Task;
        assert.equal(firstTaskCli.taskId, firstId);
        assert.equal(firstTaskCli.status, "completed");
        assert.deepEqual(httpData(await getHttp.json()), firstTaskCli);
        assert.deepEqual(mcpData(await getMcp.json()), firstTaskCli);

        const listCli = await captureCli(cli, ["execution_list", "--json"]);
        assert.equal(listCli.status, 0, listCli.output);
        const listHttp = await cli.fetch(new Request("http://autodev.test/execution_list"));
        assert.equal(listHttp.status, 200);
        const listMcp = await cli.fetch(mcpRequest({ name: "execution_list", arguments: {} }, 2));
        assert.equal(listMcp.status, 200);
        assert.deepEqual(
            (cliData(listCli.output) as { readonly tasks: readonly Task[] }).tasks.map((task) => task.taskId),
            [firstId]
        );
        assert.deepEqual(httpData(await listHttp.json()), cliData(listCli.output));
        assert.deepEqual(mcpData(await listMcp.json()), cliData(listCli.output));

        // 3. Inject one deterministic lost tasks/result reply, then retry with the same executionId
        // across CLI, HTTP, and MCP and prove only one physical launch occurred.
        shouldDropNextResult = true;
        const droppedHttp = await cli.fetch(new Request(`http://autodev.test/execution_result?executionId=${firstId}`));
        assert.ok(droppedHttp.status >= 400, "lost tasks/result reply must surface as a transport/request failure");
        assert.equal(droppedResultReplies, 1);
        assert.equal(readLaunchCount(scope.workspace), 1, "lost reply must never trigger a second physical launch");

        const resultReadStartedAt = performance.now();
        const resultCli = await captureCli(cli, ["execution_result", "--execution-id", firstId, "--json"]);
        const resultRetryLatencyMs = performance.now() - resultReadStartedAt;
        assert.ok(
            resultRetryLatencyMs < 10_000,
            `settled result retrieval should return promptly after reply loss (observed ${Math.round(resultRetryLatencyMs)}ms)`
        );
        assert.equal(resultCli.status, 0, resultCli.output);
        const resultHttp = await cli.fetch(new Request(`http://autodev.test/execution_result?executionId=${firstId}`));
        assert.equal(resultHttp.status, 200);
        const resultMcp = await cli.fetch(mcpRequest({ name: "execution_result", arguments: { executionId: firstId } }, 3));
        assert.equal(resultMcp.status, 200);

        const firstResult = cliData(resultCli.output) as CallToolResult;
        assert.deepEqual(httpData(await resultHttp.json()), firstResult);
        assert.deepEqual(mcpData(await resultMcp.json()), firstResult);
        assert.equal(firstResult.isError, false);
        const firstStructured = firstResult.structuredContent as {
            readonly commandId?: string;
            readonly status?: string;
            readonly exitCode?: number | null;
            readonly stdout?: string;
            readonly stderr?: string;
            readonly cleanupVerified?: boolean;
        };
        assert.equal(firstStructured.commandId, "test");
        assert.equal(firstStructured.status, "succeeded");
        assert.equal(firstStructured.exitCode, 0);
        assert.match(firstStructured.stdout ?? "", /real-stdout-payload/u);
        assert.match(firstStructured.stderr ?? "", /real-stderr-payload/u);
        assert.equal(firstStructured.cleanupVerified, true);
        assert.equal(readLaunchCount(scope.workspace), 1, "retrying execution_result across all surfaces must keep launch count at 1");

        // A different authenticated actor cannot retrieve Alice's execution through the canonical HTTP surface.
        const foreignRead = await foreignCli.fetch(new Request(`http://autodev.test/execution_get?executionId=${firstId}`));
        assert.ok(foreignRead.status >= 400, "foreign actor must not observe another operator's execution");
        assert.equal(readLaunchCount(scope.workspace), 1, "a refused foreign read must not start a process");

        // 4. Intentional fresh run produces a distinct taskId and exactly a second physical launch.
        const secondCreated = await ownerClient.request(
            { method: "tools/call", params: { name: "test", arguments: {}, task: {} } },
            CreateTaskResultSchema
        );
        const secondId = secondCreated.task.taskId;
        assert.notEqual(secondId, firstId, "an intentional fresh run must receive a distinct executionId");

        const didSecondComplete = await didWaitForProbe(
            {
                probe: async () => {
                    const response = await cli.fetch(new Request(`http://autodev.test/execution_get?executionId=${secondId}`));
                    if (response.status !== 200) return false;
                    return (httpData(await response.json()) as Task).status === "completed";
                },
                sleep: (ms) => delay(ms),
                intervalMs: 25
            },
            10_000
        );
        assert.equal(didSecondComplete, true, "second intentional run must complete");
        assert.equal(readLaunchCount(scope.workspace), 2, "intentional fresh run must execute exactly a second physical launch");

        const secondResultHttp = await cli.fetch(new Request(`http://autodev.test/execution_result?executionId=${secondId}`));
        assert.equal(secondResultHttp.status, 200);
        const secondResult = httpData(await secondResultHttp.json()) as CallToolResult;
        assert.equal((secondResult.structuredContent as { readonly exitCode?: number | null }).exitCode, 0);
        assert.match((secondResult.structuredContent as { readonly stdout?: string }).stdout ?? "", /real-stdout-payload/u);

        // 5. Launch an in-progress real child process, cancel it via canonical execution_cancel,
        // and verify cleanup, bounded latency, and idempotent repeated cancellation.
        const cancelTargetPidFile = path.join(scope.workspace, "cancel-target.pid");
        const cancellableCreated = await ownerClient.request(
            { method: "tools/call", params: { name: "lint", arguments: {}, task: {} } },
            CreateTaskResultSchema
        );
        const cancelId = cancellableCreated.task.taskId;

        const didCancellableStart = await didWaitForProbe(
            {
                probe: () => Promise.resolve(existsSync(cancelTargetPidFile)),
                sleep: (ms) => delay(ms),
                intervalMs: 25
            },
            10_000
        );
        assert.equal(didCancellableStart, true, "cancellable real child process must start and write its PID");
        const childPid = Number(readFileSync(cancelTargetPidFile, "utf8").trim());
        assert.ok(Number.isSafeInteger(childPid) && childPid > 0);
        assert.equal(isRecordedProcessAlive(childPid), true, "cancellable child process must be alive before cancellation");

        const cancelStartedAt = performance.now();
        const cancelCli = await captureCli(cli, ["execution_cancel", "--execution-id", cancelId, "--json"]);
        const cancelLatencyMs = performance.now() - cancelStartedAt;
        assert.equal(cancelCli.status, 0, cancelCli.output);
        assert.ok(cancelLatencyMs < 10_000, `cancellation should settle promptly (observed ${Math.round(cancelLatencyMs)}ms)`);

        const cancelledTask = cliData(cancelCli.output) as Task;
        assert.equal(cancelledTask.taskId, cancelId);
        assert.equal(cancelledTask.status, "cancelled");
        assert.equal(isRecordedProcessAlive(childPid), false, "cancelled child process must be terminated before cancel returns");

        // Repeated execution_cancel through MCP is idempotent and returns the same terminal task.
        const cancelMcp = await cli.fetch(mcpRequest({ name: "execution_cancel", arguments: { executionId: cancelId } }, 4));
        assert.equal(cancelMcp.status, 200);
        assert.deepEqual(mcpData(await cancelMcp.json()), cancelledTask);
        const cancelHttp = await cli.fetch(new Request(`http://autodev.test/execution_cancel?executionId=${cancelId}`));
        assert.equal(cancelHttp.status, 200);
        assert.deepEqual(httpData(await cancelHttp.json()), cancelledTask);

        // execution_result for the cancelled task reports verified cleanup.
        const cancelResultHttp = await cli.fetch(new Request(`http://autodev.test/execution_result?executionId=${cancelId}`));
        assert.equal(cancelResultHttp.status, 200);
        const cancelResult = httpData(await cancelResultHttp.json()) as CallToolResult;
        assert.equal((cancelResult.structuredContent as { readonly status?: string }).status, "cancelled");
        assert.equal((cancelResult.structuredContent as { readonly cleanupVerified?: boolean }).cleanupVerified, true);

        // execution_list reflects all three distinct executions owned by this session.
        const finalList = await cli.fetch(new Request("http://autodev.test/execution_list"));
        assert.equal(finalList.status, 200);
        const finalPage = httpData(await finalList.json()) as { readonly tasks: readonly Task[] };
        assert.deepEqual(new Set(finalPage.tasks.map((task) => task.taskId)), new Set([firstId, secondId, cancelId]));
        t.diagnostic(
            [
                "real Commands task lifecycle:",
                `submission=${submissionLatencyMs.toFixed(1)}ms`,
                `resultRetry=${resultRetryLatencyMs.toFixed(1)}ms`,
                `cancel=${cancelLatencyMs.toFixed(1)}ms`,
                `physicalLaunches=${readLaunchCount(scope.workspace)}`
            ].join(" ")
        );
    }
);
