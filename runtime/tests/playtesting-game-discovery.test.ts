/**
The facts Runtime offers for launch discovery, and how it reads a started
process and serves files.
*/
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { symlinkSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { gameSandboxAvailability } from "../src/playtesting/game-session/index.ts";
import { readGameLaunchDeclarations } from "../src/playtesting/game-session/launch-declarations.ts";
import { announcedAddresses, gameAddressCandidates, probeHtml } from "../src/playtesting/game-session/readiness.ts";
import { inspectHost, SESSION_MARKER_ENV, type SessionListener, SessionProcesses } from "../src/playtesting/game-session/session-processes.ts";
import { openGameFileServer } from "../src/playtesting/game-session/static-server.ts";
import { type FixtureFiles, packageManifest, temporaryDirectory, writeFixtureFiles } from "./support/game-session.ts";

// The escape character a terminal program's colours start with.
const ESCAPE = "\u{1B}";

function declarations(t: TestContext, files: FixtureFiles) {
    const tree = temporaryDirectory(t);
    writeFixtureFiles(tree, files);
    return readGameLaunchDeclarations({ tree, paths: Object.keys(files).toSorted(compareStrings) });
}

test("declarations list packages, scripts, documents and contributor docs without choosing one", async (t) => {
    const declared = await declarations(t, {
        "README.md": "",
        "index.html": "",
        "package.json": packageManifest({ dev: "vite", test: "x" }, { dependencies: { a: "1" } }),
        "pnpm-lock.yaml": "",
        "packages/game/package.json": packageManifest({ start: "node ." }),
        "tools/package.json": "{ broken"
    });
    assert.deepEqual(
        declared.packages.map((entry) => [entry.path, Object.keys(entry.scripts), entry.declaresDependencies]),
        [
            [".", ["dev", "test"], true],
            ["packages/game", ["start"], false]
        ]
    );
    assert.deepEqual(declared.packages[1]!.packageManager, { status: "resolved", name: "pnpm", root: ".", lockfile: "pnpm-lock.yaml" });
    assert.deepEqual(declared.unreadableManifests, ["tools/package.json"]);
    assert.deepEqual([declared.htmlDocuments, declared.contributorDocuments, declared.truncated], [["index.html"], ["README.md"], false]);
});

test("the package manager comes from the nearest lockfile and the packageManager field", async (t) => {
    const detect = async (files: FixtureFiles, field?: string) => {
        const declared = await declarations(t, {
            "package.json": packageManifest({}, field === undefined ? {} : { packageManager: field }),
            ...files
        });
        const { packageManager } = declared.packages.at(-1)!;
        return packageManager.status === "resolved" ? packageManager.name : packageManager.status;
    };
    assert.equal(await detect({ "package-lock.json": "" }), "npm");
    assert.equal(await detect({ "yarn.lock": "" }), "yarn");
    assert.equal(await detect({ "bun.lockb": "" }), "bun");
    assert.equal(await detect({}, "yarn@4.1.0"), "yarn");
    assert.equal(await detect({}), "undetermined");
    assert.equal(await detect({}, "exotic@1"), "undetermined");
    assert.equal(await detect({ "yarn.lock": "", "pnpm-lock.yaml": "" }), "ambiguous");
    assert.equal(await detect({ "yarn.lock": "", "pnpm-lock.yaml": "" }, "pnpm@10.0.0"), "pnpm");
    assert.equal(await detect({ "yarn.lock": "" }, "pnpm@10.0.0"), "ambiguous");
    // A package with its own lockfile is its own installation root.
    assert.equal(await detect({ "pnpm-lock.yaml": "", "game/package.json": packageManifest({}), "game/package-lock.json": "" }), "npm");
});

test("an address counts only when a loopback socket of the game matches it", () => {
    const announced = announcedAddresses(
        `Network: http://192.168.1.4:5173/\n${ESCAPE}[32mLocal${ESCAPE}[0m: http://localhost:${ESCAPE}[1m5173${ESCAPE}[22m/play/\n`
    );
    assert.deepEqual(announced, [{ port: 5173, path: "/play/" }]);
    const listeners: readonly SessionListener[] = [
        { host: "127.0.0.1", port: 24_678 },
        { host: "[::1]", port: 5173 },
        { host: "*", port: 9000 }
    ];
    assert.deepEqual(gameAddressCandidates(listeners, announced), [
        { origin: "http://[::1]:5173", entryPath: "/play/", addressSource: "announced" },
        { origin: "http://127.0.0.1:24678", entryPath: "/", addressSource: "listening-socket" }
    ]);
    assert.deepEqual(gameAddressCandidates([], announced), []);
});

test("host inspection output that cannot be read is refused, not read as nothing", async () => {
    await assert.rejects(() => inspectHost("/nonexistent/host-tool", []), /Host process inspection failed/u);
});

/**
A game process of the session's own: it listens on loopback and keeps
running until the test ends.
*/
async function startedProcess(t: TestContext): Promise<{ readonly port: number; readonly marker: string }> {
    const marker = "fixture-session-marker";
    const child = spawn(
        process.execPath,
        [
            "-e",
            'const server = require("node:http").createServer(() => {}); server.listen(0, "127.0.0.1", () => { console.log("PORT " + server.address().port); setInterval(() => {}, 60000); });'
        ],
        { detached: true, env: { ...process.env, [SESSION_MARKER_ENV]: marker }, stdio: ["ignore", "pipe", "ignore"] }
    );
    t.after(() => child.kill("SIGKILL"));
    const port = await new Promise<number>((resolve, reject) => {
        child.stdout?.once("data", (chunk: Buffer) => {
            const match = /PORT (\d+)/u.exec(String(chunk));
            if (match !== null) resolve(Number(match[1]));
        });
        child.once("error", reject);
        child.once("exit", () => reject(new Error("The game process ended before it listened.")));
    });
    return { port, marker };
}

test("[host] a session's processes are measured and their listening sockets are read", { skip: process.platform !== "darwin" }, async (t) => {
    const started = await startedProcess(t);
    const processes = new SessionProcesses({ marker: started.marker, directory: temporaryDirectory(t), startedAtMs: Date.now() });
    processes.addSupervisor(process.pid);
    const usage = await processes.measure();
    assert.equal(usage.processCount, 1, "the process the session started is the session's");
    assert.ok(usage.memoryBytes > 0, "the session's process has a physical footprint");
    assert.ok(Number.isFinite(usage.cpuMs) && usage.cpuMs >= 0, "the session's process has a CPU time");
    assert.deepEqual(
        await processes.listeners(),
        [{ host: "127.0.0.1", port: started.port }],
        "the socket the game listens on belongs to the session"
    );
});

test("the sandbox is unavailable off macOS and where the launcher is missing", () => {
    for (const availability of [
        gameSandboxAvailability("linux"),
        gameSandboxAvailability("win32"),
        gameSandboxAvailability("darwin", "/nonexistent")
    ]) {
        assert.ok(availability.status === "unavailable");
        assert.ok(availability.reason.length > 0);
    }
});

/**
Send a request target exactly as written; `fetch` would normalise it.
*/
function rawRequest(origin: string, target: string, method = "GET"): Promise<number> {
    const { hostname, port } = new URL(origin);
    const answered = Promise.withResolvers<number>();
    const outgoing = request({ hostname, port, path: target, method, agent: false }, (response) => {
        response.resume();
        answered.resolve(response.statusCode ?? 0);
    });
    outgoing.once("error", answered.reject);
    outgoing.end();
    return answered.promise;
}

test("the file server serves only plain files below its directory", async (t) => {
    const outside = temporaryDirectory(t);
    const root = path.join(outside, "site");
    writeFixtureFiles(outside, {
        "private.txt": "x",
        "site/index.html": "<title>x</title>",
        "site/a b.js": "1",
        "site/.hidden": "x",
        "site/.git/config": "x"
    });
    symlinkSync("../private.txt", path.join(root, "leak.txt"));
    symlinkSync(".hidden", path.join(root, "alias.txt"));
    symlinkSync("index.html", path.join(root, "home.html"));
    const server = await openGameFileServer(root);
    t.after(() => server.close());
    assert.deepEqual(await probeHtml(server.origin, "/", AbortSignal.timeout(5000)), { status: 200, isHtml: true });
    for (const target of ["/index.html?x=1", "/a%20b.js", "/home.html"]) assert.equal(await rawRequest(server.origin, target), 200, target);
    for (const target of [
        "/../private.txt",
        "/%2e%2e/private.txt",
        "/..%2fprivate.txt",
        "/..%5cprivate.txt",
        "/leak.txt",
        "/alias.txt",
        "/.hidden",
        "/.git/config",
        "//index.html",
        "/%00",
        "/%zz",
        "/missing"
    ]) {
        assert.equal(await rawRequest(server.origin, target), 404, target);
    }
    assert.equal(await rawRequest(server.origin, "/index.html", "POST"), 405);
});
