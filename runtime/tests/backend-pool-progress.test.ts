import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { commandRequestTimeout } from "../src/mcp/chatgpt-backend-pool-hosted-command.ts";
import { createChatgptSessionObserver } from "../src/mcp/chatgpt-session-observation.ts";
import type { NativeSessionObservation } from "../src/shared/native-session-observation.ts";
import { assertJsonRpcError, readJsonRpcReply } from "./support/json-rpc-reply.ts";

test("command result calls allow the approved execution and cleanup deadline, without changing other MCP timeouts", () => {
    assert.equal(commandRequestTimeout(60_000, undefined), 60_000);
    assert.equal(commandRequestTimeout(60_000, 1000), 60_000);
    assert.equal(commandRequestTimeout(60_000, 900_000), 930_000);
    assert.equal(commandRequestTimeout(15_000, 300_000), 330_000);
});

test(
    "pooled MCP progress is scoped to pending requests, not broadcast across sessions",
    {
        timeout: 30_000
    },
    async (t) => {
        const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-progress-"));
        const script = path.join(temporary.path, "backend.mjs");
        writeFileSync(
            script,
            String.raw`import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const progress = (progressToken, message) => send({
  method: "notifications/progress",
  params: { progressToken, progress: 1, message }
});
const finish = (request) => send({ id: request.id, result: {
  content: [{ type: "text", text: request.params.arguments.label }]
} });
const calls = [];
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({ id: request.id, result: {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "progress-fixture", version: "1" }
    } });
  } else if (request.method === "tools/call") {
    if (request.params.arguments.label === "no-token") {
      progress(request.id, "unrequested");
      finish(request);
      return;
    }
    calls.push(request);
    if (calls.length !== 2) return;
    const [first, second] = calls;
    for (const call of calls) {
      progress(call.params._meta.progressToken, call.params.arguments.label);
    }
    progress("not-a-request", "unsolicited");
    send({ method: "notifications/tools/list_changed", params: { _meta: { private: "fixture-private" } } });
    finish(first);
    progress(first.params._meta.progressToken, "late");
    finish(second);
  }
});
`
        );
        let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, t.signal]);
        const observations: NativeSessionObservation[] = [];
        try {
            pool = await startChatgptBackendPool(
                {
                    version: 1,
                    servers: {
                        fixture: {
                            kind: "stdio",
                            server: "fixture",
                            command: process.execPath,
                            args: [script],
                            cwd: temporary.path,
                            tools: ["echo"]
                        }
                    }
                },
                {
                    gatewayEnv: {},
                    idleTimeoutMs: 0,
                    chatgptSessions: createChatgptSessionObserver(async (observation) => {
                        observations.push(observation);
                    })
                }
            );
            const url = `http://127.0.0.1:${pool.port}/mcp/fixture`;
            const headers = {
                authorization: `Bearer ${pool.token}`,
                "content-type": "application/json"
            };
            const request = (sessionId: string | null, body: unknown) =>
                fetch(url, {
                    method: "POST",
                    headers: sessionId ? { ...headers, "mcp-session-id": sessionId } : headers,
                    body: JSON.stringify(body),
                    signal
                });
            const open = async () => {
                const response = await request(null, {
                    jsonrpc: "2.0",
                    id: 0,
                    method: "initialize",
                    params: { protocolVersion: "2025-03-26", capabilities: {} }
                });
                assert.equal(response.status, 200);
                const id = response.headers.get("mcp-session-id");
                assert.ok(id);
                assert.ok((await readJsonRpcReply(response)).result);
                const stream = await fetch(url, {
                    headers: {
                        ...headers,
                        "mcp-session-id": id,
                        accept: "text/event-stream"
                    },
                    signal
                });
                assert.equal(stream.status, 200);
                // Consume each stream concurrently; DELETE ends it deterministically.
                const events = stream.text();
                // A failed assertion can close the stream before we await its body.
                void events.catch(() => undefined);
                return { id, events };
            };
            const [a, b] = await Promise.all([open(), open()]);
            assert.deepEqual(observations, []);
            const call = (id: string, label: string, isWithProgress = true) =>
                request(id, {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: {
                        name: "echo",
                        arguments: { label },
                        ...(isWithProgress && {
                            _meta: {
                                progressToken: 0,
                                "openai/session": "platform-private-conversation"
                            }
                        })
                    }
                });
            const [first, second] = await Promise.all([call(a.id, "first"), call(b.id, "second")]);
            assert.equal((await readJsonRpcReply(first)).result.content[0].text, "first");
            assert.equal((await readJsonRpcReply(second)).result.content[0].text, "second");
            assert.equal((await readJsonRpcReply(await call(a.id, "no-token", false))).result.content[0].text, "no-token");
            for (const session of [a, b]) {
                const closed = await fetch(url, {
                    method: "DELETE",
                    headers: { ...headers, "mcp-session-id": session.id },
                    signal
                });
                assert.equal(closed.status, 204);
            }
            const notifications = async (stream: Promise<string>) => {
                const messages = (await stream)
                    .split("\n")
                    .filter((line) => line.startsWith("data: "))
                    .map((line) => JSON.parse(line.slice(6)));
                assert.deepEqual(
                    messages.filter((message) => message.method === "notifications/tools/list_changed"),
                    [{ jsonrpc: "2.0", method: "notifications/tools/list_changed" }]
                );
                return messages
                    .filter((message) => message.method !== "notifications/tools/list_changed")
                    .map((message) => ProgressNotificationSchema.parse(message).params);
            };
            assert.deepEqual(await notifications(a.events), [{ progressToken: 0, progress: 1, message: "first" }]);
            assert.deepEqual(await notifications(b.events), [{ progressToken: 0, progress: 1, message: "second" }]);
            assert.equal(pool.stats().fixture?.spawns, 1);
            await setImmediate();
            const digest = createHash("sha256").update("platform-private-conversation").digest("hex").slice(0, 24);
            assert.deepEqual(
                observations,
                ["tool_start", "tool_stop"].map((event) => ({
                    client: "chatgpt",
                    sessionId: digest,
                    event,
                    model: null,
                    provider: null,
                    workspace: null
                }))
            );
        } finally {
            abort.abort();
            await pool?.close();
            temporary.remove();
        }
    }
);

test("disconnect cancels only the invocation on that HTTP response", { timeout: 15_000 }, async (t) => {
    const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-pool-disconnect-"));
    const script = path.join(temporary.path, "backend.mjs");
    writeFileSync(
        script,
        String.raw`import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const pending = new Map();
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({ id: request.id, result: {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "disconnect-fixture", version: "1" }
    } });
  } else if (request.method === "tools/call") {
    pending.set(request.params.arguments.label, request);
    if (pending.size === 2) {
      const first = pending.get("disconnect");
      send({ method: "notifications/progress",
        params: { progressToken: first.params._meta.progressToken, progress: 1, message: "both admitted" } });
    }
  } else if (request.method === "notifications/cancelled") {
    if (request.params.requestId !== pending.get("disconnect").id) {
      throw new Error("wrong invocation cancelled");
    }
    send({ id: pending.get("disconnect").id, result: { content: [{type:"text",text:"late"}] } });
    send({ id: pending.get("survive").id, result: { content: [{type:"text",text:"survived"}] } });
  }
});
`
    );
    const disconnect = new AbortController();
    const streamAbort = new AbortController();
    let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
    try {
        pool = await startChatgptBackendPool(
            {
                version: 1,
                servers: {
                    fixture: {
                        kind: "stdio",
                        server: "fixture",
                        command: process.execPath,
                        args: [script],
                        cwd: temporary.path,
                        tools: ["echo"]
                    }
                }
            },
            { gatewayEnv: {}, toolCallTimeoutMs: 60_000 }
        );
        const url = `http://127.0.0.1:${pool.port}/mcp/fixture`;
        const headers = {
            authorization: `Bearer ${pool.token}`,
            "content-type": "application/json"
        };
        const request = (session: string | null, body: unknown, signal = t.signal) =>
            fetch(url, {
                method: "POST",
                headers: session ? { ...headers, "mcp-session-id": session } : headers,
                body: JSON.stringify(body),
                signal
            });
        const open = async () => {
            const reply = await request(null, {
                jsonrpc: "2.0",
                id: 0,
                method: "initialize",
                params: { protocolVersion: "2025-03-26", capabilities: {} }
            });
            const session = reply.headers.get("mcp-session-id");
            assert.ok(session);
            assert.ok((await readJsonRpcReply(reply)).result);
            return session;
        };
        const [first, second] = await Promise.all([open(), open()]);
        const stream = await fetch(url, {
            headers: {
                ...headers,
                "mcp-session-id": first,
                accept: "text/event-stream"
            },
            signal: AbortSignal.any([streamAbort.signal, t.signal])
        });
        const reader = stream.body!.getReader();
        const call = (session: string, label: string, signal?: AbortSignal) =>
            request(
                session,
                {
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: {
                        name: "echo",
                        arguments: { label },
                        _meta: { progressToken: 0 }
                    }
                },
                signal
            );
        const abandoned = assert.rejects(call(first, "disconnect", AbortSignal.any([disconnect.signal, t.signal])));
        const surviving = call(second, "survive");
        void surviving.catch(() => undefined);
        let received = "";
        const decoder = new TextDecoder();
        while (!received.includes("both admitted")) {
            const chunk = await reader.read();
            assert.equal(chunk.done, false);
            received += decoder.decode(chunk.value, { stream: true });
        }
        disconnect.abort();
        await abandoned;
        const reply = await surviving;
        assert.equal((await readJsonRpcReply(reply)).result.content[0].text, "survived");
        assert.equal(pool.stats().fixture?.activeCalls, 0);
        assert.equal(pool.stats().fixture?.spawns, 1);
        await reader.cancel();
    } finally {
        disconnect.abort();
        streamAbort.abort();
        await pool?.close();
        temporary.remove();
    }
});

test(
    "external-admitted scopes route progress and allow unambiguous session cancellations without metadata",
    {
        timeout: 30_000
    },
    async (t) => {
        const temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-scoped-progress-cancel-"));
        const alpha = path.join(temporary.path, "alpha");
        const beta = path.join(temporary.path, "beta");
        mkdirSync(alpha);
        mkdirSync(beta);
        const script = path.join(temporary.path, "backend.mjs");
        writeFileSync(
            script,
            String.raw`import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const held = new Map();
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({ id: request.id, result: {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "scoped-fixture", version: "1" }
    } });
  } else if (request.method === "tools/call") {
    const { action, label } = request.params.arguments;
    if (action === "hold") {
      held.set(request.id, label);
      send({
        method: "notifications/progress",
        params: { progressToken: request.params._meta.progressToken, progress: 1, message: label }
      });
    } else if (action === "release") {
      for (const [id, value] of held) {
        if (value === label) {
          held.delete(id);
          send({ id, result: { content: [{ type: "text", text: value }] } });
        }
      }
      send({ id: request.id, result: { content: [{ type: "text", text: "released" }] } });
    }
  } else if (request.method === "notifications/cancelled") {
    held.delete(request.params.requestId);
  }
});
`
        );
        const digest = (name: string) => createHash("sha256").update(name).digest("hex").slice(0, 24);
        const bindings = new Map([
            [digest("conv-alpha"), { workspace: alpha, session: "sess-alpha" }],
            [digest("conv-beta"), { workspace: beta, session: "sess-beta" }]
        ]);
        let pool: Awaited<ReturnType<typeof startChatgptBackendPool>> | undefined;
        const streamAbort = new AbortController();
        try {
            pool = await startChatgptBackendPool(
                {
                    version: 1,
                    servers: {
                        "orchestrator.fixture": {
                            kind: "external-admitted",
                            role: "orchestrator",
                            server: "fixture",
                            tools: ["hold"]
                        }
                    }
                },
                {
                    gatewayEnv: {},
                    idleTimeoutMs: 0,
                    toolCallTimeoutMs: 10_000,
                    admission: {
                        secret: Buffer.alloc(32, 7).toString("hex"),
                        catalogueWorkspace: temporary.path,
                        workspaceKey: (workspace) => {
                            if (workspace === alpha) return "alpha";
                            if (workspace === beta) return "beta";
                            return null;
                        },
                        resolveExternal: (conversationKey, role) => {
                            const found = bindings.get(conversationKey);
                            return found ? { ...found, role, expiresAt: Date.now() + 60_000 } : null;
                        },
                        provision: (server, _role, workspace) => ({
                            server,
                            command: process.execPath,
                            args: [script],
                            cwd: workspace
                        })
                    }
                }
            );
            const url = `http://127.0.0.1:${pool.port}/mcp/orchestrator.fixture`;
            const headers = {
                authorization: `Bearer ${pool.token}`,
                "content-type": "application/json"
            };
            const post = (session: string | null, body: unknown) =>
                fetch(url, {
                    method: "POST",
                    headers: session ? { ...headers, "mcp-session-id": session } : headers,
                    body: JSON.stringify(body),
                    signal: t.signal
                });
            const open = async () => {
                const reply = await post(null, {
                    jsonrpc: "2.0",
                    id: 0,
                    method: "initialize",
                    params: { protocolVersion: "2025-03-26", capabilities: {} }
                });
                assert.ok((await readJsonRpcReply(reply)).result);
                return reply.headers.get("mcp-session-id")!;
            };
            const [session, otherSession] = await Promise.all([open(), open()]);
            const stream = await fetch(url, {
                headers: {
                    ...headers,
                    "mcp-session-id": session,
                    accept: "text/event-stream"
                },
                signal: AbortSignal.any([streamAbort.signal, t.signal])
            });
            const reader = stream.body!.getReader();
            const decoder = new TextDecoder();
            const call = async (conversation: string, id: number, action: string, label: string) => {
                const response = await post(session, {
                    jsonrpc: "2.0",
                    id,
                    method: "tools/call",
                    params: {
                        name: "hold",
                        arguments: { action, label },
                        _meta: { "openai/session": conversation, progressToken: id }
                    }
                });
                return readJsonRpcReply(response);
            };
            const cancelUnscoped = async (targetSession: string, requestId: number) => {
                const response = await post(targetSession, {
                    jsonrpc: "2.0",
                    method: "notifications/cancelled",
                    params: { requestId }
                });
                assert.equal(response.status, 202);
                await response.text();
            };

            // 1. Unique pending request receives scoped SSE progress and cancels cleanly without metadata.
            const heldUnique = call("conv-alpha", 11, "hold", "unique-progress");
            void heldUnique.catch(() => undefined);
            let sseText = "";
            while (!sseText.includes("unique-progress")) {
                const chunk = await reader.read();
                assert.equal(chunk.done, false);
                sseText += decoder.decode(chunk.value, { stream: true });
            }
            await cancelUnscoped(otherSession, 11);
            await cancelUnscoped(session, 11);
            assertJsonRpcError(await heldUnique, /cancelled/u);

            // 2. Ambiguous duplicate requestId across two scopes on one session fails closed.
            const heldA = call("conv-alpha", 42, "hold", "ambig-a");
            const heldB = call("conv-beta", 42, "hold", "ambig-b");
            void heldA.catch(() => undefined);
            void heldB.catch(() => undefined);
            while (!sseText.includes("ambig-a") || !sseText.includes("ambig-b")) {
                const chunk = await reader.read();
                assert.equal(chunk.done, false);
                sseText += decoder.decode(chunk.value, { stream: true });
            }
            await cancelUnscoped(session, 42);
            await call("conv-alpha", 43, "release", "ambig-a");
            await call("conv-beta", 43, "release", "ambig-b");
            assert.equal((await heldA).result.content[0].text, "ambig-a");
            assert.equal((await heldB).result.content[0].text, "ambig-b");
            await reader.cancel();
        } finally {
            streamAbort.abort();
            await pool?.close();
            temporary.remove();
        }
    }
);
