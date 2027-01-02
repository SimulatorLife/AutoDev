import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync, writeFileSync } from "node:fs";
import { chmod, link, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { compareStrings, type HostPressureReading, isRecord } from "@simulatorlife/autodev-core";
import { isProcessAlive } from "@simulatorlife/autodev-data/subprocess";

import { createXacpxRecoveryCommandBackend } from "../src/cli/xacpx-recovery.ts";
import { runtimeSourceTree } from "../src/platform/install-materializer.ts";
import { ingressControlSocketPath } from "../src/platform/install-state.ts";
import { GENERATION_RETENTION_MS, materializeRuntimeSourceGeneration } from "../src/platform/runtime-source-generation.ts";
import { configuredControlApiListener } from "../src/router/control-plane-config.ts";
import { type RetirementProof, type RouterGenerationEndpoint, RouterIngress, type RouterIngressEvent } from "../src/router/ingress.ts";
import {
    BACKGROUND_STARTUP_DEADLINE_CAP_MS,
    backgroundStartupDeadlineMs,
    nextBackgroundListenerDeadlineStreak,
    RouterIngressSupervisor
} from "../src/router/ingress-control.ts";
import { startRouterIngressProcess } from "../src/router/ingress-process.ts";
import { SharedRouterStateClient } from "../src/router/shared-state-ipc.ts";
import { getFinishedSpans, resetTelemetryExporter, setTelemetryExporter } from "../src/router/telemetry.ts";
import { didStopChild, didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { authorizeManagedTurnReceipt, openManagedTurnReceipt, settleManagedTurnReceipt } from "../src/shared/managed-turn-receipt.ts";
import {
    queryIngressStatus,
    requestTurnRecovery,
    ROUTER_WORKER_STARTUP_TIMEOUT_MS,
    routerSharedStateSocketPath,
    uniqueGenerationId
} from "../src/shared/router-ingress-client.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { compileCacheEntries } from "./support/compile-cache.ts";
import {
    controlRequest,
    removeTestDirectory,
    startIngress,
    TOKEN,
    waitForStatus,
    waitForWorkerRetirement,
    workerSource
} from "./support/router-ingress-process.ts";
import { publishRouterWorker, routerWorkerTree } from "./support/router-worker-release.ts";

setTelemetryExporter(new InMemorySpanExporter());

async function makePublishedEntryWritable(entry: string): Promise<void> {
    await chmod(entry, 0o644);
    await chmod(path.dirname(entry), 0o755);
}

function ingressEvents(): Array<Record<string, unknown>> {
    return getFinishedSpans()
        .filter((span) => span.name === "autodev.router.ingress")
        .map((span) => ({ ...span.attributes }));
}

test("XACPX recovery uses authenticated control IPC and never claims an unknown coordinator", async () => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource());
    const { ingress, close, socket } = await startIngress(directory, releases, {
        initial: { id: "generation-a", entry }
    });
    const payload = {
        action: "inspect",
        coordinatorSession: "owner-fixture",
        workspace: directory
    };
    try {
        const endpoint = "/v1/xacpx/recovery";
        assert.equal((await controlRequest(socket, "POST", endpoint, undefined, payload)).status, 401);
        assert.equal(
            (
                await controlRequest(socket, "POST", endpoint, TOKEN, {
                    ...payload,
                    workspace: "relative"
                })
            ).status,
            400
        );
        assert.equal((await controlRequest(socket, "POST", endpoint, TOKEN, payload)).status, 409);
        const admission = ingress.admitXacpxRequest(payload.coordinatorSession, false, { registrationWorkspace: directory, readOnly: false });
        assert.ok(admission && typeof admission !== "symbol");
        admission.finish();
        const result = await controlRequest(socket, "POST", endpoint, TOKEN, payload);
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, {
            generationId: "generation-a",
            request: payload
        });
        assert.equal(ingress.getStatus().generations[0]?.inFlight, 0);
    } finally {
        await close();
        await removeTestDirectory(directory);
    }
});

test("one stuck turn is inspected and settled only through the authenticated control socket", async (t) => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource());
    const { close, socket } = await startIngress(directory, releases, { initial: { id: "generation-a", entry } });
    const client = new SharedRouterStateClient({
        socketPath: routerSharedStateSocketPath(socket),
        generationId: "generation-a",
        onSync: () => {}
    });
    const supervisor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    t.after(async () => {
        supervisor.kill("SIGKILL");
        client.close();
        await close();
        await removeTestDirectory(directory);
    });
    await client.connectAndSync();
    const id = randomUUID();
    const turn = {
        id,
        role: "worker",
        subject: "stuck",
        sessionId: "coordinator",
        provider: "claude",
        model: "sonnet",
        pid: process.pid,
        transport: "acp"
    };
    const { receiptPath } = (await client.call("reserve_managed_turn", turn)) as { receiptPath: string };
    const fd = openManagedTurnReceipt(receiptPath, id);
    authorizeManagedTurnReceipt(fd);
    const executor = (await client.call("bind_managed_executor", { id })) as { receiptPath: string };
    assert.deepEqual(await client.call("register_managed_executor", { id, pid: supervisor.pid }), { ok: true });
    await writeFile(executor.receiptPath, "failed=observation_failed\n");
    settleManagedTurnReceipt(fd, false);
    closeSync(fd);

    const recover = (request: object) => controlRequest(socket, "POST", "/v1/turns/recovery", TOKEN, request);
    const inspect = { action: "inspect", reservationId: id };
    assert.equal((await controlRequest(socket, "POST", "/v1/turns/recovery", undefined, inspect)).status, 401);
    assert.equal((await recover({ ...inspect, reservationId: "not-an-id" })).status, 400);
    assert.equal((await recover({ ...inspect, reservationId: randomUUID() })).status, 409);

    // The operator's own commands, over the same socket and secret.
    const backend = createXacpxRecoveryCommandBackend(path.join(directory, "journals"), undefined, (request) =>
        requestTurnRecovery(socket, TOKEN, request)
    );
    const running = await backend.inspectTurn(id);
    assert.equal(running.executor?.supervisor?.isAlive, true);
    const settlement = { reservationId: id, evidence: "verified that nothing is left" };
    await assert.rejects(backend.settleTurn({ ...settlement, evidenceDigest: running.evidenceDigest }), /supervisor is still running/u);

    const exited = once(supervisor, "exit");
    supervisor.kill("SIGKILL");
    await exited;
    await assert.rejects(backend.settleTurn({ ...settlement, evidenceDigest: running.evidenceDigest }), /evidence changed/u);
    const ready = await backend.inspectTurn(id);
    assert.deepEqual(ready.blockers, []);
    assert.match(await backend.settleTurn({ ...settlement, evidenceDigest: ready.evidenceDigest }), /capacity it held is free/u);
    assert.match(await backend.settleTurn({ ...settlement, evidenceDigest: ready.evidenceDigest }), /capacity it held is free/u);
    await assert.rejects(backend.inspectTurn(id), /No such retained turn/u);
});

test(
    "one ingress-owned host observation is exposed only through the authenticated private status and survives worker cutover",
    { timeout: 20_000 },
    async () => {
        const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
        const releases = path.join(directory, "releases");
        await mkdir(releases);
        const entry = publishRouterWorker(releases, workerSource());
        let starts = 0;
        let stops = 0;
        let reads = 0;
        const unknown = { status: "unknown" } as const;
        const unsupported = { status: "unsupported" } as const;
        const reading: HostPressureReading = {
            scope: "host",
            publisherInstanceId: "fixture-ingress-pressure",
            sequence: 1,
            observedAt: "2026-12-28T00:00:00.000Z",
            sampleDurationMs: 5,
            snapshot: {
                platform: "linux",
                cpuBusyFraction: unknown,
                memoryAvailableBytes: { status: "observed", value: 204_800 },
                memoryFreeBytes: unsupported,
                memoryCompressedBytes: unsupported,
                swapInPagesPerSecond: unknown,
                swapOutPagesPerSecond: unknown,
                swapInBytesPerSecond: unknown,
                swapOutBytesPerSecond: unknown,
                cpuStallFraction: unsupported,
                memoryStallFraction: unsupported,
                memoryFullStallFraction: unsupported
            }
        };
        const started = await startIngress(directory, releases, {
            hostPressure: {
                start: () => {
                    starts += 1;
                },
                stop: async () => {
                    stops += 1;
                },
                read: () => {
                    reads += 1;
                    return reading;
                }
            }
        });
        try {
            assert.equal(starts, 1);
            const unauthorized = await controlRequest(started.socket, "GET", "/v1/status");
            assert.equal(unauthorized.status, 401);
            assert.equal(reads, 0);
            const first = await queryIngressStatus(started.socket, TOKEN);
            assert.deepEqual(first?.hostPressure, reading);
            const activation = await controlRequest(started.socket, "POST", "/v1/generations", TOKEN, { id: "pressure-a", entry });
            assert.equal(activation.status, 200);
            const replacement = await controlRequest(started.socket, "POST", "/v1/generations", TOKEN, { id: "pressure-b", entry });
            assert.equal(replacement.status, 200);
            const current = await queryIngressStatus(started.socket, TOKEN);
            assert.equal(current?.activeGenerationId, "pressure-b");
            assert.deepEqual(current?.hostPressure, reading);
            assert.equal(starts, 1);
            assert.equal(stops, 0);
        } finally {
            await started.close();
            await started.close();
            await removeTestDirectory(directory);
        }
        assert.equal(stops, 1);
    }
);

test("private control API spawns verified releases and rejects arbitrary endpoints", { timeout: 20_000 }, async () => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const workerCode = workerSource();
    const entry = publishRouterWorker(releases, workerCode);
    const unversioned = path.join(releases, "worker.mjs");
    const outside = path.join(directory, "outside.mjs");
    const socket = path.join(directory, "control.sock");
    await Promise.all([
        writeFile(unversioned, workerCode),
        writeFile(outside, workerCode),
        writeFile(path.join(directory, "control-token"), TOKEN, { mode: 0o600 })
    ]);
    const { ingress, supervisor } = await startRouterIngressProcess({
        AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: socket,
        AUTODEV_ROUTER_RELEASES_DIRECTORY: releases,
        AUTODEV_ROUTER_INGRESS_DRAIN_MS: "750",
        AUTODEV_ROUTER_INGRESS_EXECUTION_DRAIN_MS: "1250",
        AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS: "1000",
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
        CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
        CODEX_MODEL_ROUTER_PORT: "0"
    });
    try {
        const address = ingress.server.address();
        assert.ok(address && typeof address !== "string");
        const base = "http://127.0.0.1:" + address.port;
        assert.equal((await controlRequest(socket, "GET", "/v1/status")).status, 401);
        assert.equal((await controlRequest(socket, "GET", "/v1/status", "wrong-token")).status, 401);
        assert.equal((await controlRequest(socket, "GET", "/v1/status", TOKEN)).status, 200);
        assert.equal((await fetch(base + "/v1/status")).status, 503);
        assert.equal(
            (
                await controlRequest(socket, "POST", "/v1/generations", TOKEN, {
                    id: "outside",
                    entry: outside
                })
            ).status,
            422
        );
        assert.equal(
            (
                await controlRequest(socket, "POST", "/v1/generations", TOKEN, {
                    id: "arbitrary",
                    host: "169.254.169.254",
                    port: 80
                })
            ).status,
            400
        );
        assert.equal(
            (
                await controlRequest(socket, "POST", "/v1/generations", TOKEN, {
                    id: "unversioned",
                    entry: unversioned
                })
            ).status,
            422
        );
        const activate = () =>
            controlRequest(socket, "POST", "/v1/generations", TOKEN, {
                id: "generation-a",
                entry
            });
        const [activated, repeated] = await Promise.all([activate(), activate()]);
        assert.equal(activated.status, 200);
        assert.deepEqual(repeated, activated);
        assert.equal(ingress.getStatus().generations.length, 1);
        assert.equal(activated.body.activeGenerationId, "generation-a");
        assert.equal(await (await fetch(base)).text(), "generation-a");
        const replaced = await controlRequest(socket, "POST", "/v1/generations", TOKEN, {
            id: "generation-b",
            entry
        });
        assert.equal(replaced.status, 200);
        assert.equal(replaced.body.retiringGenerationId, "generation-a");
        assert.equal(await (await fetch(base)).text(), "generation-b");
        assert.deepEqual(await waitForWorkerRetirement(socket, "generation-a"), {
            id: "generation-a",
            state: "retired",
            inFlight: 0,
            activeExecutions: 0
        });
        assert.equal(await readFile(path.join(releases, "generation-a.sigterm"), "utf8"), "received");

        // B stalls an admitted stream and deliberately ignores SIGTERM. C must
        // remain available while B drains, then B must be reaped by escalation.
        const pid = Number(await (await fetch(base + "/pid")).text());
        assert.ok(Number.isSafeInteger(pid) && pid > 0);
        const stream = await fetch(base + "/stream");
        const reader = stream.body!.getReader();
        assert.match(new TextDecoder().decode((await reader.read()).value), /generation-b-first/);
        const aborted = assert.rejects(reader.read());
        const third = await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id: "generation-c", entry });
        assert.equal(third.status, 200);
        assert.equal(third.body.retiringGenerationId, "generation-b");
        assert.equal(await (await fetch(base)).text(), "generation-c");
        assert.equal((await controlRequest(socket, "GET", "/v1/generations/generation-b/retirement", TOKEN)).status, 202);
        await aborted;
        assert.deepEqual(await waitForWorkerRetirement(socket, "generation-b"), {
            id: "generation-b",
            state: "retired",
            inFlight: 0,
            activeExecutions: 0
        });
        assert.equal(await readFile(path.join(releases, "generation-b.sigterm"), "utf8"), "received");
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        const status = await controlRequest(socket, "GET", "/v1/status", TOKEN);
        assert.equal(status.body.activeGenerationId, "generation-c");
        assert.equal(await (await fetch(base)).text(), "generation-c");
        const mode = (await import("node:fs/promises")).stat(socket);
        assert.equal((await mode).mode & 0o777, 0o600);
    } finally {
        await supervisor.close();
        await new Promise<void>((resolve, reject) => {
            ingress.server.closeAllConnections();
            ingress.server.close((error) => (error ? reject(error) : resolve()));
        });
        await removeTestDirectory(directory);
    }
});

test("a worker's running delegated executions hold its retirement until they settle", { timeout: 20_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource());
    const handle = await startIngress(directory, releases, { drainMs: 300 });
    const { socket, base } = handle;
    t.after(async () => {
        try {
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });
    const activate = async (id: string) => {
        const response = await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id, entry });
        assert.equal(response.status, 200);
    };
    await activate("generation-a");
    const stream = await fetch(base + "/stream");
    const terminalWatch = stream.body!.getReader();
    await terminalWatch.read();
    const heldWorkerPort = Number(await (await fetch(base + "/hold")).text());
    assert.ok(Number.isSafeInteger(heldWorkerPort) && heldWorkerPort > 0);

    await activate("generation-b");
    assert.ok(
        await didWaitForProbe(
            {
                sleep: delay,
                probe: async () =>
                    ingressEvents().some(
                        (event) =>
                            event["autodev.router.ingress.phase"] === "generation_drain_held" &&
                            event["autodev.router.generation.id"] === "generation-a" &&
                            event["autodev.router.generation.active_executions"] === 1
                    )
            },
            5000
        ),
        "generation A must outlive its scheduled drain while the delegate is active"
    );
    const held = await waitForStatus(socket, () => true);
    assert.deepEqual(
        (held.generations as Array<Record<string, unknown>>).find((generation) => generation.id === "generation-a"),
        {
            id: "generation-a",
            state: "retiring",
            inFlight: 1,
            activeExecutions: 1
        }
    );
    await assert.rejects(readFile(path.join(releases, "generation-a.sigterm"), "utf8"));
    assert.equal(await (await fetch(base)).text(), "generation-b");
    const settled = await fetch(`http://127.0.0.1:${heldWorkerPort}/settle`);
    assert.equal(await settled.text(), String(heldWorkerPort));
    assert.match(new TextDecoder().decode((await terminalWatch.read()).value), /terminal-result/u);
    assert.equal((await terminalWatch.read()).done, true);
    await waitForWorkerRetirement(socket, "generation-a");
});

test("a worker that reports active delegated work after its last HTTP reply is not stopped on cutover", { timeout: 20_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource());
    const handle = await startIngress(directory, releases, { drainMs: 200 });
    const { socket, base } = handle;
    t.after(async () => {
        try {
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });
    const activate = async (id: string) => {
        const response = await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id, entry });
        assert.equal(response.status, 200);
    };
    await activate("generation-a");
    const heldWorkerPort = Number(await (await fetch(base + "/hold")).text());
    assert.ok(Number.isSafeInteger(heldWorkerPort) && heldWorkerPort > 0);
    // The execution observation arrives on the worker IPC channel, not the
    // HTTP response. Establish its actual positive admission before cutover.
    await waitForStatus(socket, (status) =>
        (status.generations as Array<Record<string, unknown>>).some(
            (generation) => generation.id === "generation-a" && generation.inFlight === 0 && generation.activeExecutions === 1
        )
    );
    await activate("generation-b");
    const held = await waitForStatus(socket, () => true);
    assert.deepEqual(
        (held.generations as Array<Record<string, unknown>>).find((generation) => generation.id === "generation-a"),
        { id: "generation-a", state: "retiring", inFlight: 0, activeExecutions: 1 }
    );
    await delay(300);
    await assert.rejects(readFile(path.join(releases, "generation-a.sigterm"), "utf8"));
    assert.equal(await (await fetch(base)).text(), "generation-b");
    assert.equal(await (await fetch(`http://127.0.0.1:${heldWorkerPort}/settle`)).text(), String(heldWorkerPort));
    await waitForWorkerRetirement(socket, "generation-a");
    assert.ok(await readFile(path.join(releases, "generation-a.sigterm"), "utf8"));
});

test("unreported active worker is not retired on zero asynchronous observation", { timeout: 20_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource());
    const handle = await startIngress(directory, releases, { drainMs: 200 });
    const { socket, base } = handle;
    t.after(async () => {
        try {
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });
    const activate = async (id: string) => {
        const response = await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id, entry });
        assert.equal(response.status, 200);
    };
    await activate("generation-a");
    const heldWorkerPort = Number(await (await fetch(base + "/hold-before-report")).text());
    assert.ok(Number.isSafeInteger(heldWorkerPort) && heldWorkerPort > 0);
    assert.equal(await readFile(path.join(releases, "generation-a.work-started"), "utf8"), "active");
    // The fixture started work before HTTP completion, but has not yet reported it.
    // Ingress observes zero asynchronously, not a verified idle barrier.
    await waitForStatus(socket, (status) =>
        (status.generations as Array<Record<string, unknown>>).some(
            (generation) => generation.id === "generation-a" && generation.inFlight === 0 && generation.activeExecutions === 0
        )
    );
    await activate("generation-b");
    const held = await waitForStatus(socket, () => true);
    const predecessor = (held.generations as Array<Record<string, unknown>>).find((generation) => generation.id === "generation-a");
    assert.equal(predecessor?.inFlight, 0);
    assert.equal(predecessor?.state, "retiring", "zero observed count is not a verified retirement barrier");
    assert.ok(
        await didWaitForProbe(
            {
                sleep: delay,
                probe: async () => {
                    try {
                        return (await readFile(path.join(releases, "generation-a.retirement-probe"), "utf8")) === "busy";
                    } catch {
                        return false;
                    }
                }
            },
            5000
        ),
        "the actual worker must decline the fence while its unreported operation is alive"
    );
    await assert.rejects(readFile(path.join(releases, "generation-a.sigterm"), "utf8"));
    assert.equal(await (await fetch(base)).text(), "generation-b");
    // A busy reply is not an admission closure: existing work may continue.
    const followup = await fetch(`http://127.0.0.1:${heldWorkerPort}/hold`);
    assert.equal(followup.status, 200);
    assert.equal(await followup.text(), String(heldWorkerPort));
    assert.equal(await (await fetch(`http://127.0.0.1:${heldWorkerPort}/settle`)).text(), String(heldWorkerPort));
    await waitForWorkerRetirement(socket, "generation-a");
    assert.ok(await readFile(path.join(releases, "generation-a.sigterm"), "utf8"));
});

test("a late shared reservation releases the tentative worker fence and preserves its exact affinity", { timeout: 20_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource({ retirementProbe: "delay_ack" }));
    const handle = await startIngress(directory, releases, { drainMs: 100, executionCeilingMs: 12_000 });
    const { socket, base } = handle;
    const predecessor = "late-shared-a";
    const successor = "late-shared-b";
    const client = new SharedRouterStateClient({
        socketPath: routerSharedStateSocketPath(socket),
        generationId: predecessor,
        onSync: () => {}
    });
    let fd: number | undefined;
    t.after(async () => {
        if (fd !== undefined) closeSync(fd);
        client.close();
        try {
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });
    for (const id of [predecessor, successor]) {
        assert.equal((await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id, entry })).status, 200);
        if (id !== predecessor) continue;
        await client.connectAndSync();
        const opened = await fetch(base + "/v1/acp/sessions", {
            method: "POST",
            headers: { "x-autodev-session-id": "owned" }
        });
        assert.equal(opened.headers.get("x-autodev-session-id"), "owned");
        assert.equal(await opened.text(), predecessor);
    }
    const file = (name: string): string => path.join(releases, predecessor + name);
    const probe = await didWaitForProbe(
        {
            sleep: delay,
            probe: async () => {
                try {
                    return (await readFile(file(".retirement-probe"), "utf8")) === "closed";
                } catch {
                    return false;
                }
            }
        },
        3000
    );
    assert.ok(probe, "worker tentatively closes its gate before answering the authenticated probe");
    // A reservation accepted by the canonical shared owner after its initial
    // observation must stop the proof, not discard the already acquired receipt.
    const id = randomUUID();
    const reservation = (await client.call("reserve_managed_turn", {
        id,
        role: "worker",
        subject: "late-shared-subject",
        sessionId: "late-shared-session",
        provider: "claude",
        model: "sonnet",
        pid: process.pid
    })) as { reason: string | null; receiptPath?: string };
    assert.equal(reservation.reason, null);
    assert.ok(reservation.receiptPath);
    fd = openManagedTurnReceipt(reservation.receiptPath, id);
    authorizeManagedTurnReceipt(fd);
    const temporarilyUnavailable = await fetch(base + "/v1/acp/sessions/owned/prompt", { method: "POST" });
    assert.equal(temporarilyUnavailable.status, 503);
    assert.equal(temporarilyUnavailable.headers.get("retry-after"), "1");
    assert.deepEqual(await temporarilyUnavailable.json(), { error: { code: "router_generation_retirement_pending" } });
    await writeFile(file(".allow-probe"), "release");
    assert.ok(await didWaitForProbe({ sleep: delay, probe: async () => existsSync(file(".reopened")) }, 5000));
    assert.ok(
        await didWaitForProbe(
            {
                sleep: delay,
                probe: async () => {
                    const retry = await fetch(base + "/v1/acp/sessions/owned/prompt", { method: "POST" });
                    if (retry.status === 503) {
                        assert.deepEqual(await retry.json(), { error: { code: "router_generation_retirement_pending" } });
                        return false;
                    }
                    assert.equal(retry.status, 200, "only a matching release reopens the worker with its original affinity");
                    assert.equal(await retry.text(), predecessor);
                    return true;
                }
            },
            5000
        )
    );
    assert.equal(await (await fetch(base)).text(), successor);

    settleManagedTurnReceipt(fd, true);
    closeSync(fd);
    fd = undefined;
    assert.deepEqual(await client.call("release_managed_turn", { id }), { ok: true });
    await waitForWorkerRetirement(socket, predecessor);
    assert.ok(
        ingressEvents().some(
            (event) => event["autodev.router.generation.id"] === predecessor && event["autodev.router.generation.quiescence"] === "verified"
        )
    );
    // The authority forgets its temporary seal on reap, but the retired
    // generation identity remains authoritative against delayed IPC.
    await assert.rejects(
        client.call("try_acquire_subagent_slot", {
            generationId: predecessor,
            sessionKey: "late-after-retirement",
            perSessionLimit: 1
        }),
        /admission is closed for retirement/u
    );
});

test("lost probe and release acknowledgements never expose an ambiguously fenced affinity", { timeout: 15_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource({ retirementProbe: "lost_ack" }));
    const handle = await startIngress(directory, releases, { drainMs: 150, executionCeilingMs: 8000 });
    const { socket, base } = handle;
    const predecessor = "lost-fence-a";
    const successor = "lost-fence-b";
    t.after(async () => {
        try {
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });
    assert.equal((await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id: predecessor, entry })).status, 200);
    const opened = await fetch(base + "/v1/acp/sessions", { method: "POST", headers: { "x-autodev-session-id": "owned" } });
    assert.equal(await opened.text(), predecessor);
    assert.equal((await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id: successor, entry })).status, 200);
    const file = path.join(releases, predecessor + ".retirement-release");
    assert.ok(await didWaitForProbe({ sleep: delay, probe: async () => existsSync(file) }, 3000));
    // The original positive reply was lost; the actual worker is still fenced.
    // Sample continuously through the first release timeout and next retry, not
    // merely while the initial probe is pending. No request may reach the child.
    let checks = 0;
    assert.ok(
        await didWaitForProbe(
            {
                sleep: delay,
                intervalMs: 15,
                probe: async () => {
                    const refused = await fetch(base + "/v1/acp/sessions/owned/prompt", { method: "POST" });
                    assert.equal(refused.status, 503);
                    assert.equal(refused.headers.get("retry-after"), "1", "an unresolved fence must not forward to the closed worker");
                    assert.deepEqual(await refused.json(), { error: { code: "router_generation_retirement_pending" } });
                    checks += 1;
                    return Number(await readFile(file, "utf8")) >= 2;
                }
            },
            3000
        )
    );
    assert.ok(checks > 1);
    assert.equal(await (await fetch(base)).text(), successor);
});

for (const retirementProbe of ["legacy", "missing", "wrong_nonce", "wrong_generation", "stale_nonce", "malformed"] as const) {
    test(`a ${retirementProbe} retirement reply holds to the explicit forced execution ceiling`, { timeout: 15_000 }, async (t) => {
        const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
        const releases = path.join(directory, "releases");
        await mkdir(releases);
        const entry = publishRouterWorker(releases, workerSource({ retirementProbe }));
        const handle = await startIngress(directory, releases, { drainMs: 100, executionCeilingMs: 1500 });
        const { socket, base } = handle;
        t.after(async () => {
            try {
                await handle.close();
            } finally {
                await removeTestDirectory(directory);
            }
        });
        const activate = async (id: string) => {
            const response = await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id, entry });
            assert.equal(response.status, 200);
        };
        const predecessor = `unknown-${retirementProbe}-a`;
        const successor = `unknown-${retirementProbe}-b`;
        await activate(predecessor);
        await activate(successor);
        assert.equal(await (await fetch(base)).text(), successor);
        await delay(400);
        assert.equal((await controlRequest(socket, "GET", `/v1/generations/${predecessor}/retirement`, TOKEN)).status, 202);
        await assert.rejects(readFile(path.join(releases, `${predecessor}.sigterm`), "utf8"));
        await waitForWorkerRetirement(socket, predecessor);
        assert.ok(
            ingressEvents().some(
                (event) =>
                    event["autodev.router.ingress.phase"] === "generation_retired" &&
                    event["autodev.router.generation.id"] === predecessor &&
                    event["autodev.router.generation.quiescence"] === "unverified"
            )
        );
    });
}

/**
A real worker that a request can stall, watched by quick health checks.
*/
async function stallableWorkerFixture(t: TestContext, workerStartupTimeoutMs: number, source: (directory: string) => string = () => workerSource()) {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, source(directory));
    const socket = path.join(directory, "control.sock");
    await writeFile(path.join(directory, "control-token"), TOKEN, { mode: 0o600 });
    const events: Array<{ readonly event: RouterIngressEvent; readonly at: number }> = [];
    const ingress = new RouterIngress({
        readinessTimeoutMs: 5000,
        healthProbeTimeoutMs: 100,
        retirementDrainTimeoutMs: 300,
        onEvent: (event) => {
            events.push({ event, at: performance.now() });
        }
    });
    const supervisor = new RouterIngressSupervisor({
        ingress,
        controlSocket: socket,
        releasesDirectory: releases,
        workerStartupTimeoutMs,
        workerHealthCheckIntervalMs: 100,
        workerShutdownTimeoutMs: 1000
    });
    await supervisor.listen();
    await ingress.listen(0, "127.0.0.1");
    await supervisor.startInitialWorker(null);
    t.after(async () => {
        try {
            ingress.server.closeAllConnections();
            await new Promise<void>((resolve) => ingress.server.close(() => resolve()));
            await supervisor.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });
    const address = ingress.server.address();
    assert.ok(address && typeof address !== "string");
    const base = "http://127.0.0.1:" + address.port;
    const activated = await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id: "generation-a", entry });
    assert.equal(activated.status, 200);
    return { directory, releases, socket, base, events };
}

test("a worker that answers late keeps serving instead of being replaced", { timeout: 20_000 }, async (t) => {
    const { socket, base, events } = await stallableWorkerFixture(t, 30_000);
    const stalled = fetch(base + "/stall?ms=2500");
    await waitForStatus(socket, (status) => status.ready === false);
    assert.equal(await (await stalled).text(), "generation-a");
    const recovered = await waitForStatus(socket, (status) => status.ready === true);
    assert.equal(recovered.activeGenerationId, "generation-a");
    assert.equal((recovered.generations as unknown[]).length, 1, "no replacement was started beside the slow worker");
    assert.ok(events.every(({ event }) => event.phase !== "generation_worker_unhealthy"));
});

test("replacements that cannot start in time are tried less and less often", { timeout: 40_000 }, async (t) => {
    const startupMs = 700;
    const mode = (directory: string): string => path.join(directory, "mode");
    const { directory, socket, base, events } = await stallableWorkerFixture(t, startupMs, (root) => {
        writeFileSync(mode(root), "fast");
        return adaptiveWorkerSource(mode(root), path.join(root, "attempts"));
    });
    await writeFile(mode(directory), "never");
    const stalled = fetch(base + "/stall?ms=16000");
    const tries = (): number[] => events.filter(({ event }) => event.phase === "generation_worker_unhealthy").map(({ at }) => at);
    while (tries().length < 4) await delay(50);
    const [first = 0, second = 0, third = 0, fourth = 0] = tries();
    // Each gap holds one failed start and the wait before the next: the
    // normal deadline once more, then twice it, then four times it.
    assert.ok(second - first >= 2 * startupMs);
    assert.ok(third - second >= 3 * startupMs);
    assert.ok(fourth - third >= 5 * startupMs);
    assert.equal(await (await stalled).text(), "generation-a", "the worker it could not replace still answers");
    assert.equal((await waitForStatus(socket, (status) => status.ready === true)).activeGenerationId, "generation-a");
});

test("an unresponsive worker is replaced and drained, not killed with its delegated executions", { timeout: 20_000 }, async (t) => {
    const { releases, socket, base, events } = await stallableWorkerFixture(t, 2000);
    const heldWorkerPort = Number(await (await fetch(base + "/hold")).text());
    // A coordinator's session stays pinned to the worker that runs its delegates.
    const coordinator = base + "/v1/acp/sessions/coordinator-watching-its-delegate/prompt";
    assert.equal(
        await (
            await fetch(base + "/v1/acp/sessions", { method: "POST", headers: { "x-autodev-session-id": "coordinator-watching-its-delegate" } })
        ).text(),
        "generation-a"
    );

    const stalled = fetch(base + "/stall?ms=9000");
    const replaced = await waitForStatus(socket, (status) => status.activeGenerationId === "generation-a.restart-1");
    assert.deepEqual(
        (replaced.generations as Array<Record<string, unknown>>).find((generation) => generation.id === "generation-a"),
        { id: "generation-a", state: "retiring", inFlight: 1, activeExecutions: 1 }
    );
    assert.equal(replaced.rollbackGenerationId, null, "a same-release replacement is not a rollback target");
    assert.equal(await (await stalled).text(), "generation-a", "the request admitted before the stall completes on its worker");
    assert.equal(await (await fetch(base)).text(), "generation-a.restart-1");
    assert.equal(await (await fetch(coordinator)).text(), "generation-a", "the pinned coordinator keeps its worker");
    await assert.rejects(readFile(path.join(releases, "generation-a.sigterm"), "utf8"));

    const settled = await fetch(`http://127.0.0.1:${heldWorkerPort}/settle`);
    assert.equal(await settled.text(), String(heldWorkerPort));
    await waitForWorkerRetirement(socket, "generation-a");
    assert.ok(events.some(({ event }) => event.phase === "generation_worker_unhealthy" && event.generationId === "generation-a"));
    assert.ok(
        events.some(
            ({ event }) =>
                event.phase === "generation_restarted" &&
                event.generationId === "generation-a.restart-1" &&
                "sourceGenerationId" in event &&
                event.sourceGenerationId === "generation-a"
        )
    );
    assert.ok(events.every(({ event }) => event.phase !== "generation_worker_exited"));
});

test("activation and rollback reject changed releases and preserve the active worker", async (t) => {
    const directory = createShortTemporaryDirectory("adiv-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    const worker = workerSource();
    const prior = publishRouterWorker(releases, worker);
    const current = publishRouterWorker(releases, worker + "\n// Current release");
    const externalModules = path.join(directory, "checkout", "node_modules");
    await mkdir(externalModules, { recursive: true });
    const unprotected = materializeRuntimeSourceGeneration(releases, {
        files: routerWorkerTree(releases, worker).files,
        nodeModules: externalModules
    });
    const handle = await startIngress(directory, releases);
    t.after(async () => {
        try {
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });
    for (const [id, entry] of [
        ["prior", prior],
        ["current", current]
    ] as const) {
        const accepted = await controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, {
            id,
            entry
        });
        assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    }
    await waitForWorkerRetirement(handle.socket, "prior");

    const escaped = await controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, {
        id: "unprotected",
        entry: path.join(releases, unprotected.generation, "router", "server.ts")
    });
    assert.equal(escaped.status, 422);
    assert.match(String(escaped.body.message), /protected dependency closure/u);

    await makePublishedEntryWritable(prior);
    await writeFile(prior, worker + "\n// Modified after publication");
    const altered = await controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, {
        id: "altered",
        entry: prior
    });
    const rollback = await controlRequest(handle.socket, "POST", "/v1/rollback", TOKEN, {
        id: "rollback"
    });
    for (const rejected of [altered, rollback]) {
        assert.equal(rejected.status, 422);
        assert.match(String(rejected.body.message), /content does not match its name/u);
    }
    const editable = path.join(directory, "editable.ts");
    await writeFile(editable, worker);
    await unlink(prior);
    await link(editable, prior);
    const linked = await controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, {
        id: "linked",
        entry: prior
    });
    assert.equal(linked.status, 422);
    assert.match(String(linked.body.message), /independent regular file/u);

    const { body } = await controlRequest(handle.socket, "GET", "/v1/status", TOKEN);
    assert.equal(body.activeGenerationId, "current");
    const currentDirectory = path.dirname(path.dirname(current));
    assert.equal(body.activeReleaseName, path.basename(currentDirectory));
    assert.equal(await (await fetch(handle.base)).text(), "current");
});

test("collection retains an old release while its worker is starting", { timeout: 20_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adis-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    const started = path.join(directory, "starting");
    const gate = path.join(directory, "continue");
    const source = [
        // Poll for the gate: fs.watch needs the host's FSEvents service,
        // which a confined test run cannot reach.
        'import { existsSync as isPresent, writeFileSync as announce } from "node:fs";',
        "await new Promise((resolve) => {",
        "  const poll = setInterval(() => {",
        `    if (!isPresent(${JSON.stringify(gate)})) return;`,
        "    clearInterval(poll);",
        "    resolve();",
        "  }, 10);",
        `  announce(${JSON.stringify(started)}, "starting");`,
        "});",
        'await import("./startup-dependency.ts");',
        workerSource()
    ].join("\n");
    const candidate = routerWorkerTree(releases, source);
    candidate.files.set("router/startup-dependency.ts", "export {};");
    const old = materializeRuntimeSourceGeneration(releases, candidate, 1000);
    const current = routerWorkerTree(releases, workerSource());
    materializeRuntimeSourceGeneration(releases, current, 2000);
    const handle = await startIngress(directory, releases);
    t.after(async () => {
        try {
            await writeFile(gate, "continue");
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });

    const activation = controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, {
        id: "candidate",
        entry: path.join(releases, old.generation, "router", "server.ts")
    });
    const starting = await didWaitForProbe(
        {
            probe: async () => existsSync(started),
            sleep: delay
        },
        5000
    );
    assert.ok(starting, "the candidate started before collection");
    const result = materializeRuntimeSourceGeneration(releases, current, 2000 + GENERATION_RETENTION_MS * 2);
    await writeFile(gate, "continue");
    const activated = await activation;
    assert.deepEqual(result.collected, []);
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    assert.equal(await (await fetch(handle.base)).text(), "candidate");
});

test("collection reclaims the release of a worker that fails before readiness", async (t) => {
    const directory = createShortTemporaryDirectory("adisf-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    const candidate = routerWorkerTree(releases, "process.exit(7);");
    const old = materializeRuntimeSourceGeneration(releases, candidate, 1000);
    const current = routerWorkerTree(releases, workerSource());
    materializeRuntimeSourceGeneration(releases, current, 2000);
    const handle = await startIngress(directory, releases);
    t.after(async () => {
        try {
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });

    const response = await controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, {
        id: "failed-candidate",
        entry: path.join(releases, old.generation, "router", "server.ts")
    });
    assert.equal(response.status, 422);
    assert.match(String(response.body.message), /exited before announcing/u);
    const result = materializeRuntimeSourceGeneration(releases, current, 2000 + GENERATION_RETENTION_MS * 2);
    assert.deepEqual(result.collected, [old.generation]);
});

test("three overlapping releases stay protected until the oldest worker exits", { timeout: 20_000 }, async () => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    const entries = ["old", "middle", "new"].map((name) => publishRouterWorker(releases, workerSource() + "\n// " + name));
    const names = entries.map((entry) => path.basename(path.dirname(path.dirname(entry))));
    const handle = await startIngress(directory, releases, { drainMs: 3000, executionCeilingMs: 3000 });
    const protectedReleases = async (): Promise<string[]> => {
        const state = JSON.parse(await readFile(path.join(directory, "generations-state.json"), "utf8")) as { protectedReleases: string[] };
        return state.protectedReleases;
    };
    const activate = async (id: string, entry: string) => {
        assert.equal((await controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, { id, entry })).status, 200);
    };
    try {
        // The fixture named generation-b deliberately ignores SIGTERM.
        await activate("generation-b", entries[0]!);
        const response = await fetch(handle.base + "/stream");
        const reader = response.body!.getReader();
        await reader.read();
        const aborted = assert.rejects(reader.read());
        await activate("generation-middle", entries[1]!);
        await activate("generation-new", entries[2]!);
        assert.deepEqual(await protectedReleases(), [...names].sort(compareStrings));
        await aborted;
        // Traffic retirement is not process retirement; retain the closure while
        // the supervisor is still waiting for graceful shutdown/escalation.
        assert.ok((await protectedReleases()).includes(names[0]!));
        await waitForWorkerRetirement(handle.socket, "generation-b");
        const byName = new Intl.Collator("en");
        assert.deepEqual(await protectedReleases(), names.slice(1).sort(byName.compare));
        assert.equal(await (await fetch(handle.base)).text(), "generation-new");
    } finally {
        await handle.close();
        await removeTestDirectory(directory);
    }
});

test("the installed ingress uses a compile cache and keeps its release after its initial worker retires", { timeout: 20_000 }, async (t) => {
    const home = await realpath(createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES));
    const cacheDirectory = path.join(home, "compile-cache");
    await mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
    t.after(() => removeTestDirectory(home));
    const socket = ingressControlSocketPath(home);
    const repositoryRoot = path.resolve(import.meta.dirname, "../..");
    const { nodeModules } = routerWorkerTree(home, "");
    const workspaceModules = path.join(repositoryRoot, "runtime", "node_modules");
    // Build the fixture's closure directory while reusing test dependencies.
    await Promise.all((await readdir(workspaceModules)).map((name) => symlink(path.join(workspaceModules, name), path.join(nodeModules, name))));
    const source = runtimeSourceTree(repositoryRoot, home, nodeModules);
    const initialTree = {
        ...source,
        files: new Map(source.files).set("router/server.ts", workerSource())
    };
    const now = Date.now();
    const disposableTree = {
        nodeModules,
        files: new Map([["router/server.ts", "// expired fixture"]])
    };
    const expired = materializeRuntimeSourceGeneration(home, disposableTree, now);
    const initial = materializeRuntimeSourceGeneration(home, initialTree, now);
    const initialDirectory = path.join(home, initial.generation, "router");
    await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
    await writeFile(path.join(path.dirname(socket), "control-token"), TOKEN, {
        mode: 0o600
    });
    const ingressEntry = path.join(initialDirectory, "ingress-main.ts");
    const child = spawn(process.execPath, [ingressEntry], {
        stdio: "ignore",
        env: {
            HOME: home,
            CODEX_HOME: home,
            CODEX_MODEL_ROUTER_PORT: "0",
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            AUTODEV_ROUTER_RELEASES_DIRECTORY: home,
            AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: socket,
            AUTODEV_ROUTER_INITIAL_GENERATION_ID: "initial",
            AUTODEV_ROUTER_INITIAL_WORKER_ENTRY: path.join(initialDirectory, "server.ts"),
            AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS: "1000",
            AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
            TMPDIR: cacheDirectory,
            TMP: cacheDirectory,
            TEMP: cacheDirectory
        }
    });
    const exited = once(child, "exit");
    try {
        const ready = await didWaitForProbe(
            {
                sleep: delay,
                probe: async () => {
                    try {
                        const { body } = await controlRequest(socket, "GET", "/v1/status", TOKEN);
                        return body.activeGenerationId === "initial";
                    } catch (error) {
                        const code = (error as NodeJS.ErrnoException).code;
                        if (code === "ENOENT" || code === "ECONNREFUSED") return false;
                        throw error;
                    }
                }
            },
            10_000
        );
        assert.ok(ready, "installed ingress did not activate its initial worker");
        const next = (id: string) => routerWorkerTree(home, workerSource() + "\n// " + id);
        const latestTree = next("latest");
        for (const [id, candidate] of [
            ["successor", next("successor")],
            ["latest", latestTree]
        ] as const) {
            const release = materializeRuntimeSourceGeneration(home, candidate, now);
            const result = await controlRequest(socket, "POST", "/v1/generations", TOKEN, {
                id,
                entry: path.join(home, release.generation, "router", "server.ts")
            });
            assert.equal(result.status, 200);
        }
        await waitForWorkerRetirement(socket, "initial");

        const { collected } = materializeRuntimeSourceGeneration(home, latestTree, now + GENERATION_RETENTION_MS * 2);
        assert.deepEqual(collected, [expired.generation]);
        const closureLink = path.join(home, initial.generation, "node_modules");
        assert.ok((await stat(closureLink)).isDirectory());
        const { body } = await controlRequest(socket, "GET", "/v1/status", TOKEN);
        assert.equal(body.activeGenerationId, "latest");
    } finally {
        child.kill("SIGTERM");
        const stop = setTimeout(() => child.kill("SIGKILL"), 3000);
        try {
            await exited;
        } finally {
            clearTimeout(stop);
        }
    }
    assert.ok(compileCacheEntries(cacheDirectory).length > 0, "the installed ingress compiles its imported Runtime modules through its cache");
});

test("an invalid Control API listener is refused before the ingress listens on anything", async () => {
    const directory = createShortTemporaryDirectory("adic-", DAEMON_SOCKET_RESERVED_BYTES);
    try {
        await chmod(directory, 0o700);
        const controlSocket = path.join(directory, "control.sock");
        for (const invalidPort of ["4101abc", "0x100d", "+4101", "4101.0", "65536"]) {
            await assert.rejects(
                startRouterIngressProcess({
                    AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: controlSocket,
                    AUTODEV_ROUTER_RELEASES_DIRECTORY: directory,
                    AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
                    CODEX_MODEL_ROUTER_PORT: "0",
                    AUTODEV_CONTROL_API_LISTEN_HOST: "127.0.0.1",
                    AUTODEV_CONTROL_API_LISTEN_PORT: invalidPort
                }),
                RangeError,
                invalidPort
            );
            // Validation happens before the supervisor can create its socket.
            await assert.rejects(stat(controlSocket), { code: "ENOENT" });
        }
        // Nothing was left listening behind the refusal.
        await assert.rejects(stat(controlSocket), { code: "ENOENT" });
    } finally {
        await removeTestDirectory(directory);
    }
});

test("ingress public listener configuration rejects malformed ports, hosts, and durations before binding", async () => {
    const directory = createShortTemporaryDirectory("adic-", DAEMON_SOCKET_RESERVED_BYTES);
    try {
        await chmod(directory, 0o700);
        const controlSocket = path.join(directory, "control.sock");
        const invalidSettings = [
            { CODEX_MODEL_ROUTER_PORT: "4100abc" },
            { CODEX_MODEL_ROUTER_HOST: "127.0.0.1:4100" },
            { AUTODEV_ROUTER_INGRESS_DRAIN_MS: "30ms" }
        ];

        for (const setting of invalidSettings) {
            await assert.rejects(
                startRouterIngressProcess({
                    AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: controlSocket,
                    AUTODEV_ROUTER_RELEASES_DIRECTORY: directory,
                    AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
                    AUTODEV_CONTROL_API_DISABLED: "1",
                    ...setting
                }),
                RangeError
            );
            await assert.rejects(stat(controlSocket), { code: "ENOENT" });
        }
    } finally {
        await removeTestDirectory(directory);
    }
});

test("the Control API listener accepts port 0 for a port the system chooses", () => {
    assert.deepEqual(
        configuredControlApiListener(0, {
            AUTODEV_CONTROL_API_LISTEN_HOST: "127.0.0.1",
            AUTODEV_CONTROL_API_LISTEN_PORT: "0"
        }),
        { host: "127.0.0.1", port: 0 }
    );
    assert.deepEqual(
        configuredControlApiListener(0, {
            AUTODEV_CONTROL_API_LISTEN_HOST: "[::1]",
            AUTODEV_CONTROL_API_LISTEN_PORT: "4101"
        }),
        { host: "::1", port: 4101 }
    );
    assert.throws(() => configuredControlApiListener(0, { AUTODEV_CONTROL_API_LISTEN_HOST: "localhost:4101" }), RangeError);
    assert.equal(configuredControlApiListener(0, {}), null);
});

test("control socket refuses to bind in a directory others can reach", async () => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    try {
        await chmod(directory, 0o755);
        await assert.rejects(
            startRouterIngressProcess({
                AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: path.join(directory, "control.sock"),
                AUTODEV_ROUTER_RELEASES_DIRECTORY: directory,
                AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
                CODEX_MODEL_ROUTER_PORT: "0"
            }),
            /private \(0700\) directory/
        );
        await assert.rejects(stat(path.join(directory, "control.sock")), {
            code: "ENOENT"
        });
    } finally {
        await removeTestDirectory(directory);
    }
});

test("ingress restart restores the committed release and its rollback", async (t) => {
    const directory = createShortTemporaryDirectory("adir-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    const prior = publishRouterWorker(releases, workerSource());
    const selected = publishRouterWorker(releases, workerSource() + "\n// Selected");
    const published = publishRouterWorker(releases, workerSource() + "\n// Published");
    const opened: Array<Awaited<ReturnType<typeof startIngress>>> = [];
    const start = async (options?: Parameters<typeof startIngress>[2]) => {
        const server = await startIngress(directory, releases, options);
        opened.push(server);
        return server;
    };
    t.after(async () => {
        try {
            await Promise.all(opened.map((server) => server.close()));
        } finally {
            await removeTestDirectory(directory);
        }
    });

    const first = await start();
    for (const [id, entry] of [
        ["prior", prior],
        ["selected", selected]
    ] as const) {
        const activation = await controlRequest(first.socket, "POST", "/v1/generations", TOKEN, {
            id,
            entry
        });
        assert.equal(activation.status, 200, JSON.stringify(activation.body));
    }
    const priorHeaders = { "session-id": "codex-session-before-ingress-loss" };
    assert.equal(await (await fetch(first.base, { headers: priorHeaders })).text(), "selected");

    const acp = (base: string, id: string) =>
        fetch(base + "/v1/acp/sessions", {
            method: "POST",
            headers: { "x-autodev-session-id": id }
        });
    for (const id of ["open-acp", "closed-acp"]) {
        const session = await acp(first.base, id);
        assert.equal(session.headers.get("x-autodev-session-id"), id);
        assert.equal(await session.text(), "selected");
    }
    const closed = await fetch(first.base + "/v1/acp/sessions/closed-acp", {
        method: "DELETE"
    });
    assert.equal(closed.status, 200);

    await first.close();
    const boot = { initial: { id: "published", entry: published } };
    const restarted = await start(boot);
    const resumed = await queryIngressStatus(restarted.socket, TOKEN);
    const selectedDirectory = path.dirname(path.dirname(selected));
    assert.equal(resumed?.activeReleaseName, path.basename(selectedDirectory));
    assert.match(resumed.activeGenerationId ?? "", /\.resume-[a-f0-9]+$/u);
    assert.equal(resumed.rollbackGenerationId, "prior");
    const continued = await fetch(restarted.base, { headers: priorHeaders });
    assert.equal(await continued.text(), resumed.activeGenerationId, "a Codex session continues on the new ingress");
    const stale = await acp(restarted.base, "open-acp");
    assert.equal(stale.status, 410);
    assert.deepEqual(await stale.json(), {
        error: { code: "router_session_generation_lost" }
    });
    const reopened = await acp(restarted.base, "closed-acp");
    assert.equal(reopened.headers.get("x-autodev-session-id"), "closed-acp");
    assert.equal(await reopened.text(), resumed.activeGenerationId);

    const rollback = await controlRequest(restarted.socket, "POST", "/v1/rollback", TOKEN, {
        id: uniqueGenerationId(resumed.rollbackGenerationId, resumed)
    });
    assert.equal(rollback.status, 200, JSON.stringify(rollback.body));
    await restarted.close();
    const afterRollback = await start(boot);
    const restored = await controlRequest(afterRollback.socket, "GET", "/v1/status", TOKEN);
    const priorDirectory = path.dirname(path.dirname(prior));
    assert.equal(restored.body.activeReleaseName, path.basename(priorDirectory));
    assert.equal(restored.body.rollbackGenerationId, resumed.activeGenerationId);

    await afterRollback.close();
    await makePublishedEntryWritable(prior);
    await writeFile(prior, workerSource() + "\n// Changed after rollback");
    const afterCorruption = await start(boot);
    const unavailable = await queryIngressStatus(afterCorruption.socket, TOKEN);
    assert.equal(unavailable?.activeGenerationId, null);
    assert.equal(unavailable.rollbackGenerationId, resumed.activeGenerationId);
    const recovered = await controlRequest(afterCorruption.socket, "POST", "/v1/rollback", TOKEN, {
        id: "recovered"
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(await (await fetch(afterCorruption.base)).text(), "recovered");
});

test("an unavailable session history prevents fresh admission until writes recover", async (t) => {
    const directory = createShortTemporaryDirectory("adih-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    const entry = publishRouterWorker(releases, workerSource());
    const ingress = await startIngress(directory, releases, {
        initial: { id: "serving", entry }
    });
    t.after(async () => {
        try {
            await ingress.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });

    const existing = ingress.base + "/v1/acp/sessions/committed-owner/prompt";
    assert.equal(
        await (await fetch(ingress.base + "/v1/acp/sessions", { method: "POST", headers: { "x-autodev-session-id": "committed-owner" } })).text(),
        "serving"
    );
    const historyFile = path.join(releases, "run", "router-session-affinity", "sessions.sqlite");
    assert.equal((await stat(historyFile)).mode & 0o777, 0o600);

    const history = new DatabaseSync(historyFile);
    const fresh = ingress.base + "/v1/acp/sessions/new-while-unavailable/prompt";
    try {
        history.exec("BEGIN EXCLUSIVE");
        const blocked = await fetch(fresh);
        assert.equal(blocked.status, 503);
        assert.deepEqual(await blocked.json(), {
            error: { code: "router_session_affinity_unavailable" }
        });
        assert.equal(await (await fetch(existing)).text(), "serving");
    } finally {
        history.close();
    }
    assert.equal(await (await fetch(fresh)).text(), "serving");
});

test("a cutover with an unwritable selection record leaves the active worker serving", async (t) => {
    const directory = createShortTemporaryDirectory("adic-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    const entry = publishRouterWorker(releases, workerSource());
    const handle = await startIngress(directory, releases);
    t.after(async () => {
        try {
            await handle.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });
    const first = await controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, {
        id: "first",
        entry
    });
    assert.equal(first.status, 200);
    const state = path.join(directory, "generations-state.json");
    const saved = path.join(directory, "saved-state.json");
    await rename(state, saved);
    await mkdir(state);
    try {
        const rejected = await controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, {
            id: "rejected",
            entry
        });
        assert.equal(rejected.status, 422);
        assert.equal(await (await fetch(handle.base)).text(), "first");
    } finally {
        await rm(state, { recursive: true });
        await rename(saved, state);
    }
});

test("an active worker crash flips readiness, restarts its release, and rollback reactivates the retained one", { timeout: 20_000 }, async () => {
    resetTelemetryExporter();
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource());
    const ingress = await startIngress(directory, releases);
    try {
        assert.deepEqual(
            await controlRequest(ingress.socket, "POST", "/v1/rollback", TOKEN, {
                id: "nothing-retained"
            }),
            { status: 409, body: { error: "no_rollback_target" } }
        );
        for (const id of ["generation-a", "generation-b"]) {
            const activated = await controlRequest(ingress.socket, "POST", "/v1/generations", TOKEN, { id, entry });
            assert.equal(activated.status, 200);
        }
        await waitForWorkerRetirement(ingress.socket, "generation-a");
        assert.equal((await controlRequest(ingress.socket, "GET", "/v1/status", TOKEN)).body.rollbackGenerationId, "generation-a");

        const ownedSession = ingress.base + "/v1/acp/sessions/session-owned-by-crashed-worker/prompt";
        const pinned = await fetch(ingress.base + "/v1/acp/sessions", {
            method: "POST",
            headers: { "x-autodev-session-id": "session-owned-by-crashed-worker" }
        });
        assert.equal(await pinned.text(), "generation-b");

        try {
            await fetch(ingress.base + "/crash");
        } catch {
            // The crash route answers only while the worker is alive.
        }
        const restarted = await waitForStatus(ingress.socket, (status) => status.activeGenerationId === "generation-b.restart-1");
        assert.equal(restarted.rollbackGenerationId, "generation-a");
        const afterCrash = await fetch(ownedSession);
        assert.equal(afterCrash.status, 410);
        assert.deepEqual(await afterCrash.json(), {
            error: { code: "router_session_generation_lost" }
        });
        assert.equal(await (await fetch(ingress.base)).text(), "generation-b.restart-1");
        assert.deepEqual(
            (restarted.generations as Array<Record<string, unknown>>).find((generation) => generation.id === "generation-b"),
            { id: "generation-b", state: "retired", inFlight: 0, activeExecutions: 0 }
        );

        const rolledBack = await controlRequest(ingress.socket, "POST", "/v1/rollback", TOKEN, { id: "generation-a.rollback" });
        assert.deepEqual(rolledBack, {
            status: 200,
            body: {
                activeGenerationId: "generation-a.rollback",
                retiringGenerationId: "generation-b.restart-1"
            }
        });
        assert.equal(await (await fetch(ingress.base)).text(), "generation-a.rollback");
        const afterRollback = await fetch(ownedSession);
        assert.equal(afterRollback.status, 410);
        await waitForWorkerRetirement(ingress.socket, "generation-b.restart-1");
        assert.equal((await controlRequest(ingress.socket, "GET", "/v1/status", TOKEN)).body.rollbackGenerationId, "generation-b.restart-1");

        const events = ingressEvents();
        assert.deepEqual(
            events.find((event) => event["autodev.router.ingress.phase"] === "generation_worker_exited"),
            {
                "autodev.router.ingress.phase": "generation_worker_exited",
                "autodev.router.generation.id": "generation-b",
                "process.exit.code": 3
            }
        );
        assert.ok(
            events.some(
                (event) =>
                    event["autodev.router.ingress.phase"] === "generation_restarted" &&
                    event["autodev.router.generation.id"] === "generation-b.restart-1" &&
                    event["autodev.router.generation.source_id"] === "generation-b"
            )
        );
        assert.ok(
            events.some(
                (event) =>
                    event["autodev.router.ingress.phase"] === "generation_rolled_back" &&
                    event["autodev.router.generation.id"] === "generation-a.rollback" &&
                    event["autodev.router.generation.source_id"] === "generation-a"
            )
        );
    } finally {
        await ingress.close();
        await removeTestDirectory(directory);
    }
});

test("a crash-looping release ends in explicit unavailability instead of restarting forever", { timeout: 20_000 }, async () => {
    resetTelemetryExporter();
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource({ exitAfterReadiness: true }));
    const ingress = await startIngress(directory, releases);
    try {
        const activated = await controlRequest(ingress.socket, "POST", "/v1/generations", TOKEN, { id: "looping", entry });
        assert.equal(activated.status, 200);
        const deadline = performance.now() + 10_000;
        while (ingressEvents().every((event) => event["autodev.router.ingress.phase"] !== "generation_restart_exhausted")) {
            assert.ok(performance.now() < deadline, "restart never gave up");
            await delay(25);
        }
        await delay(200);
        const status = await controlRequest(ingress.socket, "GET", "/v1/status", TOKEN);
        assert.equal(status.body.activeGenerationId, null);
        assert.deepEqual(
            ingressEvents()
                .filter((event) => event["autodev.router.ingress.phase"] === "generation_restarted")
                .map((event) => event["autodev.router.generation.id"]),
            ["looping.restart-1", "looping.restart-2", "looping.restart-3"]
        );
        const response = await fetch(ingress.base);
        assert.equal(response.status, 503);
        assert.equal((await fetch(ingress.base + "/_autodev/ingress/readiness")).status, 503);
    } finally {
        await ingress.close();
        await removeTestDirectory(directory);
    }
});

test("control API stays unavailable until initial worker startup finishes", { timeout: 15_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adir-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource({ startupDelayMs: 400 }));
    const socket = path.join(directory, "control.sock");
    await writeFile(path.join(directory, "control-token"), TOKEN, { mode: 0o600 });

    const startupPromise = startRouterIngressProcess({
        AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: socket,
        AUTODEV_ROUTER_RELEASES_DIRECTORY: releases,
        AUTODEV_ROUTER_INGRESS_DRAIN_MS: "750",
        AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS: "1000",
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
        AUTODEV_ROUTER_INITIAL_GENERATION_ID: "initial-slow",
        AUTODEV_ROUTER_INITIAL_WORKER_ENTRY: entry,
        CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
        CODEX_MODEL_ROUTER_PORT: "0"
    });
    t.after(async () => {
        try {
            let handle: Awaited<typeof startupPromise> | null = null;
            try {
                handle = await startupPromise;
            } catch {
                handle = null;
            }
            await handle?.close();
        } finally {
            await removeTestDirectory(directory);
        }
    });

    let didSeeUnavailable = false;
    const startupState = { isComplete: false };
    void startupPromise
        .then(() => {
            startupState.isComplete = true;
            return undefined;
        })
        .catch(() => {
            startupState.isComplete = true;
            return undefined;
        });
    const deadline = performance.now() + 5000;
    while (!startupState.isComplete && performance.now() < deadline) {
        let response: { status: number; body: Record<string, unknown> } | null = null;
        try {
            response = await controlRequest(socket, "GET", "/v1/status", TOKEN);
        } catch {
            // Socket may not be bound yet on the first few polls.
        }
        if (response) {
            if (response.status === 503 && response.body.error === "ingress_unavailable") {
                didSeeUnavailable = true;
                break;
            }
            if (!startupState.isComplete) {
                assert.fail(
                    `Expected 503 ingress_unavailable while initial worker is starting, got HTTP ${response.status}: ${JSON.stringify(response.body)}`
                );
            }
        }
        await delay(15);
    }

    assert.equal(didSeeUnavailable, true, "expected control socket to report 503 ingress_unavailable while initial worker is starting");
    const started = await startupPromise;
    assert.ok(started);
    const status = await queryIngressStatus(socket, TOKEN);
    assert.equal(status?.ready, true);
    assert.equal(status?.activeGenerationId, "initial-slow");
});

test("a definitively invalid saved release stops unattended recovery and requires a verified explicit activation", async (t) => {
    const directory = createShortTemporaryDirectory("adir-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(releases, workerSource());
    const replacement = publishRouterWorker(releases, workerSource() + "// verified replacement");
    const first = await startIngress(directory, releases, { initial: { id: "selected", entry } });
    const opened = [first];
    t.after(async () => {
        try {
            await Promise.all(opened.map((handle) => handle.close()));
        } finally {
            await removeTestDirectory(directory);
        }
    });
    await first.close();
    const manifest = path.join(path.dirname(path.dirname(entry)), "package.json");
    await chmod(manifest, 0o644);
    await writeFile(manifest, "{invalid manifest fixture");
    const restarted = await startIngress(directory, releases, { initial: { id: "candidate", entry: replacement } });
    opened.push(restarted);
    const { status, body } = await controlRequest(restarted.socket, "GET", "/v1/status", TOKEN);
    assert.equal(status, 200);
    assert.equal(body.activeGenerationId, null);
    assert.ok(isRecord(body.recovery));
    assert.equal(body.recovery.recovering, false, "invalid release is not a transient startup failure");
    assert.equal(body.recovery.attempts, 0);
    assert.ok(isRecord(body.recovery.lastFailure));
    assert.match(String(body.recovery.lastFailure.message), /manifest/u);
    assert.equal((await controlRequest(restarted.socket, "POST", "/v1/generations", TOKEN, { id: "candidate", entry: replacement })).status, 200);
    assert.equal((await queryIngressStatus(restarted.socket, TOKEN))?.activeGenerationId, "candidate");
});

test("a crashed worker with a tampered release does not enter background recovery", async (t) => {
    resetTelemetryExporter();
    const directory = createShortTemporaryDirectory("adir-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const source = workerSource();
    const entry = publishRouterWorker(releases, source);
    const replacement = publishRouterWorker(releases, source + "// verified replacement");
    const handle = await startIngress(directory, releases, { initial: { id: "selected", entry } });
    t.after(async () => {
        await handle.close();
        await removeTestDirectory(directory);
    });
    await makePublishedEntryWritable(entry);
    await writeFile(entry, source + "\n// changed after activation");
    try {
        await fetch(handle.base + "/crash");
    } catch {
        // The worker exits before responding with a body.
    }
    const deadline = performance.now() + 5000;
    while (ingressEvents().every((event) => event["autodev.router.ingress.phase"] !== "generation_restart_exhausted")) {
        assert.ok(performance.now() < deadline, "the invalid release must be refused without repeated startup backoff");
        await delay(25);
    }
    const { status, body } = await controlRequest(handle.socket, "GET", "/v1/status", TOKEN);
    assert.equal(status, 200);
    assert.equal(body.ready, false);
    assert.ok(isRecord(body.recovery));
    assert.equal(body.recovery.recovering, false);
    assert.equal(body.recovery.attempts, 0);
    assert.ok(isRecord(body.recovery.lastFailure));
    assert.match(String(body.recovery.lastFailure.message), /content does not match/u);
    assert.equal((await controlRequest(handle.socket, "POST", "/v1/generations", TOKEN, { id: "candidate", entry: replacement })).status, 200);
    assert.equal((await queryIngressStatus(handle.socket, TOKEN))?.activeGenerationId, "candidate");
});

test("transient resume failure triggers automatic background recovery once the release becomes healthy", { timeout: 25_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adir-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const flagFile = path.join(directory, "allow-start.flag");
    await writeFile(flagFile, "ready");
    const entry = publishRouterWorker(
        releases,
        [
            'import { existsSync as isPresent } from "node:fs";',
            String.raw`if (!isPresent(${JSON.stringify(flagFile)})) { process.stderr.write("transient startup failure\n"); process.exit(1); }`,
            workerSource()
        ].join("\n")
    );
    const opened: Awaited<ReturnType<typeof startIngress>>[] = [];
    t.after(async () => {
        try {
            await Promise.all(opened.map((server) => server.close()));
        } finally {
            await removeTestDirectory(directory);
        }
    });

    // 1. Commit the release into persisted ingress state, then stop ingress.
    const first = await startIngress(directory, releases);
    opened.push(first);
    const activation = await controlRequest(first.socket, "POST", "/v1/generations", TOKEN, {
        id: "transient-gen",
        entry
    });
    assert.equal(activation.status, 200, JSON.stringify(activation.body));
    await first.close();

    // 2. Simulate transient unavailability across ingress restart (matching the Dec 5 restart).
    await rm(flagFile, { force: true });
    const restarted = await startIngress(directory, releases);
    opened.push(restarted);

    const initialStatus = await queryIngressStatus(restarted.socket, TOKEN);
    assert.equal(initialStatus?.activeGenerationId, null);

    // 3. Unblock worker startup; background recovery should automatically activate it.
    await writeFile(flagFile, "ready");
    const deadline = performance.now() + 15_000;
    let isRecovered = false;
    while (performance.now() < deadline) {
        const current = await queryIngressStatus(restarted.socket, TOKEN);
        if (current?.ready && typeof current.activeGenerationId === "string" && current.activeGenerationId.includes(".recover-")) {
            isRecovered = true;
            break;
        }
        await delay(150);
    }
    assert.equal(isRecovered, true, "expected background recovery loop to restore activeGenerationId automatically");
});

test("startup phase reports do not renew the bounded candidate deadline", { timeout: 15_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const entry = publishRouterWorker(
        releases,
        [
            "const generationId = process.env.AUTODEV_ROUTER_WORKER_GENERATION;",
            'setInterval(() => process.send?.({ type: "autodev-router-worker-stage", generationId, stage: "module_load_started" }), 10);'
        ].join("\n")
    );
    const socket = path.join(directory, "control.sock");
    await writeFile(path.join(directory, "control-token"), TOKEN, { mode: 0o600 });
    const ingress = new RouterIngress();
    const supervisor = new RouterIngressSupervisor({
        ingress,
        controlSocket: socket,
        releasesDirectory: releases,
        // Leaves most of the deadline to the reported stage, however slowly the worker boots.
        workerStartupTimeoutMs: 3000,
        workerShutdownTimeoutMs: 1000,
        workerHealthCheckIntervalMs: null,
        xacpxSocketPath: null,
        sharedStateSocket: null
    });
    await supervisor.listen();
    await supervisor.startInitialWorker(null);
    t.after(async () => {
        await supervisor.close();
        await removeTestDirectory(directory);
    });
    let reportedStageDurationMs = 0;
    await assert.rejects(supervisor.activate("never-ready", entry), (error: unknown) => {
        if (!(error instanceof Error)) return false;
        const match = /Worker listener announcement timed out \(last stage: module_load_started; stage duration: (\d+) ms\)/u.exec(error.message);
        if (!match) return false;
        reportedStageDurationMs = Number(match[1]);
        return true;
    });
    assert.ok(reportedStageDurationMs >= 500, `repeated phase reports retain one stage start: ${reportedStageDurationMs} ms`);
    assert.equal(ingress.getStatus().activeGenerationId, null);
});

test("a real worker that exits during ownership handoff cannot leave stale live generation", { timeout: 15_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adi-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const fixturePidPath = JSON.stringify(path.join(directory, "fixture.pid"));
    const entry = publishRouterWorker(
        releases,
        workerSource({ exitAfterReadiness: true })
            .replace("    setTimeout(() => process.exit(3), 50);", '    if (id === "handoff") setTimeout(() => process.exit(3), 50);')
            .replace(
                "const id = process.env.AUTODEV_ROUTER_WORKER_GENERATION;",
                () =>
                    `const id = process.env.AUTODEV_ROUTER_WORKER_GENERATION; if (id === "handoff") writeFileSync(${fixturePidPath}, String(process.pid));`
            )
    );
    const socket = path.join(directory, "control.sock");
    await writeFile(path.join(directory, "control-token"), TOKEN, { mode: 0o600 });
    class HeldHandoffIngress extends RouterIngress {
        override async activateGeneration(
            endpoint: RouterGenerationEndpoint,
            commit?: (previousId: string | null) => void,
            canProbeRetirement?: () => Promise<RetirementProof>
        ): Promise<string | null> {
            const previous = await super.activateGeneration(endpoint, commit, canProbeRetirement);
            if (endpoint.id === "handoff") {
                // The real isolated worker has already answered readiness; let
                // its own deliberate exit arrive before supervisor adoption.
                const deadline = performance.now() + 3000;
                const pid = Number(await readFile(path.join(directory, "fixture.pid"), "utf8"));
                assert.ok(Number.isSafeInteger(pid) && pid > 0);
                while (performance.now() < deadline) {
                    try {
                        process.kill(pid, 0);
                    } catch (error) {
                        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
                        return previous;
                    }
                    await delay(10);
                }
                assert.fail("fixture worker did not exit during handoff");
            }
            return previous;
        }
    }
    const ingress = new HeldHandoffIngress();
    const supervisor = new RouterIngressSupervisor({
        ingress,
        controlSocket: socket,
        releasesDirectory: releases,
        workerShutdownTimeoutMs: 1000,
        workerHealthCheckIntervalMs: null,
        xacpxSocketPath: null,
        sharedStateSocket: null
    });
    await supervisor.listen();
    await supervisor.startInitialWorker(null);
    t.after(async () => {
        await supervisor.close();
        await removeTestDirectory(directory);
    });
    await assert.rejects(supervisor.activate("handoff", entry), /Worker exited during generation activation/u);
    const recovered = await waitForStatus(socket, (status) => status.activeGenerationId === "handoff.restart-1");
    assert.equal(recovered.ready, true);
    assert.equal(ingress.getStatus().generations.find((generation) => generation.id === "handoff")?.state, "retired");
});

interface RecoveryAttemptFixture {
    readonly id: string;
    readonly pid: number;
}

function adaptiveWorkerSource(modePath: string, attemptsPath: string): string {
    return workerSource().replace(
        '  process.send?.({ type:"autodev-router-worker-listening", generationId:id, port:server.address().port, retirementProtocol:1 });',
        () =>
            [
                `  const mode = readFileSync(${JSON.stringify(modePath)}, "utf8");`,
                String.raw`  appendFileSync(${JSON.stringify(attemptsPath)}, JSON.stringify({id, pid: process.pid}) + "\n");`,
                '  const announce = () => process.send?.({type:"autodev-router-worker-listening", generationId:id, port:server.address().port, retirementProtocol:1});',
                '  if (mode === "slow") setTimeout(announce, 1500).unref();',
                '  else if (mode === "never") setInterval(() => process.send?.({type:"autodev-router-worker-stage", generationId:id, stage:"module_load_started"}), 10).unref();',
                "  else announce();"
            ].join("\n")
    );
}

async function recoveryAttempts(file: string): Promise<readonly RecoveryAttemptFixture[]> {
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    return lines.map((line) => JSON.parse(line) as RecoveryAttemptFixture);
}

async function adaptiveRecoveryFixture(t: TestContext, mode: "slow" | "never", recoveryDelay = 30) {
    const directory = createShortTemporaryDirectory("adr-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const modePath = path.join(directory, "mode");
    const attemptsPath = path.join(directory, "attempts");
    await writeFile(modePath, "fast");
    const entry = publishRouterWorker(releases, adaptiveWorkerSource(modePath, attemptsPath));
    const socket = path.join(directory, "control.sock");
    await writeFile(path.join(directory, "control-token"), TOKEN, { mode: 0o600 });
    const supervisors: RouterIngressSupervisor[] = [];
    t.after(async () => {
        try {
            await Promise.all(supervisors.map((supervisor) => supervisor.close()));
        } finally {
            await removeTestDirectory(directory);
        }
    });
    const start = async (): Promise<RouterIngressSupervisor> => {
        const supervisor = new RouterIngressSupervisor({
            ingress: new RouterIngress(),
            controlSocket: socket,
            releasesDirectory: releases,
            workerStartupTimeoutMs: 600,
            workerShutdownTimeoutMs: 1000,
            workerHealthCheckIntervalMs: null,
            recoveryBackoffMs: [recoveryDelay],
            sharedStateSocket: null,
            xacpxSocketPath: null
        });
        supervisors.push(supervisor);
        await supervisor.listen();
        return supervisor;
    };
    const initial = await start();
    await initial.startInitialWorker(null);
    await initial.activate("initial", entry);
    await initial.close();
    await writeFile(modePath, mode);
    const supervisor = await start();
    await supervisor.startInitialWorker(null);
    assert.equal(supervisor.getStatus().activeGenerationId, null, "two unchanged normal startup deadlines were exhausted");
    return { directory, releases, socket, supervisor, attemptsPath, modePath };
}

test("only background recovery extends repeated listener deadlines, then recovers a real slow worker", { timeout: 15_000 }, async (t) => {
    const { socket, attemptsPath, supervisor } = await adaptiveRecoveryFixture(t, "slow");
    const recovered = await waitForStatus(socket, (status) => status.ready === true);
    assert.match(String(recovered.activeGenerationId), /\.recover-/u);
    const attempts = await recoveryAttempts(attemptsPath);
    assert.equal(attempts.filter((attempt) => attempt.id.includes(".resume-")).length, 2);
    // 600ms normal, then 1200ms background both expire. The second
    // background attempt's absolute 2400ms ceiling admits 1500ms startup.
    assert.equal(attempts.filter((attempt) => attempt.id.includes(".recover-")).length, 2);
    assert.equal(supervisor.getStatus().recovery.attempts, 0);
    assert.equal(supervisor.getStatus().recovery.recovering, false);
});

test("the background startup ladder clamps at the fixed deadline cap and saturates", () => {
    assert.equal(BACKGROUND_STARTUP_DEADLINE_CAP_MS, 120_000, "the background ladder has a fixed ceiling");
    assert.equal(ROUTER_WORKER_STARTUP_TIMEOUT_MS, 30_000, "the normal activation deadline is unchanged");
    // The normal activation deadline is the ladder's floor.
    assert.equal(backgroundStartupDeadlineMs(ROUTER_WORKER_STARTUP_TIMEOUT_MS, 0), 30_000);
    assert.equal(backgroundStartupDeadlineMs(ROUTER_WORKER_STARTUP_TIMEOUT_MS, 1), 30_000);
    // Two unchanged deadlines, then double, then the ceiling.
    assert.equal(backgroundStartupDeadlineMs(ROUTER_WORKER_STARTUP_TIMEOUT_MS, 2), 60_000);
    assert.equal(backgroundStartupDeadlineMs(ROUTER_WORKER_STARTUP_TIMEOUT_MS, 3), 120_000);
    // The ladder saturates at the ceiling however long the outage lasts.
    assert.equal(backgroundStartupDeadlineMs(ROUTER_WORKER_STARTUP_TIMEOUT_MS, 4), 120_000);
    assert.equal(backgroundStartupDeadlineMs(ROUTER_WORKER_STARTUP_TIMEOUT_MS, 12), 120_000);
    for (let streak = 0; streak <= 12; streak += 1) {
        const deadline = backgroundStartupDeadlineMs(ROUTER_WORKER_STARTUP_TIMEOUT_MS, streak);
        assert.ok(deadline <= BACKGROUND_STARTUP_DEADLINE_CAP_MS, `streak ${streak} extended past the cap`);
        assert.ok(deadline >= ROUTER_WORKER_STARTUP_TIMEOUT_MS, `streak ${streak} shortened the normal deadline`);
    }
    // A larger base never lifts the ladder past the ceiling.
    assert.equal(backgroundStartupDeadlineMs(40_000, 3), 120_000);
    // The scaled deadline the integration fixtures use runs the same ladder.
    assert.equal(backgroundStartupDeadlineMs(600, 0), 600);
    assert.equal(backgroundStartupDeadlineMs(600, 1), 600);
    assert.equal(backgroundStartupDeadlineMs(600, 2), 1200);
    assert.equal(backgroundStartupDeadlineMs(600, 3), 2400);
    assert.equal(backgroundStartupDeadlineMs(600, 4), 2400);
});

test("a non-listener failure and a healthy active generation reset the background extension", () => {
    // Only an unattended listener deadline extends the ladder.
    assert.equal(nextBackgroundListenerDeadlineStreak(0, { isListenerDeadline: true, hasActiveGeneration: false }), 1);
    assert.equal(nextBackgroundListenerDeadlineStreak(3, { isListenerDeadline: true, hasActiveGeneration: false }), 4);
    // The streak saturates with the ladder.
    assert.equal(nextBackgroundListenerDeadlineStreak(4, { isListenerDeadline: true, hasActiveGeneration: false }), 4);
    // A failure that was not a listener deadline resets the extension.
    assert.equal(nextBackgroundListenerDeadlineStreak(4, { isListenerDeadline: false, hasActiveGeneration: false }), 0);
    // A healthy active generation resets the extension too.
    assert.equal(nextBackgroundListenerDeadlineStreak(3, { isListenerDeadline: true, hasActiveGeneration: true }), 0);
    // After a reset the next unattended attempt starts from the normal deadline again.
    const resetStreak = nextBackgroundListenerDeadlineStreak(4, { isListenerDeadline: false, hasActiveGeneration: false });
    assert.equal(backgroundStartupDeadlineMs(ROUTER_WORKER_STARTUP_TIMEOUT_MS, resetStreak), ROUTER_WORKER_STARTUP_TIMEOUT_MS);
});

test(
    "repeated background listener deadlines keep structured recovery evidence while the Router stays unavailable",
    { timeout: 30_000 },
    async (t) => {
        const { supervisor, attemptsPath } = await adaptiveRecoveryFixture(t, "never", 400);
        // The normal resume deadlines are already spent, so the Router has no
        // generation and only the background ladder is left to try.
        assert.equal(supervisor.getStatus().activeGenerationId, null);
        assert.equal(supervisor.getStatus().ready, false);

        const backgroundAttempts = async (): Promise<number> =>
            (await recoveryAttempts(attemptsPath)).filter((attempt) => attempt.id.includes(".recover-")).length;

        const firstObservations: Array<ReturnType<RouterIngressSupervisor["getStatus"]>> = [];
        const observed = await didWaitForProbe(
            {
                probe: async () => {
                    const status = supervisor.getStatus();
                    // The failure belongs to an unattended background candidate.
                    if (status.recovery.lastFailure === null || status.recovery.nextRetryAt === null || (await backgroundAttempts()) < 1)
                        return false;
                    firstObservations.push(status);
                    return true;
                },
                sleep: delay,
                intervalMs: 10
            },
            15_000
        );
        assert.ok(observed, "a failed background attempt published its evidence and scheduled a retry");
        const observedStatus = firstObservations.at(-1);
        assert.ok(observedStatus !== undefined);
        const failure = observedStatus.recovery.lastFailure;
        assert.ok(failure !== null);
        assert.equal(typeof failure.generationId, "string");
        assert.ok(failure.generationId.length > 0);
        assert.equal(typeof failure.releaseName, "string");
        assert.match(failure.message, /Worker listener announcement timed out/u);
        assert.ok(Number.isFinite(Date.parse(failure.at)), "the failure carries a timestamp");
        const nextRetryAt = observedStatus.recovery.nextRetryAt;
        assert.ok(nextRetryAt !== null);
        assert.ok(Number.isFinite(Date.parse(nextRetryAt)), "the scheduled retry carries a timestamp");
        assert.ok(Date.parse(nextRetryAt) >= Date.parse(failure.at), "the scheduled retry answers the failure it recorded");
        // The Router stays unavailable while it retries.
        assert.equal(observedStatus.activeGenerationId, null);
        assert.equal(observedStatus.ready, false);
        assert.equal(observedStatus.recovery.recovering, true);

        // The next background attempt fails again: the evidence is refreshed, the
        // Router is still unavailable and the retries keep coming.
        const attemptsBefore = await backgroundAttempts();
        const retriesBefore = observedStatus.recovery.attempts;
        const secondObservations: Array<ReturnType<RouterIngressSupervisor["getStatus"]>> = [];
        const refreshed = await didWaitForProbe(
            {
                probe: async () => {
                    const status = supervisor.getStatus();
                    const lastFailure = status.recovery.lastFailure;
                    // The refreshed failure belongs to a later background candidate.
                    if (
                        lastFailure === null ||
                        lastFailure.at === failure.at ||
                        status.recovery.nextRetryAt === null ||
                        (await backgroundAttempts()) < 2
                    )
                        return false;
                    secondObservations.push(status);
                    return true;
                },
                sleep: delay,
                intervalMs: 10
            },
            20_000
        );
        assert.ok(refreshed, "the next background attempt failed again and scheduled another retry");
        const refreshedStatus = secondObservations.at(-1);
        assert.ok(refreshedStatus !== undefined);
        const refreshedFailure = refreshedStatus.recovery.lastFailure;
        assert.ok(refreshedFailure !== null);
        assert.notStrictEqual(refreshedFailure.at, failure.at, "the failure evidence was refreshed");
        assert.match(refreshedFailure.message, /Worker listener announcement timed out/u);
        assert.equal(refreshedStatus.activeGenerationId, null, "the Router stayed unavailable");
        assert.equal(refreshedStatus.ready, false);
        assert.ok(refreshedStatus.recovery.attempts > retriesBefore, "another retry was scheduled");
        const attemptsAfter = await backgroundAttempts();
        assert.ok(attemptsAfter > attemptsBefore, "another candidate was spawned");
    }
);

for (const action of ["operator", "shutdown"] as const) {
    test(`an extended background startup yields promptly to ${action} and cleans its exact candidate`, { timeout: 15_000 }, async (t) => {
        const { releases, supervisor, attemptsPath } = await adaptiveRecoveryFixture(t, "never");
        const readyForPreemption = await didWaitForProbe(
            {
                probe: async () => (await recoveryAttempts(attemptsPath)).filter((attempt) => attempt.id.includes(".recover-")).length >= 2,
                sleep: delay
            },
            7000
        );
        assert.ok(readyForPreemption);
        const current = (await recoveryAttempts(attemptsPath)).at(-1);
        assert.ok(current !== undefined && current.id.includes(".recover-"));
        const yielded = didWaitForProbe({ probe: async () => !isProcessAlive(current.pid), sleep: delay }, 2000);
        if (action === "operator") {
            const entry = publishRouterWorker(releases, workerSource());
            // The fixture's 600ms start-up deadline makes the outage. It also
            // binds the operator's healthy worker, so a busy host may need to
            // ask more than once; only the first request has to preempt.
            const isActivated = await didWaitForProbe(
                {
                    probe: async () => {
                        try {
                            return (await supervisor.activate("operator", entry)).activeGenerationId === "operator";
                        } catch (error) {
                            assert.match(String(error), /Worker listener announcement timed out/u);
                            return false;
                        }
                    },
                    sleep: delay
                },
                7000
            );
            assert.ok(isActivated);
        } else {
            await supervisor.close();
        }
        assert.ok(await yielded, "the candidate must not run on to its full 2400ms background deadline");
        assert.equal(supervisor.getStatus().recovery.recovering, false);
    });
}

test("unverified never-admitted worker cleanup retains exact owner and prevents another candidate", { timeout: 10_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adu-", DAEMON_SOCKET_RESERVED_BYTES);
    const releases = path.join(directory, "releases");
    await mkdir(releases);
    const stalled = publishRouterWorker(releases, "setInterval(() => {}, 1000);");
    const healthy = publishRouterWorker(releases, workerSource());
    const socket = path.join(directory, "control.sock");
    await writeFile(path.join(directory, "control-token"), TOKEN, { mode: 0o600 });
    const ingress = new RouterIngress();
    let uncertainChild: ChildProcess | undefined;
    let stopCalls = 0;
    const supervisor = new RouterIngressSupervisor({
        ingress,
        controlSocket: socket,
        releasesDirectory: releases,
        workerStartupTimeoutMs: 600,
        workerShutdownTimeoutMs: 1000,
        workerHealthCheckIntervalMs: null,
        sharedStateSocket: null,
        xacpxSocketPath: null,
        // Inject a lost physical stop/observation on the first real fixture
        // child only. Later cleanup uses the actual bounded owner.
        stopStartingChild: (child, options) => {
            stopCalls += 1;
            if (stopCalls !== 1) return didStopChild(child, options);
            uncertainChild = child;
            return Promise.resolve(false);
        }
    });
    await supervisor.listen();
    await supervisor.startInitialWorker(null);
    t.after(async () => {
        await supervisor.close();
        await removeTestDirectory(directory);
    });
    await assert.rejects(supervisor.activate("uncertain", stalled), /Worker startup cleanup is unverified/u);
    const child = uncertainChild;
    assert.ok(child?.pid);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.equal(ingress.getStatus().activeGenerationId, null);
    await assert.rejects(supervisor.activate("second", healthy), /Previous worker startup cleanup is unverified/u);
    assert.equal(stopCalls, 1, "no second candidate was started or stopped");
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    const activated = await supervisor.activate("second", healthy);
    assert.equal(activated.activeGenerationId, "second");
    assert.equal(stopCalls, 1);
});

test("an explicit activation preempts background recovery already queued behind another activation", { timeout: 12_000 }, async (t) => {
    const { releases, supervisor, attemptsPath } = await adaptiveRecoveryFixture(t, "never", 100);
    const stalled = publishRouterWorker(releases, "setInterval(() => {}, 1000);");
    const healthy = publishRouterWorker(releases, workerSource());
    // The first explicit activation consumes its unchanged normal deadline.
    // The background timer fires while that activation owns the serial queue.
    const first = assert.rejects(supervisor.activate("stalled", stalled), /Worker listener announcement timed out/u);
    const queued = await didWaitForProbe(
        {
            probe: async () => supervisor.getStatus().recovery.nextRetryAt === null,
            sleep: delay,
            intervalMs: 10
        },
        500
    );
    assert.ok(queued, "background recovery is queued behind the first activation");
    const second = supervisor.activate("operator", healthy);
    await first;
    assert.equal((await second).activeGenerationId, "operator");
    const attempts = await recoveryAttempts(attemptsPath);
    assert.equal(attempts.filter((attempt) => attempt.id.includes(".recover-")).length, 0, "preempted queued recovery never spawns a worker");
    assert.equal(supervisor.getStatus().recovery.recovering, false);
});

test("an invalid explicit activation cannot strand an interrupted background recovery", { timeout: 12_000 }, async (t) => {
    const { releases, socket, supervisor, attemptsPath, modePath } = await adaptiveRecoveryFixture(t, "never");
    const pending = await didWaitForProbe(
        {
            probe: async () => (await recoveryAttempts(attemptsPath)).some((attempt) => attempt.id.includes(".recover-")),
            sleep: delay,
            intervalMs: 10
        },
        3000
    );
    assert.ok(pending);
    const entry = publishRouterWorker(releases, workerSource());
    await assert.rejects(supervisor.activate("invalid/id", entry), /Invalid or duplicate generation ID/u);
    await writeFile(modePath, "fast");
    const recovered = await waitForStatus(socket, (status) => status.ready === true);
    assert.match(String(recovered.activeGenerationId), /\.recover-/u);
    assert.equal(supervisor.getStatus().recovery.recovering, false);
});

test("verified legacy quota releases never spawn; only the loaded ingress publication may migrate the saved selection", async (t) => {
    for (const scenario of ["legacy", "unknown", "corrupt", "wrong-initial"] as const) {
        await t.test(scenario, async () => {
            const directory = createShortTemporaryDirectory("adqo-", DAEMON_SOCKET_RESERVED_BYTES);
            const releases = path.join(directory, "releases");
            const sentinel = path.join(directory, "old-worker-spawned");
            const oldSource =
                'import { writeFileSync as recordLegacySpawn } from "node:fs";\nrecordLegacySpawn(' +
                JSON.stringify(sentinel) +
                ', "spawned");\n' +
                workerSource();
            const selected = publishRouterWorker(releases, oldSource, scenario === "unknown" ? "future-ownership" : null);
            const current = publishRouterWorker(releases, workerSource() + "\n// new ingress");
            const other = publishRouterWorker(releases, workerSource() + "\n// unrelated initial");
            const releaseName = (entry: string) => path.basename(path.dirname(path.dirname(entry)));
            if (scenario === "corrupt") {
                await makePublishedEntryWritable(selected);
                await writeFile(selected, (await readFile(selected, "utf8")) + "\n// corruption");
            }
            const socket = path.join(directory, "control.sock");
            await writeFile(path.join(directory, "control-token"), TOKEN, { mode: 0o600 });
            await writeFile(
                path.join(directory, "generations-state.json"),
                JSON.stringify({
                    selected: { id: "legacy", releaseName: releaseName(selected) }
                }),
                { mode: 0o600 }
            );
            const ingress = new RouterIngress();
            const supervisor = new RouterIngressSupervisor({
                ingress,
                controlSocket: socket,
                releasesDirectory: releases,
                loadedIngressDirectory: path.dirname(path.dirname(current)),
                workerShutdownTimeoutMs: 1000
            });
            try {
                await supervisor.listen();
                await ingress.listen(0, "127.0.0.1");
                await supervisor.startInitialWorker({ id: "current", entry: scenario === "wrong-initial" ? other : current });
                const status = await queryIngressStatus(socket, TOKEN);
                assert.ok(status);
                assert.equal(existsSync(sentinel), false, "an incompatible or corrupt release never runs any source");
                assert.equal(status.activeReleaseName, scenario === "legacy" ? releaseName(current) : null);
                assert.equal(supervisor.getStatus().recovery.recovering, false);
                if (scenario !== "legacy") {
                    const recovery = await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id: "explicit", entry: current });
                    assert.equal(recovery.status, 200, JSON.stringify(recovery.body));
                }
                const refused = await controlRequest(socket, "POST", "/v1/generations", TOKEN, { id: "old", entry: selected });
                assert.equal(refused.status, 422);
                assert.equal(existsSync(sentinel), false);
                assert.equal((await queryIngressStatus(socket, TOKEN))?.activeReleaseName, releaseName(current));
            } finally {
                ingress.server.closeAllConnections();
                await new Promise<void>((resolve) => ingress.server.close(() => resolve()));
                await supervisor.close();
                await removeTestDirectory(directory);
            }
        });
    }
});
