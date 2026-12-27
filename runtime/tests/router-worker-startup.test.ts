import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { isRecord } from "@simulatorlife/autodev-core";

import { SharedRouterStateServer } from "../src/router/shared-state-ipc.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";

const WORKER = path.resolve(import.meta.dirname, "../src/router/server.ts");
const QUOTA_AXI_SNAPSHOT = path.resolve(import.meta.dirname, "../../tests/fixtures/quota-axi-snapshot.json");

test("the real Router worker reports module progress before listener readiness", { timeout: 45_000 }, async (t) => {
    const root = createShortTemporaryDirectory("adc-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = path.join(root, "state.sock");
    const sharedState = new SharedRouterStateServer({ socketPath, stateFile: () => path.join(root, "state.json") });
    await sharedState.listen();
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        CODEX_HOME: root,
        CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
        CODEX_MODEL_ROUTER_PORT: "0",
        AUTODEV_CONTROL_API_DISABLED: "1",
        AUTODEV_ROUTER_WORKER_GENERATION: "cache-fixture",
        AUTODEV_ROUTER_SHARED_STATE_SOCKET: socketPath,
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: "none",
        AUTODEV_WORKER_XACPX_SOCKET: "",
        QUOTA_AXI_SNAPSHOT
    };
    delete environment.CODEX_ROUTER_STATE_FILE;
    const child = spawn(process.execPath, [WORKER], { env: environment, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const exited = once(child, "exit");
    let timer: ReturnType<typeof setTimeout> | undefined;
    t.after(async () => {
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        const outcome = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000).unref())]);
        if (outcome === null && child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
            await exited;
        }
        await sharedState.close();
        rmSync(root, { recursive: true, force: true });
    });
    const stages: string[] = [];
    const port = await new Promise<number>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Router worker did not announce its listener")), 35_000);
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Router worker exited before readiness")));
        child.on("message", (message: unknown) => {
            if (!isRecord(message) || message.generationId !== "cache-fixture") return;
            if (message.type === "autodev-router-worker-stage" && typeof message.stage === "string") stages.push(message.stage);
            if (message.type !== "autodev-router-worker-listening" || typeof message.port !== "number") return;
            clearTimeout(timer);
            resolve(message.port);
        });
    });
    assert.deepEqual(stages.slice(0, 3), ["module_load_started", "module_loaded", "listener_start"]);
    const response = await fetch(`http://127.0.0.1:${port}/health/readiness`, { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
});
