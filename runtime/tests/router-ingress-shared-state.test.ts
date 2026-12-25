import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect as connectUnixSocket, createServer as createUnixServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
    CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    roleEligibilitySnapshotSchema
} from "@simulatorlife/autodev-core";

import { ProviderCooldowns } from "../src/router/cooldown/index.ts";
import { startRouterIngressProcess } from "../src/router/ingress-process.ts";
import { ManagedTransportReadiness } from "../src/router/managed-transport-readiness.ts";
import { loadRoutingConfig } from "../src/router/routing.ts";
import { SharedRouterStateClient, SharedRouterStateServer } from "../src/router/shared-state-ipc.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { authorizeManagedTurnReceipt, openManagedTurnReceipt, settleManagedTurnReceipt } from "../src/shared/managed-turn-receipt.ts";
import {
    ROUTER_INGRESS_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_RPC_ACTIONS
} from "../src/shared/router-ingress-client.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { publishRouterWorker } from "./support/router-worker-release.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

async function removePublishedTree(directory: string): Promise<void> {
    try {
        const info = await lstat(directory);
        if (info.isDirectory() && !info.isSymbolicLink()) {
            await chmod(directory, 0o700);
            const entries = await readdir(directory, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isDirectory()) await removePublishedTree(path.join(directory, entry.name));
            }
        }
    } catch {
        // Already removed before teardown.
    }
    await rm(directory, { recursive: true, force: true });
}

function managedTurnFixture() {
    const receipts = new Map<string, { id: string; fd: number; owner: SharedRouterStateClient }>();
    return {
        async reserve(client: SharedRouterStateClient, label: string, subject: string, sessionId: string, provider: string, model: string) {
            const id = randomUUID();
            const result = (await client.call("reserve_managed_turn", { id, subject, sessionId, provider, model, pid: process.pid })) as {
                reason: string | null;
                receiptPath?: string;
            };
            if (result.reason === null) {
                assert.ok(result.receiptPath);
                const fd = openManagedTurnReceipt(result.receiptPath, id);
                authorizeManagedTurnReceipt(fd);
                receipts.set(label, { id, fd, owner: client });
            }
            return { reason: result.reason };
        },
        async release(client: SharedRouterStateClient, label: string) {
            const receipt = receipts.get(label);
            assert.ok(receipt);
            if (receipt.owner === client) {
                settleManagedTurnReceipt(receipt.fd, true);
                closeSync(receipt.fd);
                receipts.delete(label);
            }
            return client.call("release_managed_turn", { id: receipt.id });
        },
        settleWithoutReply(label: string) {
            const receipt = receipts.get(label);
            assert.ok(receipt);
            settleManagedTurnReceipt(receipt.fd, true);
            closeSync(receipt.fd);
            receipts.delete(label);
        },
        close() {
            for (const receipt of receipts.values()) closeSync(receipt.fd);
            receipts.clear();
        }
    };
}

async function controlCall(
    socketPath: string,
    token: string,
    method: "GET" | "POST",
    pathname: string,
    body?: unknown
): Promise<{ status: number; body: Record<string, unknown> }> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const request = httpRequest(
            {
                socketPath,
                path: pathname,
                method,
                headers: {
                    authorization: `Bearer ${token}`,
                    ...(payload !== undefined && {
                        "content-type": "application/json",
                        "content-length": Buffer.byteLength(payload)
                    })
                }
            },
            (response) => {
                const chunks: Buffer[] = [];
                response.on("data", (chunk: Buffer) => {
                    chunks.push(chunk);
                });
                response.once("end", () => {
                    resolve({
                        status: response.statusCode ?? 500,
                        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
                    });
                });
            }
        );
        request.once("error", reject);
        if (payload !== undefined) request.write(payload);
        request.end();
    });
}

async function xacpxRpc(
    socketPath: string,
    method: string,
    parameters: Record<string, unknown>,
    signal?: AbortSignal
): Promise<{
    ok: boolean;
    result?: unknown;
    error?: { code: string; message: string };
}> {
    return new Promise((resolve, reject) => {
        const socket = connectUnixSocket({ path: socketPath, signal });
        let buffer = "";
        socket.setTimeout(15_000, () => socket.destroy(new Error("XACPX fixture RPC timed out")));
        socket.once("connect", () => {
            socket.write(`${JSON.stringify({ id: "rpc-1", method, params: parameters })}\n`);
        });
        socket.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            const index = buffer.indexOf("\n");
            if (index === -1) return;
            const line = buffer.slice(0, index).trim();
            socket.end();
            resolve(JSON.parse(line) as { ok: boolean; result?: unknown });
        });
        socket.once("error", reject);
    });
}

function watchFixtureTask(socketPath: string, coordinatorSession: string, startedFile: string, signal?: AbortSignal) {
    const response = xacpxRpc(
        socketPath,
        "task.watch",
        {
            coordinatorSession,
            taskId: path.basename(startedFile),
            fixtureStartedFile: startedFile
        },
        signal
    );
    return {
        response,
        started: () => didWaitForProbe({ sleep: delay, probe: async () => existsSync(startedFile) }, 2000),
        release: () => writeFile(startedFile + ".release", "")
    };
}

function workerHarnessSource(options: { xacpxAnnouncement?: "missing" | "wrong" | "unbound" } = {}): string {
    const concurrencyUrl = JSON.stringify(new URL("../src/router/concurrency/index.ts", import.meta.url).href);
    const cooldownUrl = JSON.stringify(new URL("../src/router/cooldown/index.ts", import.meta.url).href);
    const sharedStateUrl = JSON.stringify(new URL("../src/router/shared-state-ipc.ts", import.meta.url).href);
    const netUrl = JSON.stringify("node:net");
    const httpUrl = JSON.stringify("node:http");

    return [
        `import { createServer as createHttpServer } from ${httpUrl};`,
        `import { createServer as createUnixServer } from ${netUrl};`,
        'import { existsSync, writeFileSync } from "node:fs";',
        `import { ConcurrencyManager } from ${concurrencyUrl};`,
        `import { ProviderCooldowns } from ${cooldownUrl};`,
        `import { SharedRouterStateClient, sumCountsExcludingGeneration } from ${sharedStateUrl};`,
        `import { createAgentActivityTracker } from ${JSON.stringify(new URL("../src/agents/agent-activity.ts", import.meta.url).href)};`,
        "const id = process.env.AUTODEV_ROUTER_WORKER_GENERATION;",
        "const activity = createAgentActivityTracker();",
        "const concurrency = new ConcurrencyManager({ agentActivity: activity });",
        "const cooldowns = new ProviderCooldowns();",
        "const streams = new Set();",
        "let sharedClient = null;",
        "if (process.env.AUTODEV_ROUTER_SHARED_STATE_SOCKET) {",
        "  sharedClient = new SharedRouterStateClient({",
        "    socketPath: process.env.AUTODEV_ROUTER_SHARED_STATE_SOCKET,",
        "    generationId: id,",
        "    onSync: (snapshot) => {",
        "      cooldowns.restoreSyncState(snapshot.cooldowns);",
        "      concurrency.applySharedSyncState({",
        "        ...snapshot.concurrency,",
        "        externalSlotCounts: sumCountsExcludingGeneration(snapshot.subagentSlotsByGeneration, id)",
        "      });",
        "    }",
        "  });",
        "  await sharedClient.connectAndSync();",
        "  cooldowns.setMutationListener((delta) => sharedClient.notify('update_cooldown_delta', { delta }));",
        "  concurrency.setSharedMutator({",
        "    patchLimit: async ({ storedLimit, resetToConfigFile, expectedRevision }) =>",
        "      await sharedClient.call('set_concurrency_limit', { storedLimit, resetToConfigFile, ...(expectedRevision !== undefined && { expectedRevision }) }),",
        "    syncLocalSlots: (slotsBySession) => sharedClient.notify('set_generation_subagent_slots', { generationId: id, slotsBySession })",
        "  });",
        "}",
        "const xacpxSocket = process.env.AUTODEV_WORKER_XACPX_SOCKET;",
        options.xacpxAnnouncement === "unbound" ? "if (false) {" : "if (xacpxSocket) {",
        "  const sessions = new Set();",
        "  const ipc = createUnixServer((sock) => {",
        "    let buf = '';",
        "    sock.on('data', (c) => {",
        "      buf += c.toString('utf8');",
        "      for (;;) {",
        String.raw`        const idx = buf.indexOf('\n');`,
        "        if (idx === -1) break;",
        "        const req = JSON.parse(buf.slice(0, idx));",
        "        buf = buf.slice(idx + 1);",
        "        const cs = req.params?.coordinatorSession ?? req.params?.sourceHandle;",
        "        if (req.method === 'coordinator.register_external' && cs) sessions.add(cs);",
        String.raw`        const reply = JSON.stringify({ id: req.id, ok: true, result: { generationId: id, coordinatorSession: cs, known: sessions.has(cs) } }) + '\n';`,
        "        const startedFile = req.method === 'task.watch' && req.params?.fixtureStartedFile;",
        "        if (startedFile) {",
        // Poll for the release: fs.watch needs the host's FSEvents service,
        // which a confined test run cannot reach.
        "          const poll = setInterval(() => {",
        "            if (!existsSync(startedFile + '.release')) return;",
        "            clearInterval(poll);",
        "            sock.write(reply);",
        "          }, 10);",
        "          sock.once('close', () => clearInterval(poll));",
        "          writeFileSync(startedFile, id);",
        "          continue;",
        "        }",
        "        sock.write(reply);",
        "      }",
        "    });",
        "  });",
        "  await new Promise((r) => ipc.listen(xacpxSocket, r));",
        "}",
        "const http = createHttpServer(async (req, res) => {",
        "  if (req.url === '/health/readiness') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ status: 'ready', router: 'codex-model-router', lifecycle: { state: 'ready', draining: false } }));",
        "    return;",
        "  }",
        "  if (req.url === '/stream') {",
        "    res.writeHead(200, { 'content-type': 'text/event-stream' });",
        String.raw`    res.write('data: ' + id + '-open\n\n');`,
        "    streams.add(res);",
        "    res.once('close', () => streams.delete(res));",
        "    return;",
        "  }",
        "  if (req.url === '/finish-streams') {",
        String.raw`    for (const s of streams) s.end('data: ' + id + '-closed\n\n');`,
        "    res.end('ok');",
        "    return;",
        "  }",
        "  if (req.url === '/acquire-slot') {",
        "    const err = concurrency.tryAcquireSubagentSlot('sess-shared');",
        "    res.writeHead(err ? 429 : 200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ worker: id, denied: err, status: concurrency.concurrencyStatus() }));",
        "    return;",
        "  }",
        "  if (req.url === '/cool-provider') {",
        "    cooldowns.cooldownProvider('claude', { failureClass: 'quota_exhausted', resetsAt: new Date(Date.now() + 600_000).toISOString(), structured: true });",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ worker: id, cooled: cooldowns.isCooling('claude') }));",
        "    return;",
        "  }",
        `  if (req.url === ${JSON.stringify(`${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME}`)} && req.method === 'PATCH') {`,
        "    const chunks = []; for await (const c of req) chunks.push(c);",
        "    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));",
        "    const result = await concurrency.setMaxConcurrentThreadsPerSessionShared(body.maxConcurrentThreadsPerSession, body.revision);",
        "    res.writeHead(result.ok ? 200 : 409, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ worker: id, ...result, concurrency: concurrency.concurrencyStatus() }));",
        "    return;",
        "  }",
        "  if (req.url === '/status') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ worker: id, claudeCooling: cooldowns.isCooling('claude'), concurrency: concurrency.concurrencyStatus() }));",
        "    return;",
        "  }",
        "  if (req.url === '/crash') { process.exit(3); }",
        "  res.writeHead(200, { 'content-type': 'application/json' });",
        "  res.end(JSON.stringify({ worker: id }));",
        "});",
        "http.listen(0, '127.0.0.1', () => {",
        options.xacpxAnnouncement === "missing"
            ? "  process.send?.({ type: 'autodev-router-worker-listening', generationId: id, port: http.address().port });"
            : options.xacpxAnnouncement === "wrong"
              ? "  process.send?.({ type: 'autodev-router-worker-listening', generationId: id, port: http.address().port, xacpxSocket: xacpxSocket + '.other' });"
              : "  process.send?.({ type: 'autodev-router-worker-listening', generationId: id, port: http.address().port, ...(xacpxSocket && { xacpxSocket }) });",
        "});"
    ].join("\n");
}

test("concurrent worker cooldown changes preserve newer provider failures", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-cooldown-sync-"));
    const socketDirectory = createShortTemporaryDirectory("adcs-", DAEMON_SOCKET_RESERVED_BYTES);
    await chmod(socketDirectory, 0o700);
    const server = new SharedRouterStateServer({
        socketPath: path.join(socketDirectory, "shared.sock"),
        stateFile: () => path.join(root, "codex-router-state.json")
    });
    const cooldownsA = new ProviderCooldowns();
    const cooldownsB = new ProviderCooldowns();
    let isApplySyncOnB = true;
    const clientA = new SharedRouterStateClient({
        socketPath: server.socketPath,
        generationId: "cooldown-a",
        onSync: (snapshot) => cooldownsA.restoreSyncState(snapshot.cooldowns)
    });
    const clientB = new SharedRouterStateClient({
        socketPath: server.socketPath,
        generationId: "cooldown-b",
        onSync: (snapshot) => {
            if (isApplySyncOnB) cooldownsB.restoreSyncState(snapshot.cooldowns);
        }
    });

    try {
        await server.listen();
        await Promise.all([clientA.connectAndSync(), clientB.connectAndSync()]);
        let updateA: Promise<unknown> | null = null;
        let updateB: Promise<unknown> | null = null;
        cooldownsA.setMutationListener((delta) => {
            updateA = clientA.call("update_cooldown_delta", { delta });
        });
        cooldownsB.setMutationListener((delta) => {
            updateB = clientB.call("update_cooldown_delta", { delta });
        });

        // Keep B on its initial view so its independent update arrives stale,
        // after A has already published the Lattice 502 cooldown.
        isApplySyncOnB = false;
        cooldownsA.cooldownProvider("lattice", { failureClass: "unavailable" });
        assert.ok(updateA);
        await updateA;
        assert.equal(cooldownsB.isCooling("lattice"), false);

        cooldownsB.cooldownProvider("claude", { failureClass: "unavailable" });
        assert.ok(updateB);
        await updateB;

        assert.equal(server.snapshot().cooldowns.cooldowns.lattice?.failureClass, "unavailable");
        assert.equal(server.snapshot().cooldowns.cooldowns.claude?.failureClass, "unavailable");
        assert.equal(server.snapshot().cooldowns.failureStreaks.lattice, 1);
        assert.equal(server.snapshot().cooldowns.failureStreaks.claude, 1);

        // Explicit removals clear only the requested provider while preserving
        // unrelated cooldown evidence in the authoritative snapshot.
        cooldownsA.clear("lattice");
        assert.ok(updateA);
        await updateA;
        assert.equal(server.snapshot().cooldowns.cooldowns.lattice, undefined);
        assert.equal(server.snapshot().cooldowns.cooldowns.claude?.failureClass, "unavailable");
        assert.equal(server.snapshot().cooldowns.failureStreaks.lattice, undefined);
        assert.equal(server.snapshot().cooldowns.failureStreaks.claude, 1);
    } finally {
        clientA.close();
        clientB.close();
        await server.close();
        await rm(root, { recursive: true, force: true });
        await rm(socketDirectory, { recursive: true, force: true });
    }
});

test("the ingress persists an exact observed model refusal across restart without blocking other models", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-model-refusal-"));
    const socketDirectory = createShortTemporaryDirectory("admr-", DAEMON_SOCKET_RESERVED_BYTES);
    await chmod(socketDirectory, 0o700);
    const options = {
        socketPath: path.join(socketDirectory, "shared.sock"),
        stateFile: () => path.join(root, "codex-router-state.json")
    };
    const first = new SharedRouterStateServer(options);
    const second = new SharedRouterStateServer(options);
    const cooldowns = new ProviderCooldowns();
    const client = new SharedRouterStateClient({
        socketPath: first.socketPath,
        generationId: "model-refusal",
        onSync: (snapshot) => cooldowns.restoreSyncState(snapshot.cooldowns)
    });
    try {
        await first.listen();
        await client.connectAndSync();
        let update: Promise<unknown> | null = null;
        cooldowns.setMutationListener((delta) => {
            update = client.call("update_cooldown_delta", { delta });
        });
        const provider = "opencli-chatgpt";
        const model = "opencli-chatgpt-balanced";
        const detail = "ChatGPT model selection is disabled for Balanced.";
        cooldowns.cooldownProvider(provider, { model, failureClass: "model_unavailable", detail });
        assert.ok(update);
        await update;
        const expected = cooldowns.get(provider, Date.now(), model);
        assert.ok(expected);
        client.close();
        await first.close();
        await second.listen();
        const restored = new ProviderCooldowns();
        restored.restoreSyncState(second.snapshot().cooldowns);
        assert.deepEqual(restored.get(provider, Date.now(), model), expected);
        assert.equal(restored.get(provider, Date.now(), "opencli-chatgpt-advanced"), null);
        assert.equal(restored.get(provider), null);
    } finally {
        client.close();
        await first.close();
        await second.close();
        await rm(root, { recursive: true, force: true });
        await rm(socketDirectory, { recursive: true, force: true });
    }
});

test("concurrent generations share concurrency limits, cooldowns, state persistence, Control API, and XACPX IPC", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-shared-state-"));
    const socketDirectory = createShortTemporaryDirectory("adss-", DAEMON_SOCKET_RESERVED_BYTES);
    await chmod(socketDirectory, 0o700);
    const codexHome = path.join(root, "codex");
    const releases = path.join(root, "releases");
    await mkdir(codexHome, { recursive: true });
    await mkdir(releases, { recursive: true });
    const entryA = publishRouterWorker(releases, workerHarnessSource());
    const entryB = publishRouterWorker(releases, workerHarnessSource() + "\n// Generation B");

    const token = "shared-state-test-token-0123456789abcdef0123456789";
    await writeFile(path.join(socketDirectory, "control-token"), token, {
        mode: 0o600
    });
    const controlSocket = path.join(socketDirectory, "control.sock");
    const xacpxSocket = path.join(socketDirectory, "xacpx.sock");
    const stateFile = path.join(codexHome, "codex-router-state.json");

    const previousStateFile = process.env.CODEX_ROUTER_STATE_FILE;
    process.env.CODEX_ROUTER_STATE_FILE = stateFile;

    const handle = await startRouterIngressProcess({
        AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: controlSocket,
        AUTODEV_ROUTER_RELEASES_DIRECTORY: releases,
        CODEX_HOME: codexHome,
        CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
        CODEX_MODEL_ROUTER_PORT: "0",
        AUTODEV_CONTROL_API_LISTEN_HOST: "127.0.0.1",
        AUTODEV_CONTROL_API_LISTEN_PORT: "0",
        AUTODEV_CONTROL_OPERATORS: "shared-state-test-operator",
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: xacpxSocket,
        AUTODEV_ROUTER_INGRESS_DRAIN_MS: "10000"
    });

    try {
        const routerAddr = handle.ingress.server.address();
        const controlAddr = handle.controlApiServer?.address();
        assert.ok(routerAddr && typeof routerAddr !== "string");
        assert.ok(controlAddr && typeof controlAddr !== "string");
        const routerBase = `http://127.0.0.1:${routerAddr.port}`;
        const controlBase = `http://127.0.0.1:${controlAddr.port}`;
        const sessionOnControlPort = await fetch(`${controlBase}/v1/acp/sessions`, {
            method: "POST"
        });
        assert.equal(sessionOnControlPort.status, 404);

        // 1. Activate Generation A.
        const actA = await controlCall(controlSocket, token, "POST", "/v1/generations", {
            id: "gen-a",
            entry: entryA
        });
        assert.equal(actA.status, 200);

        // Register coordinator session on A via single public XACPX socket + open SSE stream + acquire 1 slot on A.
        const xacpxRegA = await xacpxRpc(xacpxSocket, "coordinator.register_external", {
            coordinatorSession: "coord-a"
        });
        assert.equal(xacpxRegA.ok, true);
        assert.equal((xacpxRegA.result as { generationId: string }).generationId, "gen-a");

        const streamA = await fetch(`${routerBase}/stream`);
        assert.equal(streamA.status, 200);
        const readerA = streamA.body!.getReader();
        assert.match(new TextDecoder().decode((await readerA.read()).value), /gen-a-open/u);

        // Update the concurrency limit through the canonical operation on the
        // persistent Control API port.
        const patchResponse = await fetch(`${controlBase}${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME}`, {
            method: "PATCH",
            headers: {
                authorization: `Bearer ${token}`,
                "x-autodev-actor": "shared-state-test-operator",
                "content-type": "application/json"
            },
            body: JSON.stringify({ maxConcurrentThreadsPerSession: 2, revision: 1 })
        });
        assert.equal(patchResponse.status, 200);
        const patchJson = (await patchResponse.json()) as {
            concurrency: { revision: number };
        };
        assert.equal(patchJson.concurrency.revision, 2);

        // Acquire 1 slot via Generation A.
        const slot1 = (await (await fetch(`${routerBase}/acquire-slot`)).json()) as {
            worker: string;
            denied: string | null;
            status: { activeSubagentThreads: number };
        };
        assert.equal(slot1.worker, "gen-a");
        assert.equal(slot1.denied, null);
        assert.equal(slot1.status.activeSubagentThreads, 1);

        // A structured quota reset on A is a hard cooldown: every generation
        // sees it and the shared owner persists it.
        await fetch(`${routerBase}/cool-provider`);

        // 2. Cut over to Generation B while A stays alive retiring.
        const actB = await controlCall(controlSocket, token, "POST", "/v1/generations", {
            id: "gen-b",
            entry: entryB
        });
        assert.equal(actB.status, 200);

        // Generation B immediately sees A's cooldown, A's concurrency cap (2, rev 2), and A's active slot (1).
        const statusOnB = (await (await fetch(`${routerBase}/status`)).json()) as {
            worker: string;
            claudeCooling: boolean;
            concurrency: {
                effectivePerSessionLimit: number | null;
                activeSubagentThreads: number;
                revision: number;
            };
        };
        assert.equal(statusOnB.worker, "gen-b");
        assert.equal(statusOnB.claudeCooling, true);
        assert.equal(statusOnB.concurrency.effectivePerSessionLimit, 2);
        assert.equal(statusOnB.concurrency.revision, 2);
        assert.equal(statusOnB.concurrency.activeSubagentThreads, 1);

        // Acquiring 2nd slot on B hits global total 2; 3rd slot MUST be denied globally (limit not doubled to 4!).
        const slot2 = (await (await fetch(`${routerBase}/acquire-slot`)).json()) as {
            worker: string;
            denied: string | null;
            status: { activeSubagentThreads: number };
        };
        assert.equal(slot2.worker, "gen-b");
        assert.equal(slot2.denied, null);
        assert.equal(slot2.status.activeSubagentThreads, 2);

        const slot3 = await fetch(`${routerBase}/acquire-slot`);
        assert.equal(slot3.status, 429);

        // Persistent Control API :4101 now routes to B and rejects stale revision 1.
        const conflictResponse = await fetch(`${controlBase}${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ maxConcurrentThreadsPerSession: 5, revision: 1 })
        });
        assert.equal(conflictResponse.status, 409);

        // XACPX IPC routes existing `coord-a` to gen-a (not split) while new `coord-b` hits gen-b.
        const xacpxWatchA = await xacpxRpc(xacpxSocket, "task.get", {
            coordinatorSession: "coord-a",
            taskId: "t-1"
        });
        assert.equal((xacpxWatchA.result as { generationId: string; known: boolean }).generationId, "gen-a");
        assert.equal((xacpxWatchA.result as { generationId: string; known: boolean }).known, true);

        const xacpxRegB = await xacpxRpc(xacpxSocket, "coordinator.register_external", {
            coordinatorSession: "coord-b"
        });
        assert.equal((xacpxRegB.result as { generationId: string }).generationId, "gen-b");

        // 3. A's HTTP request is done, but its live XACPX coordinator must
        // retain the predecessor until the generation drain deadline.
        await readerA.cancel();
        assert.equal((await controlCall(controlSocket, token, "GET", "/v1/generations/gen-a/retirement")).status, 202);
        const afterStream = await xacpxRpc(xacpxSocket, "task.get", {
            coordinatorSession: "coord-a",
            taskId: "t-1"
        });
        assert.deepEqual(afterStream.result, {
            generationId: "gen-a",
            coordinatorSession: "coord-a",
            known: true
        });
        const startedFile = path.join(root, "deadline-watch-started");
        const deadlineWatch = watchFixtureTask(xacpxSocket, "coord-a", startedFile);
        assert.ok(await deadlineWatch.started());
        assert.equal(await readFile(startedFile, "utf8"), "gen-a");
        // Leave the watch open to exercise the forced retirement deadline.
        const deadline = performance.now() + 15_000;
        let isRetired = false;
        while (performance.now() < deadline) {
            const retire = await controlCall(controlSocket, token, "GET", "/v1/generations/gen-a/retirement");
            if (retire.status === 200) {
                isRetired = true;
                break;
            }
            assert.equal(retire.status, 202);
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(isRetired, true, "predecessor must retire at its bounded deadline");
        const interruptedWatch = await deadlineWatch.response;
        assert.equal(interruptedWatch.ok, false);
        assert.equal(interruptedWatch.error?.code, "ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN");

        const staleCoordinator = await xacpxRpc(xacpxSocket, "delegate.request", {
            sourceHandle: "coord-a",
            coordinatorSession: "coord-b",
            targetAgent: "explorer",
            task: "fixture only"
        });
        assert.equal(staleCoordinator.ok, false);
        assert.equal(staleCoordinator.error?.code, "ORCHESTRATION_SESSION_GENERATION_LOST");
        const staleTaskList = await xacpxRpc(xacpxSocket, "task.list", {
            filter: { coordinatorSession: "coord-a" }
        });
        assert.equal(staleTaskList.error?.code, "ORCHESTRATION_SESSION_GENERATION_LOST");
        const survivingCoordinator = await xacpxRpc(xacpxSocket, "agent.list", {
            coordinatorSession: "coord-b"
        });
        assert.deepEqual(survivingCoordinator.result, {
            generationId: "gen-b",
            coordinatorSession: "coord-b",
            known: true
        });
        const postRetireStatus = (await (await fetch(`${routerBase}/status`)).json()) as {
            concurrency: { activeSubagentThreads: number };
        };
        assert.equal(
            postRetireStatus.concurrency.activeSubagentThreads,
            1,
            "gen-a retirement must purge only gen-a slots while preserving gen-b's active slot"
        );

        // Single authoritative persistence file on disk holds the committed limit & hard cooldown.
        const persisted = JSON.parse(await readFile(stateFile, "utf8")) as {
            concurrency?: { storedLimit?: number; revision?: number };
            providerCooldowns?: Array<{ provider: string }>;
        };
        assert.equal(persisted.concurrency?.storedLimit, 2);
        assert.equal(persisted.concurrency?.revision, 2);
        assert.ok(persisted.providerCooldowns?.some((entry) => entry.provider === "claude"));
        void REPO_ROOT;
    } finally {
        if (previousStateFile === undefined) delete process.env.CODEX_ROUTER_STATE_FILE;
        else process.env.CODEX_ROUTER_STATE_FILE = previousStateFile;
        await handle.close();
        await removePublishedTree(root);
        await rm(socketDirectory, { recursive: true, force: true });
    }
});

test("a worker without its assigned listening XACPX endpoint cannot replace a healthy generation", { timeout: 30_000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-xacpx-readiness-"));
    const socketDirectory = createShortTemporaryDirectory("adxr-", DAEMON_SOCKET_RESERVED_BYTES);
    const controlSocket = path.join(socketDirectory, "control.sock");
    const xacpxSocket = path.join(socketDirectory, "xacpx.sock");
    const releases = path.join(root, "releases");
    const token = "xacpx-readiness-fixture-0123456789abcdef";
    const previousStateFile = process.env.CODEX_ROUTER_STATE_FILE;
    process.env.CODEX_ROUTER_STATE_FILE = path.join(root, "router-state.json");
    let handle: Awaited<ReturnType<typeof startRouterIngressProcess>> | undefined;
    try {
        await chmod(socketDirectory, 0o700);
        await mkdir(releases, { recursive: true });
        await writeFile(path.join(socketDirectory, "control-token"), token, {
            mode: 0o600
        });
        const healthy = publishRouterWorker(releases, workerHarnessSource());
        handle = await startRouterIngressProcess({
            AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: controlSocket,
            AUTODEV_ROUTER_RELEASES_DIRECTORY: releases,
            AUTODEV_XACPX_ORCHESTRATION_SOCKET: xacpxSocket,
            AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS: "1000",
            AUTODEV_CONTROL_API_DISABLED: "1",
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: "0"
        });
        const activate = (id: string, entry: string) =>
            controlCall(controlSocket, token, "POST", "/v1/generations", {
                id,
                entry
            });
        assert.equal((await activate("healthy", healthy)).status, 200);
        const initialStatus = await controlCall(controlSocket, token, "GET", "/v1/status");
        assert.equal(initialStatus.body.ingressContractVersion, ROUTER_INGRESS_CONTRACT_VERSION);
        assert.equal(initialStatus.body.xacpxSocketPath, xacpxSocket);
        assert.equal(initialStatus.body.sharedStateSocketPath, path.join(path.dirname(controlSocket), "shared-state.sock"));
        assert.equal(initialStatus.body.sharedStateContractVersion, SHARED_ROUTER_STATE_CONTRACT_VERSION);

        for (const mode of ["missing", "wrong", "unbound"] as const) {
            const candidate = publishRouterWorker(releases, workerHarnessSource({ xacpxAnnouncement: mode }));
            const rejected = await activate(mode, candidate);
            assert.equal(rejected.status, 422, JSON.stringify(rejected.body));
            assert.match(String(rejected.body.message), mode === "unbound" ? /XACPX socket is not listening/u : /assigned XACPX socket/u);
            const status = await controlCall(controlSocket, token, "GET", "/v1/status");
            assert.equal(status.body.activeGenerationId, "healthy");
            const reply = await xacpxRpc(xacpxSocket, "coordinator.register_external", {
                coordinatorSession: "readiness-" + mode
            });
            assert.equal(reply.ok, true);
            assert.equal((reply.result as { generationId: string }).generationId, "healthy");
        }
    } finally {
        await handle?.close();
        if (previousStateFile === undefined) delete process.env.CODEX_ROUTER_STATE_FILE;
        else process.env.CODEX_ROUTER_STATE_FILE = previousStateFile;
        await removePublishedTree(root);
        await rm(socketDirectory, { recursive: true, force: true });
    }
});

test("atomic cross-generation slot admission, explicit XACPX coordinator close, and control-secret rotation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-ingress-atomic-"));
    const socketDirectory = createShortTemporaryDirectory("adia-", DAEMON_SOCKET_RESERVED_BYTES);
    await chmod(socketDirectory, 0o700);
    const codexHome = path.join(root, "codex");
    const releasesDirectory = path.join(root, "releases");
    await mkdir(codexHome, { recursive: true });
    await mkdir(releasesDirectory, { recursive: true });
    const workerEntry = publishRouterWorker(releasesDirectory, workerHarnessSource());

    const controlSocket = path.join(socketDirectory, "control.sock");
    const sharedStateSocket = path.join(socketDirectory, "shared-state.sock");
    const xacpxSocket = path.join(socketDirectory, "xacpx.sock");
    const stateFile = path.join(codexHome, "codex-router-state.json");
    const token1 = "a".repeat(48);
    const tokenFile = path.join(socketDirectory, "control-token");
    await writeFile(tokenFile, token1, { mode: 0o600 });

    const previousStateFile = process.env.CODEX_ROUTER_STATE_FILE;
    process.env.CODEX_ROUTER_STATE_FILE = stateFile;

    // Keep the deadline long enough to exercise explicit drain completion.
    const handle = await startRouterIngressProcess({
        AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: controlSocket,
        AUTODEV_ROUTER_RELEASES_DIRECTORY: releasesDirectory,
        CODEX_HOME: codexHome,
        CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
        CODEX_MODEL_ROUTER_PORT: "0",
        AUTODEV_CONTROL_API_LISTEN_HOST: "127.0.0.1",
        AUTODEV_CONTROL_API_LISTEN_PORT: "0",
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: xacpxSocket,
        AUTODEV_ROUTER_INGRESS_DRAIN_MS: "30000"
    });

    const clientA = new SharedRouterStateClient({
        socketPath: sharedStateSocket,
        generationId: "gen-a",
        onSync: () => {}
    });
    const clientB = new SharedRouterStateClient({
        socketPath: sharedStateSocket,
        generationId: "gen-b",
        onSync: () => {}
    });

    try {
        const activatedA = await controlCall(controlSocket, token1, "POST", "/v1/generations", { id: "gen-a", entry: workerEntry });
        assert.equal(activatedA.status, 200);
        await Promise.all([clientA.connectAndSync(), clientB.connectAndSync()]);

        // 1. Atomic cross-generation concurrency admission: 4 simultaneous slot
        // attempts across two generations with limit 1 must admit strictly 1.
        const attempts = (await Promise.all([
            clientA.call("try_acquire_subagent_slot", {
                generationId: "gen-a",
                sessionKey: "atomic-session",
                perSessionLimit: 1
            }),
            clientB.call("try_acquire_subagent_slot", {
                generationId: "gen-b",
                sessionKey: "atomic-session",
                perSessionLimit: 1
            }),
            clientA.call("try_acquire_subagent_slot", {
                generationId: "gen-a",
                sessionKey: "atomic-session",
                perSessionLimit: 1
            }),
            clientB.call("try_acquire_subagent_slot", {
                generationId: "gen-b",
                sessionKey: "atomic-session",
                perSessionLimit: 1
            })
        ])) as Array<{ ok: boolean; reason?: string }>;
        const admitted = attempts.filter((entry) => entry.ok === true);
        const denied = attempts.filter((entry) => entry.ok === false);
        assert.equal(admitted.length, 1, "strictly one cross-generation attempt is admitted");
        assert.equal(denied.length, 3);
        for (const refusal of denied) {
            assert.equal(refusal.reason, "max_concurrent_threads_per_session");
        }

        // 2. Only one request bearing the old secret can commit a rotation.
        const badRotate = await controlCall(controlSocket, token1, "POST", "/v1/control-secret/rotate", { token: "too-short" });
        assert.equal(badRotate.status, 400);
        assert.equal(await readFile(tokenFile, "utf8"), token1);

        const rotations = await Promise.all([
            controlCall(controlSocket, token1, "POST", "/v1/control-secret/rotate"),
            controlCall(controlSocket, token1, "POST", "/v1/control-secret/rotate")
        ]);
        assert.deepEqual(
            rotations.map(({ status }) => status).sort((first, second) => first - second),
            [200, 401]
        );
        assert.deepEqual(rotations.find(({ status }) => status === 200)?.body, {
            rotated: true
        });
        const token2 = (await readFile(tokenFile, "utf8")).trim();
        assert.match(token2, /^[0-9a-f]{64}$/u);
        assert.notEqual(token2, token1);

        const oldAuth = await controlCall(controlSocket, token1, "GET", "/v1/status");
        assert.equal(oldAuth.status, 401);
        const newAuth = await controlCall(controlSocket, token2, "GET", "/v1/status");
        assert.equal(newAuth.status, 200);
        assert.equal(newAuth.body.activeGenerationId, "gen-a");

        // 3. A pending XACPX watch holds the predecessor during coordinator close.
        const reg = await xacpxRpc(xacpxSocket, "coordinator.register_external", {
            coordinatorSession: "coord-close-test"
        });
        assert.equal((reg.result as { generationId: string }).generationId, "gen-a");

        const activatedB = await controlCall(controlSocket, token2, "POST", "/v1/generations", { id: "gen-b", entry: workerEntry });
        assert.equal(activatedB.status, 200);

        // Predecessor stays retiring while coordinator is pinned.
        const beforeClose = await controlCall(controlSocket, token2, "GET", "/v1/generations/gen-a/retirement");
        assert.equal(beforeClose.status, 202);

        const startedFile = path.join(root, "close-watch-started");
        const pendingWatch = watchFixtureTask(xacpxSocket, "coord-close-test", startedFile);
        assert.ok(await pendingWatch.started());
        assert.equal(await readFile(startedFile, "utf8"), "gen-a");

        const client = new AbortController();
        const detachedWatch = watchFixtureTask(xacpxSocket, "coord-close-test", path.join(root, "detached-watch-started"), client.signal);
        const disconnected = assert.rejects(detachedWatch.response, {
            code: "ABORT_ERR"
        });
        assert.ok(await detachedWatch.started());
        client.abort();
        await disconnected;
        const startedClose = performance.now();
        const closed = await xacpxRpc(xacpxSocket, "coordinator.close", {
            coordinatorSession: "coord-close-test"
        });
        assert.equal(closed.ok, true);
        assert.equal((closed.result as { generationId: string }).generationId, "gen-a");
        const afterClose = await controlCall(controlSocket, token2, "GET", "/v1/status");
        const predecessor = (
            afterClose.body.generations as Array<{
                id: string;
                inFlight: number;
                state: string;
            }>
        ).find(({ id }) => id === "gen-a");
        assert.deepEqual(predecessor, {
            id: "gen-a",
            state: "retiring",
            inFlight: 2,
            activeExecutions: 0
        });
        await pendingWatch.release();
        assert.deepEqual(await pendingWatch.response, {
            id: "rpc-1",
            ok: true,
            result: {
                generationId: "gen-a",
                coordinatorSession: "coord-close-test",
                known: true
            }
        });
        assert.equal(
            (await controlCall(controlSocket, token2, "GET", "/v1/generations/gen-a/retirement")).status,
            202,
            "the disconnected client's request still owns a worker admission"
        );
        await detachedWatch.release();

        let isRetired = false;
        while (performance.now() - startedClose < 5000) {
            const retire = await controlCall(controlSocket, token2, "GET", "/v1/generations/gen-a/retirement");
            if (retire.status === 200) {
                isRetired = true;
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(isRetired, true, "predecessor must retire promptly after the watch responds");
        assert.ok(performance.now() - startedClose < 5000, "retirement finished well before the 30s drain deadline");
    } finally {
        clientA.close();
        clientB.close();
        if (previousStateFile === undefined) delete process.env.CODEX_ROUTER_STATE_FILE;
        else process.env.CODEX_ROUTER_STATE_FILE = previousStateFile;
        await handle.close();
        await removePublishedTree(root);
        await rm(socketDirectory, { recursive: true, force: true });
    }
});

test("workers reject unversioned shared state before applying a snapshot or admitting work", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-legacy-state-"));
    const socketPath = path.join(directory, "state.sock");
    const legacy = new SharedRouterStateServer({
        socketPath,
        stateFile: () => path.join(directory, "unused.json")
    });
    const snapshot = legacy.snapshot();
    const actions: string[] = [];
    const server = createUnixServer((socket) => {
        let buffer = "";
        socket.on("data", (chunk) => {
            buffer += chunk.toString("utf8");
            const end = buffer.indexOf("\n");
            if (end === -1) return;
            const message = JSON.parse(buffer.slice(0, end));
            actions.push(message.action);
            // A pre-reservation ingress ignores the worker's requested version
            // and returns a normal state snapshot. It can even broadcast first.
            socket.write(
                JSON.stringify({ type: "sync", snapshot }) +
                    "\n" +
                    JSON.stringify({
                        type: "rpc_result",
                        id: message.id,
                        ok: true,
                        result: snapshot
                    }) +
                    "\n"
            );
            buffer = buffer.slice(end + 1);
        });
    });
    let applied = 0;
    const client = new SharedRouterStateClient({
        socketPath,
        generationId: "new-worker",
        onSync: () => {
            applied++;
        }
    });
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(socketPath, resolve);
        });
        await assert.rejects(client.connectAndSync(), /Incompatible Router shared-state contract.*legacy \(unversioned\)/u);
        assert.equal(applied, 0);
        assert.equal(client.currentSnapshot, null);
        await assert.rejects(client.call("reserve_managed_turn", {}), /not connected/u);
        assert.deepEqual(actions, ["hello"]);
    } finally {
        client.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
    }
});

test("workers reject shared-state ingress missing any required RPC capability even when version matches", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-missing-cap-"));
    const socketPath = path.join(directory, "state.sock");
    const legacy = new SharedRouterStateServer({
        socketPath: path.join(directory, "unused.sock"),
        stateFile: () => path.join(directory, "state.json")
    });
    const snapshot = legacy.snapshot();
    const server = createUnixServer((socket) => {
        let buffer = "";
        socket.on("data", (chunk) => {
            buffer += chunk.toString("utf8");
            const end = buffer.indexOf("\n");
            if (end === -1) return;
            const message = JSON.parse(buffer.slice(0, end));
            socket.write(
                JSON.stringify({
                    type: "rpc_result",
                    id: message.id,
                    ok: true,
                    result: {
                        ...snapshot,
                        sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
                        sharedStateCapabilities: ["hello"]
                    }
                }) + "\n"
            );
            buffer = buffer.slice(end + 1);
        });
    });
    const client = new SharedRouterStateClient({
        socketPath,
        generationId: "cap-check-worker",
        onSync: () => {}
    });
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(socketPath, resolve);
        });
        await assert.rejects(client.connectAndSync(), /Incompatible Router shared-state capabilities.*reserve_managed_turn/u);
    } finally {
        client.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
    }
});

test("read-only role readiness observes quota cooldown and managed capacity across generations", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-role-readiness-"));
    const turns = managedTurnFixture();
    const socketPath = path.join(directory, "state.sock");
    const server = new SharedRouterStateServer({ socketPath, stateFile: () => path.join(directory, "state.json") });
    const a = new SharedRouterStateClient({ socketPath, generationId: "a", onSync: () => {} });
    const b = new SharedRouterStateClient({ socketPath, generationId: "b", onSync: () => {} });
    try {
        await server.listen();
        await Promise.all([a.connectAndSync(), b.connectAndSync()]);
        const providers = Object.keys(loadRoutingConfig().config.providers);
        await a.call("patch_routing_policy", {
            routingPolicy: {
                disabledProviders: providers.filter((provider) => provider !== "codex"),
                roleAssignments: { codex: { subagent: { priority: 1, model: "gpt-6-luna" } } },
                providerLimits: { codex: { perSession: 1, acrossSessions: 2 } }
            }
        });
        await a.call("report_persisted_sections", {
            sections: { providerModelDiscovery: { providers: [{ provider: "codex", models: [{ id: "gpt-6-luna" }] }] } }
        });
        const readiness = (sessionId: string) => b.call("has_eligible_role_capacity", { role: "worker", sessionId });
        const inspect = async (sessionId: string) =>
            roleEligibilitySnapshotSchema.parse(await b.call("inspect_role_eligibility", { role: "worker", sessionId }));
        const reserve = (id: string, sessionId: string) => turns.reserve(a, id, id, sessionId, "codex", "gpt-6-luna");
        assert.deepEqual(await readiness("parent"), { ready: true });
        assert.deepEqual(await readiness("parent"), { ready: true }, "a read cannot consume capacity");
        const before = await inspect("parent");
        assert.equal(before.capacityAvailable, true);
        assert.equal(before.candidates.find((candidate) => candidate.status === "selected")?.provider, "codex");
        assert.equal((await inspect("parent")).capacityAvailable, true, "an eligibility verdict never reserves capacity");
        assert.deepEqual(await reserve("one", "parent"), { reason: null });
        assert.deepEqual(await readiness("parent"), { ready: false });
        const during = await inspect("parent");
        assert.equal(during.capacityAvailable, false);
        assert.deepEqual(during.candidates, before.candidates, "policy eligibility does not claim immediate capacity");
        assert.equal((await inspect("other")).capacityAvailable, true);
        assert.deepEqual(await readiness("other"), { ready: true });
        assert.deepEqual(await reserve("two", "other"), { reason: null });
        assert.deepEqual(await readiness("third"), { ready: false });
        assert.deepEqual(await turns.release(a, "one"), { ok: true });
        assert.deepEqual(await readiness("parent"), { ready: true });
        assert.deepEqual(await turns.release(a, "two"), { ok: true });

        const now = Date.now();
        const cooldownDelta = (until: number) => ({
            cooldowns: {
                upsert: {
                    codex: { kind: "hard", failureClass: "quota_exhausted", resetsAt: new Date(until).toISOString(), since: now - 60_000, until }
                },
                remove: []
            },
            modelCooldowns: { upsert: {}, remove: [] },
            failureStreaks: { upsert: {}, remove: [] },
            probeStreaks: { upsert: {}, remove: [] }
        });
        await a.call("update_cooldown_delta", { delta: cooldownDelta(now + 60_000) });
        assert.deepEqual(await readiness("parent"), { ready: false });
        const exhausted = await inspect("parent");
        assert.equal(exhausted.capacityAvailable, false);
        assert.equal(exhausted.candidates.find((candidate) => candidate.provider === "codex")?.reason, "quota_exhausted");
        assert.equal(
            exhausted.candidates.some((candidate) => candidate.status === "selected"),
            false
        );
        await a.call("update_cooldown_delta", { delta: cooldownDelta(now - 1000) });
        assert.deepEqual(await readiness("parent"), { ready: true });
        assert.equal((await inspect("parent")).capacityAvailable, true);
    } finally {
        turns.close();
        a.close();
        b.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("shared ingress uses one fresh local transport observation for advisory and exact managed admission", { timeout: 15_000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-local-transport-"));
    const turns = managedTurnFixture();
    const socketPath = path.join(directory, "state.sock");
    const provider = "opencli-chatgpt";
    const model = "opencli-chatgpt-balanced";
    let now = Date.now();
    let status = 503;
    let probes = 0;
    let beforeProbe: (() => Promise<void>) | undefined;
    const managedTransportReadiness = new ManagedTransportReadiness(
        async () => {
            probes += 1;
            await beforeProbe?.();
            return Response.json(
                status === 503
                    ? { provider: "opencli", status: "unhealthy", error: "Browser Bridge no-extension." }
                    : { provider: "opencli", status: "ok" },
                { status }
            );
        },
        () => now
    );
    const server = new SharedRouterStateServer({ socketPath, stateFile: () => path.join(directory, "state.json"), managedTransportReadiness });
    const client = new SharedRouterStateClient({ socketPath, generationId: "health", onSync: () => {} });
    const disappearing = new SharedRouterStateClient({ socketPath, generationId: "disappearing", onSync: () => {} });
    try {
        await server.listen();
        await client.connectAndSync();
        await client.call("patch_routing_policy", {
            routingPolicy: {
                disabledProviders: Object.keys(loadRoutingConfig().config.providers).filter((p) => p !== provider && p !== "codex"),
                roleAssignments: {
                    [provider]: { subagent: { priority: 1, model } },
                    codex: { subagent: { priority: 2, model: "gpt-6-luna" } }
                },
                providerLimits: { [provider]: { acrossSessions: 1, perSession: null } }
            }
        });
        await client.call("report_persisted_sections", {
            sections: {
                providerModelDiscovery: {
                    providers: [
                        { provider, models: [{ id: model }] },
                        { provider: "codex", models: [{ id: "gpt-6-luna" }] }
                    ]
                }
            }
        });
        const inspect = async () =>
            roleEligibilitySnapshotSchema.parse(await client.call("inspect_role_eligibility", { role: "worker", sessionId: "parent" }));
        const reserve = (label: string) => turns.reserve(client, label, label, "parent", provider, model);
        const offline = await inspect();
        assert.equal(offline.capacityAvailable, true);
        assert.deepEqual(
            offline.candidates.find((candidate) => candidate.provider === provider),
            {
                provider,
                model,
                status: "excluded",
                reason: "candidate_unavailable",
                detail: "Browser Bridge no-extension."
            }
        );
        assert.equal(offline.candidates.find((candidate) => candidate.status === "selected")?.provider, "codex");
        assert.deepEqual(await reserve("offline"), { reason: "candidate_unavailable" });
        assert.equal(probes, 1, "read and admission use the same bounded observation");
        status = 200;
        now += 5000;
        assert.equal((await inspect()).candidates.find((candidate) => candidate.status === "selected")?.provider, provider);
        assert.deepEqual(await reserve("healthy"), { reason: null });
        assert.deepEqual(await turns.release(client, "healthy"), { ok: true });

        // A healthy transport does not clear a separately observed model refusal.
        const cooldowns = new ProviderCooldowns();
        let update: Promise<unknown> | undefined;
        cooldowns.setMutationListener((delta) => {
            update = client.call("update_cooldown_delta", { delta });
        });
        cooldowns.cooldownProvider(provider, { failureClass: "model_unavailable", model, detail: "Model selection disabled." });
        await update;
        assert.equal((await inspect()).candidates.find((candidate) => candidate.provider === provider)?.detail, "Model selection disabled.");
        assert.deepEqual(await reserve("model-refused"), { reason: "candidate_unavailable" });
        cooldowns.cooldownProvider(provider, {
            failureClass: "quota_exhausted",
            structured: true,
            resetsAt: new Date(Date.now() + 60_000).toISOString()
        });
        await update;
        assert.equal((await inspect()).candidates.find((candidate) => candidate.provider === provider)?.reason, "quota_exhausted");
        assert.deepEqual(await reserve("quota-refused"), { reason: "quota_exhausted" });

        cooldowns.clear(provider);
        await update;
        now += 5000;
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        beforeProbe = async () => {
            entered.resolve();
            await resume.promise;
        };
        await disappearing.connectAndSync();
        const abandoned = assert.rejects(
            disappearing.call("reserve_managed_turn", {
                id: randomUUID(),
                subject: "abandoned",
                sessionId: "abandoned",
                provider,
                model,
                pid: process.pid
            })
        );
        await entered.promise;
        // Synchronize against the real ingress-side disconnect, not the
        // caller's earlier local promise rejection.
        const sockets = Reflect.get(server, "clients") as Map<Socket, { generationId: string | null }>;
        const serverSocket = [...sockets].find(([, registration]) => registration.generationId === "disappearing")?.[0];
        assert.ok(serverSocket);
        const disconnected = once(serverSocket, "close");
        disappearing.close();
        await Promise.all([abandoned, disconnected]);
        beforeProbe = undefined;
        resume.resolve();
        assert.deepEqual(await reserve("after-disconnect"), { reason: null }, "a disconnected owner cannot consume the only managed slot");
        assert.deepEqual(await turns.release(client, "after-disconnect"), { ok: true });
    } finally {
        turns.close();
        disappearing.close();
        client.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("managed turn admission is atomic across generations and owner-scoped", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-admission-"));
    const turns = managedTurnFixture();
    const socketPath = path.join(directory, "state.sock");
    const server = new SharedRouterStateServer({
        socketPath,
        stateFile: () => path.join(directory, "state.json")
    });
    const a = new SharedRouterStateClient({
        socketPath,
        generationId: "a",
        onSync: () => {}
    });
    const b = new SharedRouterStateClient({
        socketPath,
        generationId: "b",
        onSync: () => {}
    });
    // Each provider carries a model its own route can carry: the admission
    // gate asks the policy whether the Runtime could route the pair at all, so
    // a fixture that pairs a provider with another provider's model would be
    // refused for the wrong reason.
    const MODELS_BY_PROVIDER: Record<string, string> = {
        claude: "sonnet",
        codex: "gpt-6-luna"
    };
    const reserve = (client: SharedRouterStateClient, id: string, subject: string, sessionId = "parent", provider = "claude") =>
        turns.reserve(client, id, subject, sessionId, provider, MODELS_BY_PROVIDER[provider] ?? "sonnet");
    try {
        await server.listen();
        await Promise.all([a.connectAndSync(), b.connectAndSync()]);
        // Workers must negotiate the full state contract before changing
        // identity, and missing capabilities fail closed.
        await assert.rejects(a.call("hello", { generationId: "a" }), /Versioned shared-state capabilities are required/u);
        await assert.rejects(
            a.call("hello", {
                generationId: "a",
                minimumContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION + 1,
                requiredCapabilities: []
            }),
            /Incompatible Router shared-state contract/u
        );
        await assert.rejects(
            a.call("hello", {
                generationId: "a",
                requiredCapabilities: ["reserve_managed_turn", "nonexistent_future_rpc"]
            }),
            /Incompatible Router shared-state capabilities/u
        );
        await assert.rejects(
            a.call("hello", {
                generationId: "a",
                minimumContractVersion: Math.max(1, SHARED_ROUTER_STATE_CONTRACT_VERSION - 1),
                requiredCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS.filter((action) => action !== "update_cooldown_delta")
            }),
            /worker lacks update_cooldown_delta/u
        );
        await a.call("patch_routing_policy", {
            routingPolicy: {
                providerLimits: { claude: { perSession: 1, acrossSessions: 2 } }
            }
        });
        const attempts = (await Promise.all([reserve(a, "one", "child-one"), reserve(b, "two", "child-two")])) as Array<{ reason: string | null }>;
        assert.equal(attempts.filter(({ reason }) => reason === null).length, 1);
        assert.equal(attempts.filter(({ reason }) => reason === "agent_limit_per_session").length, 1);
        const winner = attempts[0]?.reason === null ? a : b;
        const loser = winner === a ? b : a;
        const winnerId = winner === a ? "one" : "two";
        const winnerSubject = winner === a ? "child-one" : "child-two";
        assert.deepEqual(await turns.release(loser, winnerId), { ok: false });
        assert.deepEqual(await reserve(loser, "duplicate", winnerSubject, "different-parent", "codex"), {
            reason: "session_turn_in_progress"
        });
        assert.deepEqual(await reserve(loser, "other", "other-child", "another-parent"), { reason: null });
        assert.deepEqual(await reserve(loser, "full", "third-child", "third-parent"), {
            reason: "agent_limit_across_sessions"
        });
        server.purgeGeneration(winner.generationId);
        assert.deepEqual(await reserve(loser, "replacement", "replacement-child"), { reason: "agent_limit_across_sessions" });
        assert.deepEqual(await turns.release(winner, winnerId), { ok: true });
        assert.deepEqual(await reserve(loser, "replacement", "replacement-child"), { reason: null });
        assert.deepEqual(await turns.release(loser, "replacement"), { ok: true });
        assert.deepEqual(await turns.release(loser, "other"), { ok: true });

        // A newly published provider exhaustion vetoes an otherwise available slot.
        const now = Date.now();
        const resetsAt = new Date(now + 60_000).toISOString();
        await loser.call("update_cooldown_delta", {
            delta: {
                cooldowns: {
                    upsert: {
                        claude: {
                            kind: "hard",
                            failureClass: "quota_exhausted",
                            resetsAt,
                            since: now,
                            until: now + 60_000
                        }
                    },
                    remove: []
                },
                modelCooldowns: { upsert: {}, remove: [] },
                failureStreaks: { upsert: {}, remove: [] },
                probeStreaks: { upsert: {}, remove: [] }
            }
        });
        assert.deepEqual(await reserve(loser, "exhausted", "fresh-child"), {
            reason: "quota_exhausted"
        });
        assert.deepEqual(await reserve(loser, "unrelated", "fresh-child", "parent", "codex"), { reason: null });

        // Disabled providers and disabled models are rejected atomically by reserve_managed_turn.
        await loser.call("patch_routing_policy", {
            routingPolicy: { disabledProviders: ["codex"] }
        });
        assert.deepEqual(await reserve(loser, "disabled-provider", "child-disabled-p", "parent", "codex"), {
            reason: "candidate_unavailable"
        });
        await loser.call("patch_routing_policy", {
            routingPolicy: {
                disabledProviders: [],
                disabledModels: ["codex/gpt-6-luna"]
            }
        });
        assert.deepEqual(await reserve(loser, "disabled-model", "child-disabled-m", "parent", "codex"), {
            reason: "candidate_unavailable"
        });
        await loser.call("patch_routing_policy", {
            routingPolicy: { disabledProviders: [], disabledModels: [] }
        });

        // A candidate the policy could never select is refused: a provider the
        // Runtime has no route for, and a model its provider's route cannot
        // carry. Enablement answers only the operator's switch, so it answers
        // yes for names the Runtime has never heard of.
        assert.deepEqual(
            await loser.call("reserve_managed_turn", {
                id: randomUUID(),
                pid: process.pid,
                provider: "not-a-provider",
                model: "sonnet",
                subject: "child-unknown-p",
                sessionId: "parent"
            }),
            { reason: "candidate_unavailable" }
        );
        assert.deepEqual(
            await loser.call("reserve_managed_turn", {
                id: randomUUID(),
                pid: process.pid,
                provider: "lattice",
                model: "pylon-embeddinggemma-2-aerodimaris-q8",
                subject: "child-unroutable-m",
                sessionId: "parent"
            }),
            { reason: "candidate_unavailable" }
        );
        // The refused candidates took no reservation, so the slot is still free.
        assert.deepEqual(await reserve(loser, "after-refusals", "child-after-refusals", "parent", "codex"), { reason: null });
        assert.deepEqual(await turns.release(loser, "after-refusals"), { ok: true });

        // Disconnecting a worker is not proof of settlement.
        const crashClient = new SharedRouterStateClient({
            socketPath,
            generationId: "crashed-gen",
            onSync: () => {}
        });
        await crashClient.connectAndSync();
        assert.deepEqual(await reserve(crashClient, "crash-turn", "crash-subject", "parent", "codex"), { reason: null });
        assert.deepEqual(await reserve(loser, "dup-crash", "crash-subject", "parent", "codex"), {
            reason: "session_turn_in_progress"
        });
        crashClient.close();
        await delay(50);
        assert.deepEqual(await reserve(loser, "after-crash", "crash-subject", "parent", "codex"), { reason: "session_turn_in_progress" });
        turns.settleWithoutReply("crash-turn");
        assert.deepEqual(await reserve(loser, "after-crash", "crash-subject", "parent", "codex"), { reason: null });
        assert.deepEqual(await turns.release(loser, "after-crash"), { ok: true });
        assert.deepEqual(await turns.release(loser, "unrelated"), { ok: true });
    } finally {
        turns.close();
        a.close();
        b.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
    }
});
