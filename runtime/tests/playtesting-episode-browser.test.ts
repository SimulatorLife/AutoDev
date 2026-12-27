import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { PlaytestVisualBrowserDriver } from "../src/playtesting/visual-browser-driver.ts";

const WORKSPACE = "fixture/episode-browser";

/**
A canvas game: a red square the player clicks, moved by keys, and a page that
logs, fails, opens a dialog and changes on its own. The server records every
request the game makes, so the test reads what the game saw from outside it.
*/
const GAME = `<!doctype html><html><head><title>Square</title></head><body style="margin:0;background:#fff">
<canvas id="c" width="640" height="400" style="display:block"></canvas>
<button id="alert" style="position:absolute;left:10px;top:420px">Alert</button>
<input id="name" aria-label="Player name" style="position:absolute;left:120px;top:420px">
<div id="late" style="position:absolute;left:300px;top:420px"></div>
<script>
let x = 100;
const held = new Set();
const canvas = document.getElementById("c");
const draw = () => { const g = canvas.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, 640, 400); g.fillStyle = "#d00"; g.fillRect(x, 100, 20, 20); g.fillStyle = "#00d"; g.fillRect(x + 6, 106, 8, 8); };
draw();
const report = (what) => fetch("/report?" + what + "&secret=token-123");
canvas.addEventListener("click", (event) => { const r = canvas.getBoundingClientRect(); const px = event.clientX - r.left, py = event.clientY - r.top; report(px >= x && px < x + 20 && py >= 100 && py < 120 ? "hit" : "miss"); });
addEventListener("keydown", (event) => { if (event.key === "m") { x += 10; draw(); } if (event.key === "n") { x += 100; draw(); } if (!held.has(event.key)) { held.add(event.key); report("down=" + event.key); } });
addEventListener("keyup", (event) => { held.delete(event.key); report("up=" + event.key); });
document.getElementById("alert").addEventListener("click", () => { alert("Hello player"); report("after-alert"); });
document.getElementById("name").addEventListener("input", (event) => report("typed=" + encodeURIComponent(event.target.value)));
console.log("game booted");
console.error("sprite sheet missing");
fetch("/missing-sprite.png");
setTimeout(() => { throw new Error("late failure"); }, 10);
</script></body></html>`;

async function serveGame(): Promise<{ readonly origin: string; readonly reports: string[]; close(): Promise<void> }> {
    const reports: string[] = [];
    const server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (url.pathname === "/report") {
            reports.push(url.search.slice(1).replace(/&secret=.*$/u, ""));
            response.writeHead(204).end();
            return;
        }
        if (url.pathname === "/missing-sprite.png") {
            response.writeHead(404).end();
            return;
        }
        if (url.pathname === "/changes") {
            response.writeHead(200, { "content-type": "text/html" });
            response.end(
                `<!doctype html><body><p id="p">Before</p><script>setTimeout(() => { document.getElementById("p").textContent = "After the wait"; }, 400);</script></body>`
            );
            return;
        }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(GAME);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return {
        origin: `http://127.0.0.1:${String(address.port)}`,
        reports,
        close: () => new Promise((resolve) => server.close(() => resolve()))
    };
}

async function waitForReport(reports: readonly string[], expected: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!reports.includes(expected)) {
        if (Date.now() > deadline) assert.fail(`The game never reported ${expected}; it reported ${reports.join(", ")}.`);
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

async function withDriver(run: (driver: PlaytestVisualBrowserDriver, game: Awaited<ReturnType<typeof serveGame>>) => Promise<void>): Promise<void> {
    const game = await serveGame();
    const root = mkdtempSync(path.join(tmpdir(), "episode-browser-"));
    const driver = await PlaytestVisualBrowserDriver.open({
        scope: {
            workspaceId: WORKSPACE,
            origin: game.origin,
            inputKinds: ["keyboard", "pointer"],
            wallTimeMs: 60_000,
            artifactBytes: 64 * 1024 * 1024
        },
        entryUrl: game.origin + "/",
        isGrantLive: () => true,
        episodeId: "episode-browser-1",
        artifacts: new PlaytestArtifactStore({ workspaceId: WORKSPACE, rootDirectory: root }),
        viewport: { width: 640, height: 480, deviceScaleFactor: 1 },
        actionTimeoutMs: 3000,
        maxSteps: 50,
        maxFrames: 200,
        renderWaitMs: 2000
    });
    try {
        await run(driver, game);
    } finally {
        await driver.close();
        await game.close();
        rmSync(root, { recursive: true, force: true });
    }
}

async function frame(driver: PlaytestVisualBrowserDriver): Promise<string> {
    const observed = await driver.observe();
    assert.equal(observed.status, "observed");
    return observed.status === "observed" ? observed.observation.frame.artifactId : "";
}

test("[host] a point chosen on an earlier frame lands on the same thing after a small move and is refused after a large one", async () => {
    await withDriver(async (driver, game) => {
        const before = await frame(driver);
        assert.equal((await driver.input({ kind: "key", action: "press", key: "m" })).status, "dispatched");
        const moved = await driver.input({ kind: "click", target: { frame: before, x: 110, y: 110 } });
        assert.equal(moved.status, "dispatched");
        assert.deepEqual(moved.status === "dispatched" && moved.moved, { dx: 10, dy: 0 });
        await waitForReport(game.reports, "hit");

        const second = await frame(driver);
        await driver.input({ kind: "key", action: "press", key: "n" });
        const hits = game.reports.filter((report) => report === "hit" || report === "miss").length;
        const far = await driver.input({ kind: "click", target: { frame: second, x: 120, y: 110 } });
        assert.deepEqual(far.status === "refused" && far.reason, "target-moved");
        assert.ok(far.status === "refused" && far.frameBefore !== null, "the refusal cites the frame it was judged against");
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(game.reports.filter((report) => report === "hit" || report === "miss").length, hits, "a refused click never reached the game");
    });
});

test("[host] inputs record frames before and after, keys can be held and released, and text goes to the focused control", async () => {
    await withDriver(async (driver, game) => {
        const observed = await driver.observe();
        assert.equal(observed.status, "observed");
        if (observed.status !== "observed") return;
        const field = observed.observation.controls.find((control) => control.name === "Player name");
        assert.ok(field);
        const focus = await driver.input({ kind: "click", target: { ref: field.controlId } });
        assert.ok(focus.status === "dispatched" && focus.frameBefore !== null && focus.frameAfter !== null);
        assert.equal((await driver.input({ kind: "type", text: "Ada" })).status, "dispatched");
        await waitForReport(game.reports, "typed=Ada");
        const address = await driver.input({ kind: "type", text: "ada@example.com" });
        assert.deepEqual(address.status === "refused" && address.reason, "text-entry-refused");

        await driver.input({ kind: "click", target: { frame: await frame(driver), x: 600, y: 300 } });
        assert.equal((await driver.input({ kind: "key", action: "down", key: "ArrowRight" })).status, "dispatched");
        await waitForReport(game.reports, "down=ArrowRight");
        const notHeld = await driver.input({ kind: "key", action: "up", key: "ArrowLeft" });
        assert.deepEqual(notHeld.status === "refused" && notHeld.reason, "invalid-arguments");
        assert.equal((await driver.input({ kind: "key", action: "up", key: "ArrowRight" })).status, "dispatched");
        await waitForReport(game.reports, "up=ArrowRight");
        const browserShortcut = await driver.input({ kind: "key", action: "press", key: "Meta+W" });
        assert.deepEqual(browserShortcut.status === "refused" && browserShortcut.reason, "key-not-permitted");
    });
});

test("[host] navigation stays on the game's origin and history never leaves it", async () => {
    await withDriver(async (driver) => {
        assert.deepEqual(await driver.goBack(), { status: "refused", reason: "origin-not-approved" });
        assert.deepEqual(await driver.navigate("https://example.com/"), { status: "refused", reason: "origin-not-approved" });
        assert.deepEqual(await driver.navigate("/changes"), { status: "completed", url: "/changes" });
        assert.deepEqual(await driver.goBack(), { status: "completed", url: "/" });
        assert.deepEqual(await driver.reload(), { status: "completed", url: "/" });
        assert.equal((await driver.observe()).status, "observed");
    });
});

test("[host] console messages, page errors and requests are read redacted, and a dialog waits for the player", async () => {
    await withDriver(async (driver, game) => {
        await frame(driver);
        assert.ok(driver.consoleMessages(0).some((entry) => entry.text === "game booted"));
        assert.ok(driver.pageErrors(0).some((entry) => entry.text === "late failure"));
        await driver.input({ kind: "key", action: "press", key: "m" });
        await waitForReport(game.reports, "down=m");
        const reports = driver.networkRequests(0).filter((entry) => entry.url.endsWith("/report"));
        assert.ok(reports.length > 0);
        assert.ok(reports.every((entry) => !entry.url.includes("token-123") && !entry.url.includes("?")));
        // The page's own signals are counted whether or not the player reads them.
        const signals = driver.pageSignals();
        assert.ok(signals.pageErrors.samples.some((entry) => entry.text === "late failure"));
        assert.ok(signals.consoleErrors.samples.some((entry) => entry.text === "sprite sheet missing"));
        assert.ok(signals.failedRequests.samples.some((entry) => entry.url.endsWith("/missing-sprite.png") && entry.status === 404));
        assert.equal(signals.consoleErrors.count, signals.consoleErrors.samples.length);
        assert.ok(signals.observedMs > 0);

        const observed = await driver.observe();
        assert.equal(observed.status, "observed");
        if (observed.status !== "observed") return;
        const alertButton = observed.observation.controls.find((control) => control.name === "Alert");
        assert.ok(alertButton);
        await driver.input({ kind: "click", target: { ref: alertButton.controlId } });
        assert.deepEqual(driver.openDialog(), { type: "alert", message: "Hello player" });
        assert.deepEqual(await driver.observe(), { status: "blocked", reason: "dialog-open" });
        assert.deepEqual((await driver.input({ kind: "key", action: "press", key: "m" })).status === "refused", true);
        assert.deepEqual(await driver.dismissDialog(), { status: "completed", type: "alert", message: "Hello player" });
        await waitForReport(game.reports, "after-alert");
        assert.deepEqual(await driver.dismissDialog(), { status: "refused", reason: "no-dialog" });
    });
});

test("[host] a wait can last until the screen changes, and the viewport resizes within its bounds", async () => {
    await withDriver(async (driver) => {
        await driver.navigate("/changes");
        await frame(driver);
        const waited = await driver.waitFor({ ms: 5000, untilChange: true });
        assert.deepEqual(waited.status === "completed" && waited.changed, true);
        assert.deepEqual(await driver.resizeViewport({ width: 100, height: 100 }), { status: "refused", reason: "invalid-arguments" });
        assert.deepEqual(await driver.resizeViewport({ width: 800, height: 600 }), {
            status: "completed",
            viewport: { width: 800, height: 600, deviceScaleFactor: 1 }
        });
        const observed = await driver.observe();
        assert.deepEqual(observed.status === "observed" && observed.observation.viewport, { width: 800, height: 600, deviceScaleFactor: 1 });
    });
});
