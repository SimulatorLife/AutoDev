import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { CreateTaskResultSchema, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, TaskSchema } from "@modelcontextprotocol/sdk/types.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { GatewayCallObservations } from "../src/mcp/gateway-observations.ts";
import { issueSessionGrant, SESSION_GRANT_META_KEY } from "../src/mcp/session-grant.ts";
import { probeNativeTaskListing } from "../src/platform/mcp-gateway-task-listing.ts";
import { assertJsonRpcError, readJsonRpcReply } from "./support/json-rpc-reply.ts";

const TTL_MS = 500;
const IDLE_MS = 80;
const ADMISSION_SECRET = "fixture-admission-secret";

async function fixture({
    isConversationScoped = false,
    observations,
    backendProtocol,
    taskListing,
    taskPageSize,
    admitted
}: {
    isConversationScoped?: boolean;
    observations?: GatewayCallObservations;
    backendProtocol?: string;
    taskListing?: "missing" | "not-advertised";
    taskPageSize?: number;
    admitted?: boolean;
} = {}) {
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-task-"));
    try {
        const script = path.join(temporary.path, "backend.mjs");
        writeFileSync(
            script,
            String.raw`import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const tasks = new Map();
let next = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (result) => send({ id: request.id, result });
  if (request.method === "initialize") {
    if (request.params.protocolVersion !== ${JSON.stringify(LATEST_PROTOCOL_VERSION)}) {
      send({ id: request.id, error: { code: -32602, message: "Pool must offer the latest SDK protocol" } });
      return;
    }
    reply({ protocolVersion: ${JSON.stringify(backendProtocol ?? null)} ?? request.params.protocolVersion,
      capabilities: { tools: {}, tasks: ${JSON.stringify(taskListing === "not-advertised" ? {} : { list: {} })} },
      serverInfo: { name: "task-fixture", version: "1" } });
  } else if (request.method === "tools/call") {
    if (request.params.arguments?.loseReply) return;
    if (request.params.task) {
      const mode = request.params.arguments?.fixtureReceipt;
      const privateData = "foreign-task-fixture-private";
      if (mode === "error") {
        send({ id: request.id, error: { code: -32603, message: privateData, data: { tasks: [...tasks.values()] } } });
        return;
      }
      if (mode === "malformed") {
        reply({ task: { taskId: "invalid", status: privateData }, _meta: { privateData } });
        return;
      }
      if (mode === "duplicate") {
        reply({ task: { ...tasks.values().next().value, statusMessage: privateData }, _meta: { privateData } });
        return;
      }
      const taskId = String(++next);
      const now = new Date().toISOString();
      const task = { taskId, status: "working", createdAt: now, lastUpdatedAt: now, ttl: ${TTL_MS} };
      tasks.set(taskId, task);
      reply(mode === "metadata" ? { task: { ...task, privateData }, _meta: { privateData } } : { task });
    } else {
      if (request.params.arguments?.staleAll) {
        for (const task of tasks.values()) {
          for (const status of ["working", "completed"]) {
            send({ method: "notifications/tasks/status", params: {
              ...task, status, lastUpdatedAt: "2020-01-01T00:00:00.000Z"
            } });
          }
          send({ method: "notifications/tasks/status", params: {
            ...task, status: "failed", createdAt: "2020-01-01T00:00:00.000Z"
          } });
        }
      }
      if (request.params.arguments?.finishAll) {
        for (const task of tasks.values()) {
          task.status = "completed";
          task.lastUpdatedAt = new Date().toISOString();
          send({ method: "notifications/tasks/status", params: task });
        }
      }
      reply({ content: [{ type: "text", text: "ordinary" }] });
    }
  } else if (request.method === "tasks/get") {
    const task = tasks.get(request.params.taskId);
    if (!task) {
      send({ id: request.id, error: { code: -32602, message: "Unknown task" } });
      return;
    }
    const mode = request.params._meta?.fixtureStatus;
    if (mode === "foreign") {
      const foreign = [...tasks.values()].find((entry) => entry.taskId !== task.taskId);
      reply({ ...foreign, status: "completed", statusMessage: "foreign-task-fixture-private" });
      return;
    }
    if (mode === "malformed") {
      reply({ taskId: task.taskId, status: "foreign-task-fixture-private" });
      return;
    }
    if (mode === "error") {
      send({ id: request.id, error: { code: -32603, message: "foreign-task-fixture-private", data: { tasks: [...tasks.values()] } } });
      return;
    }
    if (mode === "metadata") {
      reply({ ...task, _meta: { privateData: "foreign-task-fixture-private" } });
      return;
    }
    if (mode === "input-required") {
      task.status = "input_required";
      task.lastUpdatedAt = new Date().toISOString();
    }
    if (request.params._meta?.finishFixture) {
      task.status = "completed";
      task.lastUpdatedAt = new Date().toISOString();
    }
    reply(task);
  } else if (request.method === "tasks/result") {
    const mode = request.params._meta?.fixtureStatus;
    if (mode === "error") {
      send({ id: request.id, error: { code: -32603, message: "foreign-task-fixture-private", data: { tasks: [...tasks.values()] } } });
      return;
    }
    if (mode === "malformed") {
      reply({ task: tasks.values().next().value, privateData: "foreign-task-fixture-private" });
      return;
    }
    if (mode === "foreign") {
      const foreign = [...tasks.values()].find((entry) => entry.taskId !== request.params.taskId);
      reply({ content: [{ type: "text", text: "foreign-task-fixture-private" }], _meta: {
        "io.modelcontextprotocol/related-task": { taskId: foreign.taskId }
      } });
      return;
    }
    reply({ content: [{ type: "text", text: "retained result" }], _meta: {
      "io.modelcontextprotocol/related-task": { taskId: request.params.taskId }
    } });
  } else if (request.method === "tasks/list") {
    if (${JSON.stringify(taskListing === "missing")}) {
      send({ id: request.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const mode = request.params?._meta?.fixtureList;
    const privateData = "foreign-task-fixture-private";
    if (mode === "malformed") {
      reply({ tasks: [...tasks.values(), { taskId: "bad", status: privateData }] });
    } else if (mode === "duplicate") {
      reply({ tasks: [...tasks.values(), tasks.values().next().value] });
    } else if (mode === "error") {
      send({ id: request.id, error: { code: -32603, message: privateData,
        data: { tasks: [...tasks.values()] } } });
    } else {
      const all = [...tasks.values()];
      const pageSize = ${JSON.stringify(taskPageSize ?? null)};
      const cursor = request.params?.cursor;
      const offset = cursor === undefined ? 0 : all.findIndex(task => task.taskId === cursor) + 1;
      if (mode !== "overflow" && cursor !== undefined && offset === 0) {
        send({ id: request.id, error: { code: -32602, message: privateData } });
        return;
      }
      if (mode === "malformed-later" && cursor !== undefined) {
        reply({ tasks: [{ taskId: "bad", status: privateData }] });
        return;
      }
      if (mode === "duplicate-later" && cursor !== undefined) {
        reply({ tasks: [all[0]] });
        return;
      }
      if (mode === "loop" && cursor !== undefined) {
        reply({ tasks: [], nextCursor: cursor });
        return;
      }
      if (mode === "overflow") {
        const batch = Number(cursor ?? 0);
        const now = new Date().toISOString();
        reply({ tasks: Array.from({ length: 16 }, (_, index) => ({
          taskId: "foreign-overflow-" + batch + "-" + index, status: "working", createdAt: now, lastUpdatedAt: now, ttl: 500
        })), nextCursor: String(batch + 1) });
        return;
      }
      const page = pageSize === null ? all : all.slice(offset, offset + pageSize);
      const nextCursor = pageSize !== null && offset + pageSize < all.length ? page.at(-1).taskId : undefined;
      reply({ tasks: page, ...(nextCursor !== undefined && { nextCursor }), _meta: { privateData } });
    }
  } else if (request.method === "tasks/cancel") {
    const task = tasks.get(request.params.taskId);
    if (request.params._meta?.fixtureStatus === "foreign") {
      const foreign = [...tasks.values()].find((entry) => entry.taskId !== task.taskId);
      reply({ ...foreign, status: "cancelled", statusMessage: "foreign-task-fixture-private" });
      return;
    }
    task.status = "cancelled";
    reply(task);
  }
});
`
        );
        const pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    fixture: admitted
                        ? {
                              kind: "admitted",
                              role: "explorer",
                              server: "fixture",
                              tools: ["echo"]
                          }
                        : {
                              kind: "stdio",
                              server: "fixture",
                              command: process.execPath,
                              args: [script],
                              cwd: temporary.path,
                              tools: ["echo"],
                              ...(isConversationScoped && {
                                  conversationScopedEnv: "AUTODEV_XACPX_COORDINATOR_SESSION",
                                  env: { AUTODEV_XACPX_COORDINATOR_SESSION: "fixture" }
                              })
                          }
                }
            },
            {
                gatewayEnv: {},
                idleTimeoutMs: IDLE_MS,
                toolCallTimeoutMs: 800,
                maxConversations: 1,
                ...(admitted && {
                    admission: {
                        secret: ADMISSION_SECRET,
                        catalogueWorkspace: temporary.path,
                        workspaceKey: (workspace) => (workspace === temporary.path ? "task-fixture" : null),
                        provision: (server, _role, workspace) => ({
                            server,
                            command: process.execPath,
                            args: [script],
                            cwd: workspace
                        })
                    }
                }),
                ...(observations && { observations })
            }
        );
        const url = `http://127.0.0.1:${pool.port}/mcp/fixture`;
        const headers = {
            authorization: `Bearer ${pool.token}`,
            "content-type": "application/json"
        };
        const request = async (session: string | null, method: string, parameters: unknown) => {
            const response = await fetch(url, {
                method: "POST",
                headers: session ? { ...headers, "mcp-session-id": session } : headers,
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method,
                    params: parameters
                }),
                signal: AbortSignal.timeout(5000)
            });
            assert.equal(response.status, 200);
            return {
                session: response.headers.get("mcp-session-id"),
                body: await readJsonRpcReply(response)
            };
        };
        const open = async () => {
            const response = await request(null, "initialize", {
                protocolVersion: LATEST_PROTOCOL_VERSION,
                capabilities: {}
            });
            assert.ok(response.session);
            assert.equal(response.body.result?.protocolVersion, LATEST_PROTOCOL_VERSION);
            assert.deepEqual(response.body.result.capabilities.tasks, { list: {} });
            return response.session;
        };
        return {
            pool,
            open,
            request,
            endpoint: new URL(url),
            workspace: temporary.path,
            close: async () => {
                try {
                    await pool.close();
                } finally {
                    temporary.remove();
                }
            }
        };
    } catch (error) {
        temporary.remove();
        throw error;
    }
}

async function waitForReap(pool: Awaited<ReturnType<typeof startChatgptBackendPool>>, signal: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (!pool.stats().fixture?.running) return;
        await delay(30, undefined, { signal });
    }
    assert.fail("backend did not become idle after the task retention window");
}

test("protocol negotiation follows the pinned SDK on both MCP boundaries", async () => {
    const f = await fixture();
    try {
        for (const requested of [...SUPPORTED_PROTOCOL_VERSIONS, "unsupported-fixture"]) {
            const { body } = await f.request(null, "initialize", {
                protocolVersion: requested,
                capabilities: {}
            });
            assert.equal(body.result?.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION);
        }
        assert.equal(f.pool.stats().fixture?.spawns, 1);
    } finally {
        await f.close();
    }
});

test("unsupported backend protocol fails initialization without publishing capabilities", async () => {
    const f = await fixture({
        backendProtocol: "unsupported-fixture"
    });
    try {
        const { body } = await f.request(null, "initialize", {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: {}
        });
        assert.equal(body.result, undefined);
        assert.equal(body.error?.message, "Backend negotiated an unsupported MCP protocol version");
        assert.equal(f.pool.stats().fixture?.running, false);
    } finally {
        await f.close();
    }
});

test("read-only task listing detects capability and routing gaps", async () => {
    for (const [taskListing, expected] of [
        [undefined, "ok"],
        ["not-advertised", "not-advertised"],
        ["missing", "listing-failed"]
    ] as const) {
        const f = await fixture({
            ...(taskListing && { taskListing })
        });
        try {
            const report = await probeNativeTaskListing(f.endpoint, f.pool.token);
            assert.deepEqual(report, {
                status: expected,
                protocolVersion: LATEST_PROTOCOL_VERSION
            });
            assert.equal(f.pool.stats().fixture?.retainedTasks, 0);
        } finally {
            await f.close();
        }
    }
});

test("an unavailable task backend is not proof of the intended unbound refusal", async () => {
    const f = await fixture({ taskListing: "missing" });
    try {
        const report = await probeNativeTaskListing(f.endpoint, f.pool.token, { expectUnboundRefusal: true });
        assert.equal(report.status, "listing-failed");
        assert.equal(f.pool.stats().fixture?.retainedTasks, 0);
    } finally {
        await f.close();
    }
});

test(
    "native task handles retain their backend past idle and unrelated RPC timeout",
    {
        timeout: 15_000
    },
    async (t) => {
        const f = await fixture();
        try {
            const session = await f.open();
            const call = (parameters: unknown) => f.request(session, "tools/call", parameters);
            const { body } = await call({
                name: "echo",
                arguments: {},
                task: { ttl: TTL_MS }
            });
            const { task } = CreateTaskResultSchema.parse(body.result);
            assert.equal(f.pool.stats().fixture?.retainedTasks, 1);
            assert.equal(f.pool.stats().fixture?.activeCalls, 0);
            await delay(TTL_MS + IDLE_MS, undefined, { signal: t.signal });
            assert.equal(f.pool.stats().fixture?.running, true);
            const lost = await call({ name: "echo", arguments: { loseReply: true } });
            assertJsonRpcError(lost.body, /timed out/u);
            assert.equal(f.pool.stats().fixture?.running, true);
            assert.equal(f.pool.stats().fixture?.spawns, 1);
            const working = await f.request(session, "tasks/get", {
                taskId: task.taskId
            });
            assert.equal(TaskSchema.parse(working.body.result).status, "working");
            const completed = await f.request(session, "tasks/get", {
                taskId: task.taskId,
                _meta: { finishFixture: true }
            });
            assert.equal(TaskSchema.parse(completed.body.result).status, "completed");
            const result = await f.request(session, "tasks/result", {
                taskId: task.taskId
            });
            assert.match(JSON.stringify(result.body.result), /retained result/u);
            assert.equal(f.pool.stats().fixture?.retainedTasks, 1);
            await waitForReap(f.pool, t.signal);
            assert.equal(f.pool.stats().fixture?.retainedTasks, 0);
        } finally {
            await f.close();
        }
    }
);

test("native Task attribution uses the original verified session grant, not request metadata", { timeout: 15_000 }, async () => {
    const f = await fixture({ admitted: true });
    try {
        const session = await f.open();
        const grant = (id: string, isRuntimeSession: boolean) =>
            issueSessionGrant(ADMISSION_SECRET, {
                workspace: f.workspace,
                role: "explorer",
                session: id,
                ...(isRuntimeSession && { runtimeSession: true })
            });
        const verified = grant("runtime-session-1", true);
        const unlinked = grant("private-client-session", false);
        const create = async (token: string) =>
            CreateTaskResultSchema.parse(
                (
                    await f.request(session, "tools/call", {
                        name: "echo",
                        arguments: {},
                        task: { ttl: TTL_MS },
                        _meta: {
                            [SESSION_GRANT_META_KEY]: token,
                            role: "orchestrator",
                            workspace: "spoofed",
                            sessionId: "spoofed-session"
                        }
                    })
                ).body.result
            ).task;
        const first = await create(verified);
        await create(unlinked);
        const scope = {
            server: "fixture",
            tool: "echo",
            role: "explorer",
            workspace: "task-fixture",
            count: 1
        };
        assert.deepEqual(f.pool.nativeTaskEvidence().attribution, {
            scopes: [
                { ...scope, sessionId: "runtime-session-1", status: "working" },
                { ...scope, sessionId: null, status: "working" }
            ],
            overflowTasks: 0
        });
        const denied = await f.request(session, "tasks/get", {
            taskId: first.taskId,
            _meta: { [SESSION_GRANT_META_KEY]: unlinked }
        });
        assert.equal(denied.body.error?.message, "Task not found");
        await f.request(session, "tasks/get", {
            taskId: first.taskId,
            _meta: {
                [SESSION_GRANT_META_KEY]: verified,
                fixtureStatus: "input-required",
                sessionId: "spoofed-session"
            }
        });
        const evidence = f.pool.nativeTaskEvidence();
        assert.deepEqual(evidence.attribution.scopes, [
            { ...scope, sessionId: "runtime-session-1", status: "input_required" },
            { ...scope, sessionId: null, status: "working" }
        ]);
        assert.doesNotMatch(JSON.stringify(evidence), /private-client-session|spoofed|fixture-admission-secret/u);
    } finally {
        await f.close();
    }
});

test("native Task evidence comes from owned pins, not pending RPCs or result retention", { timeout: 15_000 }, async (t) => {
    const f = await fixture({ isConversationScoped: true });
    try {
        const session = await f.open();
        const meta = { "openai/session": "task-observation" };
        const request = (method: string, parameters: Record<string, unknown>, extraMeta: Record<string, unknown> = {}) =>
            f.request(session, method, {
                ...parameters,
                _meta: { ...meta, ...extraMeta }
            });
        const call = (arguments_: Record<string, unknown>, isTask = false) =>
            request("tools/call", {
                name: "echo",
                arguments: arguments_,
                ...(isTask && { task: { ttl: TTL_MS } })
            });
        const created = CreateTaskResultSchema.parse((await call({}, true)).body.result).task;
        const counts = () => f.pool.stats().fixture?.taskCounts;
        const scope = {
            server: "fixture",
            tool: "echo",
            role: null,
            workspace: null,
            sessionId: null,
            count: 1
        };
        const evidence = () => f.pool.nativeTaskEvidence();
        assert.deepEqual(evidence().attribution, {
            scopes: [{ ...scope, status: "working" }],
            overflowTasks: 0
        });
        assert.equal(counts()?.working, 1);
        assert.equal(f.pool.stats().fixture?.activeCalls, 0);
        await request(
            "tasks/get",
            { taskId: created.taskId },
            {
                fixtureStatus: "input-required",
                role: "orchestrator",
                workspace: "spoofed",
                sessionId: "spoofed-session"
            }
        );
        assert.deepEqual(evidence().attribution.scopes, [{ ...scope, status: "input_required" }]);
        assert.equal(counts()?.working, 0);
        assert.equal(counts()?.input_required, 1);
        await call({ staleAll: true });
        assert.equal(counts()?.input_required, 1);
        await request("tasks/result", { taskId: created.taskId });
        assert.equal(counts()?.input_required, 0);
        assert.equal(counts()?.terminal_unknown, 1);
        assert.deepEqual(evidence().attribution.scopes, [{ ...scope, status: "terminal_unknown" }]);
        await call({ staleAll: true });
        assert.equal(counts()?.terminal_unknown, 1);
        await call({ finishAll: true });
        assert.equal(counts()?.terminal_unknown, 0);
        assert.equal(counts()?.completed, 1);
        await call({ staleAll: true });
        assert.equal(counts()?.completed, 1);
        assert.equal(counts()?.working, 0);
        assert.equal(f.pool.stats().fixture?.retainedTasks, 1);
        await waitForReap(f.pool, t.signal);
        assert.equal(counts()?.completed, 0);
        assert.equal(f.pool.stats().fixture?.retainedTasks, 0);
        assert.deepEqual(evidence().attribution, {
            scopes: [],
            overflowTasks: 0
        });
    } finally {
        await f.close();
    }
});

test(
    "a retained task prevents conversation eviction until its retention expires",
    {
        timeout: 15_000
    },
    async (t) => {
        const f = await fixture({ isConversationScoped: true });
        try {
            const session = await f.open();
            const call = (conversation: string, isTask = false) =>
                f.request(session, "tools/call", {
                    name: "echo",
                    arguments: {},
                    _meta: { "openai/session": conversation },
                    ...(isTask && { task: { ttl: TTL_MS } })
                });
            const { task } = CreateTaskResultSchema.parse((await call("a", true)).body.result);
            await delay(IDLE_MS * 3, undefined, { signal: t.signal });
            assertJsonRpcError((await call("b")).body, /busy/u);
            const status = await f.request(session, "tasks/get", {
                taskId: task.taskId,
                _meta: { "openai/session": "a", finishFixture: true }
            });
            assert.equal(TaskSchema.parse(status.body.result).status, "completed");
            assertJsonRpcError((await call("b")).body, /busy/u);
            await waitForReap(f.pool, t.signal);
            assert.match(JSON.stringify((await call("b")).body.result), /ordinary/u);
        } finally {
            await f.close();
        }
    }
);

test(
    "a native terminal status notification releases retention without a client poll",
    {
        timeout: 15_000
    },
    async (t) => {
        const f = await fixture();
        try {
            const session = await f.open();
            await f.request(session, "tools/call", {
                name: "echo",
                arguments: {},
                task: { ttl: TTL_MS }
            });
            assert.equal(f.pool.stats().fixture?.retainedTasks, 1);
            await f.request(session, "tools/call", {
                name: "echo",
                arguments: { finishAll: true }
            });
            assert.equal(f.pool.stats().fixture?.retainedTasks, 1);
            await waitForReap(f.pool, t.signal);
            assert.equal(f.pool.stats().fixture?.retainedTasks, 0);
        } finally {
            await f.close();
        }
    }
);

test(
    "an uncertain task creation is not treated as idle or safe to retry",
    {
        timeout: 15_000
    },
    async (t) => {
        const f = await fixture();
        try {
            const session = await f.open();
            const call = (isLoseReply: boolean) =>
                f.request(session, "tools/call", {
                    name: "echo",
                    arguments: { loseReply: isLoseReply },
                    task: { ttl: TTL_MS }
                });
            assertJsonRpcError((await call(true)).body, /timed out/u);
            await delay(IDLE_MS * 3, undefined, { signal: t.signal });
            assert.equal(f.pool.stats().fixture?.running, true);
            assert.equal(f.pool.stats().fixture?.uncertainTaskCreation, true);
            assert.equal(f.pool.stats().fixture?.taskCounts.uncertainBackends, 1);
            assert.equal(f.pool.stats().fixture?.taskCounts.working, 0);
            assert.equal(f.pool.nativeTaskEvidence().counts.uncertainBackends, 1);
            assert.deepEqual(f.pool.nativeTaskEvidence().attribution, {
                scopes: [],
                overflowTasks: 0
            });
            assertJsonRpcError((await call(false)).body, /retention capacity/u);
            assert.equal(f.pool.stats().fixture?.spawns, 1);
        } finally {
            await f.close();
        }
    }
);

test(
    "a task is visible only to the session or conversation that created it",
    {
        timeout: 15_000
    },
    async () => {
        const f = await fixture();
        try {
            const owner = await f.open();
            const other = await f.open();
            const created = await f.request(owner, "tools/call", {
                name: "echo",
                arguments: {},
                task: { ttl: TTL_MS }
            });
            const { task } = CreateTaskResultSchema.parse(created.body.result);
            for (const method of ["tasks/get", "tasks/result", "tasks/cancel"]) {
                const foreign = await f.request(other, method, { taskId: task.taskId });
                assert.equal(foreign.body.error?.message, "Task not found", method);
            }
            const foreignList = await f.request(other, "tasks/list", {});
            assert.deepEqual(foreignList.body.result, { tasks: [] });
            for (const fixtureList of ["malformed", "duplicate", "error"]) {
                const invalid = await f.request(other, "tasks/list", {
                    _meta: { fixtureList }
                });
                assert.equal(invalid.body.error?.message, "Backend task list unavailable");
                assert.equal(invalid.body.result, undefined);
                assert.equal(invalid.body.error?.data, undefined);
                assert.doesNotMatch(JSON.stringify(invalid.body), /foreign-task-fixture-private/u);
            }
            const ownList = await f.request(owner, "tasks/list", {});
            assert.equal(ownList.body.result._meta, undefined);
            assert.deepEqual(
                ownList.body.result.tasks.map((entry: { taskId: string }) => entry.taskId),
                [task.taskId]
            );
            const own = await f.request(owner, "tasks/get", { taskId: task.taskId });
            assert.equal(TaskSchema.parse(own.body.result).status, "working");

            // A platform conversation identity owns its tasks across MCP sessions,
            // and a different conversation on the same session sees none of them.
            const meta = (conversation: string) => ({
                _meta: { "openai/session": conversation }
            });
            const viaConversation = await f.request(owner, "tools/call", {
                name: "echo",
                arguments: {},
                task: { ttl: TTL_MS },
                ...meta("conversation-a")
            });
            const conversationTask = CreateTaskResultSchema.parse(viaConversation.body.result).task;
            const sameConversation = await f.request(other, "tasks/get", {
                taskId: conversationTask.taskId,
                ...meta("conversation-a")
            });
            assert.equal(TaskSchema.parse(sameConversation.body.result).status, "working");
            const otherConversation = await f.request(owner, "tasks/get", {
                taskId: conversationTask.taskId,
                ...meta("conversation-b")
            });
            assert.equal(otherConversation.body.error?.message, "Task not found");
        } finally {
            await f.close();
        }
    }
);

test("native task pagination returns complete owner-scoped pages without exposing upstream handles", { timeout: 15_000 }, async () => {
    const f = await fixture({ taskPageSize: 2 });
    try {
        const owner = await f.open();
        const foreign = await f.open();
        const create = async (session: string): Promise<string> => {
            const reply = await f.request(session, "tools/call", { name: "echo", arguments: {}, task: { ttl: TTL_MS } });
            return CreateTaskResultSchema.parse(reply.body.result).task.taskId;
        };
        const foreignIds: string[] = [];
        const ownedIds: string[] = [];
        // The raw backend's first page is all foreign to owner, followed by
        // mixed pages. Neither the owner nor a fresh probe can see that cursor.
        foreignIds.push(await create(foreign), await create(foreign));
        for (let index = 0; index < 12; index += 1) {
            ownedIds.push(await create(owner));
            foreignIds.push(await create(foreign));
        }
        const probe = await probeNativeTaskListing(f.endpoint, f.pool.token);
        assert.equal(probe.status, "ok", "fresh owner must observe a complete empty list, not a foreign cursor");

        const first = (await f.request(owner, "tasks/list", {})).body.result;
        assert.equal(first.tasks.length, 10);
        const cursor: string = first.nextCursor;
        assert.equal(typeof cursor, "string");
        assert.ok(![...ownedIds, ...foreignIds].includes(cursor), "the public cursor must not be an upstream task id");
        const second = (await f.request(owner, "tasks/list", { cursor })).body.result;
        assert.equal(second.tasks.length, 2);
        assert.equal(second.nextCursor, undefined);
        const visible = [...first.tasks, ...second.tasks].map((task: { taskId: string }) => task.taskId);
        assert.equal(new Set(visible).size, 12);
        assert.deepEqual(new Set(visible), new Set(ownedIds));
        assert.ok(foreignIds.every((taskId) => !visible.includes(taskId)));
        for (const invalid of [
            await f.request(foreign, "tasks/list", { cursor }),
            await f.request(owner, "tasks/list", { cursor: foreignIds[0] }),
            await f.request(owner, "tasks/list", { cursor: ownedIds[0] })
        ]) {
            assert.equal(invalid.body.error?.code, -32_602);
            assert.equal(invalid.body.result, undefined);
            assert.doesNotMatch(JSON.stringify(invalid.body), /foreign-task-fixture-private/u);
        }
    } finally {
        await f.close();
    }
});

test("native task listing fails closed on later malformed pages, cursor loops, duplicate source IDs and overflow", { timeout: 15_000 }, async () => {
    const f = await fixture({ taskPageSize: 1 });
    try {
        const owner = await f.open();
        const foreign = await f.open();
        for (let index = 0; index < 3; index += 1) {
            const reply = await f.request(foreign, "tools/call", { name: "echo", arguments: {}, task: { ttl: TTL_MS } });
            assert.ok(CreateTaskResultSchema.safeParse(reply.body.result).success);
        }
        for (const fixtureList of ["malformed-later", "duplicate-later", "loop", "overflow"]) {
            const reply = await f.request(owner, "tasks/list", { _meta: { fixtureList } });
            assert.equal(reply.body.error?.message, "Backend task list unavailable", fixtureList);
            assert.equal(reply.body.result, undefined);
            assert.equal(reply.body.error?.data, undefined);
            assert.doesNotMatch(JSON.stringify(reply.body), /foreign-task-fixture-private|foreign-overflow/u);
        }
    } finally {
        await f.close();
    }
});

test("native task receipts cannot disclose a foreign or malformed task", { timeout: 15_000 }, async () => {
    const observations = new GatewayCallObservations();
    const f = await fixture({ observations });
    try {
        const owner = await f.open();
        const other = await f.open();
        const create = (session: string, fixtureReceipt?: string) =>
            f.request(session, "tools/call", {
                name: "echo",
                arguments: { fixtureReceipt },
                task: { ttl: TTL_MS }
            });
        const created = await create(owner, "metadata");
        const { task } = CreateTaskResultSchema.parse(created.body.result);
        assert.doesNotMatch(JSON.stringify(created.body), /foreign-task-fixture-private/u);
        const rejected = await create(other, "error");
        assert.equal(rejected.body.error?.message, "Backend task creation unavailable");
        assert.doesNotMatch(JSON.stringify(rejected.body), /foreign-task-fixture-private/u);
        assert.equal(f.pool.stats().fixture?.uncertainTaskCreation, false);

        const duplicate = await create(other, "duplicate");
        assert.equal(duplicate.body.error?.message, "Backend task creation unavailable");
        assert.equal(duplicate.body.result, undefined);
        assert.doesNotMatch(JSON.stringify(duplicate.body), /foreign-task-fixture-private/u);
        assert.equal(f.pool.stats().fixture?.uncertainTaskCreation, true);
        assert.equal(f.pool.stats().fixture?.retainedTasks, 1);
        const denied = await f.request(other, "tasks/get", {
            taskId: task.taskId
        });
        assert.equal(denied.body.error?.message, "Task not found");
        const original = await f.request(owner, "tasks/get", {
            taskId: task.taskId
        });
        assert.equal(TaskSchema.parse(original.body.result).status, "working");
        assert.equal(observations.snapshot().servers[0]?.failures, 2);
    } finally {
        await f.close();
    }

    const malformed = await fixture();
    try {
        const session = await malformed.open();
        const reply = await malformed.request(session, "tools/call", {
            name: "echo",
            arguments: { fixtureReceipt: "malformed" },
            task: { ttl: TTL_MS }
        });
        assert.equal(reply.body.error?.message, "Backend task creation unavailable");
        assert.equal(reply.body.result, undefined);
        assert.doesNotMatch(JSON.stringify(reply.body), /foreign-task-fixture-private/u);
        assert.equal(malformed.pool.stats().fixture?.uncertainTaskCreation, true);
        assert.equal(malformed.pool.stats().fixture?.retainedTasks, 0);
    } finally {
        await malformed.close();
    }
});

test("native task status replies are bound to the requested owned handle", { timeout: 15_000 }, async (t) => {
    const f = await fixture();
    try {
        const owner = await f.open();
        const other = await f.open();
        const create = async (session: string) =>
            CreateTaskResultSchema.parse(
                (
                    await f.request(session, "tools/call", {
                        name: "echo",
                        arguments: {},
                        task: { ttl: TTL_MS }
                    })
                ).body.result
            ).task;
        const own = await create(owner);
        const foreign = await create(other);
        for (const [method, fixtureStatus] of [
            ["tasks/get", "foreign"],
            ["tasks/get", "malformed"],
            ["tasks/get", "error"],
            ["tasks/cancel", "foreign"],
            ["tasks/result", "error"],
            ["tasks/result", "malformed"],
            ["tasks/result", "foreign"]
        ] as const) {
            const invalid = await f.request(owner, method, {
                taskId: own.taskId,
                _meta: { fixtureStatus }
            });
            assert.equal(invalid.body.error?.message, "Backend task reply unavailable");
            assert.equal(invalid.body.result, undefined);
            assert.doesNotMatch(JSON.stringify(invalid.body), /foreign-task-fixture-private/u);
        }
        const valid = await f.request(owner, "tasks/get", {
            taskId: own.taskId,
            _meta: { fixtureStatus: "metadata" }
        });
        assert.equal(TaskSchema.parse(valid.body.result).status, "working");
        assert.doesNotMatch(JSON.stringify(valid.body), /foreign-task-fixture-private/u);
        // Foreign terminal receipts must not start the other owner's TTL.
        await delay(TTL_MS + IDLE_MS, undefined, { signal: t.signal });
        for (const [session, task] of [
            [owner, own],
            [other, foreign]
        ] as const) {
            const unchanged = await f.request(session, "tasks/get", {
                taskId: task.taskId
            });
            assert.equal(TaskSchema.parse(unchanged.body.result).status, "working");
        }
        assert.equal(f.pool.stats().fixture?.retainedTasks, 2);
        const cancelled = await f.request(owner, "tasks/cancel", {
            taskId: own.taskId
        });
        assert.equal(TaskSchema.parse(cancelled.body.result).status, "cancelled");
        const result = await f.request(other, "tasks/result", {
            taskId: foreign.taskId
        });
        assert.match(JSON.stringify(result.body.result), /retained result/u);
    } finally {
        await f.close();
    }
});

test("the gateway publishes pending admitted RPCs and removes them on settlement", { timeout: 15_000 }, async () => {
    const pending = Promise.withResolvers<void>();
    const observations = new GatewayCallObservations({
        onRecord: () => {
            if (observations.snapshot().inFlight?.scopes.length) pending.resolve();
        }
    });
    const f = await fixture({ observations });
    try {
        const session = await f.open();
        assert.deepEqual(observations.snapshot().inFlight, {
            scopes: [],
            overflowCalls: 0
        });
        // Refused tools never enter the admitted observation boundary.
        await f.request(session, "tools/call", { name: "absent", arguments: {} });
        assert.equal(observations.snapshot().inFlight?.scopes.length, 0);
        const lost = f.request(session, "tools/call", {
            name: "echo",
            arguments: { loseReply: true }
        });
        await pending.promise;
        assert.deepEqual(observations.snapshot().inFlight, {
            scopes: [
                {
                    server: "fixture",
                    tool: "echo",
                    role: null,
                    workspace: null,
                    sessionId: null,
                    count: 1
                }
            ],
            overflowCalls: 0
        });
        assert.equal(observations.snapshot().servers.length, 0);
        await lost;
        assert.deepEqual(observations.snapshot().inFlight, {
            scopes: [],
            overflowCalls: 0
        });
        assert.equal(observations.snapshot().servers[0]?.failures, 1);
        // Native task creation settles the RPC; the task pin remains owned
        // by the existing task lifecycle, not by the in-flight call ledger.
        const created = await f.request(session, "tools/call", {
            name: "echo",
            arguments: {},
            task: { ttl: TTL_MS }
        });
        assert.equal(CreateTaskResultSchema.parse(created.body.result).task.status, "working");
        assert.equal(observations.snapshot().inFlight?.scopes.length, 0);
        assert.equal(observations.snapshot().servers[0]?.calls, 2);
    } finally {
        await f.close();
    }
});

test("the gateway's ledger records each tool call it served, including a lost reply", { timeout: 15_000 }, async () => {
    const observations = new GatewayCallObservations();
    const f = await fixture({ observations });
    try {
        const session = await f.open();
        await f.request(session, "tools/call", { name: "echo", arguments: {} });
        await f.request(session, "tools/call", { name: "echo", arguments: {} });
        // A backend that never answers ends the call as a failure.
        await f.request(session, "tools/call", {
            name: "echo",
            arguments: { loseReply: true }
        });
        // A refused tool never reached a backend, so it is not a served call.
        await f.request(session, "tools/call", { name: "absent", arguments: {} });
        const [server, ...others] = observations.snapshot().servers;
        assert.deepEqual(others, []);
        assert.equal(server?.name, "fixture");
        assert.equal(server.calls, 3);
        assert.equal(server.failures, 1);
        assert.equal(server.lastStatus, "error");
        // The pooled ChatGPT surface verifies no role, so none is recorded.
        assert.deepEqual(server.roles, []);
        assert.deepEqual(server.tools, [{ name: "echo", calls: 3, failures: 1 }]);
        assert.ok(server.totalDurationMs > 0);
    } finally {
        await f.close();
    }
});
