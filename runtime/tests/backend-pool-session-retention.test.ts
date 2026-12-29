import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { readJsonRpcReply } from "./support/json-rpc-reply.ts";

/**
The gateway's bounded transport-session retention admits at most this many
transport sessions per route. A transport is retired only when it is proven
idle; otherwise the admission is refused explicitly.
*/
const RETAINED_SESSION_CAP = 256;

const FIXTURE_BACKEND = String.raw`import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const held = new Map();
const tasks = new Map();
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({ id: request.id, result: {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "retention-fixture", version: "1" }
    } });
  } else if (request.method === "tools/call") {
    const { name, arguments: args } = request.params;
    if (name === "hold") {
      held.set(request.id, { label: args.label, progressToken: request.params._meta?.progressToken });
      send({ method: "notifications/progress",
        params: { progressToken: request.params._meta?.progressToken, progress: 1, message: args.label } });
    } else if (name === "release") {
      for (const [id, entry] of held) {
        send({ method: "notifications/progress",
          params: { progressToken: entry.progressToken, progress: 2, message: entry.label + "-released" } });
        send({ id, result: { content: [{ type: "text", text: entry.label }] } });
      }
      held.clear();
      send({ id: request.id, result: { content: [{ type: "text", text: "released" }] } });
    } else if (name === "task") {
      const now = new Date().toISOString();
      const task = {
        taskId: "task-" + args.label,
        status: args.status ?? "working",
        ttl: args.ttl ?? 600000,
        createdAt: now,
        lastUpdatedAt: now
      };
      tasks.set(task.taskId, task);
      send({ id: request.id, result: { task } });
    }
  } else if (request.method === "tasks/get") {
    const task = tasks.get(request.params.taskId);
    send({ id: request.id, result: task
      ? { ...task, content: [{ type: "text", text: "working" }] }
      : { content: [{ type: "text", text: "unknown" }] } });
  } else if (request.method === "notifications/cancelled") {
    held.delete(request.params.requestId);
  }
});
`;

interface SseStream {
    waitFor(needle: string): Promise<void>;
    readonly isClosed: boolean;
    close(): void;
}

interface PoolClient {
    readonly post: (sessionId: string | null, body: unknown, signal?: AbortSignal) => Promise<Response>;
    readonly open: (signal?: AbortSignal) => Promise<string>;
    readonly stream: (sessionId: string) => Promise<SseStream>;
}

const FIXTURE_ROUTE = "/mcp/fixture";
const SHARED_SURFACE_ROUTE = "/mcp/chatgpt.fixture";
const BETA_ROLE_ROUTE = "/mcp/beta.fixture";

async function startFixturePool(directory: string, isSharedSurface = false) {
    const fixture = {
        kind: "stdio" as const,
        server: "fixture",
        command: process.execPath,
        args: [path.join(directory, "backend.mjs")],
        cwd: directory,
        tools: ["hold", "release", "task"]
    };
    return startChatgptBackendPool(
        isSharedSurface
            ? {
                  version: 1,
                  surface: { primaryRole: "alpha", servers: { fixture: { alpha: "alpha.fixture", beta: "beta.fixture" } } },
                  servers: { "alpha.fixture": fixture, "beta.fixture": fixture }
              }
            : { version: 1, servers: { fixture } },
        { gatewayEnv: {}, idleTimeoutMs: 0, toolCallTimeoutMs: 60_000 }
    );
}

function createClient(port: number, token: string, route: string): PoolClient {
    const url = `http://127.0.0.1:${port}${route}`;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const post = (sessionId: string | null, body: unknown, signal?: AbortSignal): Promise<Response> => {
        const request: RequestInit = {
            method: "POST",
            headers: sessionId ? { ...headers, "mcp-session-id": sessionId } : headers,
            body: JSON.stringify(body)
        };
        if (signal) request.signal = signal;
        return fetch(url, request);
    };
    return {
        post,
        open: async (signal?: AbortSignal): Promise<string> => {
            const response = await post(
                null,
                { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } },
                signal
            );
            assert.equal(response.status, 200);
            const sessionId = response.headers.get("mcp-session-id");
            assert.ok(sessionId);
            assert.ok((await readJsonRpcReply(response)).result);
            return sessionId;
        },
        stream: (sessionId: string): Promise<SseStream> =>
            new Promise<SseStream>((resolve, reject) => {
                let buffer = "";
                let isClosed = false;
                const waiters = new Map<string, () => void>();
                const request = http.request({
                    host: "127.0.0.1",
                    port,
                    path: route,
                    method: "GET",
                    agent: false,
                    headers: {
                        authorization: `Bearer ${token}`,
                        "mcp-session-id": sessionId,
                        accept: "text/event-stream"
                    }
                });
                request.on("error", reject);
                request.on("response", (response) => {
                    if (response.statusCode !== 200) {
                        request.destroy();
                        reject(new Error(`expected an SSE stream, got ${response.statusCode}`));
                        return;
                    }
                    response.setEncoding("utf8");
                    response.on("data", (chunk: string) => {
                        buffer += chunk;
                        for (const [needle, waiter] of waiters) {
                            if (!buffer.includes(needle)) continue;
                            waiters.delete(needle);
                            waiter();
                        }
                    });
                    response.on("close", () => {
                        isClosed = true;
                    });
                    resolve({
                        waitFor: (needle: string) =>
                            buffer.includes(needle)
                                ? Promise.resolve()
                                : new Promise<void>((_resolve) => {
                                      waiters.set(needle, _resolve);
                                  }),
                        get isClosed() {
                            return isClosed;
                        },
                        close: () => {
                            request.destroy();
                        }
                    });
                });
                request.end();
            })
    };
}

test(
    "the bounded transport-session retention retires an idle transport, never an active request or an SSE owner",
    { timeout: 120_000 },
    async (t) => {
        const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-retention-"));
        writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, t.signal]);
        const streams: SseStream[] = [];
        let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
        try {
            pool = await startFixturePool(temporary.path);
            const client = createClient(pool.port, pool.token, FIXTURE_ROUTE);

            // The transport that owns a request that is still in flight.
            const active = await client.open(signal);
            const activeStream = await client.stream(active);
            streams.push(activeStream);
            const held = client.post(
                active,
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "hold", arguments: { label: "held" }, _meta: { progressToken: 7 } }
                },
                signal
            );
            void held.catch(() => undefined);
            await activeStream.waitFor("held");

            // The transport that owns a live SSE stream and no request.
            const owner = await client.open(signal);
            const ownerStream = await client.stream(owner);
            streams.push(ownerStream);

            // Idle transports that fill the bounded retention.
            const idle: string[] = [];
            for (let index = 0; index < RETAINED_SESSION_CAP - 2; index += 1) {
                idle.push(await client.open(signal));
            }
            assert.equal(pool.stats().fixture?.sessions, RETAINED_SESSION_CAP);

            // One more admission: the gateway retires a proven idle transport.
            const admitted = await client.open(signal);
            assert.equal(pool.stats().fixture?.sessions, RETAINED_SESSION_CAP);

            // The transport with the in-flight request and the SSE owner are untouched.
            assert.equal((await client.post(active, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status, 200);
            assert.equal((await client.post(owner, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status, 200);
            assert.equal(activeStream.isClosed, false);
            assert.equal(ownerStream.isClosed, false);

            // The least recently seen idle transport is the one that was retired.
            const retiredSession = idle[0];
            assert.ok(retiredSession);
            const keptSession = idle[1];
            assert.ok(keptSession);
            const retired = await client.post(retiredSession, { jsonrpc: "2.0", id: 2, method: "ping" }, signal);
            assert.equal(retired.status, 404);
            const keptIdle = await client.post(keptSession, { jsonrpc: "2.0", id: 2, method: "ping" }, signal);
            assert.equal(keptIdle.status, 200);

            // The in-flight request still settles and still notifies its transport.
            const release = await client.post(admitted, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "release" } }, signal);
            assert.equal((await readJsonRpcReply(release)).result.content[0].text, "released");
            await activeStream.waitFor("held-released");
            assert.equal((await readJsonRpcReply(await held)).result.content[0].text, "held");
        } finally {
            abort.abort();
            for (const stream of streams) stream.close();
            await pool?.close();
            temporary.remove();
        }
    }
);

test("the bounded transport-session retention refuses a new admission when no retained transport is idle", { timeout: 120_000 }, async (t) => {
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-retention-cap-"));
    writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, t.signal]);
    const streams: SseStream[] = [];
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    try {
        pool = await startFixturePool(temporary.path);
        const client = createClient(pool.port, pool.token, FIXTURE_ROUTE);

        // Every retained transport owns a live SSE stream, so none of them is idle.
        const sessions: string[] = [];
        for (let index = 0; index < RETAINED_SESSION_CAP; index += 1) {
            const sessionId = await client.open(signal);
            streams.push(await client.stream(sessionId));
            sessions.push(sessionId);
        }
        assert.equal(pool.stats().fixture?.sessions, RETAINED_SESSION_CAP);

        const refused = await client.post(
            null,
            { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } },
            signal
        );
        assert.equal(refused.status, 503);
        const error = await readJsonRpcReply(refused);
        assert.match(error.error?.message ?? "", /transport sessions/);
        assert.equal(pool.stats().fixture?.sessions, RETAINED_SESSION_CAP);

        // The refusal disturbs nothing that was already admitted.
        const admitted = sessions[0];
        assert.ok(admitted);
        const admittedStream = streams[0];
        assert.ok(admittedStream);
        assert.equal((await client.post(admitted, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status, 200);
        assert.equal(admittedStream.isClosed, false);
    } finally {
        abort.abort();
        for (const stream of streams) stream.close();
        await pool?.close();
        temporary.remove();
    }
});

test("the bounded transport-session retention keeps a transport that still owns a task receipt", { timeout: 120_000 }, async (t) => {
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-retention-receipt-"));
    writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, t.signal]);
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    try {
        pool = await startFixturePool(temporary.path);
        const client = createClient(pool.port, pool.token, FIXTURE_ROUTE);

        // The transport that owns a task receipt.
        const receipts = await client.open(signal);
        const created = await client.post(
            receipts,
            {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "task", arguments: { label: "receipt" }, task: {} }
            },
            signal
        );
        const receipt = await readJsonRpcReply(created);
        assert.equal(receipt.result.task.taskId, "task-receipt");

        // Idle transports that fill the bounded retention.
        const idle: string[] = [];
        for (let index = 0; index < RETAINED_SESSION_CAP - 1; index += 1) {
            idle.push(await client.open(signal));
        }
        assert.equal(pool.stats().fixture?.sessions, RETAINED_SESSION_CAP);

        // One more admission: the transport that owns the receipt is kept.
        await client.open(signal);
        assert.equal(pool.stats().fixture?.sessions, RETAINED_SESSION_CAP);
        assert.equal((await client.post(receipts, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status, 200);
        const retiredSession = idle[0];
        assert.ok(retiredSession);
        const retired = await client.post(retiredSession, { jsonrpc: "2.0", id: 2, method: "ping" }, signal);
        assert.equal(retired.status, 404);

        // The receipt is still reachable through the transport that owns it.
        const status = await client.post(receipts, { jsonrpc: "2.0", id: 3, method: "tasks/get", params: { taskId: "task-receipt" } }, signal);
        assert.equal((await readJsonRpcReply(status)).result.taskId, "task-receipt");
    } finally {
        abort.abort();
        await pool?.close();
        temporary.remove();
    }
});

test("the shared surface retains its transport sessions on the session owner's route", { timeout: 120_000 }, async (t) => {
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-retention-surface-"));
    writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, t.signal]);
    const streams: SseStream[] = [];
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    try {
        pool = await startFixturePool(temporary.path, true);
        const client = createClient(pool.port, pool.token, SHARED_SURFACE_ROUTE);

        // The transport that owns a request that is still in flight.
        const active = await client.open(signal);
        const activeStream = await client.stream(active);
        streams.push(activeStream);
        const held = client.post(
            active,
            {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "hold", arguments: { label: "held" }, _meta: { progressToken: 7 } }
            },
            signal
        );
        void held.catch(() => undefined);
        await activeStream.waitFor("held");

        // Idle transports that fill the bounded retention of the session owner.
        const idle: string[] = [];
        for (let index = 0; index < RETAINED_SESSION_CAP - 1; index += 1) {
            idle.push(await client.open(signal));
        }
        assert.equal(pool.stats()["alpha.fixture"]?.sessions, RETAINED_SESSION_CAP);

        // One more admission: the gateway retires a proven idle transport.
        await client.open(signal);
        assert.equal(pool.stats()["alpha.fixture"]?.sessions, RETAINED_SESSION_CAP);

        // The transport with the in-flight request is untouched.
        assert.equal((await client.post(active, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status, 200);
        assert.equal(activeStream.isClosed, false);
        const retiredSession = idle[0];
        assert.ok(retiredSession);
        const retired = await client.post(retiredSession, { jsonrpc: "2.0", id: 2, method: "ping" }, signal);
        assert.equal(retired.status, 404);

        // The in-flight request still settles on the shared surface.
        const releaseSession = idle[1];
        assert.ok(releaseSession);
        const release = await client.post(releaseSession, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "release" } }, signal);
        assert.equal((await readJsonRpcReply(release)).result.content[0].text, "released");
        await activeStream.waitFor("held-released");
        assert.equal((await readJsonRpcReply(await held)).result.content[0].text, "held");
    } finally {
        abort.abort();
        for (const stream of streams) stream.close();
        await pool?.close();
        temporary.remove();
    }
});

function startChunkedPost(
    port: number,
    token: string,
    route: string,
    sessionId: string,
    firstChunk: string
): {
    readonly finish: (rest: string) => Promise<{ readonly statusCode: number; readonly body: string }>;
    readonly destroy: () => void;
} {
    const completion = Promise.withResolvers<{ readonly statusCode: number; readonly body: string }>();
    const request = http.request({
        host: "127.0.0.1",
        port,
        path: route,
        method: "POST",
        agent: false,
        headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "mcp-session-id": sessionId,
            "transfer-encoding": "chunked"
        }
    });
    request.on("error", (error) => completion.reject(error));
    request.on("response", (response) => {
        const chunks: string[] = [];
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
            chunks.push(chunk);
        });
        response.on("end", () => {
            completion.resolve({ statusCode: response.statusCode ?? 0, body: chunks.join("") });
        });
    });
    request.write(firstChunk);
    return {
        finish: (rest: string) => {
            request.end(rest);
            return completion.promise;
        },
        destroy: () => {
            request.destroy();
        }
    };
}

test(
    "an authenticated HTTP POST for an existing no-SSE session protects it during pre-forward body reading while retiring the oldest idle session",
    { timeout: 120_000 },
    async (t) => {
        const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-retention-preforward-"));
        writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, t.signal]);
        let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
        let chunked: ReturnType<typeof startChunkedPost> | undefined;
        try {
            pool = await startFixturePool(temporary.path);
            const client = createClient(pool.port, pool.token, FIXTURE_ROUTE);

            // Oldest session has no SSE stream and no backend RPC yet.
            const active = await client.open(signal);
            const idle: string[] = [];
            for (let index = 0; index < RETAINED_SESSION_CAP - 1; index += 1) {
                idle.push(await client.open(signal));
            }
            assert.equal(pool.stats().fixture?.sessions, RETAINED_SESSION_CAP);

            // Hold an authenticated POST for `active` in its pre-forward body-reading window.
            chunked = startChunkedPost(pool.port, pool.token, FIXTURE_ROUTE, active, '{"jsonrpc":"2.0","id":7,');
            await delay(50);

            // Admit one more session at the 256-session cap: `active` must survive and `idle[0]` must be evicted.
            await client.open(signal);
            assert.equal(pool.stats().fixture?.sessions, RETAINED_SESSION_CAP);

            const retired = await client.post(idle[0]!, { jsonrpc: "2.0", id: 2, method: "ping" }, signal);
            assert.equal(retired.status, 404, "the oldest proven-idle session must be the eviction target");
            const keptIdle = await client.post(idle[1]!, { jsonrpc: "2.0", id: 2, method: "ping" }, signal);
            assert.equal(keptIdle.status, 200);

            // Completing the held chunked POST succeeds against the surviving active session.
            const completed = await chunked.finish('"method":"ping"}');
            chunked = undefined;
            assert.equal(completed.statusCode, 200, completed.body);
            const parsed = JSON.parse(completed.body) as { readonly id?: number; readonly result?: unknown };
            assert.equal(parsed.id, 7);
            assert.ok(parsed.result !== undefined);

            // Explicit HTTP DELETE still terminates a session immediately.
            const deleted = await fetch(`http://127.0.0.1:${pool.port}${FIXTURE_ROUTE}`, {
                method: "DELETE",
                headers: { authorization: `Bearer ${pool.token}`, "mcp-session-id": active },
                signal
            });
            assert.equal(deleted.status, 204);
            assert.equal((await client.post(active, { jsonrpc: "2.0", id: 8, method: "ping" }, signal)).status, 404);
        } finally {
            chunked?.destroy();
            abort.abort();
            await pool?.close();
            temporary.remove();
        }
    }
);

test(
    "shared-surface pre-forward HTTP POST marks the session owner's shared activity record at the 256-session cap",
    { timeout: 120_000 },
    async (t) => {
        const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-retention-surface-preforward-"));
        writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, t.signal]);
        let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
        let chunked: ReturnType<typeof startChunkedPost> | undefined;
        try {
            pool = await startFixturePool(temporary.path, true);
            const client = createClient(pool.port, pool.token, SHARED_SURFACE_ROUTE);

            const active = await client.open(signal);
            const idle: string[] = [];
            for (let index = 0; index < RETAINED_SESSION_CAP - 1; index += 1) {
                idle.push(await client.open(signal));
            }
            assert.equal(pool.stats()["alpha.fixture"]?.sessions, RETAINED_SESSION_CAP);

            chunked = startChunkedPost(pool.port, pool.token, SHARED_SURFACE_ROUTE, active, '{"jsonrpc":"2.0","id":9,');
            await delay(50);

            await client.open(signal);
            assert.equal(pool.stats()["alpha.fixture"]?.sessions, RETAINED_SESSION_CAP);
            assert.equal((await client.post(idle[0]!, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status, 404);

            const completed = await chunked.finish('"method":"ping"}');
            chunked = undefined;
            assert.equal(completed.statusCode, 200, completed.body);
            assert.equal((JSON.parse(completed.body) as { readonly id?: number }).id, 9);
        } finally {
            chunked?.destroy();
            abort.abort();
            await pool?.close();
            temporary.remove();
        }
    }
);

test(
    "expiring a terminal task receipt releases transport-session retention so the session can be retired when idle",
    { timeout: 120_000 },
    async (t) => {
        const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-retention-expiry-"));
        writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, t.signal]);
        let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
        try {
            pool = await startFixturePool(temporary.path);
            const client = createClient(pool.port, pool.token, FIXTURE_ROUTE);

            // Oldest session owns a terminal task receipt with a short 40ms TTL.
            const expiring = await client.open(signal);
            const created = await client.post(
                expiring,
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "task", arguments: { label: "short", status: "completed", ttl: 40 }, task: {} }
                },
                signal
            );
            assert.equal((await readJsonRpcReply(created)).result.task.taskId, "task-short");

            const idle: string[] = [];
            for (let index = 0; index < RETAINED_SESSION_CAP - 1; index += 1) {
                idle.push(await client.open(signal));
            }
            // Wait past the 40ms receipt TTL without calling stats() first so
            // createSession()/idleTransportSession() itself prunes the expired receipt.
            await delay(80);
            await client.open(signal);
            assert.equal(pool.stats().fixture?.sessions, RETAINED_SESSION_CAP);
            assert.equal(
                (await client.post(expiring, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status,
                404,
                "once its task receipt expires, the oldest idle session must be eligible for eviction"
            );
            assert.equal((await client.post(idle[0]!, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status, 200);
        } finally {
            abort.abort();
            await pool?.close();
            temporary.remove();
        }
    }
);

test(
    "non-primary shared role task receipt keeps its shared transport session from eviction at the 256-session cap",
    { timeout: 120_000 },
    async (t) => {
        const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-retention-beta-pin-"));
        writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, t.signal]);
        let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
        try {
            pool = await startFixturePool(temporary.path, true);
            const surface = createClient(pool.port, pool.token, SHARED_SURFACE_ROUTE);
            const beta = createClient(pool.port, pool.token, BETA_ROLE_ROUTE);

            const protectedSession = await surface.open(signal);
            const created = await beta.post(
                protectedSession,
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "task", arguments: { label: "beta-held" }, task: {} }
                },
                signal
            );
            assert.equal(created.status, 200);
            assert.equal((await readJsonRpcReply(created)).result.task.taskId, "task-beta-held");
            assert.equal(pool.stats()["beta.fixture"]?.retainedTasks, 1);
            assert.equal(pool.stats()["alpha.fixture"]?.retainedTasks, 0);

            const idle: string[] = [];
            for (let index = 0; index < RETAINED_SESSION_CAP - 1; index += 1) {
                idle.push(await surface.open(signal));
            }
            assert.equal(pool.stats()["alpha.fixture"]?.sessions, RETAINED_SESSION_CAP);

            await surface.open(signal);
            assert.equal(pool.stats()["alpha.fixture"]?.sessions, RETAINED_SESSION_CAP);
            assert.equal((await surface.post(idle[0]!, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status, 404);

            const fetched = await beta.post(
                protectedSession,
                { jsonrpc: "2.0", id: 3, method: "tasks/get", params: { taskId: "task-beta-held" } },
                signal
            );
            assert.equal(fetched.status, 200);
            assert.equal((await readJsonRpcReply(fetched)).result.taskId, "task-beta-held");
        } finally {
            abort.abort();
            await pool?.close();
            temporary.remove();
        }
    }
);

test(
    "expiring a non-primary shared role terminal task receipt releases its shared transport session on the next admission",
    { timeout: 120_000 },
    async (t) => {
        const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-retention-beta-expiry-"));
        writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, t.signal]);
        let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
        try {
            pool = await startFixturePool(temporary.path, true);
            const surface = createClient(pool.port, pool.token, SHARED_SURFACE_ROUTE);
            const beta = createClient(pool.port, pool.token, BETA_ROLE_ROUTE);

            const expiring = await surface.open(signal);
            const created = await beta.post(
                expiring,
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "task", arguments: { label: "beta-short", status: "completed", ttl: 40 }, task: {} }
                },
                signal
            );
            assert.equal(created.status, 200);
            assert.equal((await readJsonRpcReply(created)).result.task.taskId, "task-beta-short");

            const idle: string[] = [];
            for (let index = 0; index < RETAINED_SESSION_CAP - 1; index += 1) {
                idle.push(await surface.open(signal));
            }
            // Wait past the 40ms receipt TTL without calling stats() or another
            // beta task operation so ConversationRoleRoute.createSession() prunes
            // beta's expired task pin before sessionOwner admits at capacity.
            await delay(80);
            await surface.open(signal);
            assert.equal(pool.stats()["alpha.fixture"]?.sessions, RETAINED_SESSION_CAP);
            assert.equal(pool.stats()["beta.fixture"]?.retainedTasks, 0);
            assert.equal(
                (await surface.post(expiring, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status,
                404,
                "once beta's task receipt expires, the oldest idle shared session must be evicted"
            );
            assert.equal((await surface.post(idle[0]!, { jsonrpc: "2.0", id: 2, method: "ping" }, signal)).status, 200);
        } finally {
            abort.abort();
            await pool?.close();
            temporary.remove();
        }
    }
);

test("the shared body collector preserves JSON-RPC batch dispatch and response order", { timeout: 120_000 }, async (t) => {
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-batch-body-"));
    writeFileSync(path.join(temporary.path, "backend.mjs"), FIXTURE_BACKEND);
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    try {
        pool = await startFixturePool(temporary.path);
        const client = createClient(pool.port, pool.token, FIXTURE_ROUTE);
        const sessionId = await client.open(t.signal);
        const response = await client.post(
            sessionId,
            [
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "task", arguments: { label: "batch-first" }, task: {} }
                },
                {
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/call",
                    params: { name: "task", arguments: { label: "batch-second" }, task: {} }
                }
            ],
            t.signal
        );

        assert.equal(response.status, 200);
        assert.deepEqual(
            ((await response.json()) as Array<{ id: number; result: { task: { taskId: string } } }>).map((reply) => [
                reply.id,
                reply.result.task.taskId
            ]),
            [
                [1, "task-batch-first"],
                [2, "task-batch-second"]
            ]
        );
    } finally {
        await pool?.close();
        temporary.remove();
    }
});
