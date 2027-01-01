import assert from "node:assert/strict";
import test from "node:test";

import type { PlaytestEpisode } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { readyLaunchReceipt } from "../../core/tests/support/playtesting-launch-receipt.ts";
import { visualEpisodeRecord } from "../../runtime/tests/support/playtesting-visual-records.ts";
import { PlaytestingLaunchReceipt } from "../src/features/playtesting/PlaytestingLaunchReceipt.ts";

const WORKSPACE = "fixture/game";

function episode(overrides: Partial<PlaytestEpisode>): PlaytestEpisode {
    return visualEpisodeRecord({ workspaceId: WORKSPACE, batchId: "batch-receipt", assignmentId: "a-0001", overrides });
}

function render(record: PlaytestEpisode): string {
    return renderToStaticMarkup(React.createElement(PlaytestingLaunchReceipt, { episode: record, workspaceId: WORKSPACE }));
}

const SERVE_LOG = {
    logId: "attempt-1-serve",
    artifact: { artifactId: "launch-log-episode-attempt-1-serve", sha256: "a".repeat(64), bytes: 80, mediaType: "text/plain; charset=utf-8" }
};

test("the launch receipt shows the snapshot, candidates, steps, readiness, listen constraint and stored logs", () => {
    const html = render(
        episode({ launchSource: { kind: "commit" }, status: "completed", launchReceipt: readyLaunchReceipt, launchLogs: [SERVE_LOG] })
    );
    assert.match(html, /data-launch-result="ready"/u);
    assert.match(html, new RegExp(`Commit ${"b".repeat(40)}`, "u"));
    assert.match(html, /Script &quot;dev&quot; in \. after frozen-lockfile install/u);
    assert.match(html, /The README says to run the dev script\./u);
    assert.match(html, /README\.md/u);
    assert.match(html, /pnpm at \. \(pnpm-lock\.yaml\)/u);
    assert.match(html, /Ready at http:\/\/127\.0\.0\.1:5173\/ \(HTTP 200, from the address the game announced\)/u);
    assert.match(html, /1 of 3 allowed/u);
    assert.match(html, /listens-beyond-loopback/u);
    assert.match(
        html,
        /href="\/api\/playtesting\/episodes\/[^"]+\/media\/launch-log-episode-attempt-1-serve\?workspaceId=fixture%2Fgame"[^>]*data-launch-log="attempt-1-serve"/u
    );
    assert.match(html, /Log not stored \(100 bytes; SHA-256 aaaaaaaaaaaa\)/u, "a step whose log was not stored is named by its digest, not linked");
    assert.match(html, /data-launch-receipt-live="false"/u);
});

test("the receipt and every attempt render exact launch times through the shared instant display", () => {
    const receipt = {
        ...readyLaunchReceipt,
        startedAt: "2026-12-26T10:00:00.000Z",
        attempts: readyLaunchReceipt.attempts.map((attempt) => ({ ...attempt, startedAt: "2026-12-26T10:00:01.000Z" }))
    };
    const html = render(episode({ launchSource: { kind: "commit" }, status: "completed", launchReceipt: receipt }));
    assert.match(html, /<time dateTime="2026-12-26T10:00:00\.000Z">2026-12-26 10:00:00 UTC<\/time>/u);
    assert.match(html, /<time dateTime="2026-12-26T10:00:01\.000Z">2026-12-26 10:00:01 UTC<\/time>/u);
    assert.match(html, /data-launch-fact="Launch time"/u);
    assert.match(html, /5,200 ms/u);
});

test("a working-tree receipt is never shown as a clean commit", () => {
    const receipt = { ...readyLaunchReceipt, snapshot: { ...readyLaunchReceipt.snapshot, source: "working-tree" as const, dirty: true } };
    const html = render(episode({ launchSource: { kind: "working-tree" }, status: "completed", launchReceipt: receipt }));
    assert.match(html, new RegExp(`Working tree on HEAD ${"b".repeat(40)} · dirty · digest ${"a".repeat(64)}`, "u"));
});

test("a launch the player found impossible shows its conclusion and evidence", () => {
    const receipt = {
        ...readyLaunchReceipt,
        attempts: [],
        conclusion: { result: "launch-not-found" as const, explanation: "No script or HTML entry starts a game.", evidence: ["package.json"] },
        result: "launch-not-found" as const
    };
    const html = render(episode({ launchSource: { kind: "commit" }, status: "completed", launchReceipt: receipt }));
    assert.match(html, /data-launch-result="launch-not-found"/u);
    assert.match(html, /data-launch-conclusion="launch-not-found"/u);
    assert.match(html, /No script or HTML entry starts a game\./u);
    assert.match(html, /No launch was attempted\./u);
});

test("Watch says a receipt is pending while the episode runs, and a URL launch has none", () => {
    const live = render(episode({ launchSource: { kind: "commit" }, status: "started", launchReceipt: null }));
    assert.match(live, /data-launch-receipt-live="true"/u);
    assert.match(live, /No launch attempt has finished yet\./u);
    const url = render(episode({ launchSource: { kind: "url", origin: "https://game.example" }, status: "completed", launchReceipt: null }));
    assert.match(url, /Running URL https:\/\/game\.example: Runtime launched nothing/u);
});
