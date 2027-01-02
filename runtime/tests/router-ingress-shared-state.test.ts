import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync } from "node:fs";
import { appendFile, chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect as connectUnixSocket, createServer as createUnixServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import {
    CONTROL_API_CONCURRENCY_UPDATE_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    isManagedTurnDenial,
    type ManagedTurnDenial,
    roleEligibilitySnapshotSchema
} from "@simulatorlife/autodev-core";

import { AGENT_ACTIVITY_TTL_MS, createAgentActivityTracker } from "../src/agents/agent-activity.ts";
import type { NativeTurnHeartbeat } from "../src/agents/native-turn-heartbeat.ts";
import { COOLDOWN_CONFIG, type CooldownConfig, type CooldownSyncDelta, ProviderCooldowns } from "../src/router/cooldown/index.ts";
import { createCooldownDeltaRequest } from "../src/router/cooldown/shared-delta.ts";
import { startRouterIngressProcess } from "../src/router/ingress-process.ts";
import { ManagedTransportReadiness } from "../src/router/managed-transport-readiness.ts";
import { AllocationAttemptRejected, loadRoutingConfig, ManagedTurnAdmissionDenied, RoutingPolicy } from "../src/router/routing.ts";
import { SharedRouterStateClient, SharedRouterStateServer, type SharedStateFailureReason } from "../src/router/shared-state-ipc.ts";
import { UsageTracker } from "../src/router/usage.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { authorizeManagedTurnReceipt, openManagedTurnReceipt, settleManagedTurnReceipt } from "../src/shared/managed-turn-receipt.ts";
import {
    ROUTER_INGRESS_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_CONTRACT_VERSION,
    SHARED_ROUTER_STATE_RPC_ACTIONS
} from "../src/shared/router-ingress-client.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { managedTurnAllocationFailure } from "../src/xacpx/acp-errors.ts";
import { seedMatureNativeEvidence } from "./support/mature-native-evidence.ts";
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
            const result = (await client.call("reserve_managed_turn", {
                id,
                role: "worker",
                subject,
                sessionId,
                provider,
                model,
                pid: process.pid
            })) as {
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
        async reportStarted(client: SharedRouterStateClient, label: string) {
            const receipt = receipts.get(label);
            assert.ok(receipt);
            return client.call("report_managed_turn_lifecycle", { id: receipt.id, state: "started" });
        },
        async release(client: SharedRouterStateClient, label: string, isSuccessful = false) {
            const receipt = receipts.get(label);
            assert.ok(receipt);
            if (receipt.owner === client) {
                settleManagedTurnReceipt(receipt.fd, true);
                closeSync(receipt.fd);
                receipts.delete(label);
            }
            return client.call("release_managed_turn", { id: receipt.id, ...(isSuccessful && { isSuccessful: true }) });
        },
        settleWithoutReply(label: string) {
            const receipt = receipts.get(label);
            assert.ok(receipt);
            settleManagedTurnReceipt(receipt.fd, true);
            closeSync(receipt.fd);
            receipts.delete(label);
        },
        leaveUncertain(label: string) {
            const receipt = receipts.get(label);
            assert.ok(receipt);
            settleManagedTurnReceipt(receipt.fd, false);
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
        "let isFenced = false; let pendingWatches = 0; let closedByNonce;",
        "let sharedClient = null; let quota = null;",
        "if (process.env.AUTODEV_ROUTER_SHARED_STATE_SOCKET) {",
        "  sharedClient = new SharedRouterStateClient({",
        "    socketPath: process.env.AUTODEV_ROUTER_SHARED_STATE_SOCKET,",
        "    generationId: id,",
        "    onSync: (snapshot) => {",
        "      cooldowns.restoreSyncState(snapshot.cooldowns);",
        "      quota = snapshot.persistedSections.quotaPoll;",
        "      concurrency.applySharedSyncState({",
        "        ...snapshot.concurrency,",
        "        externalSlotCounts: sumCountsExcludingGeneration(snapshot.subagentSlotsByGeneration, id)",
        "      });",
        "    }",
        "  });",
        "  await sharedClient.connectAndSync();",
        "  cooldowns.setMutationListener((delta) => void sharedClient.applyCooldownDelta(delta).catch(() => sharedClient.close()));",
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
        String.raw`        if (isFenced) { sock.write(JSON.stringify({ id:req.id, ok:false, error:{ code:"ORCHESTRATION_UNAVAILABLE", message:"fenced" } }) + '\n'); continue; }`,
        "        const cs = req.params?.coordinatorSession ?? req.params?.sourceHandle;",
        "        if (req.method === 'coordinator.register_external' && cs) sessions.add(cs);",
        String.raw`        const reply = JSON.stringify({ id: req.id, ok: true, result: { generationId: id, coordinatorSession: cs, known: sessions.has(cs) } }) + '\n';`,
        "        const startedFile = req.method === 'task.watch' && req.params?.fixtureStartedFile;",
        "        if (startedFile) {",
        "          pendingWatches += 1; let finished = false;",
        "          const finish = () => { if (!finished) { finished = true; pendingWatches -= 1; } };",
        // Poll for the release: fs.watch needs the host's FSEvents service,
        // which a confined test run cannot reach.
        "          const poll = setInterval(() => {",
        "            if (!existsSync(startedFile + '.release')) return;",
        "            clearInterval(poll);",
        "            sock.write(reply); finish();",
        "          }, 10);",
        "          sock.once('close', () => { clearInterval(poll); finish(); });",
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
        "  if (isFenced) { res.writeHead(503); res.end('fenced'); return; }",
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
        "  if (req.url === '/quota-fixture') { res.end(JSON.stringify({ worker: id, quota })); return; }",
        "  if (req.url === '/forge-quota-fixture') {",
        "    try { await sharedClient.call('report_persisted_sections', { sections: { quotaPoll: { report: null } } }); res.end('accepted'); }",
        "    catch { res.statusCode = 409; res.end('refused'); } return;",
        "  }",
        "  if (req.url === '/crash') { process.exit(3); }",
        "  res.writeHead(200, { 'content-type': 'application/json' });",
        "  res.end(JSON.stringify({ worker: id }));",
        "});",
        "process.on('message', (message) => {",
        "  if (message?.generationId !== id) return;",
        "  if (message.type === 'autodev-router-worker-retirement-release') {",
        "    if (!isFenced || closedByNonce === message.nonce) { isFenced = false; closedByNonce = undefined; }",
        "    process.send?.({ type:'autodev-router-worker-retirement-release-result', generationId:id, nonce:message.nonce, reopened:!isFenced }); return;",
        "  }",
        "  if (message.type !== 'autodev-router-worker-retirement-probe') return;",
        "  if (pendingWatches === 0 && streams.size === 0) { isFenced = true; closedByNonce = message.nonce; }",
        "  process.send?.({ type:'autodev-router-worker-retirement-result', generationId:id, nonce:message.nonce, quiescent:isFenced });",
        "});",
        "http.listen(0, '127.0.0.1', () => {",
        options.xacpxAnnouncement === "missing"
            ? "  process.send?.({ type: 'autodev-router-worker-listening', generationId: id, port: http.address().port, retirementProtocol: 1 });"
            : options.xacpxAnnouncement === "wrong"
              ? "  process.send?.({ type: 'autodev-router-worker-listening', generationId: id, port: http.address().port, retirementProtocol: 1, xacpxSocket: xacpxSocket + '.other' });"
              : "  process.send?.({ type: 'autodev-router-worker-listening', generationId: id, port: http.address().port, retirementProtocol: 1, ...(xacpxSocket && { xacpxSocket }) });",
        "});"
    ].join("\n");
}

test("concurrent worker cooldown changes preserve newer provider failures", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-cooldown-sync-"));
    const socketDirectory = createShortTemporaryDirectory("adcs-", DAEMON_SOCKET_RESERVED_BYTES);
    await chmod(socketDirectory, 0o700);
    const server = new SharedRouterStateServer({
        socketPath: path.join(socketDirectory, "shared.sock"),
        stateFile: () => path.join(root, "codex-router-state.json"),
        isActiveGeneration: (id) => id === "cooldown-a"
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
            updateA = clientA.applyCooldownDelta(delta);
        });
        cooldownsB.setMutationListener((delta) => {
            updateB = clientB.applyCooldownDelta(delta);
        });

        // Keep B on its initial view so its independent update arrives stale,
        // after A has already published the Lattice 502 cooldown.
        isApplySyncOnB = false;
        cooldownsA.cooldownProvider("lattice", { failureClass: "probe_unavailable" });
        assert.ok(updateA);
        await updateA;
        assert.equal(cooldownsB.isCooling("lattice"), false);

        cooldownsB.cooldownProvider("claude", { failureClass: "unavailable" });
        assert.ok(updateB);
        await updateB;

        assert.equal(server.snapshot().cooldowns.probeCooldowns.lattice?.failureClass, "probe_unavailable");
        assert.equal(server.snapshot().cooldowns.cooldowns.claude?.failureClass, "unavailable");
        assert.equal(server.snapshot().cooldowns.probeStreaks.lattice, 1);
        assert.equal(server.snapshot().cooldowns.failureStreaks.claude, 1);

        // A current passing probe clears only its own evidence, preserving
        // unrelated request failure evidence in the authoritative snapshot.
        cooldownsA.clearProbeFailures("lattice");
        assert.ok(updateA);
        await updateA;
        assert.equal(server.snapshot().cooldowns.probeCooldowns.lattice, undefined);
        assert.equal(server.snapshot().cooldowns.cooldowns.claude?.failureClass, "unavailable");
        assert.equal(server.snapshot().cooldowns.probeStreaks.lattice, undefined);
        assert.equal(server.snapshot().cooldowns.failureStreaks.claude, 1);
    } finally {
        clientA.close();
        clientB.close();
        await server.close();
        await rm(root, { recursive: true, force: true });
        await rm(socketDirectory, { recursive: true, force: true });
    }
});

test("scope CAS rejects delayed removals, same-value ABA and retired cleanup while retaining stronger failures", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-cooldown-cas-"));
    const socketDirectory = createShortTemporaryDirectory("adcr-", DAEMON_SOCKET_RESERVED_BYTES);
    await chmod(socketDirectory, 0o700);
    let active = "writer";
    const server = new SharedRouterStateServer({
        socketPath: path.join(socketDirectory, "shared.sock"),
        stateFile: () => path.join(root, "state.json"),
        isActiveGeneration: (id) => id === active
    });
    const writer = new SharedRouterStateClient({ socketPath: server.socketPath, generationId: "writer", onSync: () => {} });
    const view = new ProviderCooldowns();
    const stale = new SharedRouterStateClient({
        socketPath: server.socketPath,
        generationId: "stale",
        onSync: (snapshot) => view.restoreSyncState(snapshot.cooldowns)
    });
    const provider = "claude";
    const now = Date.now();
    const observe = () => server.snapshot();
    const mutation = (snapshot: ReturnType<typeof observe>, change: (state: ProviderCooldowns) => void, config?: Readonly<CooldownConfig>) => {
        const state = new ProviderCooldowns(config);
        state.restoreSyncState(snapshot.cooldowns);
        let delta: CooldownSyncDelta | undefined;
        state.setMutationListener((value) => {
            delta = value;
        });
        change(state);
        assert.ok(delta);
        return createCooldownDeltaRequest(snapshot.cooldownObservation, delta);
    };
    const send = (client: SharedRouterStateClient, snapshot: ReturnType<typeof observe>, change: (state: ProviderCooldowns) => void) =>
        client.call("apply_cooldown_delta", mutation(snapshot, change));
    try {
        await server.listen();
        await Promise.all([writer.connectAndSync(), stale.connectAndSync()]);
        await send(writer, observe(), (state) => state.cooldownProvider(provider, { now, failureClass: "unavailable" }));
        const old = observe();
        const delayed = mutation(old, (state) => state.clear(provider));
        const shorter = mutation(old, (state) => state.cooldownProvider(provider, { now: now + 1, failureClass: "unavailable" }));
        await send(writer, observe(), (state) =>
            state.cooldownProvider(provider, { now: now + 2, failureClass: "quota_exhausted", structured: true })
        );
        const newer = observe().cooldowns;
        assert.equal(newer.cooldowns[provider]?.kind, "hard");
        assert.equal(newer.failureStreaks[provider], 2);
        active = "stale";
        await stale.call("apply_cooldown_delta", delayed);
        await stale.call("apply_cooldown_delta", shorter);
        assert.deepEqual(observe().cooldowns.cooldowns[provider], newer.cooldowns[provider]);
        assert.equal(observe().cooldowns.failureStreaks[provider], 2);
        assert.deepEqual(view.get(provider, now), newer.cooldowns[provider], "the rejected sender converges to authority");
        const oldSocket = connectUnixSocket({ path: server.socketPath });
        try {
            await once(oldSocket, "connect");
            const rawCall = (action: string, payload: unknown): Promise<{ ok: boolean; error?: string }> =>
                new Promise((resolve, reject) => {
                    let buffer = "";
                    const id = randomUUID();
                    const onData = (chunk: Buffer) => {
                        buffer += chunk.toString("utf8");
                        for (;;) {
                            const end = buffer.indexOf("\n");
                            if (end === -1) return;
                            const message = JSON.parse(buffer.slice(0, end));
                            buffer = buffer.slice(end + 1);
                            if (message.type !== "rpc_result" || message.id !== id) continue;
                            oldSocket.off("data", onData);
                            oldSocket.off("error", reject);
                            resolve(message);
                            return;
                        }
                    };
                    oldSocket.on("data", onData);
                    oldSocket.once("error", reject);
                    oldSocket.write(JSON.stringify({ type: "rpc", id, action, payload }) + "\n");
                });
            for (const generationId of ["stale", "writer"]) {
                const hello = await rawCall("hello", {
                    generationId,
                    minimumContractVersion: 11,
                    requiredCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS.map((action) =>
                        action === "apply_cooldown_delta" ? "update_cooldown_delta" : action
                    )
                });
                assert.equal(hello.ok, false);
            }
            assert.equal((await rawCall("update_cooldown_delta", { delta: delayed.delta })).ok, false);
            assert.equal((await rawCall("apply_cooldown_delta", delayed)).ok, false);
            assert.equal((await rawCall("reset_concurrency_telemetry", {})).ok, false);
            assert.equal((await rawCall("report_persisted_sections", { sections: { quotaPoll: {} } })).ok, false);
            assert.equal((await rawCall("patch_routing_policy", { routingPolicy: { disabledProviders: ["codex"] } })).ok, false);
            assert.equal(
                (
                    await rawCall("hello", {
                        generationId: "",
                        minimumContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
                        requiredCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS
                    })
                ).ok,
                false
            );
            assert.deepEqual(observe().cooldowns.cooldowns[provider], newer.cooldowns[provider]);
        } finally {
            oldSocket.destroy();
        }
        await stale.call(
            "apply_cooldown_delta",
            mutation(observe(), (state) => state.clear(provider))
        );
        assert.deepEqual(
            observe().cooldowns.cooldowns[provider],
            newer.cooldowns[provider],
            "even a matching worker cannot remove an active request hold"
        );
        const longer = mutation(old, (state) =>
            state.cooldownProvider(provider, {
                now: now + 3,
                failureClass: "quota_exhausted",
                structured: true,
                resetsAt: new Date(now + 7_200_000).toISOString()
            })
        );
        await writer.call("apply_cooldown_delta", longer);
        assert.equal(observe().cooldowns.cooldowns[provider]?.until, now + 7_200_000, "a stale observation may strengthen the actual hold");

        await stale.call("reset_concurrency_telemetry", {});
        const independentBase = observe();
        const independentReset = new Date(now + 60_000).toISOString();
        const requestHold = mutation(independentBase, (state) =>
            state.cooldownProvider(provider, {
                now,
                failureClass: "quota_exhausted",
                resetsAt: independentReset,
                structured: true
            })
        );
        const longerProbe = mutation(independentBase, (state) => state.cooldownProvider(provider, { now, failureClass: "probe_unavailable" }), {
            ...COOLDOWN_CONFIG,
            probeCooldownMs: 120_000,
            probeCooldownMaxMs: 120_000
        });
        await writer.call("apply_cooldown_delta", requestHold);
        await stale.call("apply_cooldown_delta", longerProbe);
        const independent = observe().cooldowns;
        assert.equal(independent.cooldowns[provider]?.kind, "hard");
        assert.equal(independent.cooldowns[provider]?.resetsAt, independentReset);
        assert.equal(independent.cooldowns[provider]?.until, now + 60_000);
        assert.equal(independent.probeCooldowns[provider]?.until, now + 120_000);
        const projected = new ProviderCooldowns();
        projected.restoreSyncState(independent);
        assert.equal(projected.get(provider, now + 60_001)?.kind, "probe");
        await send(stale, observe(), (state) => state.clearProbeFailures(provider));
        assert.deepEqual(observe().cooldowns.cooldowns[provider], independent.cooldowns[provider]);
        assert.equal(observe().cooldowns.probeCooldowns[provider], undefined);
        assert.equal(observe().cooldowns.probeStreaks[provider], undefined);

        await stale.call("reset_concurrency_telemetry", {});
        const probe = () => observe().cooldowns.probeStreaks[provider];
        await send(stale, observe(), (state) => state.cooldownProvider(provider, { now, failureClass: "probe_unavailable" }));
        const firstProbe = observe();
        const staleProbeClear = mutation(firstProbe, (state) => state.clearProbeFailures(provider));
        await stale.call("apply_cooldown_delta", staleProbeClear);
        assert.equal(probe(), undefined);
        await send(stale, observe(), (state) => state.cooldownProvider(provider, { now, failureClass: "probe_unavailable" }));
        const secondProbe = observe();
        assert.equal(probe(), 1);
        assert.deepEqual(secondProbe.cooldowns, firstProbe.cooldowns);
        assert.notEqual(secondProbe.cooldownObservation.revisions[provider], firstProbe.cooldownObservation.revisions[provider]);
        await stale.call("apply_cooldown_delta", staleProbeClear);
        assert.equal(probe(), 1, "equal values after deletion/recreation cannot authorize a stale cleanup");
        await assert.rejects(writer.call("reset_concurrency_telemetry", {}), /current negotiated active generation/u);
        assert.equal(probe(), 1);
        const currentProbeClear = mutation(observe(), (state) => state.clearProbeFailures(provider));
        await writer.call("apply_cooldown_delta", currentProbeClear);
        assert.equal(probe(), 1, "retiring worker cannot clear even matching current probe evidence");
        // An unrelated scope mutation does not invalidate the matching active probe removal.
        await send(writer, observe(), (state) => state.cooldownProvider("codex", { now, failureClass: "unavailable" }));
        await stale.call("apply_cooldown_delta", currentProbeClear);
        assert.equal(probe(), undefined);
        assert.ok(observe().cooldowns.cooldowns.codex);

        const expired = now - 120_000;
        await stale.call("reset_concurrency_telemetry", {});
        await send(stale, observe(), (state) => state.cooldownProvider(provider, { now: expired, failureClass: "unavailable" }));
        const firstFailure = observe();
        const staleFailureClear = mutation(firstFailure, (state) => state.clear(provider));
        await stale.call("reset_concurrency_telemetry", {});
        await send(stale, observe(), (state) => state.cooldownProvider(provider, { now: expired, failureClass: "unavailable" }));
        const secondFailure = observe();
        assert.deepEqual(secondFailure.cooldowns, firstFailure.cooldowns);
        assert.notEqual(secondFailure.cooldownObservation.revisions[provider], firstFailure.cooldownObservation.revisions[provider]);
        await stale.call("apply_cooldown_delta", staleFailureClear);
        assert.deepEqual(observe().cooldowns, secondFailure.cooldowns, "identical recreated failure evidence retains its streak and expired record");

        await send(stale, observe(), (state) =>
            state.cooldownProvider(provider, { now: expired, failureClass: "model_unavailable", model: "sonnet" })
        );
        const expiredModel = observe();
        const removeExpired = mutation(expiredModel, (state) => state.clearModel(provider, "sonnet"));
        await send(stale, observe(), (state) => state.cooldownProvider(provider, { now, failureClass: "model_unavailable", model: "opus" }));
        await stale.call("apply_cooldown_delta", removeExpired);
        assert.equal(observe().cooldowns.modelCooldowns[provider + "\0sonnet"], undefined);
        assert.ok(observe().cooldowns.modelCooldowns[provider + "\0opus"]);
        const repeatedAt = now + COOLDOWN_CONFIG.providerCooldownMs;
        await send(writer, observe(), (state) =>
            state.cooldownProvider(provider, { now: repeatedAt, failureClass: "model_unavailable", model: "opus" })
        );
        assert.equal(observe().cooldowns.failureStreaks[provider + "\0opus"], 2, "processes share one count for the exact model");
        assert.equal(
            observe().cooldowns.modelCooldowns[provider + "\0opus"]?.until,
            repeatedAt + COOLDOWN_CONFIG.providerCooldownMs * 2,
            "so the second refusal holds it twice as long whichever process sees it"
        );
        const oldEpoch = { ...currentProbeClear, epoch: randomUUID() };
        await assert.rejects(stale.call("apply_cooldown_delta", oldEpoch), /replaced Router authority/u);
        const missingScope = { ...currentProbeClear, observedScopeRevisions: {} };
        await assert.rejects(stale.call("apply_cooldown_delta", missingScope), /exact observed scope revisions/u);
    } finally {
        writer.close();
        stale.close();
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
            update = client.applyCooldownDelta(delta);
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
        AUTODEV_ROUTER_INGRESS_DRAIN_MS: "10000",
        AUTODEV_ROUTER_INGRESS_EXECUTION_DRAIN_MS: "12000"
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
        // Leave both the watch and A's slot active to exercise the explicit forced execution ceiling, not a verified idle fence.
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
        assert.deepEqual(initialStatus.body.sharedStateCapabilities, SHARED_ROUTER_STATE_RPC_ACTIONS);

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
        // The shared owner must not attest while a real A reservation exists.
        // Release any slot this fixture acquired on A; B remains untouched.
        await clientA.call("release_subagent_slot", { generationId: "gen-a", sessionKey: "atomic-session" });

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

test("workers refuse the immediately preceding shared-state contract before publishing state", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-v12-effort-"));
    const socketPath = path.join(directory, "state.sock");
    const owner = new SharedRouterStateServer({
        socketPath: path.join(directory, "unused.sock"),
        stateFile: () => path.join(directory, "state.json")
    });
    const snapshot = owner.snapshot();
    const server = createUnixServer((socket) => {
        socket.once("data", (chunk) => {
            const message = JSON.parse(chunk.toString("utf8").trim());
            socket.write(
                JSON.stringify({
                    type: "rpc_result",
                    id: message.id,
                    ok: true,
                    result: {
                        ...snapshot,
                        sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION - 1,
                        sharedStateCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS
                    }
                }) + "\n"
            );
        });
    });
    let applied = 0;
    const client = new SharedRouterStateClient({
        socketPath,
        generationId: "v13",
        onSync: () => {
            applied += 1;
        }
    });
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(socketPath, resolve);
        });
        await assert.rejects(
            client.connectAndSync(),
            new RegExp(`worker requires ${SHARED_ROUTER_STATE_CONTRACT_VERSION}, ingress provides ${SHARED_ROUTER_STATE_CONTRACT_VERSION - 1}`, "u")
        );
        assert.equal(applied, 0);
        assert.equal(client.currentSnapshot, null);
    } finally {
        client.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
    }
});

test("workers reject invalid cooldown deadlines in initial and buffered snapshots before publication", async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-invalid-cooldown-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const owner = new SharedRouterStateServer({
        socketPath: path.join(directory, "unused.sock"),
        stateFile: () => path.join(directory, "state.json")
    });
    const initial = owner.snapshot();
    const producer = new ProviderCooldowns();
    producer.cooldownProvider("claude", { failureClass: "quota_exhausted", structured: true });
    producer.cooldownProvider("minimax", { failureClass: "model_unavailable", model: "model" });
    producer.cooldownProvider("codex", { failureClass: "probe_unavailable" });
    const cooldowns = producer.snapshotSyncState();
    const hold = cooldowns.cooldowns.claude;
    const probe = cooldowns.probeCooldowns.codex;
    assert.ok(hold && probe && cooldowns.modelCooldowns["minimax\0model"]);
    const valid = { ...initial, cooldowns, cooldownObservation: { ...initial.cooldownObservation, revisions: producer.snapshotScopeRevisions() } };
    const invalid = {
        ...valid,
        version: valid.version + 1,
        cooldowns: { ...cooldowns, cooldowns: { claude: { ...hold, until: 1e20 } } }
    };
    const invalidBuffered = {
        ...valid,
        version: valid.version + 1,
        cooldowns: { ...cooldowns, probeCooldowns: { codex: { ...probe, until: 1e20 } } }
    };
    const contract = { sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION, sharedStateCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS };
    for (const mode of ["initial", "buffered", "valid"] as const) {
        const socketPath = path.join(directory, `${mode}.sock`);
        let published = 0;
        const server = createUnixServer((socket) => {
            socket.once("data", (chunk) => {
                const { id } = JSON.parse(chunk.toString("utf8").trim());
                const pending = mode === "buffered" ? `${JSON.stringify({ type: "sync", snapshot: invalidBuffered })}\n` : "";
                socket.write(
                    `${pending}${JSON.stringify({ type: "rpc_result", id, ok: true, result: { ...(mode === "initial" ? invalid : valid), ...contract } })}\n`
                );
            });
        });
        const client = new SharedRouterStateClient({
            socketPath,
            generationId: mode,
            onSync: () => {
                published += 1;
            }
        });
        try {
            server.listen(socketPath);
            await once(server, "listening");
            if (mode === "valid") {
                await client.connectAndSync();
                assert.equal(published, 1);
                assert.deepEqual(client.currentSnapshot?.cooldowns, valid.cooldowns);
            } else {
                await assert.rejects(client.connectAndSync(), /invalid cooldown snapshot/u);
                assert.equal(published, 0, mode);
                assert.equal(client.currentSnapshot, null);
                assert.deepEqual(client.failure, { reason: "invalid_snapshot", observedVersion: null });
                assert.equal(client.isReady, false);
            }
        } finally {
            client.close();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    }
});

test("a failed cooldown publication keeps its first cause, admits nothing more and is not replayed", async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-first-cause-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const owner = new SharedRouterStateServer({
        socketPath: path.join(directory, "unused.sock"),
        stateFile: () => path.join(directory, "state.json")
    });
    const initial = owner.snapshot();
    let delta!: CooldownSyncDelta;
    const cooldowns = new ProviderCooldowns();
    cooldowns.setMutationListener((mutation) => {
        delta = mutation;
    });
    cooldowns.cooldownProvider("minimax", { failureClass: "quota_exhausted" });
    const SECRET = "peer-supplied-secret-text";
    type Answer = (socket: Socket, id: string) => void;
    const reply = (socket: Socket, message: Record<string, unknown>): void => {
        socket.write(`${JSON.stringify(message)}\n`);
    };
    const otherEpoch = { ...initial, cooldownObservation: { ...initial.cooldownObservation, epoch: randomUUID() } };
    const invalidCooldown = {
        ...initial,
        version: initial.version + 1,
        cooldowns: {
            ...initial.cooldowns,
            modelCooldowns: {
                "minimax\0model": {
                    kind: "config",
                    until: 1e20,
                    since: Date.now(),
                    failureClass: "model_unavailable",
                    resetsAt: null,
                    model: "model"
                }
            }
        }
    };
    const cases: readonly [SharedStateFailureReason, Answer, (client: SharedRouterStateClient) => void][] = [
        ["refused", (socket, id) => reply(socket, { type: "rpc_result", id, ok: false, error: SECRET }), () => {}],
        ["unconfirmed_acknowledgement", (socket, id) => reply(socket, { type: "rpc_result", id, ok: true, result: { ok: true } }), () => {}],
        [
            "unconfirmed_acknowledgement",
            (socket, id) => reply(socket, { type: "rpc_result", id, ok: true, result: { ok: true, version: initial.version + 1 } }),
            () => {}
        ],
        ["epoch_mismatch", (socket) => reply(socket, { type: "sync", snapshot: otherEpoch }), () => {}],
        ["invalid_snapshot", (socket) => reply(socket, { type: "sync", snapshot: invalidCooldown }), () => {}],
        ["disconnected", (socket) => socket.destroy(), () => {}],
        ["timed_out", () => t.mock.timers.tick(10_000), () => {}],
        ["closed_locally", () => {}, (client) => client.close()]
    ];
    for (const [index, [expected, answer, act]] of cases.entries()) {
        const socketPath = path.join(directory, `${index}.sock`);
        const publications: string[] = [];
        const server = createUnixServer((socket) => {
            const lines = createInterface({ input: socket });
            lines.on("line", (line) => {
                const { action, id } = JSON.parse(line) as { action: string; id: string };
                if (action === "hello") {
                    const contract = {
                        sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
                        sharedStateCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS
                    };
                    reply(socket, { type: "rpc_result", id, ok: true, result: { ...initial, ...contract } });
                    return;
                }
                publications.push(action);
                if (publications.length === 2) answer(socket, id);
            });
        });
        const client = new SharedRouterStateClient({ socketPath, generationId: "first-cause", onSync: () => {} });
        try {
            server.listen(socketPath);
            await once(server, "listening");
            await client.connectAndSync();
            assert.equal(client.failure, null);
            if (expected === "timed_out") t.mock.timers.enable({ apis: ["setTimeout"] });
            // Two publications are in flight, so one failure cascades to the other.
            const publishing = [client.applyCooldownDelta(delta), client.applyCooldownDelta(delta)];
            act(client);
            const settled = await Promise.allSettled(publishing);
            assert.ok(
                settled.every(({ status }) => status === "rejected"),
                expected
            );
            await assert.rejects(client.applyCooldownDelta(delta), /not connected/u);
            client.close();
            assert.deepEqual(client.failure, { reason: expected, observedVersion: initial.version });
            if (expected === "invalid_snapshot") {
                assert.equal(client.currentSnapshot?.version, initial.version);
                assert.deepEqual(client.currentSnapshot?.cooldowns, initial.cooldowns);
            }
            assert.equal(JSON.stringify(client.failure).includes(SECRET), false);
            assert.equal(client.isReady, false);
            assert.ok(publications.length <= 2, "nothing is retried or admitted after the failure");
        } finally {
            t.mock.timers.reset();
            client.close();
            server.close();
        }
    }
});

test("a pending cooldown failure survives intervening weaker IPC broadcasts until authoritative acknowledgement", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-pending-cooldown-"));
    const socketPath = path.join(directory, "state.sock");
    const owner = new SharedRouterStateServer({
        socketPath: path.join(directory, "unused.sock"),
        stateFile: () => path.join(directory, "state.json")
    });
    const initial = owner.snapshot();
    const requests = Array.from({ length: 3 }, () => Promise.withResolvers<{ socket: Socket; id: string }>());
    let requestCount = 0;
    const server = createUnixServer((socket) => {
        let buffer = "";
        socket.on("data", (chunk) => {
            buffer += chunk.toString("utf8");
            for (;;) {
                const end = buffer.indexOf("\n");
                if (end === -1) break;
                const request = JSON.parse(buffer.slice(0, end));
                buffer = buffer.slice(end + 1);
                if (request.action === "hello") {
                    socket.write(
                        JSON.stringify({
                            type: "rpc_result",
                            id: request.id,
                            ok: true,
                            result: {
                                ...initial,
                                sharedStateContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
                                sharedStateCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS
                            }
                        }) + "\n"
                    );
                } else {
                    assert.equal(request.action, "apply_cooldown_delta");
                    requests[requestCount++]!.resolve({ socket, id: request.id });
                }
            }
        });
    });
    const state = new ProviderCooldowns();
    const interveningSync = Promise.withResolvers<void>();
    const client = new SharedRouterStateClient({
        socketPath,
        generationId: "worker",
        onSync: (snapshot) => {
            state.restoreSyncState(snapshot.cooldowns);
            if (snapshot.version === initial.version + 1) interveningSync.resolve();
        }
    });
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(socketPath, resolve);
        });
        await client.connectAndSync();
        const submitted: Promise<unknown>[] = [];
        state.setMutationListener((delta) => {
            submitted.push(client.applyCooldownDelta(delta));
        });
        const now = Date.now();
        const failUntil = (duration: number) =>
            state.cooldownProvider("claude", {
                now,
                failureClass: "quota_exhausted",
                structured: true,
                resetsAt: new Date(now + duration).toISOString()
            });
        failUntil(60_000);
        const firstState = state.snapshotSyncState();
        const firstHold = firstState.cooldowns.claude;
        assert.ok(firstHold);
        failUntil(120_000);
        const secondState = state.snapshotSyncState();
        const secondHold = secondState.cooldowns.claude;
        assert.ok(secondHold);
        const first = await requests[0]!.promise;
        const second = await requests[1]!.promise;
        first.socket.write(JSON.stringify({ type: "sync", snapshot: { ...initial, version: initial.version + 1 } }) + "\n");
        await interveningSync.promise;
        assert.deepEqual(state.get("claude", now), secondHold, "pending stronger failure survives a weaker canonical broadcast");
        assert.equal(client.currentSnapshot?.cooldowns.cooldowns.claude, undefined, "optimistic state is not authoritative evidence");
        const committedFirst = {
            ...initial,
            version: initial.version + 2,
            cooldowns: firstState,
            cooldownObservation: { epoch: initial.cooldownObservation.epoch, revisions: { claude: 1 } }
        };
        const acknowledge = (request: { socket: Socket; id: string }, version: number, snapshot?: typeof committedFirst) =>
            request.socket.write(
                (snapshot ? JSON.stringify({ type: "sync", snapshot }) + "\n" : "") +
                    JSON.stringify({ type: "rpc_result", id: request.id, ok: true, result: { ok: true, version } }) +
                    "\n"
            );
        acknowledge(first, committedFirst.version, committedFirst);
        await submitted[0];
        assert.deepEqual(client.currentSnapshot?.cooldowns.cooldowns.claude, firstHold);
        assert.deepEqual(state.get("claude", now), secondHold, "first acknowledgement cannot discard later pending failure");
        const committedSecond = {
            ...committedFirst,
            version: initial.version + 3,
            cooldowns: secondState,
            cooldownObservation: { epoch: initial.cooldownObservation.epoch, revisions: { claude: 2 } }
        };
        acknowledge(second, committedSecond.version, committedSecond);
        await submitted[1];
        assert.deepEqual(state.get("claude", now), secondHold);
        assert.deepEqual(client.currentSnapshot?.cooldowns.cooldowns.claude, secondHold);

        failUntil(180_000);
        const thirdHold = state.get("claude", now);
        const third = await requests[2]!.promise;
        acknowledge(third, committedSecond.version + 1);
        await assert.rejects(submitted[2]!, /not acknowledged by an authoritative snapshot/u);
        assert.deepEqual(state.get("claude", now), thirdHold, "uncertain publication must not discard stronger local evidence");
        await assert.rejects(client.call("reserve_managed_turn", {}), /not connected/u);
        assert.equal(requestCount, 3, "no replay of an unacknowledged mutation");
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
                        sharedStateCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS.filter((action) => action !== "report_native_codex_event")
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
        await assert.rejects(client.connectAndSync(), /Incompatible Router shared-state capabilities.*report_native_codex_event/u);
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
    const server = new SharedRouterStateServer({
        socketPath,
        stateFile: () => path.join(directory, "state.json"),
        isActiveGeneration: (id) => id === "a"
    });
    const a = new SharedRouterStateClient({ socketPath, generationId: "a", onSync: () => {} });
    const b = new SharedRouterStateClient({ socketPath, generationId: "b", onSync: () => {} });
    try {
        await seedMatureNativeEvidence(path.join(directory, "state.json"));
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
        assert.equal(before.candidates.find((candidate) => candidate.status === "preferred")?.provider, "codex");
        assert.equal((await inspect("parent")).capacityAvailable, true, "an eligibility verdict never reserves capacity");
        assert.deepEqual(await reserve("one", "parent"), { reason: null });
        assert.deepEqual(await readiness("parent"), { ready: false });
        const during = await inspect("parent");
        assert.equal(during.capacityAvailable, false);
        const full = during.candidates.find((candidate) => candidate.provider === "codex");
        assert.deepEqual([full?.status, full?.reason], ["excluded", "agent_limit_per_session"], "a full provider is not offered as preferred");
        assert.equal((await inspect("other")).capacityAvailable, true);
        assert.deepEqual(await readiness("other"), { ready: true });
        assert.deepEqual(await reserve("two", "other"), { reason: null });
        assert.deepEqual(await readiness("third"), { ready: false });
        assert.deepEqual(await turns.release(a, "one"), { ok: true });
        assert.deepEqual(await readiness("parent"), { ready: true });
        assert.deepEqual(await turns.release(a, "two"), { ok: true });

        const now = Date.now();
        const cooldownDelta = (until: number): CooldownSyncDelta => ({
            cooldowns: {
                upsert: {
                    codex: { kind: "hard", failureClass: "quota_exhausted", resetsAt: new Date(until).toISOString(), since: now - 60_000, until }
                },
                remove: []
            },
            modelCooldowns: { upsert: {}, remove: [] },
            probeCooldowns: { upsert: {}, remove: [] },
            failureStreaks: { upsert: {}, remove: [] },
            probeStreaks: { upsert: {}, remove: [] }
        });
        await a.applyCooldownDelta(cooldownDelta(now + 60_000));
        assert.deepEqual(await readiness("parent"), { ready: false });
        const exhausted = await inspect("parent");
        assert.equal(exhausted.capacityAvailable, false);
        assert.equal(exhausted.candidates.find((candidate) => candidate.provider === "codex")?.reason, "quota_exhausted");
        assert.equal(
            exhausted.candidates.some((candidate) => candidate.status === "preferred"),
            false
        );
        await a.applyCooldownDelta(cooldownDelta(now - 1000));
        assert.deepEqual(await readiness("parent"), { ready: false }, "a shorter observation cannot erase the active hold");
        await a.call("reset_concurrency_telemetry", {});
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

test("sessions users start themselves occupy provider capacity for new managed turns and are never refused", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-observed-turns-"));
    const turns = managedTurnFixture();
    const socketPath = path.join(directory, "state.sock");
    const server = new SharedRouterStateServer({ socketPath, stateFile: () => path.join(directory, "state.json") });
    const a = new SharedRouterStateClient({ socketPath, generationId: "a", onSync: () => {} });
    const b = new SharedRouterStateClient({ socketPath, generationId: "b", onSync: () => {} });
    const activity = createAgentActivityTracker();
    activity.setRunningAgentsSource(() => b.currentSnapshot?.agentOccupancy.running ?? []);
    const roots = [1, 2, 3].map((index) => `01924ba1-0123-7000-8000-00000000000${index}`);
    const report = (client: SharedRouterStateClient, subject: string, isActive: boolean, observedAt: number, expiresAt = Date.now() + 60_000) =>
        client.call("report_observed_turns", { turns: [{ subject, provider: "claude", isActive, observedAt, expiresAt }] });
    const usage = new UsageTracker({ activityTracker: activity });
    // What the Providers page of worker b shows.
    const occupancy = () => usage.projectLiveAgents().byProvider;
    const reserve = (client: SharedRouterStateClient, id: string, sessionId = "unrelated-parent") =>
        turns.reserve(client, id, id, sessionId, "claude", "sonnet");
    const acrossSessions = { reason: "agent_limit_across_sessions" };
    try {
        await seedMatureNativeEvidence(path.join(directory, "state.json"));
        await server.listen();
        await Promise.all([a.connectAndSync(), b.connectAndSync()]);
        const limit = (perSession: number | null, across: number | null) =>
            a.call("patch_routing_policy", { routingPolicy: { providerLimits: { claude: { perSession, acrossSessions: across } } } });

        await limit(null, 1);
        assert.deepEqual(occupancy(), {});
        for (const root of roots) assert.deepEqual(await report(a, root, true, 10), { ok: true }, "a manual start past the limit is only recorded");
        assert.deepEqual(await reserve(b, "blocked"), acrossSessions, "every generation admits against the same occupancy");
        await limit(null, 4);
        assert.deepEqual(occupancy(), { claude: 3 }, "active agents pass the limit of 1, and a refused turn holds nothing");
        assert.deepEqual(await reserve(b, "fourth"), { reason: null });
        assert.deepEqual(occupancy(), { claude: 3 }, "authorization-only reservation is not active");
        assert.deepEqual(await turns.reportStarted(a, "fourth"), { ok: false });
        assert.deepEqual(await turns.reportStarted(b, "fourth"), { ok: true });
        assert.deepEqual(occupancy(), { claude: 4 });
        assert.deepEqual(await reserve(b, "fifth"), acrossSessions);
        await limit(null, 1);
        assert.deepEqual(await turns.release(b, "fourth"), { ok: true }, "an admitted turn finishes under a lowered limit");

        // A stop seen by the next worker outranks the previous worker's still-fresh report.
        for (const root of roots) await report(b, root, false, 20);
        await report(a, roots[0]!, true, 10);
        await report(a, roots[1]!, true, 20, Date.now() + 120_000);
        assert.deepEqual(await reserve(a, "after-stop"), { reason: null }, "an indistinguishable delayed start cannot reopen a stopped turn");
        assert.deepEqual(await turns.release(a, "after-stop"), { ok: true });

        await report(a, roots[0]!, true, 30, Date.now() - 1);
        assert.deepEqual(await reserve(a, "after-expiry"), { reason: null }, "a session that went silent holds nothing");
        assert.deepEqual(await turns.release(a, "after-expiry"), { ok: true });

        // The user's own session survives the worker that observed it.
        await report(a, roots[0]!, true, 40);
        server.purgeGeneration("a");
        assert.deepEqual(await reserve(b, "after-retirement"), acrossSessions);

        // The root counts in its own session group only.
        await limit(1, null);
        assert.deepEqual(await reserve(b, "own-child", `local:orchestrator:AutoDev:${roots[0]!}`), { reason: "agent_limit_per_session" });
        assert.deepEqual(await reserve(b, "other-child", `local:orchestrator:AutoDev:${roots[1]!}`), { reason: null });

        // One execution seen both ways is one occupant.
        await limit(null, 3);
        assert.deepEqual(await turns.reportStarted(b, "other-child"), { ok: true });
        const before = occupancy();
        await report(b, "other-child", true, 50);
        assert.deepEqual(occupancy(), before);
        assert.deepEqual(await reserve(b, "third"), { reason: null });
        assert.deepEqual(await reserve(b, "over"), acrossSessions);

        await assert.rejects(a.call("report_observed_turns", { turns: [{ subject: roots[0], provider: "claude" }] }));
    } finally {
        turns.close();
        a.close();
        b.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("a turn whose cleanup is unproven holds capacity as a named hold, not as an active agent", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-unsettled-turn-"));
    const turns = managedTurnFixture();
    const socketPath = path.join(directory, "state.sock");
    const server = new SharedRouterStateServer({ socketPath, stateFile: () => path.join(directory, "state.json") });
    const a = new SharedRouterStateClient({ socketPath, generationId: "a", onSync: () => {} });
    const b = new SharedRouterStateClient({ socketPath, generationId: "b", onSync: () => {} });
    const reserve = (client: SharedRouterStateClient, id: string) => turns.reserve(client, id, id, "parent", "claude", "sonnet");
    const occupancy = async () => {
        // A round trip on the same socket: the broadcast before it has arrived.
        await b.call("report_observed_turns", { turns: [] });
        return b.currentSnapshot?.agentOccupancy;
    };
    const agent = (subject: string) => ({ subject, provider: "claude", model: "sonnet", role: "worker" });
    try {
        await seedMatureNativeEvidence(path.join(directory, "state.json"));
        await server.listen();
        await Promise.all([a.connectAndSync(), b.connectAndSync()]);
        await a.call("patch_routing_policy", { routingPolicy: { providerLimits: { claude: { perSession: null, acrossSessions: 2 } } } });
        assert.deepEqual(await reserve(a, "ended"), { reason: null });
        assert.deepEqual(await turns.reportStarted(a, "ended"), { ok: true });
        assert.deepEqual(await reserve(b, "live"), { reason: null });
        assert.deepEqual(await turns.reportStarted(b, "live"), { ok: true });
        assert.deepEqual(
            await occupancy(),
            { running: [agent("ended"), agent("live")], unsettled: {}, isComplete: true },
            "every generation sees every agent"
        );

        turns.leaveUncertain("ended");
        Reflect.apply(Reflect.get(server, "refreshUnsettledTurns") as () => void, server, []);
        assert.deepEqual(await occupancy(), { running: [agent("live")], unsettled: { claude: 1 }, isComplete: true });
        assert.deepEqual(await reserve(b, "third"), { reason: "agent_limit_across_sessions" }, "the hold still protects capacity");

        assert.deepEqual(await turns.release(b, "live"), { ok: true });
        assert.deepEqual(await occupancy(), { running: [], unsettled: { claude: 1 }, isComplete: true });
    } finally {
        turns.close();
        a.close();
        b.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("native Codex lifecycle and occupancy survive worker replacement without old-heartbeat replay", async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-native-codex-owner-"));
    const root = await realpath(directory);
    const turns = managedTurnFixture();
    const socketPath = path.join(root, "state.sock");
    const previousHome = process.env.CODEX_HOME;
    const previousAuth = process.env.CODEX_ROUTER_AUTH_FILE;
    const authFile = path.join(root, "auth.json");
    process.env.CODEX_HOME = root;
    process.env.CODEX_ROUTER_AUTH_FILE = authFile;
    const sessionId = "01924ba1-0123-7000-8000-000000000001";
    const sessions = path.join(root, "sessions");
    const rolloutPath = path.join(sessions, `rollout-fixture-${sessionId}.jsonl`);
    await mkdir(sessions, { mode: 0o700 });
    await writeFile(authFile, JSON.stringify({ tokens: { access_token: "fixture-only", account_id: "fixture-account" } }), { mode: 0o600 });
    const header = (account: string) =>
        JSON.stringify({
            type: "session_meta",
            timestamp: new Date().toISOString(),
            payload: { id: sessionId, originator: "Codex Desktop", model_provider: "openai", account_scoped: true, creator_account_id: account }
        }) + "\n";
    const context = (turnId: string, model: string) =>
        JSON.stringify({ type: "turn_context", timestamp: new Date().toISOString(), payload: { turn_id: turnId, model } }) + "\n";
    await writeFile(rolloutPath, header("fixture-account") + context("one", "gpt-6-luna"), { mode: 0o600 });
    const at = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now: at });
    const retired = new Set<string>();
    const server = new SharedRouterStateServer({
        socketPath,
        stateFile: () => path.join(root, "state.json"),
        isGenerationRetired: (id) => retired.has(id)
    });
    const mirror = createAgentActivityTracker();
    const a = new SharedRouterStateClient({ socketPath, generationId: "a", onSync: () => {} });
    const b = new SharedRouterStateClient({
        socketPath,
        generationId: "b",
        onSync: (state) => mirror.replaceNativeCodexActivity(state.nativeCodexActivity)
    });
    const c = new SharedRouterStateClient({ socketPath, generationId: "c", onSync: () => {} });
    const lifecycle = (client: SharedRouterStateClient, event: "prompt" | "stop", turnId: string, observedAt = Date.now()) =>
        client.call("report_native_codex_event", {
            receipt: { kind: "codex_root_hook", sessionId, event, turnId, transcriptPath: rolloutPath, observedAt, workspace: null }
        });
    const reserve = (id: string, client = b, subject = id) => turns.reserve(client, id, subject, "independent-parent", "codex", "gpt-6-luna");
    const staleWorkerReport = () =>
        a.call("report_observed_turns", {
            turns: [{ subject: sessionId, provider: "codex", isActive: true, observedAt: at, expiresAt: Date.now() + AGENT_ACTIVITY_TTL_MS }]
        });
    try {
        await seedMatureNativeEvidence(path.join(root, "state.json"));
        await server.listen();
        await Promise.all([a.connectAndSync(), b.connectAndSync()]);
        await a.call("patch_routing_policy", {
            routingPolicy: {
                providerLimits: { codex: { perSession: null, acrossSessions: 1 } }
            }
        });
        await a.call("report_persisted_sections", {
            sections: { providerModelDiscovery: { providers: [{ provider: "codex", models: [{ id: "gpt-6-luna" }] }] } }
        });
        assert.equal(((await lifecycle(a, "prompt", "one")) as { outcome: string }).outcome, "accepted");
        assert.deepEqual(await reserve("blocked"), { reason: "agent_limit_across_sessions" });
        // The next worker can read and stop the same authority-owned turn,
        // even if quota-account attribution is no longer established.
        assert.equal(mirror.getState(sessionId), "active");
        assert.equal(mirror.getRecord(sessionId)?.model, "gpt-6-luna");
        assert.deepEqual(await reserve("same-subject", b, sessionId), { reason: null }, "one physical subject counts once");
        assert.deepEqual(await turns.release(b, "same-subject"), { ok: true });
        await writeFile(rolloutPath, header("other-account"), { mode: 0o600 });
        const stopped = (await lifecycle(b, "stop", "one")) as { outcome: string; observed: { provider: unknown } };
        assert.equal(stopped.outcome, "accepted");
        assert.equal(stopped.observed.provider, null);
        assert.equal(mirror.getState(sessionId), "user_wait");
        assert.equal(mirror.getRecord(sessionId)?.model, null);
        assert.deepEqual(await reserve("after-stop"), { reason: null });
        assert.deepEqual(await turns.release(b, "after-stop"), { ok: true });
        // Distinct exact IDs can start on the same host millisecond, but the
        // rejected old ID and worker snapshot cannot clear or revive them.
        await writeFile(rolloutPath, header("fixture-account"), { mode: 0o600 });
        assert.equal(((await lifecycle(b, "prompt", "two", at)) as { outcome: string }).outcome, "accepted");
        assert.deepEqual(await lifecycle(a, "stop", "one", at), { outcome: "rejected" });
        await assert.rejects(staleWorkerReport(), /require a lifecycle receipt/u);
        assert.deepEqual(await reserve("new-turn"), { reason: "agent_limit_across_sessions" });
        retired.add("b");
        server.purgeGeneration("b");
        b.close();
        await c.connectAndSync();
        assert.equal(c.currentSnapshot?.nativeCodexActivity[0]?.state, "active");
        assert.equal(c.currentSnapshot?.nativeCodexActivity[0]?.model, null);
        await appendFile(rolloutPath, context("two", "gpt-6-sol"));
        // Execute the actual ingress-owned heartbeat body deterministically,
        // rather than sleeping for its production interval. Neither old
        // worker can prolong this turn, but the private file still can.
        const ownerHeartbeat = Reflect.get(server, "nativeCodexHeartbeat") as NativeTurnHeartbeat;
        for (let index = 0; index < 3; index++) {
            t.mock.timers.tick(Math.floor(AGENT_ACTIVITY_TTL_MS / 2));
            await utimes(rolloutPath, Date.now() / 1000, Date.now() / 1000);
            ownerHeartbeat.beat();
            assert.deepEqual(await reserve(`still-active-${index}`, c), { reason: "agent_limit_across_sessions" });
            assert.equal(c.currentSnapshot?.nativeCodexActivity[0]?.model, "gpt-6-sol");
        }
        assert.equal(((await lifecycle(c, "stop", "two")) as { outcome: string }).outcome, "accepted");
        // Once terminal evidence expires, no worker heartbeat/snapshot is
        // capable of creating a Codex turn, and old original hook times fail.
        t.mock.timers.tick(AGENT_ACTIVITY_TTL_MS + 1);
        assert.deepEqual(await lifecycle(c, "prompt", "one", at), { outcome: "rejected" });
        await assert.rejects(staleWorkerReport(), /require a lifecycle receipt/u);
        assert.deepEqual(await reserve("after-ttl", c), { reason: null });
        assert.deepEqual(await turns.release(c, "after-ttl"), { ok: true });
    } finally {
        turns.close();
        a.close();
        b.close();
        c.close();
        await server.close();
        if (previousHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousHome;
        if (previousAuth === undefined) delete process.env.CODEX_ROUTER_AUTH_FILE;
        else process.env.CODEX_ROUTER_AUTH_FILE = previousAuth;
        await rm(directory, { recursive: true, force: true });
    }
});

test("a full ingress replacement keeps counting the sessions users started, and says when it cannot", async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-ingress-successor-"));
    const root = await realpath(directory);
    const turns = managedTurnFixture();
    const previousHome = process.env.CODEX_HOME;
    const previousAuth = process.env.CODEX_ROUTER_AUTH_FILE;
    const authFile = path.join(root, "auth.json");
    process.env.CODEX_HOME = root;
    process.env.CODEX_ROUTER_AUTH_FILE = authFile;
    const codexSession = "01924ba1-0123-7000-8000-000000000001";
    const [claudeRunning, claudeStopped] = ["01924ba1-0123-7000-8000-000000000002", "01924ba1-0123-7000-8000-000000000003"] as const;
    const rolloutPath = path.join(root, "sessions", `rollout-fixture-${codexSession}.jsonl`);
    const stateFile = path.join(root, "state.json");
    await mkdir(path.dirname(rolloutPath), { mode: 0o700 });
    await writeFile(authFile, JSON.stringify({ tokens: { access_token: "fixture-only", account_id: "fixture-account" } }), { mode: 0o600 });
    const meta = {
        id: codexSession,
        originator: "Codex Desktop",
        model_provider: "openai",
        account_scoped: true,
        creator_account_id: "fixture-account"
    };
    await writeFile(rolloutPath, JSON.stringify({ type: "session_meta", timestamp: new Date().toISOString(), payload: meta }) + "\n", {
        mode: 0o600
    });
    const start = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now: start });

    let incarnation = 0;
    const open: Array<() => Promise<void>> = [];
    const ingress = async () => {
        incarnation += 1;
        const socketPath = path.join(root, `state-${String(incarnation)}.sock`);
        const server = new SharedRouterStateServer({ socketPath, stateFile: () => stateFile });
        await server.listen();
        const client = new SharedRouterStateClient({ socketPath, generationId: `worker-${String(incarnation)}`, onSync: () => {} });
        await client.connectAndSync();
        const close = async () => {
            client.close();
            await server.close();
        };
        open.push(close);
        return {
            server,
            client,
            close,
            occupancy: () => client.currentSnapshot!.agentOccupancy,
            codex: async (event: "prompt" | "stop", turnId: string, observedAt = Date.now()) => {
                const receipt = {
                    kind: "codex_root_hook",
                    sessionId: codexSession,
                    event,
                    turnId,
                    transcriptPath: rolloutPath,
                    observedAt,
                    workspace: null
                };
                return ((await client.call("report_native_codex_event", { receipt })) as { outcome: string }).outcome;
            },
            claude: (subject: string, isActive: boolean, observedAt: number) =>
                client.call("report_observed_turns", {
                    turns: [{ subject, provider: "claude", isActive, observedAt, expiresAt: start + AGENT_ACTIVITY_TTL_MS }]
                }),
            reserve: (id: string, provider = "codex", model = "gpt-6-luna") => turns.reserve(client, id, id, "independent-parent", provider, model)
        };
    };
    const full = { reason: "agent_limit_across_sessions" };
    const agent = (subject: string, provider: string) => ({ subject, provider, model: null, role: null });
    try {
        const first = await ingress();
        assert.equal(first.occupancy().isComplete, false, "nothing says what ran before the first ingress");
        const one = { perSession: null, acrossSessions: 1 };
        await first.client.call("patch_routing_policy", { routingPolicy: { providerLimits: { codex: one, claude: one } } });
        await first.client.call("report_persisted_sections", {
            sections: { providerModelDiscovery: { providers: [{ provider: "codex", models: [{ id: "gpt-6-luna" }] }] } }
        });
        // An unknown predecessor may already have hidden native occupants.
        assert.deepEqual(await first.reserve("cold-unknown"), { reason: "agent_occupancy_unavailable" });
        const cold = roleEligibilitySnapshotSchema.parse(
            await first.client.call("inspect_role_eligibility", { role: "worker", sessionId: "independent-parent" })
        );
        assert.equal(cold.candidates.find((candidate) => candidate.provider === "codex")?.reason, "agent_occupancy_unavailable");
        assert.deepEqual(first.occupancy().running, [], "refusal never reserves capacity");
        assert.equal(await first.codex("prompt", "one"), "accepted");
        await first.claude(claudeRunning, true, 10);
        await first.claude(claudeStopped, false, 20);
        assert.equal(JSON.stringify(first.client.currentSnapshot).includes(rolloutPath), false, "a worker never sees the rollout path");
        await first.close();

        // The rollout grows while no ingress runs: the turn is still working.
        t.mock.timers.tick(Math.floor(AGENT_ACTIVITY_TTL_MS / 2));
        await utimes(rolloutPath, Date.now() / 1000, Date.now() / 1000);
        const second = await ingress();
        assert.deepEqual(second.occupancy(), {
            running: [agent(codexSession, "codex"), agent(claudeRunning, "claude")],
            unsettled: {},
            isComplete: false
        });
        assert.deepEqual(await second.reserve("blocked"), full);
        assert.deepEqual(await second.reserve("blocked-claude", "claude", "sonnet"), full);
        await second.claude(claudeStopped, true, 15);
        assert.equal(second.occupancy().running.length, 2, "a start older than the predecessor's stop stays stopped");
        assert.equal(await second.codex("prompt", "one", start), "rejected", "a replayed receipt is still a replay");

        // Growth renewed only the Codex turn; the silent Claude one expires when it would have.
        t.mock.timers.tick(Math.floor(AGENT_ACTIVITY_TTL_MS / 2) + 1);
        assert.deepEqual(await second.reserve("claude-expired", "claude", "sonnet"), { reason: null });
        assert.equal(second.occupancy().isComplete, true, "the first ingress's own deadline has passed");
        assert.deepEqual(await turns.release(second.client, "claude-expired"), { ok: true });
        assert.deepEqual(await second.reserve("still-blocked"), full);
        assert.equal(await second.codex("stop", "one"), "accepted");
        assert.deepEqual(await second.reserve("after-stop"), { reason: null });
        assert.deepEqual(await turns.release(second.client, "after-stop"), { ok: true });
        assert.equal(await second.codex("prompt", "two"), "accepted");
        await second.close();

        const successor = await ingress();
        assert.equal(successor.occupancy().isComplete, true, "complete evidence stays complete across a replacement");
        await successor.close();

        // Unreadable evidence is unknown, not zero, and costs no other state.
        const saved = JSON.parse(await readFile(stateFile, "utf8")) as Record<string, unknown>;
        await writeFile(stateFile, JSON.stringify({ ...saved, nativeEvidence: { savedAt: Date.now(), observedTurns: "damaged" } }), { mode: 0o600 });
        const third = await ingress();
        assert.deepEqual(third.occupancy(), { running: [], unsettled: {}, isComplete: false });
        assert.deepEqual(await third.reserve("damaged-unknown"), { reason: "agent_occupancy_unavailable" });
        assert.equal(await third.codex("prompt", "three"), "accepted", "the next host event re-establishes the session");
        assert.deepEqual(await third.reserve("limit-kept"), full);
        t.mock.timers.tick(Math.floor(AGENT_ACTIVITY_TTL_MS / 2));
        await third.close();

        // A successor knows no more than its predecessor did, and waits no longer.
        const fourth = await ingress();
        assert.equal(fourth.occupancy().isComplete, false, "saving incomplete evidence does not complete it");
        t.mock.timers.tick(Math.ceil(AGENT_ACTIVITY_TTL_MS / 2));
        await fourth.claude(claudeStopped, false, 30);
        assert.equal(fourth.occupancy().isComplete, true, "anything unseen would have reported or expired by now");
    } finally {
        turns.close();
        for (const close of open) await close();
        if (previousHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousHome;
        if (previousAuth === undefined) delete process.env.CODEX_ROUTER_AUTH_FILE;
        else process.env.CODEX_ROUTER_AUTH_FILE = previousAuth;
        await rm(root, { recursive: true, force: true });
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
    const server = new SharedRouterStateServer({
        socketPath,
        stateFile: () => path.join(directory, "state.json"),
        managedTransportReadiness,
        isActiveGeneration: (id) => id === "health"
    });
    const client = new SharedRouterStateClient({ socketPath, generationId: "health", onSync: () => {} });
    const disappearing = new SharedRouterStateClient({ socketPath, generationId: "disappearing", onSync: () => {} });
    try {
        await seedMatureNativeEvidence(path.join(directory, "state.json"));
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
        assert.equal(offline.candidates.find((candidate) => candidate.status === "preferred")?.provider, "codex");
        assert.deepEqual(await reserve("offline"), { reason: "candidate_unavailable" });
        assert.equal(probes, 1, "read and admission use the same bounded observation");
        status = 200;
        now += 5000;
        assert.equal((await inspect()).candidates.find((candidate) => candidate.status === "preferred")?.provider, provider);
        assert.deepEqual(await reserve("healthy"), { reason: null });
        const full = await inspect();
        assert.equal(full.capacityAvailable, true);
        assert.equal(full.candidates.find((candidate) => candidate.provider === provider)?.reason, "agent_limit_across_sessions");
        assert.equal(full.candidates.find((candidate) => candidate.status === "preferred")?.provider, "codex", "the next band serves the turn");
        assert.deepEqual(await turns.release(client, "healthy"), { ok: true });

        // A healthy transport does not clear a separately observed model refusal.
        const cooldowns = new ProviderCooldowns();
        let update: Promise<unknown> | undefined;
        cooldowns.setMutationListener((delta) => {
            update = client.applyCooldownDelta(delta);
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
        assert.deepEqual(await reserve("worker-cannot-clear-quota"), { reason: "quota_exhausted" });
        // Reset the fixture through the explicit authoritative path, not a raw
        // optimistic worker deletion, before testing disconnect capacity.
        await client.call("reset_concurrency_telemetry", {});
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
                role: "worker",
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
        // A live durable receipt is not a zero observation. Once the same
        // owner settles it, a delayed asynchronous allocation still cannot
        // insert after the generation's shared authority fence.
        assert.equal(server.tryCloseGenerationAdmission(client.generationId), false);
        assert.deepEqual(await turns.release(client, "after-disconnect"), { ok: true });
        now += 5000;
        const fenceEntered = Promise.withResolvers<void>();
        const fenceResume = Promise.withResolvers<void>();
        beforeProbe = async () => {
            fenceEntered.resolve();
            await fenceResume.promise;
        };
        const crossing = assert.rejects(
            client.call("reserve_managed_turn", {
                id: randomUUID(),
                role: "worker",
                subject: "crossing",
                sessionId: "crossing",
                provider,
                model,
                pid: process.pid
            }),
            /admission is closed for retirement/u
        );
        await fenceEntered.promise;
        assert.equal(server.tryCloseGenerationAdmission(client.generationId), true);
        beforeProbe = undefined;
        fenceResume.resolve();
        await crossing;
        await assert.rejects(
            client.call("try_acquire_subagent_slot", {
                generationId: client.generationId,
                sessionKey: "crossing",
                perSessionLimit: 1
            }),
            /admission is closed for retirement/u
        );
    } finally {
        turns.close();
        disappearing.close();
        client.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("durable managed settlement resets only unchanged expired evidence from the current generation", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-success-fence-"));
    const turns = managedTurnFixture();
    const socketPath = path.join(directory, "state.sock");
    let activeGeneration = "a";
    const server = new SharedRouterStateServer({
        socketPath,
        stateFile: () => path.join(directory, "state.json"),
        isActiveGeneration: (id) => id === activeGeneration
    });
    const a = new SharedRouterStateClient({ socketPath, generationId: "a", onSync: () => {} });
    const b = new SharedRouterStateClient({ socketPath, generationId: "b", onSync: () => {} });
    const provider = "claude";
    const model = "sonnet";
    const reserve = (client: SharedRouterStateClient, label: string) => turns.reserve(client, label, label, label, provider, model);
    const exhausted = () => server.snapshot().cooldowns.cooldowns[provider];
    const streak = () => server.snapshot().cooldowns.failureStreaks[provider] ?? 0;
    const publish = async (client: SharedRouterStateClient, failureClass: string, now: number) => {
        const state = new ProviderCooldowns();
        state.restoreSyncState(server.snapshot().cooldowns);
        let update: Promise<unknown> | undefined;
        state.setMutationListener((delta) => {
            update = client.applyCooldownDelta(delta);
        });
        state.cooldownProvider(provider, { now, failureClass, structured: true });
        assert.ok(update);
        await update;
    };
    try {
        await seedMatureNativeEvidence(path.join(directory, "state.json"));
        await server.listen();
        await Promise.all([a.connectAndSync(), b.connectAndSync()]);
        await a.call("patch_routing_policy", { routingPolicy: { providerLimits: { claude: { perSession: null, acrossSessions: 3 } } } });
        const past = Date.now() - 60_000;
        await publish(a, "unavailable", past);
        assert.equal(streak(), 1);
        assert.deepEqual(await reserve(a, "recovered"), { reason: null });
        assert.deepEqual(await turns.release(b, "recovered", true), { ok: false }, "foreign generation cannot settle the reservation");
        assert.equal(streak(), 1);
        assert.deepEqual(await turns.release(a, "recovered", true), { ok: true });
        assert.equal(streak(), 0);
        assert.equal(exhausted(), undefined);

        await publish(a, "unavailable", past);
        assert.deepEqual(await reserve(a, "retiring"), { reason: null });
        activeGeneration = "b";
        assert.deepEqual(await turns.release(a, "retiring", true), { ok: true });
        assert.equal(streak(), 1, "retiring generation may settle capacity but not reset health");
        assert.deepEqual(await reserve(b, "failed"), { reason: null });
        assert.deepEqual(await turns.release(b, "failed"), { ok: true });
        assert.equal(streak(), 1, "settled is not successful");
        assert.deepEqual(await reserve(b, "earlier"), { reason: null });
        assert.deepEqual(await reserve(b, "later"), { reason: null });
        await publish(b, "quota_exhausted", Date.now());
        const newer = exhausted();
        assert.equal(newer?.kind, "hard");
        assert.equal(streak(), 2);
        assert.deepEqual(await turns.release(b, "later"), { ok: true });
        assert.deepEqual(await turns.release(b, "earlier", true), { ok: true });
        assert.deepEqual(exhausted(), newer);
        assert.equal(streak(), 2);
        assert.deepEqual(await reserve(b, "refused"), { reason: "quota_exhausted" });
    } finally {
        turns.close();
        a.close();
        b.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("forced generation purge never turns an uncertain durable managed receipt into a verified admission fence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-retirement-uncertain-"));
    const socketPath = path.join(directory, "state.sock");
    const options = { socketPath, stateFile: () => path.join(directory, "state.json"), isActiveGeneration: (id: string) => id === "a" };
    let server = new SharedRouterStateServer(options);
    const client = new SharedRouterStateClient({ socketPath, generationId: "a", onSync: () => {} });
    let fd: number | undefined;
    try {
        await server.listen();
        await client.connectAndSync();
        const id = randomUUID();
        const result = (await client.call("reserve_managed_turn", {
            id,
            role: "worker",
            subject: "uncertain-subject",
            sessionId: "uncertain-session",
            provider: "claude",
            model: "sonnet",
            pid: process.pid
        })) as { reason: string | null; receiptPath?: string };
        assert.equal(result.reason, null);
        assert.ok(result.receiptPath);
        fd = openManagedTurnReceipt(result.receiptPath, id);
        authorizeManagedTurnReceipt(fd);
        settleManagedTurnReceipt(fd, false);
        closeSync(fd);
        fd = undefined;
        assert.deepEqual(await client.call("release_managed_turn", { id }), { ok: false });
        server.purgeGeneration("a");
        assert.equal(server.tryCloseGenerationAdmission("a"), false, "forced retirement did not verify executor settlement");
        client.close();
        await server.close();
        server = new SharedRouterStateServer(options);
        await server.listen();
        assert.equal(server.tryCloseGenerationAdmission("a"), false, "uncertainty is durable across authority restart");
        assert.equal(server.tryCloseGenerationAdmission("other"), true, "an unrelated owner's quiescence remains independently provable");
    } finally {
        if (fd !== undefined) closeSync(fd);
        client.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("a restored durable managed reservation can settle capacity but cannot recreate its success fence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ad-restored-success-"));
    const socketPath = path.join(directory, "state.sock");
    const options = { socketPath, stateFile: () => path.join(directory, "state.json"), isActiveGeneration: (id: string) => id === "a" };
    let server = new SharedRouterStateServer(options);
    const originalClient = new SharedRouterStateClient({ socketPath, generationId: "a", onSync: () => {} });
    const client = new SharedRouterStateClient({ socketPath, generationId: "a", onSync: () => {} });
    const id = randomUUID();
    let fd: number | undefined;
    try {
        await server.listen();
        await originalClient.connectAndSync();
        const response = (await originalClient.call("reserve_managed_turn", {
            id,
            role: "worker",
            subject: "restored-subject",
            sessionId: "restored-session",
            provider: "claude",
            model: "sonnet",
            pid: process.pid
        })) as { reason: string | null; receiptPath?: string };
        assert.equal(response.reason, null);
        assert.ok(response.receiptPath);
        fd = openManagedTurnReceipt(response.receiptPath, id);
        authorizeManagedTurnReceipt(fd);
        originalClient.close();
        await server.close();
        server = new SharedRouterStateServer(options);
        await server.listen();
        await client.connectAndSync();
        const newer = new ProviderCooldowns();
        let update: Promise<unknown> | undefined;
        newer.setMutationListener((delta) => {
            update = client.applyCooldownDelta(delta);
        });
        newer.cooldownProvider("claude", { now: Date.now() - 60_000, failureClass: "unavailable" });
        assert.ok(update);
        await update;
        assert.equal(server.snapshot().cooldowns.failureStreaks.claude, 1);
        settleManagedTurnReceipt(fd, true);
        closeSync(fd);
        fd = undefined;
        assert.deepEqual(await client.call("release_managed_turn", { id, isSuccessful: true }), { ok: true });
        assert.equal(server.snapshot().cooldowns.failureStreaks.claude, 1);
    } finally {
        if (fd !== undefined) closeSync(fd);
        client.close();
        originalClient.close();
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
        await seedMatureNativeEvidence(path.join(directory, "state.json"));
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
                minimumContractVersion: 11,
                requiredCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS.map((action) =>
                    action === "apply_cooldown_delta" ? "update_cooldown_delta" : action
                )
            }),
            /Incompatible Router shared-state capabilities/u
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
                requiredCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS.filter((action) => action !== "apply_cooldown_delta")
            }),
            /worker lacks apply_cooldown_delta/u
        );

        await assert.rejects(
            a.call("hello", {
                generationId: "a",
                minimumContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION - 1,
                requiredCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS
            }),
            /ingress-owned quota collection/u
        );

        const hello = (generationId: string) => ({
            generationId,
            minimumContractVersion: SHARED_ROUTER_STATE_CONTRACT_VERSION,
            requiredCapabilities: SHARED_ROUTER_STATE_RPC_ACTIONS
        });
        await assert.rejects(a.call("hello", hello("b")), /identity of an admitted client/u);
        await assert.rejects(a.call("hello", hello("")), /generation identity/u);
        await a.call("hello", hello("a"));
        for (const [action, payload] of [
            ["try_acquire_subagent_slot", { sessionKey: "foreign", perSessionLimit: 2 }],
            ["set_generation_subagent_slots", { slotsBySession: { foreign: 1 } }],
            ["release_subagent_slot", { sessionKey: "foreign" }],
            ["update_active_provider_requests", { counts: { codex: 1 } }]
        ] as const) {
            await assert.rejects(a.call(action, { generationId: "b", ...payload }), /generation identity/u);
            await assert.rejects(a.call(action, payload), /generation identity/u);
        }
        const slot = (await b.call("try_acquire_subagent_slot", { generationId: "b", sessionKey: "foreign", perSessionLimit: 2 })) as {
            slotId: string;
        };
        await a.call("release_subagent_slot", { generationId: "a", sessionKey: "foreign", slotId: slot.slotId });
        assert.equal(server.snapshot().subagentSlotsByGeneration.b?.foreign, 1);
        await b.call("release_subagent_slot", { generationId: "b", sessionKey: "foreign", slotId: slot.slotId });
        assert.equal(server.snapshot().subagentSlotsByGeneration.b?.foreign, undefined);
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
        await loser.applyCooldownDelta({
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
            probeCooldowns: { upsert: {}, remove: [] },
            failureStreaks: { upsert: {}, remove: [] },
            probeStreaks: { upsert: {}, remove: [] }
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
        // A role or a provider's place in it can be withdrawn after a worker
        // chose the candidate. The authority refuses with its own state.
        for (const withdrawn of [
            { disabledAgentRoles: ["worker"] },
            { roleAssignments: { codex: { subagent: { priority: "disabled", model: null, reasoningEffort: null } } } }
        ]) {
            await loser.call("patch_routing_policy", { routingPolicy: { disabledProviders: [], ...withdrawn } });
            assert.deepEqual(await reserve(loser, "withdrawn-role", "child-withdrawn", "parent", "codex"), { reason: "provider_ineligible" });
            await loser.call("patch_routing_policy", { routingPolicy: { disabledAgentRoles: [], roleAssignments: {} } });
        }
        await assert.rejects(
            loser.call("reserve_managed_turn", {
                id: randomUUID(),
                pid: process.pid,
                provider: "codex",
                model: "gpt-6-luna",
                subject: "child-without-role",
                sessionId: "parent"
            }),
            /Invalid managed turn reservation/u
        );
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
                role: "worker",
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
                role: "worker",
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

test("shared managed turn admission validates reasoningEffort before capacity insertion", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "autodev-shared-effort-"));
    const socketPath = path.join(directory, "state.sock");
    let readinessProbes = 0;
    const managedTransportReadiness = new ManagedTransportReadiness(async () => {
        readinessProbes += 1;
        return Response.json({ provider: "opencli", status: "ok" }, { status: 200 });
    });
    const server = new SharedRouterStateServer({
        socketPath,
        stateFile: () => path.join(directory, "state.json"),
        managedTransportReadiness,
        isActiveGeneration: (id) => id === "effort-worker"
    });
    const client = new SharedRouterStateClient({
        socketPath,
        generationId: "effort-worker",
        onSync: () => {}
    });
    const reserveRaw = async (
        provider: string,
        model: string,
        subject: string,
        reasoningEffort?: unknown
    ): Promise<{ reason: string | null; receiptPath?: string; id: string }> => {
        const id = randomUUID();
        const result = (await client.call("reserve_managed_turn", {
            id,
            role: "worker",
            subject,
            sessionId: "effort-parent",
            provider,
            model,
            ...(reasoningEffort !== undefined && { reasoningEffort }),
            pid: process.pid
        })) as { reason: string | null; receiptPath?: string };
        return { ...result, id };
    };
    const settleAndRelease = async (id: string, receiptPath: string) => {
        const fd = openManagedTurnReceipt(receiptPath, id);
        try {
            authorizeManagedTurnReceipt(fd);
            settleManagedTurnReceipt(fd, true);
        } finally {
            closeSync(fd);
        }
        assert.deepEqual(await client.call("release_managed_turn", { id }), { ok: true });
    };
    try {
        await seedMatureNativeEvidence(path.join(directory, "state.json"));
        await server.listen();
        await client.connectAndSync();
        await client.call("patch_routing_policy", {
            routingPolicy: {
                providerLimits: {
                    minimax: { perSession: 1, acrossSessions: 1 },
                    codex: { perSession: 1, acrossSessions: 1 },
                    lattice: { perSession: 1, acrossSessions: 1 }
                }
            }
        });
        await client.call("report_persisted_sections", {
            sections: {
                providerModelDiscovery: {
                    providers: [
                        { provider: "minimax", models: [{ id: "MiniMax-M3" }, { id: "MiniMax-M3.1-Flash" }] },
                        { provider: "codex", models: [{ id: "gpt-6-sol" }, { id: "gpt-6-luna" }] },
                        { provider: "lattice", models: [{ id: "lattice-auto" }] }
                    ]
                }
            }
        });

        // Malformed reasoningEffort values fail wire validation before admission.
        for (const invalid of ["", " high", "high ", 123, true, {}, "x".repeat(65)]) {
            await assert.rejects(reserveRaw("minimax", "MiniMax-M3", "invalid-effort", invalid), /Invalid managed turn reservation\./u);
        }

        // Catalog-incompatible efforts are refused before capacity insertion.
        const refusedM3 = await reserveRaw("minimax", "MiniMax-M3", "m3-low", "low");
        assert.equal(refusedM3.reason, "reasoning_effort_unsupported");
        assert.equal(refusedM3.receiptPath, undefined);
        const refusedSol = await reserveRaw("codex", "gpt-6-sol", "sol-xhigh", "xhigh");
        assert.equal(refusedSol.reason, "reasoning_effort_unsupported");
        assert.equal(refusedSol.receiptPath, undefined);
        const refusedLattice = await reserveRaw("lattice", "lattice-auto", "lattice-none", "none");
        assert.equal(refusedLattice.reason, "reasoning_effort_unsupported");
        assert.equal(refusedLattice.receiptPath, undefined);
        const refusedOpencli = await reserveRaw("opencli-chatgpt", "opencli-chatgpt-balanced", "opencli-fast", "fast");
        assert.equal(refusedOpencli.reason, "reasoning_effort_unsupported");
        assert.equal(refusedOpencli.receiptPath, undefined);
        assert.equal(readinessProbes, 0, "incompatible effort must short-circuit before transport readiness probes");

        // Compatible efforts and absent/null efforts still acquire the single slot.
        const admittedM3 = await reserveRaw("minimax", "MiniMax-M3", "m3-high", "high");
        assert.equal(admittedM3.reason, null);
        assert.ok(admittedM3.receiptPath);
        await settleAndRelease(admittedM3.id, admittedM3.receiptPath);

        const admittedSol = await reserveRaw("codex", "gpt-6-sol", "sol-high", "high");
        assert.equal(admittedSol.reason, null);
        assert.ok(admittedSol.receiptPath);
        await settleAndRelease(admittedSol.id, admittedSol.receiptPath);

        const admittedLatticeNull = await reserveRaw("lattice", "lattice-auto", "lattice-null", null);
        assert.equal(admittedLatticeNull.reason, null);
        assert.ok(admittedLatticeNull.receiptPath);
        await settleAndRelease(admittedLatticeNull.id, admittedLatticeNull.receiptPath);

        const admittedLatticeOmitted = await reserveRaw("lattice", "lattice-auto", "lattice-omitted");
        assert.equal(admittedLatticeOmitted.reason, null);
        assert.ok(admittedLatticeOmitted.receiptPath);
        await settleAndRelease(admittedLatticeOmitted.id, admittedLatticeOmitted.receiptPath);

        // Worker reserveManagedTurn carries reasoningEffort into shared admission
        // and preserves reasoning_effort_unsupported through provisional fallback.
        const loaded = loadRoutingConfig();
        const workerPolicy = new RoutingPolicy(structuredClone(loaded.config), loaded.file, {
            environment: {},
            runtime: { quotaExclusion: () => null, cooldown: () => null }
        });
        workerPolicy.setManagedTransportReadiness(managedTransportReadiness);
        await assert.rejects(
            workerPolicy.reserveManagedTurn(
                { provider: "opencli-chatgpt", model: "opencli-chatgpt-balanced", reasoningEffort: "fast" },
                "worker",
                "worker-opencli-fast",
                "effort-parent",
                "opencli"
            ),
            (error: unknown) => error instanceof AllocationAttemptRejected && error.reason === "reasoning_effort_unsupported"
        );
        assert.equal(readinessProbes, 0, "worker reserveManagedTurn must short-circuit incompatible effort before readiness probes");
        workerPolicy.setDiscoveredProviderModels(
            "minimax",
            [{ id: "MiniMax-M3", displayName: "MiniMax M3", routeability: { status: "supported" } }],
            { status: "observed" }
        );
        const capturedEfforts: Array<string | null | undefined> = [];
        const activeReceipts = new Map<string, number>();
        workerPolicy.setManagedTurnAdmission({
            hasEligibleRoleCapacity: async () => true,
            inspectRoleEligibility: async () => {
                throw new Error("unused");
            },
            agentOccupancy: () => null,
            reportLifecycle: () => {},
            acquire: async (reservation, transport) => {
                capturedEfforts.push(reservation.reasoningEffort);
                const response = (await client.call("reserve_managed_turn", {
                    ...reservation,
                    pid: process.pid,
                    ...(transport && { transport })
                })) as { reason: string | null; receiptPath?: string };
                assert.ok(response.reason === null || isManagedTurnDenial(response.reason));
                if (response.reason === null) {
                    assert.ok(response.receiptPath);
                    const fd = openManagedTurnReceipt(response.receiptPath, reservation.id);
                    authorizeManagedTurnReceipt(fd);
                    activeReceipts.set(reservation.id, fd);
                }
                return response.reason as ManagedTurnDenial | null;
            },
            bindExecutor: async () => {
                throw new Error("unused");
            },
            release: async (id, isSettled) => {
                const fd = activeReceipts.get(id);
                assert.ok(fd !== undefined);
                settleManagedTurnReceipt(fd, isSettled);
                closeSync(fd);
                activeReceipts.delete(id);
                if (isSettled) await client.call("release_managed_turn", { id });
            }
        });
        const lease = await workerPolicy.reserveManagedTurn(
            { provider: "minimax", model: "MiniMax-M3", reasoningEffort: "high" },
            "worker",
            "worker-m3-high",
            "effort-parent"
        );
        assert.deepEqual(capturedEfforts, ["high"]);
        await lease.release(true, true);

        const denied = new ManagedTurnAdmissionDenied("reasoning_effort_unsupported");
        const session = {
            sessionId: "worker-m3-low",
            role: "worker",
            provider: "minimax",
            model: "MiniMax-M3",
            reasoningEffort: "low",
            cwd: REPO_ROOT,
            parentSessionId: "effort-parent",
            createdAt: new Date().toISOString()
        };
        const provisionalFailure = managedTurnAllocationFailure(session, denied, true);
        assert.ok(provisionalFailure instanceof AllocationAttemptRejected);
        assert.equal(provisionalFailure.reason, "reasoning_effort_unsupported");
        assert.equal(managedTurnAllocationFailure(session, denied, false), denied);
    } finally {
        client.close();
        await server.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("the stable quota reader and its receipt survive a live two-generation cutover", async () => {
    const root = createShortTemporaryDirectory("adqr-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(root, "releases");
    const stateFile = path.join(root, "state.json");
    const controlSocket = path.join(root, "control.sock");
    const token = "quota-owner-test-0123456789abcdef0123456789";
    const source =
        workerHarnessSource() +
        "\nhttp.on('listening', () => writeFileSync(" +
        JSON.stringify(root + "/") +
        " + id + '.port', String(http.address().port)));";
    const entryA = publishRouterWorker(releases, source);
    const entryB = publishRouterWorker(releases, source + "\n// quota successor");
    const previousStateFile = process.env.CODEX_ROUTER_STATE_FILE;
    process.env.CODEX_ROUTER_STATE_FILE = stateFile;
    await writeFile(path.join(root, "control-token"), token, { mode: 0o600 });
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    let reads = 0;
    const handle = await startRouterIngressProcess(
        {
            AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: controlSocket,
            AUTODEV_ROUTER_RELEASES_DIRECTORY: releases,
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: "0",
            AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
            AUTODEV_ROUTER_INGRESS_DRAIN_MS: "5000"
        },
        undefined,
        undefined,
        undefined,
        async (poll, signal, onAccepted) => {
            reads += 1;
            entered.resolve();
            await proceed.promise;
            if (signal.aborted) return;
            const at = Date.now();
            const read = poll.beginRead(at);
            assert.ok(read);
            read.accept(
                {
                    generatedAt: new Date(at).toISOString(),
                    schemaVersion: 5,
                    providers: [
                        {
                            provider: "agy",
                            windows: [],
                            state: { status: "fresh", stale: false }
                        }
                    ]
                },
                at
            );
            onAccepted();
        }
    );
    let stream: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
        await entered.promise;
        const address = handle.ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        const headers = { "session-id": "quota-predecessor" };
        assert.equal((await controlCall(controlSocket, token, "POST", "/v1/generations", { id: "quota-a", entry: entryA })).status, 200);
        stream = (await fetch(base + "/stream", { headers })).body!.getReader();
        assert.match(new TextDecoder().decode((await stream.read()).value), /quota-a-open/u);
        assert.equal((await controlCall(controlSocket, token, "POST", "/v1/generations", { id: "quota-b", entry: entryB })).status, 200);
        assert.equal(handle.supervisor.getStatus().generations.length, 2);
        assert.equal(reads, 1, "the serving and draining generations do not launch their own readers");
        assert.equal((await fetch(base + "/forge-quota-fixture")).status, 409);
        const predecessorPort = await readFile(path.join(root, "quota-a.port"), "utf8");
        const predecessorBase = "http://127.0.0.1:" + predecessorPort;
        const view = async (workerBase = base) =>
            (await (await fetch(workerBase + "/quota-fixture")).json()) as { worker: string; quota: { report: unknown } };
        assert.equal((await view(predecessorBase)).worker, "quota-a");
        assert.equal((await view()).worker, "quota-b");
        assert.equal((await view()).quota.report, null);
        proceed.resolve();
        assert.ok(await didWaitForProbe({ probe: async () => Boolean((await view()).quota.report), sleep: delay }, 2000));
        const predecessor = await view(predecessorBase);
        const successor = await view();
        assert.equal(predecessor.worker, "quota-a");
        assert.equal(successor.worker, "quota-b");
        assert.deepEqual(predecessor.quota, successor.quota);
        assert.ok(successor.quota.report);
        assert.equal((await fetch(base + "/forge-quota-fixture")).status, 409);
        assert.deepEqual((await view()).quota, successor.quota);
        assert.equal(reads, 1);
        assert.ok(
            await didWaitForProbe(
                {
                    probe: async () => {
                        try {
                            const disk = JSON.parse(await readFile(stateFile, "utf8")) as { quotaPoll?: unknown };
                            return isDeepStrictEqual(disk.quotaPoll, successor.quota);
                        } catch {
                            return false;
                        }
                    },
                    sleep: delay
                },
                2000
            )
        );
    } finally {
        proceed.resolve();
        await stream?.cancel();
        await handle.close();
        if (previousStateFile === undefined) delete process.env.CODEX_ROUTER_STATE_FILE;
        else process.env.CODEX_ROUTER_STATE_FILE = previousStateFile;
        await removePublishedTree(root);
    }
});
