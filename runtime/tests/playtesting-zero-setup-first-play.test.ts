/**
Zero-setup first play: an operator points Playtesting at a game repository
that knows nothing of AutoDev, and a first-time player starts it from its
own files and plays it.

Two games are authored here independently of AutoDev and of each other: a
DOM-rich page and a canvas game. Neither carries an AutoDev file, a launch
declaration or a test hook; both serve themselves the way a stock project
does, with a server that names only its port or binds every interface.

Everything below the stand-in player is the product: the launch request,
the grant, the run owner, the game-session sandbox with its listen
constraint, the origin-bound Chromium browser, the episode tools and their
MCP server, the trace and the persisted episode. The player is a
deterministic stand-in that knows nothing about either game and acts only
through its MCP tools. No model plays a game in this test.
*/
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { PLAYTEST_LAUNCH_REQUEST_SCHEMA, type PlaytestBatch, type PlaytestEpisode } from "@simulatorlife/autodev-core";

import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { PlaytestEpisodeToolRegistry } from "../src/playtesting/episode-tools/episode-tool-registry.ts";
import { GameSessionSandbox } from "../src/playtesting/game-session/index.ts";
import { GAME_LISTEN_CONSTRAINT } from "../src/playtesting/game-session/listen-preload.ts";
import { createPlaytestRunControl } from "../src/playtesting/run-control.ts";
import { isPlaytestVisualBrowserDriverAvailable } from "../src/playtesting/visual-browser-driver.ts";
import { canLaunchGames, gameRepository, temporaryDirectory } from "./support/game-session.ts";
import { grantStore, playtestingGrant, playtestingLimits } from "./support/playtesting-grant.ts";
import { inMemoryPlaytestLaunchIntentRepository } from "./support/playtesting-launch-intents.ts";
import { consoleOperatorSession } from "./support/playtesting-run-control.ts";
import { controlReferences, finishArguments, standInPlayer, type StandInTurn } from "./support/playtesting-stand-in-player.ts";
import { visualEpisodeFixture } from "./support/playtesting-visual-episode.ts";

const host = { skip: !canLaunchGames || !isPlaytestVisualBrowserDriverAvailable(), timeout: 180_000 };

/**
A lantern-lighting puzzle written as an ordinary web page with an ordinary
Node server.
*/
const LANTERN_KEEPER = {
    "README.md": "# Lantern Keeper\n\nA small puzzle about lighting lanterns.\n\n    npm start\n\nthen open the printed address.\n",
    "package.json": JSON.stringify({ name: "lantern-keeper", version: "0.3.0", private: true, scripts: { start: "node server.js" } }, null, 2),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "server.js": `const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const port = Number(process.env.PORT) || 3000;
http.createServer((request, response) => {
    const file = request.url === "/" ? "index.html" : request.url.slice(1);
    fs.readFile(path.join(__dirname, "public", path.basename(file)), (error, body) => {
        if (error) return response.writeHead(404).end("not found");
        response.writeHead(200, { "content-type": file.endsWith(".js") ? "text/javascript" : "text/html" }).end(body);
    });
}).listen(port, () => console.log("Lantern Keeper on port " + port));
`,
    "public/index.html": `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Lantern Keeper</title></head>
<body>
  <main>
    <h1>Lantern Keeper</h1>
    <p id="status">The harbour is dark.</p>
    <nav id="menu"><button id="begin">Begin the night</button> <button disabled>Continue</button></nav>
    <section id="board" hidden>
      <p>Lanterns lit: <output id="lit">0</output> of 3</p>
      <button class="lantern">North lantern</button>
      <button class="lantern">East lantern</button>
      <button class="lantern">South lantern</button>
    </section>
  </main>
  <script src="game.js"></script>
</body>
</html>
`,
    "public/game.js": `let lit = 0;
document.getElementById("begin").addEventListener("click", () => {
    document.getElementById("menu").remove();
    document.getElementById("board").hidden = false;
    document.getElementById("status").textContent = "Light every lantern before the fog arrives.";
});
for (const lantern of document.querySelectorAll(".lantern")) {
    lantern.addEventListener("click", () => {
        lantern.disabled = true;
        lit += 1;
        document.getElementById("lit").textContent = String(lit);
        if (lit === 3) document.getElementById("status").textContent = "The harbour is safe.";
    });
}
`
};

/**
An arcade game drawn on one canvas, served the way a dev server serves:
on every interface by default.
*/
const COMET_DRIFT = {
    "package.json": JSON.stringify({ name: "comet-drift", version: "1.0.0", type: "module", scripts: { dev: "node dev-server.mjs" } }, null, 2),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "dev-server.mjs": `import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
const server = createServer(async (request, response) => {
    try {
        const name = request.url === "/" ? "index.html" : request.url.slice(1).replace(/[^a-z.]/gu, "");
        response.writeHead(200, { "content-type": name.endsWith(".js") ? "text/javascript" : "text/html" });
        response.end(await readFile(new URL(name, import.meta.url)));
    } catch {
        response.writeHead(404).end();
    }
});
server.listen(5173, "::", () => console.log("  ➜  Local:   http://localhost:5173/"));
`,
    "index.html": `<!doctype html>
<html><head><title>Comet Drift</title><style>body{margin:0;background:#000}canvas{display:block}</style></head>
<body><canvas id="sky" width="640" height="400"></canvas><script type="module" src="comet.js"></script></body></html>
`,
    "comet.js": `const canvas = document.getElementById("sky");
canvas.width = innerWidth;
canvas.height = innerHeight;
const context = canvas.getContext("2d");
const ship = { x: canvas.width / 2, y: canvas.height / 2 };
let started = false;
function draw() {
    context.fillStyle = "#000";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#fff";
    context.font = "20px sans-serif";
    if (!started) context.fillText("Click to launch", canvas.width / 2 - 70, 60);
    context.fillStyle = started ? "#4cf" : "#888";
    context.beginPath();
    context.arc(ship.x, ship.y, 16, 0, Math.PI * 2);
    context.fill();
}
canvas.addEventListener("click", () => { started = true; draw(); });
addEventListener("keydown", (event) => {
    if (!started) return;
    if (event.key === "ArrowRight") ship.x += 24;
    if (event.key === "ArrowLeft") ship.x -= 24;
    if (event.key === "ArrowUp") ship.y -= 24;
    if (event.key === "ArrowDown") ship.y += 24;
    draw();
});
draw();
`
};

interface Played {
    readonly controlsBefore: readonly string[];
    readonly controlsAfter: readonly string[];
    readonly framesSeen: readonly string[];
}

/**
A first-time player that knows only what its tools tell it: it finds how the
game starts in its declared scripts, starts it, and plays what it sees.
*/
async function firstTimePlayer(turn: StandInTurn, played: { value: Played | null }): Promise<number> {
    const scripts = await turn.call("playtest.listScripts");
    assert.equal(scripts.isError, false, scripts.text);
    const packages = (scripts.json?.packages ?? []) as { path: string; manifest: string; scripts: Record<string, string> }[];
    const owner = packages.find((entry) => entry.scripts.start !== undefined || entry.scripts.dev !== undefined);
    assert.ok(owner, scripts.text);
    const script = owner.scripts.start === undefined ? "dev" : "start";
    const launched = await turn.call("playtest.launchGame", {
        kind: "snapshot",
        considered: {
            candidate: { kind: "script", packagePath: owner.path, script, install: false, buildScript: null },
            reason: `${owner.manifest} declares a ${script} script and no dependencies to install.`,
            evidence: [owner.manifest]
        }
    });
    assert.equal(launched.isError, false, launched.text);
    const framesSeen: string[] = [];
    const before = await turn.call("playtest.snapshot");
    assert.equal(before.isError, false, before.text);
    framesSeen.push(String(before.json?.frame));
    const controlsBefore = controlReferences(before).map((control) => control.name);
    await turn.call("playtest.note", { kind: "intention", text: "Start playing from the first screen.", cites: { frame: framesSeen[0]! } });
    await turn.call("playtest.note", { kind: "expectation", text: "The first screen will change.", cites: { frame: framesSeen[0]! } });
    const first = controlReferences(before).find((control) => control.role === "button");
    if (first) {
        assert.equal((await turn.call("playtest.click", { target: { ref: first.ref } })).isError, false);
    } else {
        const viewport = before.json?.viewport as { width: number; height: number };
        const click = await turn.call("playtest.click", {
            target: { frame: framesSeen[0]!, x: Math.round(viewport.width / 2), y: Math.round(viewport.height / 2) }
        });
        assert.equal(click.isError, false, click.text);
        for (const key of ["ArrowRight", "ArrowRight", "ArrowUp"]) {
            assert.equal((await turn.call("playtest.pressKey", { key })).isError, false);
        }
    }
    const after = await turn.call("playtest.snapshot");
    assert.equal(after.isError, false, after.text);
    framesSeen.push(String(after.json?.frame));
    played.value = { controlsBefore, controlsAfter: controlReferences(after).map((control) => control.name), framesSeen };
    const finished = await turn.call(
        "playtest.finish",
        finishArguments(framesSeen[1]!, { summary: "I started the game from its own files and played its first screen.", isFocused: false })
    );
    assert.equal(finished.isError, false, finished.text);
    return 0;
}

async function firstPlay(t: TestContext, files: Readonly<Record<string, string>>) {
    const workspace = gameRepository(t, files);
    const workspaceId = "fixture/zero-setup";
    const artifactRoot = mkdtempSync(path.join(tmpdir(), "zero-setup-artifacts-"));
    t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
    const episodes: PlaytestEpisode[] = [];
    const batches: PlaytestBatch[] = [];
    const fixture = visualEpisodeFixture({ workspaceId, limits: {} });
    const grants = grantStore(
        playtestingGrant(workspaceId, { allowRunningUrl: false, limits: playtestingLimits({ wallTimeMs: 120_000, inputsPerEpisode: 10 }) })
    );
    const episodeTools = new PlaytestEpisodeToolRegistry();
    const played: { value: Played | null } = { value: null };
    const player = standInPlayer(episodeTools, (turn) => firstTimePlayer(turn, played));
    const sandboxRoot = path.join(temporaryDirectory(t), "p");
    const control = createPlaytestRunControl({
        artifactStoreForWorkspace: () => new PlaytestArtifactStore({ workspaceId, rootDirectory: artifactRoot }),
        playtestRepository: fixture.repository(episodes, batches),
        launchIntentRepository: inMemoryPlaytestLaunchIntentRepository(),
        grantRepository: grants,
        readWorkspaceCatalog: () => ({
            status: "valid",
            workspaces: [{ id: workspaceId, baseBranch: "main", enabled: true, agentRoles: null, localPath: workspace }]
        }),
        gameSandbox: new GameSessionSandbox({ root: sandboxRoot }),
        episodeTools,
        player
    });
    const session = consoleOperatorSession(workspaceId);
    const capabilities = await control.getCapabilities(session, workspaceId);
    assert.equal(capabilities.launchSources.commit.status, "ready", JSON.stringify(capabilities.launchSources.commit));
    assert.equal(capabilities.launchSources.url.status, "unavailable", "the grant allows no running URL; the game is started from its files");
    const receipt = await control.startRun(session, {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        workspaceId,
        requestId: "zero-setup-first-play",
        capabilityRevision: capabilities.capabilityRevision,
        launchSource: { kind: "commit" },
        persona: "first-time-player",
        areasOfFocus: null,
        limits: grants.grant!.limits,
        reproduction: null
    });
    for (let wait = 0; wait < 5; wait += 1) {
        const status = await control.waitForRun(session, workspaceId, receipt.batchId, 30_000);
        if (status.status !== "running") break;
    }
    const episode = episodes.at(-1);
    assert.ok(episode, player.failures.join("\n"));
    assert.ok(played.value, player.failures.join("\n"));
    return {
        episode,
        episodes,
        played: played.value,
        player,
        artifacts: new PlaytestArtifactStore({ workspaceId, rootDirectory: artifactRoot }),
        control,
        session,
        workspaceId,
        limits: grants.grant!.limits
    };
}

function assertFirstPlay(run: Awaited<ReturnType<typeof firstPlay>>, script: string, hostname = "127.0.0.1"): void {
    const { episode } = run;
    assert.deepEqual(run.player.failures, []);
    assert.equal(episode.status, "completed", JSON.stringify(episode.missingReasons));
    assert.deepEqual(episode.launchSource, { kind: "commit" });
    assert.equal(episode.executionProvenance.source.kind, "repo-checkout");
    assert.equal(episode.persona, "first-time-player");
    assert.deepEqual(episode.identity.player, run.player.identity);
    const receipt = episode.launchReceipt;
    assert.ok(receipt);
    assert.equal(receipt.result, "ready");
    assert.equal(receipt.snapshot.source, "commit");
    assert.deepEqual(receipt.listenConstraint, GAME_LISTEN_CONSTRAINT);
    assert.equal(receipt.attempts[0]?.considered.candidate.kind, "script");
    assert.ok(receipt.attempts[0]?.considered.candidate.kind === "script" && receipt.attempts[0].considered.candidate.script === script);
    const ready = receipt.attempts[0]?.result;
    assert.ok(ready?.status === "ready");
    assert.equal(new URL(ready.origin).hostname, hostname, "a server that never named loopback was constrained to it");
    assert.ok(episode.launchLogs.length > 0, "the launch step's output is an episode artifact");
    for (const log of episode.launchLogs) assert.ok(run.artifacts.referenceForId(log.artifact.artifactId));
    const watched = run.episodes.find((revision) => revision.status === "started" && revision.launchReceipt?.result === "ready");
    assert.ok(watched, "Watch reads the ready receipt from a revision of the running episode");
    assert.ok(watched.revision < episode.revision);
    assert.deepEqual(watched.launchLogs, episode.launchLogs, "a log stored while the episode ran is the one the final revision names");
    assert.ok(episode.toolTimeline);
    // The measures' facts are Runtime's own: the page was watched while the
    // browser was open, and every input the player sent was delivered.
    assert.ok(episode.pageSignals !== null && episode.pageSignals.observedMs > 0);
    assert.ok((episode.toolCounts?.inputs.attempted ?? 0) > 0);
    assert.equal(episode.toolCounts?.inputs.admitted, episode.toolCounts?.inputs.attempted);
    assert.equal(episode.stepCount, 2, "one trace step per observation");
    assert.equal(episode.playerDebrief.status, "complete");
    assert.notEqual(run.played.framesSeen[0], run.played.framesSeen[1]);
}

test("[host] a first-time player starts and plays a DOM game that has no AutoDev files", host, async (t) => {
    const run = await firstPlay(t, LANTERN_KEEPER);
    assertFirstPlay(run, "start");
    assert.ok(run.played.controlsBefore.includes("Begin the night"));
    assert.ok(run.played.controlsAfter.includes("North lantern"), "the click reached the game and the game answered it");
    assert.ok(!run.played.controlsAfter.includes("Begin the night"));
});

test("[host] a first-time player starts and plays a game that Python's own server serves", host, async (t) => {
    const manifest = { name: "lantern-keeper", private: true, scripts: { start: "python3 -m http.server $PORT --directory public" } };
    const run = await firstPlay(t, { ...LANTERN_KEEPER, "package.json": JSON.stringify(manifest) });
    // Python asks for "::" by default, whose loopback is the IPv6 one.
    assertFirstPlay(run, "start", "[::1]");
    assert.ok(run.played.controlsAfter.includes("North lantern"), "the click reached the game and the game answered it");
});

test("[host] a first-time player starts and plays a canvas game that has no AutoDev files", host, async (t) => {
    const run = await firstPlay(t, COMET_DRIFT);
    assertFirstPlay(run, "dev");
    assert.deepEqual(run.played.controlsBefore, [], "a canvas game offers no controls to read; it is played by pointer and keys");
});

/**
Lantern Keeper with a defect on its main path: beginning the night throws.
*/
const FOGGY_LANTERN_KEEPER: Readonly<Record<string, string>> = {
    ...LANTERN_KEEPER,
    "public/game.js": LANTERN_KEEPER["public/game.js"]!.replace(
        'document.getElementById("menu").remove();',
        'document.getElementById("menu").remove();\n    setTimeout(() => { throw new TypeError("the fog layer is missing"); }, 0);'
    )
};

test("[host] a page error the player met is reproduced by replaying its admitted calls on the same snapshot", host, async (t) => {
    const run = await firstPlay(t, FOGGY_LANTERN_KEEPER);
    const source = run.episode;
    const symptom = { kind: "page-error", text: "the fog layer is missing" } as const;
    assert.ok(
        source.pageSignals?.pageErrors.samples.some((entry) => entry.text === symptom.text),
        JSON.stringify(source.pageSignals)
    );
    const capabilities = await run.control.getCapabilities(run.session, run.workspaceId);
    const request = {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        workspaceId: run.workspaceId,
        requestId: "zero-setup-reproduction",
        capabilityRevision: capabilities.capabilityRevision,
        launchSource: { kind: "commit" },
        persona: "first-time-player",
        areasOfFocus: null,
        limits: { ...run.limits, episodeCount: 1 },
        reproduction: { source: { batchId: source.batchId, episodeId: source.episodeId }, symptom }
    } as const;
    // A symptom the source episode never showed is not reproduced; it is refused.
    await assert.rejects(
        run.control.startRun(run.session, {
            ...request,
            requestId: "unseen",
            reproduction: { ...request.reproduction, symptom: { kind: "page-error", text: "never seen" } }
        }),
        /does not show that symptom/u
    );
    const receipt = await run.control.startRun(run.session, request);
    for (let wait = 0; wait < 5; wait += 1) {
        const status = await run.control.waitForRun(run.session, run.workspaceId, receipt.batchId, 30_000);
        if (status.status !== "running") break;
    }
    const reproduced = run.episodes.findLast((episode) => episode.batchId === receipt.batchId);
    assert.ok(reproduced);
    assert.equal(reproduced.identity.player?.agentRole, "replay", "Runtime replayed the calls; no agent was dispatched");
    assert.equal(reproduced.launchReceipt?.snapshot.contentDigest, source.launchReceipt?.snapshot.contentDigest);
    assert.deepEqual(
        { ...reproduced.reproduction, replayedCalls: undefined, admittedCalls: undefined },
        {
            schema: "autodev-playtest-reproduction-v1",
            source: { batchId: source.batchId, episodeId: source.episodeId },
            symptom,
            conditions: "matched",
            outcome: "reproduced",
            replayedCalls: undefined,
            admittedCalls: undefined
        }
    );
    assert.ok((reproduced.reproduction?.replayedCalls ?? 0) >= 3, "the launch, the reads and the click were replayed");
    assert.equal(reproduced.reproduction?.admittedCalls, reproduced.reproduction?.replayedCalls);
    assert.equal(reproduced.toolCounts?.inputs.admitted, source.toolCounts?.inputs.admitted);
});
