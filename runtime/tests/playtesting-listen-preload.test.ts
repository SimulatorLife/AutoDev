/**
Runtime's listen constraint, run as a game's Node and Python processes run it:
loaded through the environment before the script, with the script choosing how
it listens.
*/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { GAME_LISTEN_CONSTRAINT, listenLoopbackEnvironment, writeListenLoopbackPreloads } from "../src/playtesting/game-session/listen-preload.ts";
import { findExecutable } from "../src/shared/executable-path.ts";

function preloads(t: TestContext): string {
    const directory = mkdtempSync(path.join(tmpdir(), "listen-preload-"));
    const written = writeListenLoopbackPreloads(directory);
    t.after(() => {
        // The preloads' directory is read-only, as the game sees it.
        chmodSync(written, 0o700);
        rmSync(directory, { recursive: true, force: true });
    });
    return written;
}

/**
Run `script` under the preloads and return what it printed as JSON.
*/
function run(t: TestContext, script: string, interpreter = process.execPath): unknown {
    const constraint = listenLoopbackEnvironment(preloads(t));
    const directory = mkdtempSync(path.join(tmpdir(), "listen-preload-script-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const scriptPath = path.join(directory, "probe.cjs");
    writeFileSync(scriptPath, script);
    const temporaryDirectory = tmpdir();
    const output = execFileSync(interpreter, [scriptPath], {
        env: {
            PATH: process.env.PATH,
            TMPDIR: temporaryDirectory,
            TMP: temporaryDirectory,
            TEMP: temporaryDirectory,
            ...constraint
        },
        encoding: "utf8",
        timeout: 20_000
    });
    return JSON.parse(output.trim().split("\n").at(-1)!);
}

const LISTEN_AND_REPORT = `
const net = require("node:net");
const http = require("node:http");
const dgram = require("node:dgram");
const listen = (server, ...args) => new Promise((resolve) => server.listen(...args, () => resolve(server.address())));
(async () => {
    const report = {};
    const handler = (_request, response) => response.end("ok");
    report.portOnly = (await listen(http.createServer(handler), 0)).address;
    report.portAndBacklog = (await listen(net.createServer(), 0, 16)).address;
    report.emptyHost = (await listen(net.createServer(), 0, "")).address;
    report.allIpv4 = (await listen(net.createServer(), 0, "0.0.0.0")).address;
    report.allIpv6 = (await listen(net.createServer(), 0, "::")).address;
    report.allIpv6Zero = (await listen(net.createServer(), 0, "::0")).address;
    report.optionsPortOnly = (await listen(net.createServer(), { port: 0 })).address;
    report.optionsAllHosts = (await listen(net.createServer(), { port: 0, host: "::" })).address;
    report.optionsIpv6Only = (await listen(net.createServer(), { port: 0, host: "::", ipv6Only: true })).address;
    report.explicitLoopback = (await listen(net.createServer(), 0, "127.0.0.1")).address;
    report.explicitIpv6Loopback = (await listen(net.createServer(), 0, "::1")).address;
    report.https = (await listen(require("node:https").createServer(), 0)).address;
    report.http2 = (await listen(require("node:http2").createServer(), 0)).address;
    const socketPath = require("node:path").join(__dirname, "game.sock");
    report.path = await listen(net.createServer(), socketPath);
    const udp4 = dgram.createSocket("udp4");
    await new Promise((resolve) => udp4.bind(0, resolve));
    report.udp4 = udp4.address().address;
    const udp6 = dgram.createSocket("udp6");
    await new Promise((resolve) => udp6.bind({ port: 0 }, resolve));
    report.udp6 = udp6.address().address;
    console.log(JSON.stringify(report));
    process.exit(0);
})();
`;

test("every listen and bind on an unspecified or all-interface host lands on loopback", (t) => {
    const report = run(t, LISTEN_AND_REPORT) as Record<string, string>;
    assert.deepEqual(report, {
        portOnly: "127.0.0.1",
        portAndBacklog: "127.0.0.1",
        emptyHost: "127.0.0.1",
        allIpv4: "127.0.0.1",
        allIpv6: "127.0.0.1",
        allIpv6Zero: "127.0.0.1",
        optionsPortOnly: "127.0.0.1",
        optionsAllHosts: "127.0.0.1",
        optionsIpv6Only: "::1",
        explicitLoopback: "127.0.0.1",
        explicitIpv6Loopback: "::1",
        https: "127.0.0.1",
        http2: "127.0.0.1",
        path: report.path,
        udp4: "127.0.0.1",
        udp6: "::1"
    });
    assert.match(report.path!, /game\.sock$/u, "A path is listened on as the game named it.");
});

test("the constraint reaches child processes, which inherit NODE_OPTIONS", (t) => {
    const report = run(
        t,
        `
const { execFileSync } = require("node:child_process");
const child = execFileSync(process.execPath, ["-e", "const s=require('node:net').createServer().listen(0,()=>{console.log(s.address().address);process.exit(0)})"], { encoding: "utf8" });
console.log(JSON.stringify({ child: child.trim() }));
`
    );
    assert.deepEqual(report, { child: "127.0.0.1" });
});

const PYTHON = findExecutable("python3");

const PYTHON_BIND_AND_REPORT = `
import json, mimetypes, os, socket, sys, tempfile

def name_of(address, family=socket.AF_INET, kind=socket.SOCK_STREAM):
    with socket.socket(family, kind) as opened:
        opened.bind(address)
        return opened.getsockname()

def bound(*arguments, **options):
    return name_of(*arguments, **options)[0]

report = {
    "empty": bound(("", 0)),
    "allIpv4": bound(("0.0.0.0", 0)),
    "allIpv6": bound(("::", 0), socket.AF_INET6),
    "udp4": bound(("", 0), kind=socket.SOCK_DGRAM),
    "udp6": bound(("::", 0), socket.AF_INET6, socket.SOCK_DGRAM),
    "explicit": bound(("127.0.0.1", 0)),
    "hostTypeFiles": mimetypes.knownfiles,
    "script": mimetypes.guess_type("game.js")[0],
    "ownCustomization": getattr(sys, "game_customization", None),
}
with tempfile.TemporaryDirectory(dir="/tmp") as directory:
    name = os.path.join(directory, "game.sock")
    report["path"] = name_of(name, socket.AF_UNIX) == name
print(json.dumps(report))
`;

test("a Python socket bound to every interface lands on loopback", { skip: PYTHON === null || process.platform === "win32" }, (t) => {
    const report = run(t, PYTHON_BIND_AND_REPORT, PYTHON!) as Record<string, string>;
    assert.match(report.script!, /javascript$/u);
    assert.deepEqual(report, {
        empty: "127.0.0.1",
        allIpv4: "127.0.0.1",
        allIpv6: "::1",
        udp4: "127.0.0.1",
        udp6: "::1",
        explicit: "127.0.0.1",
        hostTypeFiles: [],
        script: report.script,
        ownCustomization: null,
        path: true
    });
});

test("a sitecustomize the game brings itself still runs", { skip: PYTHON === null || process.platform === "win32" }, (t) => {
    const directory = mkdtempSync(path.join(tmpdir(), "listen-preload-own-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    writeFileSync(path.join(directory, "sitecustomize.py"), "import sys\nsys.game_customization = True\n");
    const { PYTHONPATH } = listenLoopbackEnvironment(preloads(t));
    const program = "import socket, sys; s = socket.socket(); s.bind(('', 0)); print(sys.game_customization, s.getsockname()[0])";
    const output = execFileSync(PYTHON!, ["-c", program], {
        env: { PATH: process.env.PATH, PYTHONPATH: PYTHONPATH + path.delimiter + directory, PYTHONDONTWRITEBYTECODE: "1" },
        encoding: "utf8",
        timeout: 20_000
    });
    assert.equal(output.trim(), "True 127.0.0.1");
});

test("the preloads Runtime writes are read-only, and the receipt names their digests", (t) => {
    const directory = preloads(t);
    assert.equal(statSync(directory).mode & 0o777, 0o500);
    const digest = (name: string, holds: RegExp): string => {
        const file = path.join(directory, name);
        assert.equal(statSync(file).mode & 0o777, 0o400);
        const written = readFileSync(file, "utf8");
        assert.match(written, holds, "the file Runtime wrote is the preload");
        return createHash("sha256").update(written).digest("hex");
    };
    assert.deepEqual(GAME_LISTEN_CONSTRAINT, {
        mechanism: "runtime-preload",
        preloads: {
            node: digest("listen-loopback.cjs", /net\.Server\.prototype\.listen/u),
            python: digest("sitecustomize.py", /socket\.socket\.bind/u)
        },
        rewrittenHosts: ["unspecified", "0.0.0.0", "::", "::0"],
        ipv4Loopback: "127.0.0.1",
        ipv6Loopback: "::1",
        backstop: "listens-beyond-loopback"
    });
    assert.deepEqual(listenLoopbackEnvironment(directory), {
        NODE_OPTIONS: "--require " + JSON.stringify(path.join(directory, "listen-loopback.cjs")),
        PYTHONPATH: directory
    });
});
