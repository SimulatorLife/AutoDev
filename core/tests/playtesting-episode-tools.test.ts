import assert from "node:assert/strict";
import test from "node:test";

import {
    assertPlaytestEpisodeToolEvent,
    isPlaytestEpisodeToolName,
    PLAYTEST_EPISODE_TOOL_EVENT_SCHEMA,
    PLAYTEST_EPISODE_TOOL_NAMES,
    PLAYTEST_EPISODE_TOOLS,
    type PlaytestEpisodeToolEvent
} from "../src/playtesting/index.ts";

const EVENT: PlaytestEpisodeToolEvent = {
    schema: PLAYTEST_EPISODE_TOOL_EVENT_SCHEMA,
    sequence: 0,
    tool: "playtest.click",
    requestedTool: "playtest.click",
    category: "browser",
    arguments: { target: { ref: "c-1" } },
    outcome: "completed",
    refusal: null,
    summary: "click sent",
    receivedAt: "2026-12-26T10:00:00.000Z",
    completedAt: "2026-12-26T10:00:00.200Z",
    frameBefore: "frame-a",
    frameAfter: "frame-b",
    frames: ["frame-a", "frame-b"]
};

test("every episode tool sends a granted input kind or none, and only inputs name one", () => {
    assert.equal(new Set(PLAYTEST_EPISODE_TOOL_NAMES).size, PLAYTEST_EPISODE_TOOL_NAMES.length);
    for (const name of PLAYTEST_EPISODE_TOOL_NAMES) {
        assert.ok(name.startsWith("playtest."));
        const { category, input } = PLAYTEST_EPISODE_TOOLS[name];
        if (input !== null) assert.equal(category, "browser", name);
    }
    assert.equal(isPlaytestEpisodeToolName("playtest.evaluate"), false);
    assert.equal(isPlaytestEpisodeToolName("toString"), false);
});

test("a tool event is ordered, typed and consistent with its outcome", () => {
    assertPlaytestEpisodeToolEvent(EVENT, 0);
    assert.throws(() => assertPlaytestEpisodeToolEvent(EVENT, 1), /invalid/u);
    assert.throws(() => assertPlaytestEpisodeToolEvent({ ...EVENT, outcome: "refused" }, 0), /invalid/u);
    assert.throws(() => assertPlaytestEpisodeToolEvent({ ...EVENT, refusal: "grant-revoked" }, 0), /invalid/u);
    assert.throws(() => assertPlaytestEpisodeToolEvent({ ...EVENT, category: "record" }, 0), /invalid/u);
    assert.throws(() => assertPlaytestEpisodeToolEvent({ ...EVENT, completedAt: "2026-12-26T09:59:59.000Z" }, 0), /invalid/u);
    assertPlaytestEpisodeToolEvent(
        {
            ...EVENT,
            tool: null,
            requestedTool: "playtest.evaluate",
            category: null,
            outcome: "refused",
            refusal: "unknown-tool",
            frameBefore: null,
            frameAfter: null,
            frames: []
        },
        0
    );
});
