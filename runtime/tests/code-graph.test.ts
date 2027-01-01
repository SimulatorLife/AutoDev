import assert from "node:assert/strict";
import { type ChildProcess, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { startCodeGraphServer } from "../src/mcp/code-graph-server.ts";
import { codeGraphCacheRoot, CodeGraphCallError, CodeGraphService } from "../src/mcp/code-graph-service.ts";
import { isRecordedProcessAlive } from "../src/mcp/command-process-tree.ts";
import { compareStrings } from "../src/shared/sorting.ts";

/**
A small TypeScript workspace with a two-hop call chain and an import chain:
`main.ts` -> `service.ts` -> `util.ts`.
*/
function fixtureWorkspace(t: TestContext): { readonly root: string; readonly environment: NodeJS.ProcessEnv } {
    const temporary = mkdtempSync(path.join(tmpdir(), "autodev-code-graph-"));
    const base = realpathSync(temporary);
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const root = path.join(base, "workspace");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "util.ts"), "export function normalize(value: string): string {\n    return value.trim();\n}\n");
    writeFileSync(
        path.join(root, "src", "service.ts"),
        'import { normalize } from "./util.ts";\n\nexport function start(name: string): string {\n    return normalize(name);\n}\n'
    );
    writeFileSync(
        path.join(root, "src", "main.ts"),
        'import { start } from "./service.ts";\n\nexport function main(): string {\n    return start(" app ");\n}\n'
    );
    assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: root }).status, 0);
    const home = path.join(base, "home");
    mkdirSync(home);
    return { root, environment: { ...process.env, HOME: home, AUTODEV_HOME: path.join(base, "autodev") } };
}

interface CallerEntry {
    readonly symbol: { readonly name: string };
}

interface CallAnswer {
    readonly freshness: { readonly state: string };
    readonly entries: readonly CallerEntry[];
}

function names(answer: unknown): string[] {
    return (answer as CallAnswer).entries.map((entry) => entry.symbol.name).sort(compareStrings);
}

async function settledCallers(service: CodeGraphService, root: string, symbol: string, depth = 1): Promise<string[]> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
        const answer = (await service.call(root, "find_callers", { symbol, depth })) as CallAnswer;
        if (answer.freshness.state === "fresh") return names(answer);
        await delay(250);
    }
    throw new Error("the code graph did not settle on a fresh snapshot");
}

/**
The service's running engine process, or undefined when it has none. With a
signal, the engine is sent it first.
*/
function enginePid(service: CodeGraphService, signal?: NodeJS.Signals): number | undefined {
    const engine = engineProcess(service);
    if (signal) engine?.kill(signal);
    return engine?.pid;
}

function engineProcess(service: CodeGraphService): ChildProcess | undefined {
    return (service as unknown as { readonly worker: ChildProcess | undefined }).worker;
}

async function waitUntil(isDone: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
        if (isDone()) return;
        await delay(50);
    }
    throw new Error("the expected state was not reached");
}

test("structural queries answer transitive callers, symbols and import blast radius", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => service.close());

    assert.deepEqual(await settledCallers(service, root, "src/util.ts::normalize"), ["start"]);
    assert.deepEqual(await settledCallers(service, root, "src/util.ts::normalize", 2), ["main", "start"]);

    assert.match(JSON.stringify(await service.call(root, "find_symbols", { query: "start" })), /src\/service\.ts/u);

    const importers = await service.call(root, "file_dependencies", { file: "src/util.ts", direction: "importers", depth: 2 });
    const text = JSON.stringify(importers);
    assert.match(text, /src\/service\.ts/u);
    assert.match(text, /src\/main\.ts/u);

    // The index lives in AutoDev state, never in the workspace.
    const cacheRoot = codeGraphCacheRoot(environment);
    assert.equal(existsSync(cacheRoot), true, "the index is written into AutoDev state");
    assert.equal(cacheRoot.startsWith(root), false, "the index is never written into the workspace");
    assert.deepEqual(
        spawnSync("git", ["status", "--porcelain", "--ignored"], { cwd: root, encoding: "utf8" })
            .stdout.split("\n")
            .filter((line) => line && !line.includes("src/")),
        []
    );

    const status = (await service.call(root, "graph_status", {})) as { readonly state: string; readonly files: number };
    assert.equal(status.state, "ready");
    assert.equal(status.files, 3);
});

test("the graph follows created, renamed, edited and deleted files", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => service.close());
    const symbol = "src/util.ts::normalize";
    assert.deepEqual(await settledCallers(service, root, symbol), ["start"]);

    const probe = path.join(root, "src", "probe.ts");
    writeFileSync(probe, 'import { normalize } from "./util.ts";\n\nexport function probe(): string {\n    return normalize("x");\n}\n');
    assert.deepEqual(await settledCallers(service, root, symbol), ["probe", "start"]);

    renameSync(probe, path.join(root, "src", "renamed.ts"));
    writeFileSync(
        path.join(root, "src", "renamed.ts"),
        'import { normalize } from "./util.ts";\n\nexport function renamedProbe(): string {\n    return normalize("y");\n}\n'
    );
    assert.deepEqual(await settledCallers(service, root, symbol), ["renamedProbe", "start"]);

    rmSync(path.join(root, "src", "renamed.ts"));
    assert.deepEqual(await settledCallers(service, root, symbol), ["start"]);
});

test("one service keeps two workspaces' graphs apart", async (t) => {
    const first = fixtureWorkspace(t);
    const second = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment: first.environment, callDeadlineMs: 60_000 });
    t.after(() => service.close());
    const symbol = "src/util.ts::normalize";
    const probe = path.join(second.root, "src", "probe.ts");
    writeFileSync(probe, 'import { normalize } from "./util.ts";\n\nexport function onlySecond(): string {\n    return normalize("x");\n}\n');

    // The same paths and names exist in both, so only the workspace tells them apart.
    const [firstCallers, secondCallers] = await Promise.all([
        settledCallers(service, first.root, symbol),
        settledCallers(service, second.root, symbol)
    ]);
    assert.deepEqual(firstCallers, ["start"]);
    assert.deepEqual(secondCallers, ["onlySecond", "start"]);

    // An edit in one refreshes that one only.
    rmSync(probe);
    assert.deepEqual(await settledCallers(service, second.root, symbol), ["start"]);
    const answer = JSON.stringify(await service.call(first.root, "find_symbols", { query: "onlySecond" }));
    assert.doesNotMatch(answer, /probe\.ts/u);
    assert.equal(answer.includes(second.root), false);
});

test("arguments that leave the workspace or break the contract are refused as invalid", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => service.close());

    await assert.rejects(
        service.call(root, "file_dependencies", { file: "../../etc/hosts" }),
        (error: unknown) => error instanceof CodeGraphCallError && error.isInvalidArguments && /outside the admitted workspace/u.test(error.message)
    );
    await assert.rejects(
        service.call(root, "file_dependencies", { file: "src/util.ts", direction: "sideways" }),
        (error: unknown) => error instanceof CodeGraphCallError && error.isInvalidArguments
    );
    await assert.rejects(
        service.call(root, "find_callers", { symbol: "" }),
        (error: unknown) => error instanceof CodeGraphCallError && error.isInvalidArguments
    );
});

test("the home directory, its ancestors and the filesystem root are never indexed", async (t) => {
    const { environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment });
    t.after(() => service.close());
    for (const workspace of [environment.HOME!, path.dirname(environment.HOME!), "/"]) {
        await assert.rejects(service.call(workspace, "graph_status", {}), /not the home directory/u);
    }
});

test("a call past its deadline reports indexing progress while the build continues", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 1 });
    t.after(() => service.close());
    await assert.rejects(service.call(root, "find_symbols", { query: "start" }), /indexing this workspace|engine is busy/u);
});

test("one process owns a workspace's graph cache; another is pointed at the shared gateway", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const owner = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    const other = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => Promise.all([owner.close(), other.close()]));

    await owner.call(root, "graph_status", {});
    await assert.rejects(other.call(root, "graph_status", {}), /Another AutoDev process owns this workspace's code graph/u);
    await owner.close();
    await other.call(root, "graph_status", {});
});

test("a retired engine's late eviction cannot release the next engine's cache lease", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const owner = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    const other = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => Promise.all([owner.close(), other.close()]));

    await owner.call(root, "graph_status", {});
    const retired = engineProcess(owner);
    assert.ok(retired);
    await owner.close();
    await owner.call(root, "graph_status", {});
    const current = engineProcess(owner);
    assert.ok(current && current !== retired);
    // IPC delivery can trail process exit; the old generation cannot affect its replacement.
    retired.emit("message", { type: "evicted", root });
    await assert.rejects(other.call(root, "graph_status", {}), /Another AutoDev process owns this workspace's code graph/u);
    assert.equal(engineProcess(owner), current);
});

test("a stopped engine fails its waiting calls and the next call restarts it from the disk cache", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => service.close());
    assert.deepEqual(await settledCallers(service, root, "src/util.ts::normalize"), ["start"]);

    const waiting = service.call(root, "find_symbols", { query: "main" });
    enginePid(service, "SIGKILL");
    await assert.rejects(waiting, /The code graph engine stopped/u);
    assert.match(service.workerFailure() ?? "", /signal SIGKILL/u);

    assert.deepEqual(await settledCallers(service, root, "src/util.ts::normalize"), ["start"]);
});

test("an engine nobody uses ends its process, and the next call reloads the graph", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000, idleReleaseMs: 200 });
    t.after(() => service.close());
    await service.call(root, "find_symbols", { query: "start" });
    const pid = enginePid(service);
    assert.ok(pid);
    assert.notEqual(pid, process.pid);

    await waitUntil(() => !isRecordedProcessAlive(pid));
    assert.equal(service.workerFailure(), undefined, "stopping an idle engine is not a failure");

    assert.deepEqual(await settledCallers(service, root, "src/util.ts::normalize"), ["start"]);
    assert.notEqual(enginePid(service), pid);
});

test("an engine that is still building or cannot report its status is not proven idle", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000, idleReleaseMs: 50 });
    t.after(() => service.close());
    let statusReads = 0;
    t.mock.method(service, "status", () => {
        statusReads += 1;
        if (statusReads === 1) return Promise.reject(new Error("temporary status transport failure"));
        return Promise.resolve({ root, state: statusReads < 4 ? "refreshing" : "ready" });
    });
    await service.call(root, "find_symbols", { query: "start" });
    const pid = enginePid(service);
    await waitUntil(() => statusReads >= 3 || enginePid(service) === undefined);
    assert.ok(statusReads >= 3, "an unavailable status must not retire a potentially active engine");
    assert.equal(enginePid(service), pid);
    await waitUntil(() => enginePid(service) === undefined);
});

test("an engine that does not end keeps its caches from a second writer until it does", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000, stopGrace: { termGraceMs: 100, killGraceMs: 100 } });
    const other = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => Promise.all([service.close(), other.close()]));
    await service.call(root, "find_symbols", { query: "start" });
    const engine = engineProcess(service);
    assert.ok(engine?.pid);
    const signals = t.mock.method(engine, "kill", () => false);

    await service.close();
    assert.deepEqual(
        signals.mock.calls.map((call) => call.arguments[0]),
        ["SIGTERM", "SIGKILL"]
    );
    await assert.rejects(service.call(root, "graph_status", {}), /has not ended yet/u);
    await assert.rejects(other.call(root, "graph_status", {}), /Another AutoDev process owns/u);

    signals.mock.restore();
    engine.kill("SIGKILL");
    await waitUntil(() => enginePid(service) === undefined);
    await other.call(root, "graph_status", {});
});

test("an error from a running engine does not count as its end", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => service.close());
    await service.call(root, "find_symbols", { query: "start" });
    const pid = enginePid(service);
    engineProcess(service)?.emit("error", new Error("kill EPERM"));
    assert.deepEqual(await settledCallers(service, root, "src/util.ts::normalize"), ["start"]);
    assert.equal(enginePid(service), pid);
});

test("a call cancelled before it is sent starts no engine", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment });
    t.after(() => service.close());
    await assert.rejects(service.call(root, "graph_status", {}, AbortSignal.abort()), /was cancelled/u);
    assert.equal(enginePid(service), undefined);
});

test("the engine process does not inherit its service's environment", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    // An engine that inherited this would fail to start.
    const service = new CodeGraphService({ environment: { ...environment, NODE_OPTIONS: "--require=./absent.cjs" }, callDeadlineMs: 60_000 });
    t.after(() => service.close());
    assert.deepEqual(await settledCallers(service, root, "src/util.ts::normalize"), ["start"]);
});

test("the MCP server offers the role's granted tools as read-only and reports failures as tool errors", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => service.close());

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = await startCodeGraphServer(root, service, serverTransport, ["graph_status", "file_dependencies"]);
    const client = new Client({ name: "code-graph-test", version: "1.0.0" });
    await client.connect(clientTransport);
    t.after(async () => {
        await client.close();
        await server.close();
    });

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(compareStrings), ["file_dependencies", "graph_status"]);
    for (const tool of tools) {
        assert.equal(tool.annotations?.readOnlyHint, true);
        assert.equal(tool.annotations?.openWorldHint, false);
    }

    const refused = await client.callTool({ name: "file_dependencies", arguments: { file: "../outside.ts" } }, CallToolResultSchema);
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.content), /outside the admitted workspace/u);

    const status = CallToolResultSchema.parse(await client.callTool({ name: "graph_status", arguments: {} }, CallToolResultSchema));
    assert.equal(status.isError, undefined);
    const [content] = status.content;
    assert.equal(content?.type, "text");
    assert.equal((JSON.parse(content.text) as { readonly root: string }).root, root);
});

test("the gateway pool requires its shared service when a code-graph backend is configured", async () => {
    await assert.rejects(
        startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    "worker.code-graph": {
                        kind: "stdio",
                        server: "code-graph",
                        command: "unused",
                        args: [],
                        cwd: process.cwd(),
                        tools: ["graph_status"]
                    }
                }
            },
            { gatewayEnv: {} }
        ),
        /requires its shared CodeGraphService when a code-graph backend is configured/u
    );
});

test("the gateway pool serves code-graph in-process from the shared service, limited to the role's grant", async (t) => {
    const { root, environment } = fixtureWorkspace(t);
    const service = new CodeGraphService({ environment, callDeadlineMs: 60_000 });
    t.after(() => service.close());
    // The command does not exist: a spawned backend would fail, so a working
    // call proves the pool answered from the in-process service.
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            servers: {
                "worker.code-graph": {
                    kind: "stdio",
                    server: "code-graph",
                    command: path.join(root, "no-such-code-graph-binary"),
                    args: [],
                    cwd: root,
                    tools: ["graph_status", "find_callers"]
                }
            }
        },
        { gatewayEnv: {}, idleTimeoutMs: 0, codeGraph: service }
    );
    const client = new Client({ name: "code-graph-pool-test", version: "1.0.0" });
    t.after(async () => {
        await client.close();
        await pool.close();
    });
    await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/worker.code-graph`), {
            requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
        })
    );
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(compareStrings), ["find_callers", "graph_status"]);
    await settledCallers(service, root, "src/util.ts::normalize");
    const callers = CallToolResultSchema.parse(
        await client.callTool({ name: "find_callers", arguments: { symbol: "src/util.ts::normalize" } }, CallToolResultSchema)
    );
    assert.equal(callers.isError, undefined);
    const [content] = callers.content;
    assert.equal(content?.type, "text");
    assert.deepEqual(names(JSON.parse(content.text)), ["start"]);
});
