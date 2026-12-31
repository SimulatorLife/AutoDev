import "./support/isolate-autodev-state.ts";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { isRecord } from "@simulatorlife/autodev-core";

import { SharedRouterStateServer } from "../src/router/shared-state-ipc.ts";
import { WORKER_SETTLE_IDLE_COORDINATORS } from "../src/router/worker-retirement.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { XACPX_COORDINATOR_JOURNAL_ENV } from "../src/xacpx/coordinator-journal.ts";
import { rpcOk } from "./support/xacpx-ipc.ts";

const SOURCE = path.resolve(import.meta.dirname, "../src");

test("the real Router worker closes its idle workers when its own ingress asks", { timeout: 45_000 }, async (t) => {
    const root = realpathSync(createShortTemporaryDirectory("rwi-", DAEMON_SOCKET_RESERVED_BYTES));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    const closed = path.join(root, "closed");
    // One worker that finished its task and is kept for a follow-up.
    const preload = path.join(root, "idle-worker.mjs");
    const managerUrl = pathToFileURL(path.join(SOURCE, "xacpx/manager.ts")).href;
    writeFileSync(
        preload,
        String.raw`import { appendFileSync } from "node:fs";
import { XacpxSessionManager } from ${JSON.stringify(managerUrl)};
let isOpen = true;
XacpxSessionManager.prototype.listPinnedSessions = () => (isOpen ? [{ sessionId: "child-idle", parentSessionId: "coordinator" }] : []);
XacpxSessionManager.prototype.closeSession = async (id) => { isOpen = false; appendFileSync(${JSON.stringify(closed)}, id + "\n"); return true; };
`
    );
    const sharedState = new SharedRouterStateServer({
        socketPath: path.join(root, "state.sock"),
        stateFile: () => path.join(root, "state.json")
    });
    await sharedState.listen();
    const xacpxSocket = path.join(root, "xacpx.sock");
    const child = spawn(process.execPath, ["--import", preload, path.join(SOURCE, "router/server.ts")], {
        env: {
            ...process.env,
            CODEX_HOME: root,
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: "0",
            AUTODEV_CONTROL_API_DISABLED: "1",
            AUTODEV_ROUTER_WORKER_GENERATION: "active",
            AUTODEV_ROUTER_SHARED_STATE_SOCKET: path.join(root, "state.sock"),
            AUTODEV_WORKER_XACPX_SOCKET: xacpxSocket,
            [XACPX_COORDINATOR_JOURNAL_ENV]: path.join(root, "journals")
        },
        stdio: ["ignore", "ignore", "ignore", "ipc"]
    });
    const exited = once(child, "exit");
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
        await sharedState.close();
        rmSync(root, { recursive: true, force: true });
    });
    await new Promise<void>((resolve, reject) => {
        void exited.then(() => reject(new Error("Router worker exited before readiness")));
        child.on("message", (message: unknown) => {
            if (isRecord(message) && message.type === "autodev-router-worker-listening") resolve();
        });
    });
    await rpcOk(xacpxSocket, "coordinator.register_external", { coordinatorSession: "coordinator", workspace });

    child.send({ type: WORKER_SETTLE_IDLE_COORDINATORS, generationId: "foreign" });
    await delay(200);
    assert.equal(existsSync(closed), false, "another generation's request closes nothing here");
    child.send({ type: WORKER_SETTLE_IDLE_COORDINATORS, generationId: "active" });
    assert.ok(await didWaitForProbe({ sleep: delay, probe: async () => existsSync(closed) }, 5000));
    assert.equal(readFileSync(closed, "utf8"), "child-idle\n");
    assert.equal(child.exitCode, null);
});
