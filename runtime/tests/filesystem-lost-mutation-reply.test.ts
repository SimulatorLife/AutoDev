import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

import { startChatgptBackendPool } from "../src/mcp/chatgpt-backend-pool.ts";
import { createGatewayAdmission, ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { resolveMcpCommand } from "../src/mcp/launcher.ts";
import { selectFixtureWorkspace } from "./support/external-workspace-store.ts";
import { readJsonRpcReply } from "./support/json-rpc-reply.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const lostReplyRelay = String.raw`
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

const [marker, mode, binary, ...args] = process.argv.slice(2);
const child = spawn(binary, args, { stdio: ["pipe", "pipe", "inherit"] });
const lost = new Set();
const heldReads = new Set();
let reads = 0;
let lateDelivered = false;
let heldReadLine;
createInterface({ input: process.stdin }).on("line", line => {
    const message = JSON.parse(line);
    if (message.method === "tools/call" && message.params.name === "append_file" && message.params.arguments.content === "one mutation\n") lost.add(message.id);
    if (mode === "late" && message.method === "tools/call" && message.params.name === "read_text_file" && ++reads === 2) heldReads.add(message.id);
    child.stdin.write(line + "\n");
});
createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line);
    if (lost.delete(message.id) && message.result && message.result.isError !== true) {
        // The pinned server has actually committed the operation and replied;
        // only delivery to the gateway is lost.
        appendFileSync(marker, "committed\n");
        if (mode === "late") {
            // The test says when, so a slow host cannot deliver it too early.
            const release = setInterval(() => {
                if (!existsSync(marker + ".release")) return;
                clearInterval(release);
                process.stdout.write(line + "\n");
                lateDelivered = true;
                if (heldReadLine) process.stdout.write(heldReadLine + "\n");
            }, 20);
        }
        return;
    }
    if (heldReads.delete(message.id) && !lateDelivered) { heldReadLine = line; return; }
    process.stdout.write(line + "\n");
});
process.stdin.once("end", () => child.stdin.end());
let isStopping = false;
process.once("SIGTERM", () => {
    isStopping = true;
    child.kill("SIGTERM");
});
child.once("exit", code => {
    if (isStopping) process.exit(0);
    process.exitCode = code ?? 1;
});
`;

for (const mode of ["drop", "late"] as const)
    test(`hosted filesystem mutation with ${mode} native reply preserves the unknown outcome and mutation fence`, { timeout: 25_000 }, async () => {
        using root = mkdtempDisposableSync(path.join(tmpdir(), "ad-filesystem-lost-reply-"));
        const home = realpathSync(root.path);
        const workspace = path.join(home, "workspace");
        const codexHome = path.join(home, ".codex");
        mkdirSync(path.join(workspace, ".git"), { recursive: true });
        mkdirSync(codexHome);
        const target = path.join(workspace, "test.txt");
        const marker = path.join(home, "native-receipts");
        const relay = path.join(home, "relay.mjs");
        writeFileSync(target, "seed\n");
        writeFileSync(marker, "", { mode: 0o600 });
        writeFileSync(relay, lostReplyRelay, { mode: 0o600 });

        const conversation = "filesystem-mutation-reply-fixture";
        ensureLocalAdmission(codexHome);
        selectFixtureWorkspace({
            codexHome,
            conversationKey: createHash("sha256").update(conversation).digest("hex").slice(0, 24),
            role: "orchestrator",
            workspace
        });
        const native = resolveMcpCommand("filesystem");
        const admission = createGatewayAdmission({
            repositoryRoot: REPOSITORY_ROOT,
            node: process.execPath,
            home,
            codexHome,
            catalogueWorkspace: workspace,
            runtimeSource: path.join(REPOSITORY_ROOT, "runtime", "src"),
            // Real pinned filesystem server, exactly one isolated authorized root.
            // The fixture owns only the response-loss relay, not the filesystem implementation.
            backend: () => ({
                command: process.execPath,
                args: [relay, marker, mode, native.binary, ...native.args, "--confine-roots", "--", workspace]
            })
        });
        const startPool = () =>
            startChatgptBackendPool(
                {
                    version: 1,
                    servers: {
                        "orchestrator.workspace": { kind: "workspace-control", server: "workspace", role: "orchestrator", tools: ["get_workspace"] },
                        "orchestrator.filesystem": {
                            kind: "external-admitted",
                            role: "orchestrator",
                            server: "filesystem",
                            tools: ["read_text_file", "append_file"]
                        }
                    }
                },
                {
                    admission,
                    codexHome,
                    gatewayEnv: { HOME: home, CODEX_HOME: codexHome, PATH: process.env.PATH ?? "/usr/bin:/bin" },
                    toolCallTimeoutMs: mode === "late" ? 4000 : 1500
                }
            );
        const unconfirmed = async (from: Awaited<ReturnType<typeof startPool>>): Promise<unknown> => {
            const client = new Client({ name: "lost-reply-workspace", version: "1.0.0" });
            const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${from.port}/mcp/orchestrator.workspace`), {
                requestInit: { headers: { Authorization: `Bearer ${from.token}` } }
            });
            await client.connect(transport);
            try {
                const answer = await client.callTool({ name: "get_workspace", arguments: {}, _meta: { "openai/session": conversation } });
                return (answer.structuredContent as { unconfirmedFileChanges?: unknown }).unconfirmedFileChanges;
            } finally {
                await client.close();
            }
        };
        const withoutTimes = (changes: unknown) =>
            (changes as { readonly startedAt: string }[] | undefined)?.map(({ startedAt: _startedAt, ...change }) => change);
        const lost = [{ tool: "append_file", paths: [{ path: target, since: "changed" }] }];
        const pool = await startPool();
        try {
            const url = `http://127.0.0.1:${pool.port}/mcp/orchestrator.filesystem`;
            const post = (method: string, parameters: Record<string, unknown>, id: number, transport?: string) =>
                fetch(url, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${pool.token}`,
                        "content-type": "application/json",
                        ...(transport && { "mcp-session-id": transport })
                    },
                    body: JSON.stringify({ jsonrpc: "2.0", method, params: parameters, id }),
                    signal: AbortSignal.timeout(15_000)
                });
            const initialized = await post("initialize", { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {} }, 1);
            assert.equal(initialized.status, 200);
            const transport = initialized.headers.get("mcp-session-id");
            assert.ok(transport);
            await readJsonRpcReply(initialized);
            const call = async (name: string, arguments_: Record<string, unknown>, id: number) =>
                readJsonRpcReply(
                    await post(
                        "tools/call",
                        {
                            name,
                            arguments: arguments_,
                            _meta: { "openai/session": conversation }
                        },
                        id,
                        transport
                    )
                );
            const before = await call("read_text_file", { path: target }, 2);
            assert.equal(before.error, undefined);
            assert.notEqual(before.result?.isError, true);
            const initialSpawns = pool.stats()["orchestrator.filesystem"]?.spawns;
            assert.ok(initialSpawns);
            const mutation = call("append_file", { path: target, content: "one mutation\n" }, 3);
            let pendingRead: ReturnType<typeof call> | undefined;
            if (mode === "late") {
                // Its own deadline then falls well after the mutation's.
                await delay(3000);
                pendingRead = call("read_text_file", { path: target }, 4);
            }
            const outcome = await mutation;

            // These controls must pass before deciding that the lost response is
            // a valid regression. No retry or guessed completion is performed.
            assert.equal(readFileSync(marker, "utf8"), "committed\n");
            assert.equal(readFileSync(target, "utf8"), "seed\none mutation\n");
            assert.equal(outcome.id, 3);
            // Proposed bounded first-stage delivery contract: a hosted caller can
            // distinguish actual unknown outcome from settled pre-write refusal.
            // This does not assert a fabricated terminal receipt or authorize replay.
            assert.equal(outcome.result?.structuredContent?.status, "outcome_unknown");
            assert.equal(outcome.result?.structuredContent?.retryable, false);
            assert.notEqual(outcome.result?.isError, true);
            // The change is on record with what the file shows now, for whoever lost the reply.
            assert.deepEqual(withoutTimes(await unconfirmed(pool)), lost);
            if (pendingRead) {
                // The held read prevents retirement while the committed reply is still delayed.
                const refused = await call("append_file", { path: target, content: "must not run\n" }, 5);
                assert.equal(refused.result?.structuredContent?.status, "refused");
                assert.equal(refused.result?.structuredContent?.retryable, false);
                assert.equal(readFileSync(target, "utf8"), "seed\none mutation\n");
                writeFileSync(`${marker}.release`, "", { mode: 0o600 });
                const inspection = await pendingRead;
                assert.equal(inspection.error, undefined);
                assert.notEqual(inspection.result?.isError, true);
            } else {
                // A missing receipt does not make the workspace unreadable or replay the original append.
                const inspected = await call("read_text_file", { path: target }, 4);
                assert.equal(inspected.error, undefined);
                assert.notEqual(inspected.result?.isError, true);
                assert.equal(readFileSync(target, "utf8"), "seed\none mutation\n");
                assert.equal(readFileSync(marker, "utf8"), "committed\n");
                assert.equal(
                    pool.stats()["orchestrator.filesystem"]?.spawns,
                    initialSpawns + 1,
                    "the empty owned backend was retired before inspection"
                );
            }
            // The record outlives the gateway that was waiting for the reply.
            const replacement = await startPool();
            try {
                assert.deepEqual(withoutTimes(await unconfirmed(replacement)), lost);
            } finally {
                await replacement.close();
            }
            // Verified process retirement or the exact matching late reply ends the in-flight fence. A distinct new operation is allowed.
            const next = await call("append_file", { path: target, content: "new deliberate mutation\n" }, 6);
            assert.equal(next.error, undefined);
            assert.notEqual(next.result?.isError, true);
            assert.notEqual(next.result?.structuredContent?.status, "refused");
            assert.equal(readFileSync(target, "utf8"), "seed\none mutation\nnew deliberate mutation\n");
            assert.deepEqual(withoutTimes(await unconfirmed(pool)), lost, "a later success on the same path does not answer for the lost change");
        } finally {
            await pool.close();
        }
    });
