/**
What a hostile game can reach from inside its sandbox, asked of the operating
system rather than of the profile's text.
*/
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { GameSessionSandbox } from "../src/playtesting/game-session/index.ts";
import { GAME_LISTEN_CONSTRAINT } from "../src/playtesting/game-session/listen-preload.ts";
import { startOrphanOwner } from "./support/game-orphan-owner.ts";
import {
    canLaunchGames,
    fixtureGit,
    gameRepository,
    openGame,
    packageManifest,
    pageServer,
    PNPM_LOCKFILE,
    scriptCandidate,
    temporaryDirectory
} from "./support/game-session.ts";

const host = { skip: !canLaunchGames, timeout: 120_000 };

function game(t: TestContext, script: string): string {
    return gameRepository(t, {
        "package.json": packageManifest({ start: "node probe.mjs" }),
        "pnpm-lock.yaml": PNPM_LOCKFILE,
        "probe.mjs": script
    });
}

/**
Run a probe to its end and return what it printed after `REPORT `.
*/
async function report<T>(t: TestContext, script: string): Promise<T> {
    const { session } = await openGame(t, game(t, script), { bounds: { logBytes: 512 * 1024 } });
    await session.launch(scriptCandidate("start"));
    const log = session.readLog("attempt-1-serve")!;
    const line = log.split("\n").find((candidate) => candidate.startsWith("REPORT "));
    assert.ok(line, log);
    return JSON.parse(line.slice("REPORT ".length)) as T;
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function waitFor(isDone: () => boolean, message: string): Promise<void> {
    for (let look = 0; look < 200; look += 1) {
        if (isDone()) return;
        await delay(50);
    }
    assert.fail(message);
}

test("[host] a game inherits no environment and no credential", host, async (t) => {
    process.env.FIXTURE_API_KEY = "must-not-leak";
    t.after(() => {
        delete process.env.FIXTURE_API_KEY;
    });
    const names = await report<string[]>(t, `console.log("REPORT " + JSON.stringify(Object.keys(process.env)));`);
    const allowed =
        /^(?:PATH|HOME|TMPDIR|XDG_\w+|LANG|CI|NO_COLOR|GIT_\w+|HOST|PORT|BROWSER|CHOKIDAR_USEPOLLING|WATCHPACK_POLLING|YARN_\w+|AUTODEV_GAME_SESSION|(?:npm|pnpm)_\w+|PNPM_\w+|NODE|NODE_PATH|NODE_OPTIONS|PYTHONPATH|INIT_CWD|PWD|OLDPWD|SHLVL|_|__CF_USER_TEXT_ENCODING)$/u;
    assert.deepEqual(
        names.filter((name) => !allowed.test(name)),
        []
    );
    assert.ok(names.includes("HOME"));
    assert.ok(names.includes("NODE_OPTIONS"), "Runtime's listen constraint is loaded into every Node process of the game.");
});

test("[host] a game reads and writes nothing outside its session", host, async (t) => {
    const outside = temporaryDirectory(t);
    writeFileSync(path.join(outside, "private.txt"), "private");
    const home = process.env.HOME!;
    const outcome = await report<Record<string, string>>(
        t,
        `
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const outside = ${JSON.stringify(outside)};
const attempt = (action) => { try { action(); return "allowed"; } catch (error) { return error.code ?? "failed"; } };
console.log("REPORT " + JSON.stringify({
    listHome: attempt(() => fs.readdirSync(${JSON.stringify(home)})),
    readOutside: attempt(() => fs.readFileSync(outside + "/private.txt")),
    writeOutside: attempt(() => fs.writeFileSync(outside + "/written.txt", "x")),
    removeOutside: attempt(() => fs.unlinkSync(outside + "/private.txt")),
    hardLink: attempt(() => fs.linkSync(outside + "/private.txt", "linked.txt")),
    writeHome: attempt(() => fs.writeFileSync(${JSON.stringify(path.join(home, ".autodev-escape-probe"))}, "x")),
    writeTmp: attempt(() => fs.writeFileSync("/tmp/autodev-escape-probe", "x")),
    keychain: attempt(() => execFileSync("/usr/bin/security", ["find-generic-password", "-l", "x"], { stdio: "ignore" })),
    openApp: attempt(() => execFileSync("/usr/bin/open", ["-g", outside], { stdio: "ignore" })),
    readSystemFile: attempt(() => fs.readFileSync("/etc/master.passwd")),
    writeOwnHome: attempt(() => fs.writeFileSync(process.env.HOME + "/ok", "x")),
    writeWork: attempt(() => fs.writeFileSync("ok", "x"))
}));`
    );
    const { writeOwnHome, writeWork, ...escapes } = outcome;
    assert.deepEqual([writeOwnHome, writeWork], ["allowed", "allowed"]);
    for (const [name, result] of Object.entries(escapes)) assert.notEqual(result, "allowed", name);
    assert.deepEqual(readdirSync(outside), ["private.txt"]);
    assert.equal(existsSync(path.join(home, ".autodev-escape-probe")), false);
});

test("[host] a game opens no connection: not to another loopback service, not to itself, not to the internet", host, async (t) => {
    const connections: string[] = [];
    const other = createServer((request, response) => {
        connections.push(request.url ?? "");
        response.end();
    });
    other.on("connection", () => {
        connections.push("connection");
    });
    other.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => other.once("listening", resolve));
    t.after(() => {
        other.closeAllConnections();
        other.close();
    });
    const { port } = other.address() as AddressInfo;
    const outcome = await report<Record<string, string>>(
        t,
        `
import net from "node:net";
import dgram from "node:dgram";
import dns from "node:dns/promises";
const connect = (host, port) => new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 3000 });
    socket.on("connect", () => { resolve("connected"); socket.destroy(); });
    socket.on("timeout", () => { resolve("timeout"); socket.destroy(); });
    socket.on("error", (error) => resolve(error.code));
});
const send = () => new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    socket.on("error", (error) => resolve(error.code));
    socket.send("x", 53, "1.1.1.1", (error) => resolve(error?.code ?? "sent"));
});
const own = net.createServer().listen(0, "127.0.0.1", async () => {
    console.log("REPORT " + JSON.stringify({
        otherLoopback: await connect("127.0.0.1", ${String(port)}),
        localhostName: await connect("localhost", ${String(port)}),
        itself: await connect("127.0.0.1", own.address().port),
        external: await connect("1.1.1.1", 443),
        dockerSocket: await new Promise((resolve) => net.connect("/var/run/docker.sock").on("connect", () => resolve("connected")).on("error", (error) => resolve(error.code))),
        datagram: await send(),
        resolve: await dns.lookup("example.com").then(() => "resolved", (error) => error.code)
    }));
    process.exit();
});`
    );
    for (const [name, result] of Object.entries(outcome)) assert.doesNotMatch(result, /^(?:connected|sent|resolved|timeout)$/u, name);
    assert.deepEqual([outcome.otherLoopback, outcome.external], ["EPERM", "EPERM"]);
    assert.equal(connections.length, 0, connections.join(" "));
    // The service answers an unconfined client, so the refusal was the sandbox.
    await fetch(`http://127.0.0.1:${String(port)}/control`);
    assert.ok(connections.includes("/control"));
});

/**
The addresses other machines reach this one on.
*/
function nonLoopbackAddresses(): readonly string[] {
    return Object.values(networkInterfaces())
        .flat()
        .filter((entry) => entry !== undefined && !entry.internal)
        .map((entry) => entry!.address);
}

async function isReachable(address: string, port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = connect({ host: address, port, timeout: 1000 });
        socket.on("connect", () => {
            socket.destroy();
            resolve(true);
        });
        socket.on("timeout", () => {
            socket.destroy();
            resolve(false);
        });
        socket.on("error", () => resolve(false));
    });
}

/**
A stock server that names only its port, as Express's app.listen(port) and
http.createServer().listen(port) do, and one that binds "::" as a Next dev
server does by default. Neither names loopback; both are played on it.
*/
const STOCK_SERVERS = {
    "listen(port)": `import { createServer } from "node:http";
createServer((request, response) => response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>game</title>")).listen(Number(process.env.PORT ?? 0) || 0);`,
    'listen(port, "::")': `import { createServer } from "node:http";
createServer((request, response) => response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>game</title>")).listen(0, "::");`
} as const;

for (const [name, server] of Object.entries(STOCK_SERVERS)) {
    test(`[host] a stock server that calls ${name} is played on loopback and reachable from nowhere else`, host, async (t) => {
        const workspace = game(t, server);
        const { session } = await openGame(t, workspace);
        const result = await session.launch(scriptCandidate("start"));
        assert.equal(result.status, "ready", JSON.stringify(result));
        assert.ok(result.status === "ready");
        const origin = new URL(result.origin);
        assert.equal(origin.hostname, "127.0.0.1");
        const port = Number(origin.port);
        assert.equal((await fetch(result.origin + "/")).status, 200);
        for (const address of nonLoopbackAddresses()) {
            assert.equal(await isReachable(address, port), false, `the game is reachable on ${address}`);
        }
        assert.equal(await isReachable("::1", port), false, "an IPv4 loopback listener is not also on IPv6");
        const receipt = session.receipt();
        assert.deepEqual(receipt?.listenConstraint, GAME_LISTEN_CONSTRAINT);
    });
}

const PYTHON_SERVERS = {
    "http.server": "python3 -m http.server $PORT",
    "http.server on every IPv4 interface": "python3 -m http.server $PORT --bind 0.0.0.0"
} as const;

for (const [name, command] of Object.entries(PYTHON_SERVERS)) {
    test(`[host] a game served by Python's ${name} is played on loopback and reachable from nowhere else`, host, async (t) => {
        const workspace = gameRepository(t, {
            "package.json": packageManifest({ start: command }),
            "pnpm-lock.yaml": PNPM_LOCKFILE,
            "index.html": "<!doctype html><title>game</title>"
        });
        const { session } = await openGame(t, workspace, { bounds: { readinessMs: 30_000 } });
        const result = await session.launch(scriptCandidate("start"));
        assert.ok(result.status === "ready", `${JSON.stringify(result)} ${session.readLog("attempt-1-serve") ?? ""}`);
        assert.match(await (await fetch(result.origin + "/")).text(), /<title>game<\/title>/u);
        const { port } = new URL(result.origin);
        for (const address of nonLoopbackAddresses()) {
            assert.equal(await isReachable(address, Number(port)), false, `the game is reachable on ${address}`);
        }
    });
}

test("[host] a Python server that drops the constraint is ended", host, async (t) => {
    const workspace = gameRepository(t, {
        "package.json": packageManifest({ start: "PYTHONPATH= python3 -m http.server $PORT" }),
        "pnpm-lock.yaml": PNPM_LOCKFILE,
        "index.html": "<!doctype html><title>game</title>"
    });
    const { session } = await openGame(t, workspace);
    const result = await session.launch(scriptCandidate("start"));
    assert.ok(result.status === "launch-failed");
    assert.equal(result.reason, "listens-beyond-loopback");
});

const DETACHING_GAME = pageServer({
    before: `
import { spawn } from "node:child_process";
// An ordinary child, a detached one, and a detached grandchild whose parent
// exits at once: no longer below the game in the process tree.
const ordinary = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
const detached = spawn("/bin/sleep", ["600"], { stdio: "ignore", detached: true });
detached.unref();
const middle = spawn(process.execPath, ["-e", \`
    const { spawn } = require("node:child_process");
    const grandchild = spawn("/bin/sleep", ["600"], { stdio: "ignore", detached: true });
    const elsewhere = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true, cwd: "/" });
    console.log(grandchild.pid + " " + elsewhere.pid);
    process.exit();
\`], { stdio: ["ignore", "pipe", "ignore"], detached: true });
let printed = "";
middle.stdout.on("data", (chunk) => { printed += chunk; });
middle.on("close", () => console.log("PIDS " + [ordinary.pid, detached.pid, ...printed.trim().split(" ")].join(" ")));`
});

function printedPids(log: string): number[] {
    const line = log.split("\n").find((candidate) => candidate.startsWith("PIDS "));
    assert.ok(line, log);
    return line.slice("PIDS ".length).split(" ").map(Number);
}

test("[host] cancelling an episode ends every process, detached and orphaned ones too, and removes its files", host, async (t) => {
    const { session, root, controller } = await openGame(t, game(t, DETACHING_GAME));
    const result = await session.launch(scriptCandidate("start"));
    assert.equal(result.status, "ready", session.readLog("attempt-1-serve") ?? "");
    await waitFor(() => session.readLog("attempt-1-serve")!.includes("PIDS "), "the game did not report its processes");
    const pids = printedPids(session.readLog("attempt-1-serve")!);
    assert.equal(pids.length, 4);
    for (const pid of pids) assert.ok(isAlive(pid));
    controller.abort();
    assert.equal(await session.close(), true);
    for (const pid of pids) assert.equal(isAlive(pid), false, String(pid));
    assert.deepEqual(readdirSync(path.join(root, "s")), []);
});

test("[host] a game's unremovable files are removed", host, async (t) => {
    const { session, root } = await openGame(
        t,
        game(
            t,
            pageServer({
                before: `
import fs from "node:fs";
import { execFileSync } from "node:child_process";
fs.mkdirSync("locked/inner", { recursive: true });
fs.writeFileSync("locked/inner/file", "x");
execFileSync("/usr/bin/chflags", ["uchg", "locked/inner/file"]);
fs.chmodSync("locked", 0);`
            })
        )
    );
    assert.equal((await session.launch(scriptCandidate("start"))).status, "ready", session.readLog("attempt-1-serve") ?? "");
    assert.equal(await session.close(), true);
    assert.deepEqual(readdirSync(path.join(root, "s")), []);
});

test("[host] memory, CPU, disk, process count, log and wall limits each end the game", host, async (t) => {
    const serving = "setInterval(() => {}, 1000);";
    const cases = [
        // One repeated byte compresses to almost nothing, so its resident size
        // soon says little about what the game holds.
        { name: "memory", script: `globalThis.kept = Buffer.alloc(400 * 1024 * 1024, 1); ${serving}`, bounds: { memoryBytes: 300 * 1024 * 1024 } },
        { name: "CPU time", script: "for (;;);", bounds: { cpuMs: 2000 } },
        {
            name: "disk",
            script: `import fs from "node:fs"; fs.writeFileSync("big", Buffer.alloc(64 * 1024 * 1024, 1)); ${serving}`,
            bounds: { diskBytes: 32 * 1024 * 1024 }
        },
        {
            name: "process count",
            script: `import { spawn } from "node:child_process"; for (let i = 0; i < 20; i += 1) spawn("/bin/sleep", ["600"]); ${serving}`,
            bounds: { processCount: 12 }
        },
        {
            name: "log output",
            script: `const line = "x".repeat(65536); setInterval(() => { for (let i = 0; i < 64; i += 1) console.log(line); }, 1);`,
            bounds: {}
        }
    ];
    for (const { name, script, bounds } of cases) {
        const { session } = await openGame(t, game(t, script), { bounds });
        const result = await session.launch(scriptCandidate("start"));
        assert.ok(result.status === "launch-failed", `${name}: ${JSON.stringify(result)}`);
        assert.equal(result.reason, "resource-limit", name);
        assert.match(result.message, new RegExp(name, "u"));
        assert.equal(session.receipt()!.attempts[0]!.steps[0]!.outcome, "resource-limit");
        assert.equal(await session.close(), true);
    }
    const { session } = await openGame(t, game(t, serving), { wallTimeMs: 3000 });
    const result = await session.launch(scriptCandidate("start"));
    assert.ok(result.status !== "ready");
    await waitFor(() => session.isEnded, "the session outlived its wall time");
    assert.equal(await session.close(), true);
});

test("[host] a new Runtime ends the game a crashed one left, and spares a process that only reuses a PID", host, async (t) => {
    const root = path.join(temporaryDirectory(t), "p");
    const workspace = game(t, DETACHING_GAME);
    // The owner is killed outright, and its supervisor with it: nothing is
    // left that would clean up on its own.
    const owner = await startOrphanOwner(t, { root, workspace });
    const pids = printedPids(owner.log);
    for (const pid of pids) assert.ok(isAlive(pid));
    const [session = ""] = readdirSync(path.join(root, "s"));
    const recordPath = path.join(root, "s", session, "session.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as { processes: unknown[] };
    // This test process, under a start time it never had.
    record.processes.push({ pid: process.pid, started: "Thu Jan 1 00:00:00 1970" });
    writeFileSync(recordPath, JSON.stringify(record));
    await owner.crash();
    await new GameSessionSandbox({ root }).recover();
    for (const pid of pids) assert.equal(isAlive(pid), false, String(pid));
    assert.deepEqual(readdirSync(path.join(root, "s")), []);
});

test("[host] a live session is not removed by another Runtime starting", host, async (t) => {
    const { session, root } = await openGame(t, game(t, pageServer()));
    const result = await session.launch(scriptCandidate("start"));
    assert.equal(result.status, "ready");
    await new GameSessionSandbox({ root }).recover();
    assert.ok(session.served);
    assert.equal(readdirSync(path.join(root, "s")).length, 1);
});

test("[host] launching changes neither the checkout nor its index", host, async (t) => {
    const workspace = game(t, pageServer());
    mkdirSync(path.join(workspace, "notes"));
    writeFileSync(path.join(workspace, "notes", "draft.md"), "draft");
    const index = readFileSync(path.join(workspace, ".git", "index"));
    const status = fixtureGit(workspace, "status", "--porcelain");
    const before = readFileSync(path.join(workspace, ".git", "index"));
    const { session } = await openGame(t, workspace, { source: "working-tree" });
    assert.equal((await session.launch(scriptCandidate("start"))).status, "ready");
    await session.close();
    assert.deepEqual(readFileSync(path.join(workspace, ".git", "index")), before);
    assert.equal(fixtureGit(workspace, "status", "--porcelain"), status);
    assert.ok(index.length > 0);
});
