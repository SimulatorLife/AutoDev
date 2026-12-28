/**
Runtime's listen constraint, run as a game's Node process runs it: loaded
through NODE_OPTIONS before the script, with the script choosing how it
listens.
*/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { GAME_LISTEN_CONSTRAINT, listenLoopbackNodeOptions, writeListenLoopbackPreload } from "../src/playtesting/game-session/listen-preload.ts";

function preload(t: TestContext): string {
    const directory = mkdtempSync(path.join(tmpdir(), "listen-preload-"));
    const file = writeListenLoopbackPreload(directory);
    t.after(() => {
        // The preload's directory is read-only, as the game sees it.
        chmodSync(path.dirname(file), 0o700);
        rmSync(directory, { recursive: true, force: true });
    });
    return file;
}

/**
Run `script` under the preload and return what it printed as JSON.
*/
function run(t: TestContext, script: string): unknown {
    const file = preload(t);
    const directory = mkdtempSync(path.join(tmpdir(), "listen-preload-script-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const scriptPath = path.join(directory, "probe.cjs");
    writeFileSync(scriptPath, script);
    const temporaryDirectory = tmpdir();
    const output = execFileSync(process.execPath, [scriptPath], {
        env: {
            PATH: process.env.PATH,
            TMPDIR: temporaryDirectory,
            TMP: temporaryDirectory,
            TEMP: temporaryDirectory,
            NODE_OPTIONS: listenLoopbackNodeOptions(file)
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
    const socketPath = require("node:path").join(require("node:os").tmpdir(), "listen-preload-" + process.pid + ".sock");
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
    assert.match(report.path!, /listen-preload-\d+\.sock$/u, "A path is listened on as the game named it.");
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

test("the preload Runtime writes is read-only, and the receipt names its digest", (t) => {
    const file = preload(t);
    const written = readFileSync(file);
    assert.match(written.toString("utf8"), /net\.Server\.prototype\.listen/u, "the file Runtime wrote is the preload");
    assert.equal(statSync(file).mode & 0o777, 0o400);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o500);
    const digest = createHash("sha256").update(written).digest("hex");
    assert.equal(digest, GAME_LISTEN_CONSTRAINT.preloadSha256, "the receipt names the digest of the preload Runtime wrote");
    assert.deepEqual(GAME_LISTEN_CONSTRAINT, {
        mechanism: "node-preload",
        preloadSha256: digest,
        rewrittenHosts: ["unspecified", "0.0.0.0", "::", "::0"],
        ipv4Loopback: "127.0.0.1",
        ipv6Loopback: "::1",
        backstop: "listens-beyond-loopback"
    });
    assert.equal(listenLoopbackNodeOptions(file), "--require " + JSON.stringify(file));
});
