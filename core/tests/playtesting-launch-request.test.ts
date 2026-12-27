import assert from "node:assert/strict";
import test from "node:test";

import {
    isPlaytestLaunchOrigin,
    playtestLaunchRequestSchema,
    playtestLaunchUrlOrigin,
    playtestRecordedLaunchSourceSchema,
    recordedPlaytestLaunchSource
} from "../src/playtesting/index.ts";

const REQUEST = {
    schema: "autodev-playtest-launch-v3",
    workspaceId: "owner/game",
    requestId: "request-1",
    capabilityRevision: "a".repeat(64),
    launchSource: { kind: "commit" },
    persona: "first-time-player",
    areasOfFocus: null,
    limits: {
        episodeCount: 1,
        wallTimeMs: 60_000,
        inputsPerEpisode: 10,
        toolCallsPerEpisode: 10,
        modelCostUsdCentsPerEpisode: 10,
        artifactBytesPerEpisode: 1024,
        launchAttemptsPerEpisode: 1
    },
    reproduction: null
} as const;

test("a launch URL is canonical, HTTPS or loopback HTTP, and carries no credentials, query or fragment", () => {
    for (const [url, origin] of [
        ["https://games.example.test/play", "https://games.example.test"],
        ["http://localhost:5173/", "http://localhost:5173"],
        ["http://127.0.0.1:5173/game/", "http://127.0.0.1:5173"],
        ["http://[::1]:5173/", "http://[::1]:5173"]
    ] as const) {
        assert.equal(playtestLaunchUrlOrigin(url), origin);
        assert.equal(isPlaytestLaunchOrigin(origin), true);
    }
    for (const url of [
        "https://games.example.test/start?token=private",
        "https://games.example.test/?",
        "https://user:password@games.example.test/",
        "http://games.example.test/",
        "http://127.0.0.1.example.test/",
        "http://192.168.1.4:5173/",
        "file:///Applications/game/index.html",
        "javascript:alert(1)",
        "https://games.example.test/#/private",
        "http://localhost:5173",
        "HTTPS://games.example.test/",
        "https://games.example.test/a/../b",
        ` https://games.example.test/`,
        `https://games.example.test/${"x".repeat(2048)}`,
        "",
        null
    ]) {
        assert.equal(playtestLaunchUrlOrigin(url), null, String(url));
    }
    for (const origin of ["https://games.example.test/", "https://*.example.test", "http://games.example.test", "null", ""]) {
        assert.equal(isPlaytestLaunchOrigin(origin), false, origin);
    }
});

test("a launch request names a source, a persona, a focus, limits and what it reproduces, and nothing else", () => {
    assert.deepEqual(playtestLaunchRequestSchema.parse(REQUEST), REQUEST);
    const reproduction = { source: { batchId: "batch-1", episodeId: "episode-1" }, symptom: { kind: "page-error", text: "lantern is undefined" } };
    assert.equal(playtestLaunchRequestSchema.safeParse({ ...REQUEST, reproduction }).success, true);
    assert.equal(
        playtestLaunchRequestSchema.safeParse({ ...REQUEST, reproduction: { ...reproduction, symptom: { kind: "player-said-so" } } }).success,
        false
    );
    for (const launchSource of [{ kind: "working-tree" }, { kind: "url", url: "http://localhost:5173/" }]) {
        assert.equal(playtestLaunchRequestSchema.safeParse({ ...REQUEST, launchSource }).success, true);
    }
    for (const invalid of [
        { ...REQUEST, unexpected: "value" },
        { ...REQUEST, persona: "expert" },
        { ...REQUEST, launchSource: { kind: "commit", url: "http://localhost:5173/" } },
        { ...REQUEST, launchSource: { kind: "url" } },
        { ...REQUEST, launchSource: { kind: "url", url: "http://games.example.test/" } },
        { ...REQUEST, launchSource: { kind: "script" } },
        { ...REQUEST, limits: { ...REQUEST.limits, inputsPerEpisode: 0 } }
    ]) {
        assert.equal(playtestLaunchRequestSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
    }
});

test("evidence records a URL source by origin and never its path", () => {
    const recorded = recordedPlaytestLaunchSource({ kind: "url", url: "https://games.example.test/private/build-7" });
    assert.deepEqual(recorded, { kind: "url", origin: "https://games.example.test" });
    assert.deepEqual(recordedPlaytestLaunchSource({ kind: "working-tree" }), { kind: "working-tree" });
    assert.equal(playtestRecordedLaunchSourceSchema.safeParse(recorded).success, true);
    assert.equal(playtestRecordedLaunchSourceSchema.safeParse({ kind: "url", origin: "https://games.example.test/private" }).success, false);
    assert.throws(() => recordedPlaytestLaunchSource({ kind: "url", url: "http://games.example.test/" }), TypeError);
});
