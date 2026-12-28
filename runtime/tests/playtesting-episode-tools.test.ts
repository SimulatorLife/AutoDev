import assert from "node:assert/strict";
import test from "node:test";

import { assertPlaytestEpisodeToolEvent, PLAYTEST_EPISODE_TOOL_NAMES } from "@simulatorlife/autodev-core";

import { harness, LAUNCH } from "./support/playtesting-episode-tools.ts";

test("every call becomes one ordered event with Runtime timestamps, refused and unknown calls included", async () => {
    const { session, cleanup } = harness();
    try {
        await session.call("playtest.readFile", { path: "README.md" });
        await session.call("playtest.evaluate", { script: "document.cookie" });
        await session.call("playtest.readFile", { path: "../../etc/passwd" });
        const events = session.timeline();
        assert.deepEqual(
            events.map((event) => [event.sequence, event.requestedTool, event.outcome, event.refusal]),
            [
                [0, "playtest.readFile", "completed", null],
                [1, "playtest.evaluate", "refused", "unknown-tool"],
                [2, "playtest.readFile", "refused", "path-outside-snapshot"]
            ]
        );
        for (const [index, event] of events.entries()) assertPlaytestEpisodeToolEvent(event, index);
        assert.ok(Date.parse(events[1]!.receivedAt) > Date.parse(events[0]!.completedAt) - 1);
    } finally {
        cleanup();
    }
});

test("no excluded capability exists: JS evaluation, uploads, downloads, storage, new origins, shell and writes are refused", async () => {
    const { session, cleanup } = harness();
    try {
        for (const excluded of [
            "playtest.evaluate",
            "playtest.uploadFile",
            "playtest.download",
            "playtest.setCookie",
            "playtest.clearStorage",
            "playtest.newTab",
            "playtest.shell",
            "playtest.writeFile",
            "browser_evaluate",
            "playwright.browser_navigate"
        ]) {
            const result = await session.call(excluded, {});
            assert.equal(result.refusal, "unknown-tool", excluded);
        }
        for (const name of PLAYTEST_EPISODE_TOOL_NAMES) {
            assert.doesNotMatch(name, /evaluate|upload|download|cookie|storage|shell|write|tab/iu);
        }
        await session.call("playtest.launchGame", LAUNCH);
        const away = await session.call("playtest.navigate", { path: "https://example.com/" });
        assert.equal(away.refusal, "origin-not-approved");
        const back = await session.call("playtest.goBack", {});
        assert.equal(back.refusal, "origin-not-approved");
        const otherEpisodeFrame = await session.call("playtest.readFrame", { frame: "frame-from-another-episode" });
        assert.equal(otherEpisodeFrame.refusal, "frame-not-in-episode");
        const unknownLaunchArguments = await session.call("playtest.launchGame", { kind: "url", url: "https://example.com" });
        assert.equal(unknownLaunchArguments.refusal, "invalid-arguments");
    } finally {
        cleanup();
    }
});

test("a first-time player loses the snapshot-reading tools once the game is ready", async () => {
    const { session, opened, cleanup } = harness();
    try {
        assert.ok(session.tools().includes("playtest.readFile"));
        const launched = await session.call("playtest.launchGame", LAUNCH);
        assert.equal(launched.outcome, "completed");
        assert.deepEqual(opened, ["http://127.0.0.1:5555/"]);
        assert.ok(!launched.tools.includes("playtest.readFile"));
        const read = await session.call("playtest.readFile", { path: "README.md" });
        assert.equal(read.refusal, "snapshot-reads-withdrawn");
        const again = await session.call("playtest.launchGame", LAUNCH);
        assert.equal(again.refusal, "launch-attempts-exhausted");
    } finally {
        cleanup();
    }
});

test("an informed player keeps reading the snapshot; a URL game has no snapshot at all", async () => {
    const informed = harness({ persona: "readme-informed-player" });
    try {
        await informed.session.call("playtest.launchGame", LAUNCH);
        assert.equal((await informed.session.call("playtest.readFile", { path: "README.md" })).outcome, "completed");
    } finally {
        informed.cleanup();
    }
    const url = harness({ source: { kind: "url", entryUrl: "http://127.0.0.1:7777/play" } });
    try {
        assert.ok(!url.session.tools().includes("playtest.listFiles"));
        assert.equal((await url.session.call("playtest.listFiles", {})).refusal, "snapshot-unavailable");
        assert.equal((await url.session.call("playtest.launchGame", LAUNCH)).refusal, "launch-not-permitted");
        assert.equal((await url.session.call("playtest.launchGame", { kind: "url" })).outcome, "completed");
        assert.deepEqual(url.opened, ["http://127.0.0.1:7777/play"]);
    } finally {
        url.cleanup();
    }
});

test("inputs are gated on the grant, the input kinds granted and an open game, and record frames before and after", async () => {
    const { session, inputs, grant, cleanup } = harness({ inputKinds: ["keyboard"] });
    try {
        assert.equal((await session.call("playtest.pressKey", { key: "ArrowUp" })).refusal, "game-not-ready");
        await session.call("playtest.launchGame", LAUNCH);
        assert.ok(!session.tools().includes("playtest.click"));
        assert.equal((await session.call("playtest.click", { target: { ref: "c-start" } })).refusal, "input-kind-not-granted");
        const pressed = await session.call("playtest.pressKey", { key: "ArrowUp" });
        assert.equal(pressed.outcome, "completed");
        const event = session.timeline().at(-1)!;
        assert.ok(event.frameBefore !== null && event.frameAfter !== null && event.frameBefore !== event.frameAfter);
        assert.deepEqual(event.frames, [event.frameBefore, event.frameAfter]);
        grant.live = false;
        assert.equal((await session.call("playtest.pressKey", { key: "ArrowUp" })).refusal, "grant-revoked");
        assert.equal(inputs.length, 1);
        // The record can still be read once the grant is gone.
        assert.equal((await session.call("playtest.readTimeline", {})).outcome, "completed");
    } finally {
        cleanup();
    }
});

test("the episode counts how its inputs were handled and keeps the page's signals", async () => {
    const { session, grant, cleanup } = harness({ inputKinds: ["keyboard"] });
    try {
        await session.call("playtest.pressKey", { key: "ArrowUp" });
        await session.call("playtest.launchGame", LAUNCH);
        await session.call("playtest.click", { target: { ref: "c-start" } });
        await session.call("playtest.pressKey", { key: "ArrowUp" });
        grant.live = false;
        await session.call("playtest.pressKey", { key: "ArrowUp" });
        assert.deepEqual(session.toolCounts(), {
            inputs: { attempted: 4, admitted: 1, refused: 3, unacknowledged: 0, unchanged: 0, changeUnknown: 0 },
            refusals: [
                { refusal: "game-not-ready", count: 1 },
                { refusal: "grant-revoked", count: 1 },
                { refusal: "input-kind-not-granted", count: 1 }
            ]
        });
        // The page's signals are the browser's, complete once it has closed.
        assert.equal(session.pageSignals(), null);
        await session.close();
        assert.equal(session.pageSignals()?.consoleErrors.count, 1);
        assert.equal(session.pageSignals()?.observedMs, 1000);
    } finally {
        cleanup();
    }
});

test("a point can only be cited on a frame this episode captured", async () => {
    const { session, inputs, cleanup } = harness();
    try {
        await session.call("playtest.launchGame", LAUNCH);
        const refused = await session.call("playtest.click", { target: { frame: "not-ours", x: 10, y: 10 } });
        assert.equal(refused.refusal, "frame-not-in-episode");
        const shot = await session.call("playtest.screenshot", {});
        assert.equal(shot.image?.mediaType, "image/png");
        const frame = session.frames().at(-1)!.artifactId;
        assert.equal((await session.call("playtest.click", { target: { frame, x: 10, y: 10 } })).outcome, "completed");
        assert.deepEqual(inputs, [{ kind: "click", target: { frame, x: 10, y: 10 } }]);
    } finally {
        cleanup();
    }
});

test("the tool-call budget is the smaller of grant and request and counts every call", async () => {
    const { session, cleanup } = harness({ toolCallLimit: 3 });
    try {
        await session.call("playtest.listFiles", {});
        await session.call("playtest.unknown", {});
        await session.call("playtest.listScripts", {});
        const over = await session.call("playtest.listFiles", {});
        assert.equal(over.refusal, "tool-call-budget-exhausted");
        assert.equal(session.timeline().length, 4);
        await session.settled;
    } finally {
        cleanup();
    }
});

test("calls beyond the rate are refused, and the rate is a second", async () => {
    const { session, clock, cleanup } = harness({ now: () => clock.now });
    const fixedClock = clock;
    try {
        const results: Awaited<ReturnType<typeof session.call>>[] = [];
        while (results.length < 200) {
            const result = await session.call("playtest.listFiles", {});
            results.push(result);
            if (result.refusal !== null) break;
        }
        const refused = results.findIndex((result) => result.refusal === "rate-limited");
        assert.ok(refused > 0, "the first calls of a second are carried out");
        assert.ok(
            results.slice(0, refused).every((result) => result.outcome === "completed"),
            "only the rate refuses the calls before it"
        );
        assert.equal(results.at(-1)?.refusal, "rate-limited");
        fixedClock.now += 999;
        assert.equal((await session.call("playtest.listFiles", {})).refusal, "rate-limited", "the rate is still in force before the second is over");
        fixedClock.now += 1;
        assert.equal((await session.call("playtest.listFiles", {})).outcome, "completed", "the rate lasts a second");
    } finally {
        cleanup();
    }
});

test("notes are timestamped by Runtime and a late expectation cites an earlier call", async () => {
    const { session, cleanup } = harness();
    try {
        await session.call("playtest.launchGame", LAUNCH);
        await session.call("playtest.pressKey", { key: "Space" });
        const late = await session.call("playtest.note", { kind: "expectation", text: "Space should jump", cites: { sequence: 1 } });
        assert.equal(late.outcome, "completed");
        const [note] = session.notes();
        assert.equal(note?.sequence, 2);
        assert.ok(note && "sequence" in note.cites && note.cites.sequence < note.sequence);
        assert.equal(
            (await session.call("playtest.note", { kind: "observation", text: "future", cites: { sequence: 99 } })).refusal,
            "citation-not-in-episode"
        );
    } finally {
        cleanup();
    }
});

test("finish records the debrief against the episode's own frames and ends play", async () => {
    const { session, cleanup } = harness();
    try {
        await session.call("playtest.launchGame", LAUNCH);
        await session.call("playtest.snapshot", {});
        const frame = session.frames()[0]!;
        const unsupported = await session.call("playtest.finish", {
            outcome: "unattempted",
            summary: "Played the title screen.",
            objective: null,
            inScope: [],
            forbiddenScope: [],
            stopCriteria: [],
            evidence: ["somebody-else"]
        });
        assert.equal(unsupported.refusal, "frame-not-in-episode");
        const finished = await session.call("playtest.finish", {
            outcome: "unattempted",
            summary: "Played the title screen.",
            objective: null,
            inScope: [],
            forbiddenScope: [],
            stopCriteria: [],
            evidence: [frame.artifactId]
        });
        assert.equal(finished.outcome, "completed");
        await session.settled;
        assert.deepEqual(session.finish()?.evidence, [{ kind: "frame", id: frame.artifactId, step: frame.sequence, frameIndex: 0 }]);
        assert.equal((await session.call("playtest.pressKey", { key: "Space" })).refusal, "episode-finished");
        const closed = await session.close();
        assert.ok(closed.timeline !== null);
    } finally {
        cleanup();
    }
});

test("cancellation ends the episode", async () => {
    const { session, abort, cleanup } = harness();
    try {
        abort.abort();
        await session.settled;
        assert.equal((await session.call("playtest.listFiles", {})).refusal, "episode-ended");
    } finally {
        cleanup();
    }
});
