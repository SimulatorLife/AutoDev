import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { ensureIngressControlSecret, ingressControlSocketPath, ingressSocketDirectory } from "../src/platform/install-state.ts";
import { didWaitForProbe } from "../src/shared/bounded-wait.ts";
import { queryIngressStatus, readIngressControlSecret } from "../src/shared/router-ingress-client.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { removeTestDirectory } from "./support/router-ingress-process.ts";
import { publishRouterWorker } from "./support/router-worker-release.ts";

const ingressEntry = fileURLToPath(new URL("../src/router/ingress-main.ts", import.meta.url));

function ingressEnvironment(home: string) {
    return {
        HOME: home,
        CODEX_HOME: home,
        CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
        CODEX_MODEL_ROUTER_PORT: "0",
        AUTODEV_ROUTER_RELEASES_DIRECTORY: home,
        AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET: ingressControlSocketPath(home),
        AUTODEV_XACPX_ORCHESTRATION_SOCKET: path.join(home, "xacpx.sock")
    };
}

async function stopIngress(child: ChildProcess, signal: NodeJS.Signals) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill(signal);
    const force = setTimeout(() => child.kill("SIGKILL"), 3000);
    try {
        await exited;
    } finally {
        clearTimeout(force);
    }
}

test("live secret rotation preserves socket ownership and survives an ingress crash", { timeout: 30_000 }, async (t) => {
    const home = createShortTemporaryDirectory("adio-", DAEMON_SOCKET_RESERVED_BYTES);
    t.after(() => rm(home, { recursive: true, force: true }));
    const initial = await ensureIngressControlSecret(home);
    const environment = ingressEnvironment(home);
    const controlSocket = environment.AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET;
    const sockets = [controlSocket, path.join(ingressSocketDirectory(home), "shared-state.sock"), environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET];
    const start = () =>
        spawn(process.execPath, [ingressEntry], {
            env: environment,
            stdio: "ignore"
        });
    const observe = (controlToken: string) =>
        didWaitForProbe(
            {
                sleep: delay,
                probe: async () => (await queryIngressStatus(controlSocket, controlToken, 1000)) !== null
            },
            7500
        );

    const owner = start();
    try {
        assert.ok(await observe(initial.token), "the ingress acquired its control socket");
        const original = await Promise.all(sockets.map((socket) => stat(socket)));
        const contender = spawnSync(process.execPath, [ingressEntry], {
            env: environment,
            encoding: "utf8",
            timeout: 4000
        });
        const occupied = await Promise.all(sockets.map((socket) => stat(socket)));
        assert.deepEqual(
            occupied.map(({ ino }) => ino),
            original.map(({ ino }) => ino),
            "the rejected process leaves all live socket identities intact"
        );
        assert.ifError(contender.error);
        assert.equal(contender.status, 1, contender.stderr);
        assert.match(contender.stderr, /socket already has an owner/u);
        assert.ok(await queryIngressStatus(controlSocket, initial.token));

        const rotated = await ensureIngressControlSecret(home, { rotate: true });
        assert.equal(rotated.rotated, true);
        assert.notEqual(rotated.token, initial.token);
        assert.equal(await queryIngressStatus(controlSocket, initial.token), null);
        assert.ok(await queryIngressStatus(controlSocket, rotated.token));
        assert.deepEqual(
            (await Promise.all(sockets.map((socket) => stat(socket)))).map(({ ino }) => ino),
            original.map(({ ino }) => ino),
            "rotation leaves the serving ingress and its sockets in place"
        );

        await stopIngress(owner, "SIGKILL");
        for (const socket of sockets) {
            assert.ok((await stat(socket)).isSocket(), "forced exit leaves a socket");
        }

        const replacement = start();
        try {
            assert.ok(await observe(rotated.token), "the replacement accepts the persisted token");
            assert.equal(await queryIngressStatus(controlSocket, initial.token), null);
            for (const socket of sockets) {
                assert.ok((await stat(socket)).isSocket());
            }
        } finally {
            await stopIngress(replacement, "SIGTERM");
        }
        for (const socket of sockets) {
            await assert.rejects(stat(socket), { code: "ENOENT" });
        }
    } finally {
        await stopIngress(owner, "SIGTERM");
    }
});

test("a stop during startup cancels the starting worker and removes every socket", { timeout: 30_000 }, async (t) => {
    const home = createShortTemporaryDirectory("adio-", DAEMON_SOCKET_RESERVED_BYTES);
    const { token } = await ensureIngressControlSecret(home);
    // A worker that says it has started and then never becomes ready.
    const started = path.join(home, "worker.pid");
    const entry = publishRouterWorker(
        home,
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => {}, 1000);`
    );
    const environment = {
        ...ingressEnvironment(home),
        AUTODEV_ROUTER_INITIAL_GENERATION_ID: "never-ready",
        AUTODEV_ROUTER_INITIAL_WORKER_ENTRY: entry,
        AUTODEV_ROUTER_INGRESS_WORKER_SHUTDOWN_MS: "1000"
    };
    const controlSocket = environment.AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET;
    const owner = spawn(process.execPath, [ingressEntry], { env: environment, stdio: "ignore" });
    t.after(() => stopIngress(owner, "SIGKILL"));
    t.after(() => removeTestDirectory(home));
    const isStarting = await didWaitForProbe({ sleep: delay, probe: () => Promise.resolve(existsSync(started)) }, 15_000);
    assert.ok(isStarting, "the first worker is starting");
    assert.equal(await queryIngressStatus(controlSocket, token, 1000), null, "the ingress is not serving yet");

    const exited = once(owner, "exit");
    owner.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null], "it closes itself instead of dying to the signal");
    const sockets = [controlSocket, path.join(ingressSocketDirectory(home), "shared-state.sock"), environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET];
    for (const socket of sockets) assert.equal(existsSync(socket), false, socket);
    const worker = Number(readFileSync(started, "utf8"));
    assert.throws(() => process.kill(worker, 0), { code: "ESRCH" }, "no worker outlives its ingress");
});

test("a busy external XACPX socket is preserved when ingress startup rolls back", async (t) => {
    const home = createShortTemporaryDirectory("adio-", DAEMON_SOCKET_RESERVED_BYTES);
    t.after(() => rm(home, { recursive: true, force: true }));
    await ensureIngressControlSecret(home);
    const environment = ingressEnvironment(home);
    const xacpxSocket = environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET;
    const external = createServer();
    external.listen(xacpxSocket);
    await once(external, "listening");
    try {
        const original = await stat(xacpxSocket);
        const failed = spawnSync(process.execPath, [ingressEntry], {
            env: environment,
            encoding: "utf8",
            timeout: 4000
        });
        assert.ifError(failed.error);
        assert.equal(failed.status, 1, failed.stderr);
        assert.match(failed.stderr, /socket already has a listener/u);
        assert.equal((await stat(xacpxSocket)).ino, original.ino);
        await assert.rejects(stat(environment.AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET), {
            code: "ENOENT"
        });
        const sharedStateSocket = path.join(ingressSocketDirectory(home), "shared-state.sock");
        await assert.rejects(stat(sharedStateSocket), {
            code: "ENOENT"
        });
    } finally {
        external.close();
        await once(external, "close");
    }
});

test("offline rotation refuses to replace the secret of a listener without the socket lock", async (t) => {
    const home = createShortTemporaryDirectory("adio-", DAEMON_SOCKET_RESERVED_BYTES);
    t.after(() => rm(home, { recursive: true, force: true }));
    const initial = await ensureIngressControlSecret(home);
    const socket = ingressControlSocketPath(home);
    const external = createServer((connection) => connection.end());
    external.listen(socket);
    await once(external, "listening");
    try {
        await assert.rejects(ensureIngressControlSecret(home, { rotate: true }), /socket already has a listener/u);
        assert.equal(readIngressControlSecret(home), initial.token);
        assert.ok((await stat(socket)).isSocket());
    } finally {
        external.close();
        await once(external, "close");
    }
});

async function sendAndDisconnect(socketPath: string, payload: string): Promise<void> {
    await new Promise<void>((resolve) => {
        const client = createConnection(socketPath);
        client.on("error", () => undefined);
        client.once("connect", () => {
            client.write(payload, () => {
                client.destroy();
                resolve();
            });
        });
    });
}

async function readSingleJsonLine(socketPath: string, payload: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const client = createConnection(socketPath);
        let buffer = "";
        const timer = setTimeout(() => {
            client.destroy();
            reject(new Error(`Timed out waiting for JSON line from ${socketPath}`));
        }, 3000);
        client.setEncoding("utf8");
        client.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
        client.once("connect", () => {
            client.write(payload);
        });
        client.on("data", (chunk: string) => {
            buffer += chunk;
            const newlineIndex = buffer.indexOf("\n");
            if (newlineIndex === -1) return;
            clearTimeout(timer);
            const line = buffer.slice(0, newlineIndex).trim();
            client.destroy();
            resolve(JSON.parse(line) as Record<string, unknown>);
        });
    });
}

test("abruptly closing an XACPX orchestration client socket does not crash the Router ingress supervisor", { timeout: 15_000 }, async (t) => {
    const home = createShortTemporaryDirectory("adio-", DAEMON_SOCKET_RESERVED_BYTES);
    t.after(() => rm(home, { recursive: true, force: true }));
    const secret = await ensureIngressControlSecret(home);
    const environment = ingressEnvironment(home);
    const controlSocket = environment.AUTODEV_ROUTER_INGRESS_CONTROL_SOCKET;
    const xacpxSocket = environment.AUTODEV_XACPX_ORCHESTRATION_SOCKET;
    const ingress = spawn(process.execPath, [ingressEntry], {
        env: environment,
        stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    ingress.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
    });
    try {
        const ready = await didWaitForProbe(
            {
                sleep: delay,
                probe: async () => (await queryIngressStatus(controlSocket, secret.token, 1000)) !== null
            },
            7500
        );
        assert.ok(ready, `ingress did not become ready: ${stderr}`);

        const burst = '{"id":"drop-1","method":"task.watch","params":{}}\n'.repeat(5);
        for (let attempt = 0; attempt < 5; attempt += 1) {
            await sendAndDisconnect(xacpxSocket, burst);
        }
        await delay(100);

        assert.equal(ingress.exitCode, null, `ingress exited after client disconnect: ${stderr}`);
        assert.ok(await queryIngressStatus(controlSocket, secret.token, 1000), "ingress control API still answers after client disconnect");

        const reply = await readSingleJsonLine(xacpxSocket, '{"id":"after-drop","method":"task.watch","params":{}}\n');
        assert.equal(reply.id, "after-drop");
        assert.equal(reply.ok, false);
    } finally {
        await stopIngress(ingress, "SIGTERM");
    }
});

test("abruptly closing a client socket does not crash the XACPX orchestration IPC server", { timeout: 15_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adioi-", DAEMON_SOCKET_RESERVED_BYTES);
    t.after(() => rm(directory, { recursive: true, force: true }));
    const socketPath = path.join(directory, "orch.sock");
    const moduleUrl = new URL("../src/xacpx/orchestration-ipc.ts", import.meta.url).href;
    const script = [
        `import { startXacpxOrchestrationIpcServer } from ${JSON.stringify(moduleUrl)};`,
        `const server = await startXacpxOrchestrationIpcServer({ socketPath: ${JSON.stringify(socketPath)}, manager: {} });`,
        String.raw`process.stdout.write("READY\n");`,
        'process.once("SIGTERM", async () => { await server.close(); process.exit(0); });'
    ].join("\n");
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
    });
    try {
        await new Promise<void>((resolve, reject) => {
            child.stdout?.on("data", (chunk: Buffer) => {
                if (chunk.toString("utf8").includes("READY")) resolve();
            });
            child.once("exit", (code) => {
                reject(new Error(`orchestration IPC server exited early (${code}): ${stderr}`));
            });
        });

        const burst = '{"id":"drop-1","method":"unknown.method","params":{}}\n'.repeat(5);
        for (let attempt = 0; attempt < 5; attempt += 1) {
            await sendAndDisconnect(socketPath, burst);
        }
        await delay(100);

        assert.equal(child.exitCode, null, `orchestration IPC server exited after client disconnect: ${stderr}`);

        const reply = await readSingleJsonLine(socketPath, '{"id":"after-drop","method":"unknown.method","params":{}}\n');
        assert.equal(reply.id, "after-drop");
        assert.equal(reply.ok, false);
    } finally {
        await stopIngress(child, "SIGTERM");
    }
});

test("XacpxOrchestrationSocketRouter survives a client disconnect while forwarding a worker reply", { timeout: 15_000 }, async (t) => {
    const directory = createShortTemporaryDirectory("adixp-", DAEMON_SOCKET_RESERVED_BYTES);
    t.after(() => rm(directory, { recursive: true, force: true }));
    const publicSocket = path.join(directory, "public.sock");
    const workerSocket = path.join(directory, "worker.sock");
    const proxyModuleUrl = new URL("../src/router/xacpx-ipc-proxy.ts", import.meta.url).href;
    const worker = createServer((socket) => {
        socket.on("error", () => undefined);
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
            buffer += chunk;
            const newlineIndex = buffer.indexOf("\n");
            if (newlineIndex === -1) return;
            const request = JSON.parse(buffer.slice(0, newlineIndex)) as {
                id: string;
            };
            if (!socket.destroyed && !socket.writableEnded && socket.writable) {
                socket.write(`${JSON.stringify({ id: request.id, ok: true, result: { label: "café" } })}\n`);
            }
        });
    });
    worker.listen(workerSocket);
    await once(worker, "listening");

    const script = [
        `import { XacpxOrchestrationSocketRouter } from ${JSON.stringify(proxyModuleUrl)};`,
        `const router = new XacpxOrchestrationSocketRouter(${JSON.stringify(publicSocket)}, () => ({ generationId: "gen-1", signal: new AbortController().signal, finish: () => undefined }));`,
        `router.registerGeneration("gen-1", ${JSON.stringify(workerSocket)});`,
        "await router.listen();",
        String.raw`process.stdout.write("READY\n");`,
        'process.once("SIGTERM", async () => { await router.close(); process.exit(0); });'
    ].join("\n");
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
    });
    try {
        await new Promise<void>((resolve, reject) => {
            child.stdout?.on("data", (chunk: Buffer) => {
                if (chunk.toString("utf8").includes("READY")) resolve();
            });
            child.once("exit", (code) => {
                reject(new Error(`proxy exited early (${code}): ${stderr}`));
            });
        });

        const burst = '{"id":"fwd-drop","method":"task.watch","params":{}}\n'.repeat(5);
        for (let attempt = 0; attempt < 5; attempt += 1) {
            await sendAndDisconnect(publicSocket, burst);
        }
        await delay(100);

        assert.equal(child.exitCode, null, `proxy exited while forwarding replies: ${stderr}`);

        const reply = await readSingleJsonLine(publicSocket, '{"id":"after-fwd-drop","method":"task.watch","params":{}}\n');
        assert.equal(reply.id, "after-fwd-drop");
        assert.equal(reply.ok, true);
        assert.deepEqual(reply.result, { label: "café" });
    } finally {
        await stopIngress(child, "SIGTERM");
        worker.close();
        await once(worker, "close");
    }
});
