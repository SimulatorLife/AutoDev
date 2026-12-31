import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import test from "node:test";

import { isRecord } from "@simulatorlife/autodev-core";

import { SharedRouterStateServer } from "../src/router/shared-state-ipc.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { compileCacheEntries } from "./support/compile-cache.ts";

const WORKER = path.resolve(import.meta.dirname, "../src/router/server.ts");
const QUOTA_AXI_SNAPSHOT = path.resolve(import.meta.dirname, "../../tests/fixtures/quota-axi-snapshot.json");

function startCpuPressure(): ReturnType<typeof spawn> {
    const environment: NodeJS.ProcessEnv = { ...process.env };
    delete environment.NODE_COMPILE_CACHE;
    delete environment.NODE_OPTIONS;
    return spawn(
        process.execPath,
        ["-e", "setInterval(() => { const until = Date.now() + 25; while (Date.now() < until) {} }, 30); process.stdout.write('ready');"],
        { env: environment, stdio: ["ignore", "pipe", "ignore"] }
    );
}

async function canRetireWorker(child: ReturnType<typeof spawn>, generationId: string): Promise<boolean> {
    const nonce = randomUUID();
    return new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => {
            child.off("message", onMessage);
            reject(new Error("Worker retirement probe did not settle"));
        }, 3000);
        const onMessage = (message: unknown): void => {
            if (
                !isRecord(message) ||
                message.type !== "autodev-router-worker-retirement-result" ||
                message.generationId !== generationId ||
                message.nonce !== nonce ||
                typeof message.quiescent !== "boolean"
            )
                return;
            clearTimeout(timer);
            child.off("message", onMessage);
            resolve(message.quiescent);
        };
        child.on("message", onMessage);
        // An unrelated generation must not close or attest this worker.
        child.send({ type: "autodev-router-worker-retirement-probe", generationId: generationId + "-foreign", nonce });
        child.send({ type: "autodev-router-worker-retirement-probe", generationId, nonce });
    });
}

async function verifyWorkerRetirementFence(child: ReturnType<typeof spawn>, generationId: string, port: number): Promise<void> {
    // The real ACP HTTP handler is already admitted and awaits its body.
    // Expect/Continue gives a transport acknowledgement before sending the
    // deliberately invalid payload; no provider can be executed.
    const open = request({
        hostname: "127.0.0.1",
        port,
        path: "/v1/acp/sessions",
        method: "POST",
        headers: { expect: "100-continue", "content-type": "application/json", "content-length": "1" }
    });
    const continued = once(open, "continue");
    const returned = once(open, "response");
    try {
        open.flushHeaders();
        await continued;
        assert.equal(await canRetireWorker(child, generationId), false, "a directly admitted partial HTTP request prevents the fence");
        open.end("{");
        const [response] = await returned;
        assert.equal(response.statusCode, 400);
        response.resume();
        await once(response, "end");
        assert.equal(await canRetireWorker(child, generationId), true, "only actual settlement can close admission");
        const refusal = await fetch(`http://127.0.0.1:${port}/v1/acp/sessions`, { signal: AbortSignal.timeout(3000) });
        assert.equal(refusal.status, 503);
        const payload: unknown = await refusal.json();
        assert.ok(isRecord(payload) && isRecord(payload.error));
        assert.equal(payload.error.code, "router_draining");
    } finally {
        open.destroy();
    }
}

test("the real Router worker reuses its compile cache on cold and warm launches", { timeout: 45_000 }, async (t) => {
    const root = createShortTemporaryDirectory("adc-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = path.join(root, "state.sock");
    const cacheDirectory = path.join(root, "compile-cache");
    mkdirSync(cacheDirectory);
    const sharedState = new SharedRouterStateServer({ socketPath, stateFile: () => path.join(root, "state.json") });
    await sharedState.listen();
    const workers: Array<{ child: ReturnType<typeof spawn>; exited: Promise<unknown> }> = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    t.after(async () => {
        clearTimeout(timer);
        for (const { child, exited } of workers) {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
            const outcome = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000).unref())]);
            if (outcome !== null || child.exitCode !== null || child.signalCode !== null) {
                continue;
            }

            child.kill("SIGKILL");
            await exited;
        }
        await sharedState.close();
        rmSync(root, { recursive: true, force: true });
    });

    const startupMilliseconds: number[] = [];
    const cacheEntryCounts: number[] = [];
    const cpuPressure = process.env.AUTODEV_ROUTER_STARTUP_TEST_PRESSURE === "1" ? startCpuPressure() : undefined;
    const cpuPressureExited = cpuPressure ? once(cpuPressure, "exit") : undefined;
    t.after(async () => {
        if (!cpuPressure || !cpuPressureExited) return;
        if (cpuPressure.exitCode === null && cpuPressure.signalCode === null) cpuPressure.kill("SIGTERM");
        const outcome = await Promise.race([cpuPressureExited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000).unref())]);
        if (outcome !== null || cpuPressure.exitCode !== null || cpuPressure.signalCode !== null) return;
        cpuPressure.kill("SIGKILL");
        await cpuPressureExited;
    });
    if (cpuPressure) {
        assert.ok(cpuPressure.stdout);
        await once(cpuPressure.stdout, "data");
    }

    for (const generationId of ["cold", "warm"]) {
        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            CODEX_HOME: root,
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: "0",
            AUTODEV_CONTROL_API_DISABLED: "1",
            AUTODEV_ROUTER_WORKER_GENERATION: generationId,
            AUTODEV_ROUTER_SHARED_STATE_SOCKET: socketPath,
            AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
            AUTODEV_WORKER_XACPX_SOCKET: "",
            TMPDIR: cacheDirectory,
            TMP: cacheDirectory,
            TEMP: cacheDirectory,
            QUOTA_AXI_SNAPSHOT
        };
        delete environment.CODEX_ROUTER_STATE_FILE;
        delete environment.NODE_COMPILE_CACHE;
        delete environment.NODE_OPTIONS;
        const startedAt = performance.now();
        const child = spawn(process.execPath, [WORKER], { env: environment, stdio: ["ignore", "ignore", "ignore", "ipc"] });
        const exited = once(child, "exit");
        workers.push({ child, exited });
        const stages: string[] = [];
        const port = await new Promise<number>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Router worker ${generationId} did not announce its listener`)), 35_000);
            child.once("error", reject);
            child.once("exit", () => reject(new Error(`Router worker ${generationId} exited before readiness`)));
            child.on("message", (message: unknown) => {
                if (!isRecord(message) || message.generationId !== generationId) return;
                if (message.type === "autodev-router-worker-stage" && typeof message.stage === "string") stages.push(message.stage);
                if (message.type !== "autodev-router-worker-listening" || typeof message.port !== "number") return;
                clearTimeout(timer);
                resolve(message.port);
            });
        });
        startupMilliseconds.push(performance.now() - startedAt);
        if (cpuPressure) assert.equal(cpuPressure.exitCode, null, "CPU pressure stays active through both launches");
        assert.deepEqual(stages.slice(0, 3), ["module_load_started", "module_loaded", "listener_start"]);
        const response = await fetch(`http://127.0.0.1:${port}/health/readiness`, { signal: AbortSignal.timeout(3000) });
        assert.equal(response.status, 200);
        await response.arrayBuffer();
        if (generationId === "cold") {
            await verifyWorkerRetirementFence(child, generationId, port);
        } else if (generationId === "warm") {
            // Losing the authoritative shared-state connection must fence new
            // admission without making a healthy process look crashed or
            // cancelling its already-admitted work. No live install is touched.
            await sharedState.close();
            const deadline = Date.now() + 3000;
            let unavailable = await fetch(`http://127.0.0.1:${port}/health/readiness`, { signal: AbortSignal.timeout(3000) });
            while (unavailable.status === 200 && Date.now() < deadline) {
                await unavailable.arrayBuffer();
                await new Promise<void>((resolve) => setTimeout(resolve, 30));
                unavailable = await fetch(`http://127.0.0.1:${port}/health/readiness`, { signal: AbortSignal.timeout(3000) });
            }
            assert.equal(unavailable.status, 503, "disconnected worker cannot honestly advertise readiness");
            const payload: unknown = await unavailable.json();
            assert.ok(isRecord(payload) && isRecord(payload.error));
            assert.equal(payload.error.code, "router_shared_state_unavailable");
            const live = await fetch(`http://127.0.0.1:${port}/health/liveliness`, { signal: AbortSignal.timeout(3000) });
            assert.equal(live.status, 200, "a disconnected authority is not a dead process");
        }

        child.kill("SIGTERM");
        await exited;
        const cacheEntries = compileCacheEntries(cacheDirectory);
        cacheEntryCounts.push(cacheEntries.length);
        assert.ok(cacheEntries.length > 0, `the ${generationId} Router worker compiles through the shared cache`);
    }

    t.diagnostic(
        `Router worker readiness ${cpuPressure ? "under CPU pressure" : "without CPU pressure"} (cold/warm): ${startupMilliseconds.map((duration) => duration.toFixed(1)).join(" ms / ")} ms; cache entries: ${cacheEntryCounts.join(" / ")}`
    );
});
