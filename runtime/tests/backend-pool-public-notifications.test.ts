import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { readJsonRpcReply } from "./support/json-rpc-reply.ts";

const BACKEND = String.raw`
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
const [role, marker] = process.argv.slice(2);
const send = (message) => process.stdout.write(JSON.stringify({jsonrpc:"2.0", ...message}) + "\n");
let changed = false;
if (role === "secondary") setInterval(() => {
  if (changed || !existsSync(marker)) return;
  changed = true;
  send({method:"notifications/tools/list_changed", params:{_meta:{private:"never-forward-this"}}});
}, 20);
createInterface({input:process.stdin}).on("line", (line) => {
 const m = JSON.parse(line);
 if (m.method === "initialize") send({id:m.id,result:{
   protocolVersion:m.params.protocolVersion, capabilities:{tools:{listChanged:true}}, serverInfo:{name:role,version:"1"}
 }});
 else if (m.method === "tools/list") send({id:m.id,result:{tools:[
   {name:"read",inputSchema:{type:"object"}},
   ...(changed ? [{name:"extra",inputSchema:{type:"object"}}] : [])
 ]}});
});
`;

test("secondary public role invalidates only its own combined surface's live tool lists", { timeout: 15_000 }, async (t) => {
    using temporary = mkdtempDisposableSync(path.join(tmpdir(), "autodev-public-notifications-"));
    const script = path.join(temporary.path, "backend.mjs");
    const marker = path.join(temporary.path, "publish");
    writeFileSync(script, BACKEND);
    const spec = (role: string, tools: string[]) => ({
        kind: "stdio" as const,
        server: "fixture",
        command: process.execPath,
        args: [script, role, marker],
        cwd: temporary.path,
        tools
    });
    const pool = await startChatgptBackendPool(
        {
            version: 1,
            surface: {
                primaryRole: "orchestrator",
                servers: {
                    fixture: { orchestrator: "orchestrator.fixture", explorer: "explorer.fixture" },
                    unrelated: { orchestrator: "orchestrator.other" }
                }
            },
            servers: {
                "orchestrator.fixture": spec("primary", ["read"]),
                "explorer.fixture": spec("secondary", ["read", "extra"]),
                "orchestrator.other": { ...spec("unrelated", ["read"]), server: "unrelated" }
            }
        },
        { gatewayEnv: {}, idleTimeoutMs: 0 }
    );
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, t.signal]);
    const headers = { authorization: `Bearer ${pool.token}`, "content-type": "application/json" };
    const post = (server: string, session: string | null, body: unknown) =>
        fetch(`http://127.0.0.1:${pool.port}/mcp/${server}`, {
            method: "POST",
            headers: session ? { ...headers, "mcp-session-id": session } : headers,
            body: JSON.stringify(body),
            signal
        });
    const open = async (server: string) => {
        const response = await post(server, null, {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {} }
        });
        assert.equal(response.status, 200);
        const session = response.headers.get("mcp-session-id");
        assert.ok(session);
        assert.ok((await readJsonRpcReply(response)).result);
        const stream = await fetch(`http://127.0.0.1:${pool.port}/mcp/${server}`, {
            headers: { ...headers, "mcp-session-id": session, accept: "text/event-stream" },
            signal
        });
        assert.equal(stream.status, 200);
        const events = stream.text();
        void events.catch(() => undefined);
        return { server, session, events };
    };
    const list = async ({ server, session }: Awaited<ReturnType<typeof open>>) =>
        readJsonRpcReply(await post(server, session, { jsonrpc: "2.0", id: 2, method: "tools/list" }));
    try {
        const a = await open("chatgpt.fixture");
        const b = await open("chatgpt.fixture");
        const c = await open("chatgpt.unrelated");
        const direct = await open("orchestrator.fixture");
        assert.doesNotMatch(JSON.stringify(await list(a)), /"name":"extra"/u);
        assert.ok((await list(c)).result);
        assert.doesNotMatch(JSON.stringify(await list(direct)), /"name":"extra"/u);
        writeFileSync(marker, "public catalogue changed");
        let isVisible = false;
        for (let attempt = 0; attempt < 40; attempt++) {
            if (/"name":"extra"/u.test(JSON.stringify(await list(a)))) {
                isVisible = true;
                break;
            }
            await delay(50);
        }
        assert.ok(isVisible, "secondary actually changed the approved public catalogue");
        assert.match(JSON.stringify(await list(b)), /"name":"extra"/u);
        assert.doesNotMatch(JSON.stringify(await list(c)), /"name":"extra"/u);
        assert.doesNotMatch(JSON.stringify(await list(direct)), /"name":"extra"/u);
        for (const item of [a, b, c, direct]) {
            const closed = await fetch(`http://127.0.0.1:${pool.port}/mcp/${item.server}`, {
                method: "DELETE",
                headers: { ...headers, "mcp-session-id": item.session },
                signal
            });
            assert.equal(closed.status, 204);
        }
        const clean = "data: " + JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        assert.ok((await a.events).includes(clean), "first public subscriber receives invalidation");
        assert.ok((await b.events).includes(clean), "second public subscriber receives invalidation");
        assert.doesNotMatch(await c.events, /notifications\/tools\/list_changed/u);
        assert.doesNotMatch(await direct.events, /notifications\/tools\/list_changed/u);
        assert.doesNotMatch(await a.events, /never-forward-this/u);
        assert.doesNotMatch(await b.events, /never-forward-this/u);
    } finally {
        abort.abort();
        await pool.close();
    }
});
