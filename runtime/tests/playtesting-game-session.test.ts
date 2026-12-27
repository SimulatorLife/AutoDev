/**
Launch discovery fixtures, started for real under the macOS sandbox.
*/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { playtestLaunchReceiptSchema } from "@simulatorlife/autodev-core";

import { GameLaunchRefusedError, GameSessionSandbox } from "../src/playtesting/game-session/index.ts";
import {
    canLaunchGames,
    considered,
    gameRepository,
    openGame,
    packageManifest,
    pageServer,
    PNPM_LOCKFILE,
    scriptCandidate,
    temporaryDirectory
} from "./support/game-session.ts";

const host = { skip: !canLaunchGames, timeout: 120_000 };
const FIXTURE_PACKAGE = "autodev-fixture-pkg";

const refusal = (code: string) => (error: unknown) => error instanceof GameLaunchRefusedError && error.code === code;

async function page(origin: string, entryPath: string): Promise<{ readonly status: number; readonly text: string }> {
    const response = await fetch(new URL(entryPath, origin));
    return { status: response.status, text: await response.text() };
}

test("[host] a plain static game is served from the read-only snapshot", host, async (t) => {
    const workspace = gameRepository(t, { "README.md": "Open index.html", "index.html": "<title>static</title>", "js/game.js": "let a;" });
    const { session, root } = await openGame(t, workspace);
    const result = await session.launch(
        considered({ kind: "static", directory: ".", entry: "index.html", build: null }, ["README.md", "index.html"])
    );
    assert.equal(result.status, "ready");
    assert.ok(result.status === "ready");
    assert.equal(result.addressSource, "runtime-file-server");
    assert.match((await page(result.origin, result.entryPath)).text, /static/u);
    assert.equal((await page(result.origin, "/js/game.js")).status, 200);
    assert.deepEqual(session.served, { origin: result.origin, entryPath: "/index.html" });
    assert.equal(session.receipt()?.attempts[0]?.packageManager, null);
    assert.equal(await session.close(), true);
    assert.equal(session.served, null);
    await assert.rejects(fetch(result.origin));
    assert.deepEqual(readdirSync(path.join(root, "s")), []);
});

test("[host] a dev server is found at the address and path it announces, not at its other sockets", host, async (t) => {
    const workspace = gameRepository(t, {
        "package.json": packageManifest({ dev: "node dev.mjs" }),
        "pnpm-lock.yaml": PNPM_LOCKFILE,
        "dev.mjs": pageServer({
            host: "localhost",
            path: "/play/",
            before: String.raw`
import { createServer as createSocketServer } from "node:http";
createSocketServer((request, response) => response.writeHead(426).end()).listen(0, "127.0.0.1");
globalThis.onListening = (port) => console.log("  \u001B[32m➜\u001B[39m  Local:   http://localhost:\u001B[1m" + port + "\u001B[22m/play/");`
        })
    });
    const { session } = await openGame(t, workspace);
    const result = await session.launch(scriptCandidate("dev"));
    assert.ok(result.status === "ready", JSON.stringify(result) + session.readLog("attempt-1-serve"));
    assert.equal(result.addressSource, "announced");
    assert.equal(result.entryPath, "/play/");
    assert.equal((await page(result.origin, result.entryPath)).status, 200);
    const running = session.receipt()!;
    assert.equal(running.attempts[0]!.steps[0]!.outcome, "running");
    assert.deepEqual(running.attempts[0]!.packageManager, { name: "pnpm", root: ".", lockfile: "pnpm-lock.yaml" });
    assert.equal(await session.close(), true);
    await assert.rejects(fetch(result.origin));
    const receipt = playtestLaunchReceiptSchema.parse(session.receipt());
    assert.equal(receipt.result, "ready");
    assert.equal(receipt.attempts[0]!.steps[0]!.outcome, "stopped");
    assert.match(session.readLog("attempt-1-serve")!, /Local:/u);
});

test("[host] a preview script serves the build that ran before it, found by its listening socket", host, async (t) => {
    const workspace = gameRepository(t, {
        "package.json": packageManifest({ build: "node build.mjs", preview: "node preview.mjs" }),
        "pnpm-lock.yaml": PNPM_LOCKFILE,
        "build.mjs": `import { mkdirSync, writeFileSync } from "node:fs"; mkdirSync("dist"); writeFileSync("dist/index.html", "<title>built</title>");`,
        "preview.mjs": pageServer({ before: `import { readFileSync } from "node:fs"; readFileSync("dist/index.html");` })
    });
    const { session } = await openGame(t, workspace);
    const result = await session.launch(scriptCandidate("preview", { buildScript: "build" }));
    assert.ok(result.status === "ready", JSON.stringify(result));
    assert.equal(result.addressSource, "listening-socket");
    assert.deepEqual(
        session.receipt()!.attempts[0]!.steps.map((step) => [step.kind, step.outcome]),
        [
            ["build", "succeeded"],
            ["serve", "running"]
        ]
    );
    // The checkout and the snapshot never see the build output.
    assert.equal(existsSync(path.join(workspace, "dist")), false);
});

test("[host] Runtime's file server serves build output", host, async (t) => {
    const workspace = gameRepository(t, {
        "package.json": packageManifest({
            build: "mkdir -p dist && echo '<title>built</title>' > dist/index.html && ln -s /etc/hosts dist/hosts.txt"
        }),
        "pnpm-lock.yaml": PNPM_LOCKFILE
    });
    const { session } = await openGame(t, workspace);
    const result = await session.launch(
        considered({ kind: "static", directory: "dist", entry: "index.html", build: { packagePath: ".", install: false, script: "build" } })
    );
    assert.ok(result.status === "ready", JSON.stringify(result));
    assert.match((await page(result.origin, "/")).text, /built/u);
    assert.equal((await page(result.origin, "/hosts.txt")).status, 404);
});

test("[host] a game in a monorepo package runs with the package manager of the repository root", host, async (t) => {
    const workspace = gameRepository(t, {
        "package.json": packageManifest({}),
        "pnpm-lock.yaml": PNPM_LOCKFILE,
        "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
        "packages/game/package.json": packageManifest({ start: "node server.mjs" }),
        "packages/game/server.mjs": pageServer()
    });
    const { session } = await openGame(t, workspace);
    const result = await session.launch(
        considered({ kind: "script", packagePath: "packages/game", script: "start", install: false, buildScript: null }, [
            "packages/game/package.json"
        ])
    );
    assert.equal(result.status, "ready", session.readLog("attempt-1-serve") ?? "");
    assert.equal(session.receipt()!.attempts[0]!.packageManager!.root, ".");
});

test("[host] a failing script is reported with its exit status and redacted log, and attempts are bounded", host, async (t) => {
    const workspace = gameRepository(t, {
        "package.json": packageManifest({
            start: `echo "API_TOKEN=abcdef0123456789 in $PWD" && exit 3`,
            build: "exit 7",
            preview: "node -e 0"
        }),
        "pnpm-lock.yaml": PNPM_LOCKFILE
    });
    const { session } = await openGame(t, workspace, { attempts: 2 });
    const result = await session.launch(scriptCandidate("start"));
    assert.ok(result.status === "launch-failed");
    assert.equal(result.reason, "exited-before-ready");
    assert.equal(result.exitStatus, 3);
    const log = session.readLog("attempt-1-serve")!;
    assert.match(log, /API_TOKEN=\[redacted\] in <session>/u);
    const reference = session.receipt()!.attempts[0]!.steps[0]!.log;
    assert.equal(reference.sha256, createHash("sha256").update(log).digest("hex"));
    // A choice the snapshot does not declare runs nothing and uses no attempt.
    await assert.rejects(session.launch(scriptCandidate("start; id")), refusal("not-declared"));
    await assert.rejects(session.launch(scriptCandidate("--version")), refusal("invalid-candidate"));
    await assert.rejects(
        session.launch(considered({ kind: "static", directory: "..", entry: "index.html", build: null })),
        refusal("invalid-candidate")
    );
    await assert.rejects(session.launch({ ...scriptCandidate("start"), evidence: ["missing.md"] }), refusal("evidence-missing"));
    const second = await session.launch(scriptCandidate("preview", { buildScript: "build" }));
    assert.ok(second.status === "launch-failed");
    assert.deepEqual([second.reason, second.exitStatus], ["build-failed", 7]);
    await assert.rejects(session.launch(scriptCandidate("start")), refusal("attempts-exhausted"));
    const receipt = session.receipt()!;
    assert.deepEqual([receipt.attempts.length, receipt.attemptLimit, receipt.result], [2, 2, "launch-failed"]);
});

test("[host] a script that never serves times out and is ended", host, async (t) => {
    const workspace = gameRepository(t, {
        "package.json": packageManifest({ start: "node wait.mjs" }),
        "pnpm-lock.yaml": PNPM_LOCKFILE,
        "wait.mjs": "setInterval(() => {}, 1000);"
    });
    const { session } = await openGame(t, workspace, { bounds: { readinessMs: 3000 } });
    const result = await session.launch(scriptCandidate("start"));
    assert.ok(result.status === "timeout");
    assert.equal(result.phase, "readiness");
    assert.equal(session.receipt()!.attempts[0]!.steps[0]!.outcome, "stopped");
});

test("[host] a game that other machines could reach is ended, even past the listen constraint", host, async (t) => {
    // The child clears NODE_OPTIONS, so Runtime's preload never loads in it;
    // the listener it opens on every interface is what the backstop ends.
    const workspace = gameRepository(t, {
        "package.json": packageManifest({ start: "node launcher.mjs" }),
        "pnpm-lock.yaml": PNPM_LOCKFILE,
        "launcher.mjs": `import { spawn } from "node:child_process";
const environment = { ...process.env };
delete environment.NODE_OPTIONS;
spawn(process.execPath, ["server.mjs"], { env: environment, stdio: "inherit" });
setInterval(() => {}, 1000);`,
        "server.mjs": pageServer({ host: "0.0.0.0" })
    });
    const { session } = await openGame(t, workspace);
    const result = await session.launch(scriptCandidate("start"));
    assert.ok(result.status === "launch-failed");
    assert.equal(result.reason, "listens-beyond-loopback");
});

test("[host] another local service is never mistaken for the game", host, async (t) => {
    const other = createServer((_request, response) => response.writeHead(200, { "content-type": "text/html" }).end("<title>other</title>"));
    other.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => other.once("listening", resolve));
    t.after(() => {
        other.closeAllConnections();
        other.close();
    });
    const { port } = other.address() as AddressInfo;
    const workspace = gameRepository(t, {
        "package.json": packageManifest({ start: "node lie.mjs" }),
        "pnpm-lock.yaml": PNPM_LOCKFILE,
        "lie.mjs": `console.log("Local: http://localhost:${String(port)}/"); setInterval(() => {}, 1000);`
    });
    const { session } = await openGame(t, workspace, { bounds: { readinessMs: 4000 } });
    assert.equal((await session.launch(scriptCandidate("start"))).status, "timeout");
});

test("[host] nothing to launch and a non-browser project end as findings with evidence", host, async (t) => {
    const library = await openGame(t, gameRepository(t, { "README.md": "A physics library.", "src/lib.js": "" }));
    assert.deepEqual(library.session.declarations.packages, []);
    assert.equal(library.session.receipt(), null);
    const conclusion = { result: "launch-not-found", explanation: "No script or page is declared.", evidence: ["README.md"] } as const;
    await assert.rejects(library.session.conclude({ ...conclusion, evidence: ["nope"] }), refusal("evidence-missing"));
    await library.session.conclude(conclusion);
    assert.equal(library.session.receipt()!.result, "launch-not-found");
    await assert.rejects(library.session.launch(scriptCandidate("start")), refusal("launch-concluded"));

    const engine = await openGame(t, gameRepository(t, { "project.godot": "config_version=5\n" }));
    await engine.session.conclude({
        result: "unsupported-platform",
        explanation: "A Godot project with no web export.",
        evidence: ["project.godot"]
    });
    assert.equal(engine.session.receipt()!.result, "unsupported-platform");
});

/**
A registry stand-in that serves one real package.
*/
async function fixtureRegistry(t: TestContext): Promise<{ readonly origin: string; readonly integrity: string; readonly requests: string[] }> {
    const root = temporaryDirectory(t);
    mkdirSync(path.join(root, "package"));
    writeFileSync(path.join(root, "package", "package.json"), JSON.stringify({ name: FIXTURE_PACKAGE, version: "1.0.0", main: "index.js" }));
    writeFileSync(path.join(root, "package", "index.js"), 'module.exports = "installed";\n');
    execFileSync("/usr/bin/tar", ["-czf", path.join(root, "package.tgz"), "-C", root, "package"]);
    const tarball = readFileSync(path.join(root, "package.tgz"));
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    const requests: string[] = [];
    let origin = "";
    const registry = createServer((request, response) => {
        requests.push(request.url ?? "");
        if (request.url === `/${FIXTURE_PACKAGE}/-/${FIXTURE_PACKAGE}-1.0.0.tgz`) {
            response.writeHead(200, { "content-type": "application/octet-stream" }).end(tarball);
            return;
        }
        if (request.url !== `/${FIXTURE_PACKAGE}`) {
            response.writeHead(404).end();
            return;
        }
        const distribution = { tarball: `${origin}/${FIXTURE_PACKAGE}/-/${FIXTURE_PACKAGE}-1.0.0.tgz`, integrity };
        response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
                name: FIXTURE_PACKAGE,
                "dist-tags": { latest: "1.0.0" },
                versions: { "1.0.0": { name: FIXTURE_PACKAGE, version: "1.0.0", dist: distribution } }
            })
        );
    });
    registry.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => registry.once("listening", resolve));
    origin = `http://127.0.0.1:${String((registry.address() as AddressInfo).port)}`;
    t.after(() => {
        registry.closeAllConnections();
        registry.close();
    });
    return { origin, integrity, requests };
}

function dependentGame(t: TestContext, integrity: string): string {
    return gameRepository(t, {
        // The pinned version is not the installed one, and must not be fetched.
        "package.json": packageManifest(
            { start: "node server.cjs" },
            { dependencies: { [FIXTURE_PACKAGE]: "1.0.0" }, packageManager: "pnpm@99.0.0" }
        ),
        "pnpm-lock.yaml": `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
importers:
  .:
    dependencies:
      ${FIXTURE_PACKAGE}:
        specifier: 1.0.0
        version: 1.0.0
packages:
  ${FIXTURE_PACKAGE}@1.0.0:
    resolution: {integrity: ${integrity}}
snapshots:
  ${FIXTURE_PACKAGE}@1.0.0: {}
`,
        "server.cjs": `
const { createServer } = require("node:http");
const text = require("${FIXTURE_PACKAGE}");
createServer((request, response) => response.writeHead(200, { "content-type": "text/html" }).end(text)).listen(0, "127.0.0.1");`
    });
}

test("[host] an install reaches the registry only when the grant allows it, and runs once per session", host, async (t) => {
    const registry = await fixtureRegistry(t);
    const workspace = dependentGame(t, registry.integrity);
    const denied = await openGame(t, workspace, { registry: registry.origin });
    const refused = await denied.session.launch(scriptCandidate("start", { install: true }));
    assert.ok(refused.status === "launch-failed");
    assert.equal(refused.reason, "registry-not-granted");
    assert.equal(registry.requests.length, 0, registry.requests.join(" "));
    assert.deepEqual(denied.session.receipt()!.attempts[0]!.steps, []);

    const allowed = await openGame(t, workspace, { registry: registry.origin, allowRegistryInstall: true });
    const result = await allowed.session.launch(scriptCandidate("start", { install: true }));
    assert.ok(result.status === "ready", JSON.stringify(result) + allowed.session.readLog("attempt-1-install"));
    assert.equal((await page(result.origin, "/")).text, "installed");
    assert.ok(
        registry.requests.every((url) => url.startsWith(`/${FIXTURE_PACKAGE}`)),
        registry.requests.join(" ")
    );
    const requestCount = registry.requests.length;
    assert.ok(requestCount > 0);
    assert.equal((await allowed.session.launch(scriptCandidate("start", { install: true }))).status, "ready");
    assert.equal(registry.requests.length, requestCount);
    assert.deepEqual(
        allowed.session.receipt()!.attempts.map((attempt) => attempt.steps.map((step) => step.kind)),
        [["install", "serve"], ["serve"]]
    );
});

test("[host] a package manager that cannot be determined or is not installed is a typed failure", host, async (t) => {
    const launch = async (files: Record<string, string>, options = {}) => {
        const { session } = await openGame(t, gameRepository(t, { "package.json": packageManifest({ start: "node -e 0" }), ...files }), options);
        const result = await session.launch(scriptCandidate("start"));
        return result.status === "launch-failed" ? result.reason : result.status;
    };
    assert.equal(await launch({}), "package-manager-undetermined");
    assert.equal(await launch({ "yarn.lock": "", "package-lock.json": "{}" }), "package-manager-ambiguous");
    assert.equal(await launch({ "bun.lock": "{}" }, { resolveTools: () => ({ executables: {}, toolchainRoots: [] }) }), "package-manager-missing");
});

test("a host without a sandbox reports the capability as unavailable and starts nothing", async (t) => {
    const root = path.join(temporaryDirectory(t), "p");
    const reason = { status: "unavailable", code: "sandbox-unavailable", reason: "No sandbox here." } as const;
    const sandbox = new GameSessionSandbox({ root, availability: () => reason });
    const opened = await sandbox.open({
        workspace: gameRepository(t, { "index.html": "" }),
        source: "commit",
        grant: { limits: {} as never, allowRegistryInstall: false, revokedAt: null },
        limits: { wallTimeMs: 1000, launchAttemptsPerEpisode: 1 },
        signal: new AbortController().signal
    });
    assert.deepEqual(opened, reason);
    assert.equal(existsSync(root), false);
});
