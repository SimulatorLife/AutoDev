/**
The launch receipt contract: what a record of starting a game may state.
*/
import assert from "node:assert/strict";
import test from "node:test";

import { z } from "zod";

import {
    isPlaytestSnapshotPath,
    playtestConsideredLaunchCandidateSchema,
    playtestLaunchConclusionSchema,
    type PlaytestLaunchReceipt,
    playtestLaunchReceiptSchema,
    playtestLaunchResult
} from "../src/playtesting/index.ts";
import { readyLaunchReceipt } from "./support/playtesting-launch-receipt.ts";

const attempt = readyLaunchReceipt.attempts[0]!;
const failedAttempt = {
    ...attempt,
    steps: [],
    result: { status: "launch-failed", reason: "registry-not-granted", message: "No registry access.", exitStatus: null }
} as const;

function receipt(overrides: Partial<PlaytestLaunchReceipt>): unknown {
    return { ...readyLaunchReceipt, ...overrides };
}

test("a receipt of a started game parses", () => {
    assert.deepEqual(playtestLaunchReceiptSchema.parse(readyLaunchReceipt), readyLaunchReceipt);
});

test("a ready launch entry path starts with a slash and is at most 2048 characters", () => {
    assert.ok(attempt.result.status === "ready");
    for (const [entryPath, valid] of [
        ["/", true],
        ["/game/index.html", true],
        ["/" + "a".repeat(2047), true],
        ["game/index.html", false],
        ["/" + "a".repeat(2048), false]
    ] as const) {
        const readyAttempt: PlaytestLaunchReceipt["attempts"][number] = { ...attempt, result: { ...attempt.result, entryPath } };
        assert.equal(playtestLaunchReceiptSchema.safeParse(receipt({ attempts: [readyAttempt] })).success, valid);
    }
});

test("a ready launch entry path exports a standard JSON Schema pattern", () => {
    const attempts = z.toJSONSchema(playtestLaunchReceiptSchema).properties?.attempts;
    assert.ok(attempts && typeof attempts === "object");
    const item = attempts.items;
    assert.ok(item && typeof item === "object" && !Array.isArray(item));
    const result = item.properties?.result;
    assert.ok(result && typeof result === "object");

    assert.deepEqual(result.oneOf?.[0]?.properties?.entryPath, {
        type: "string",
        maxLength: 2048,
        pattern: String.raw`^\/`
    });
});

test("a receipt states the result its last attempt or its conclusion supports", () => {
    assert.equal(playtestLaunchResult([], null), null);
    assert.equal(playtestLaunchResult([failedAttempt], null), "launch-failed");
    const conclusion = { result: "launch-not-found", explanation: "Nothing declares a page.", evidence: ["README.md"] } as const;
    assert.equal(playtestLaunchResult([failedAttempt], conclusion), "launch-not-found");
    assert.ok(playtestLaunchReceiptSchema.safeParse(receipt({ attempts: [failedAttempt], conclusion, result: "launch-not-found" })).success);
    for (const wrong of [
        receipt({ result: "launch-failed" }),
        receipt({ attempts: [failedAttempt], result: "ready" }),
        // A game that started cannot also be concluded impossible.
        receipt({ conclusion, result: "launch-not-found" }),
        receipt({ attempts: [], result: "ready" })
    ]) {
        assert.equal(playtestLaunchReceiptSchema.safeParse(wrong).success, false);
    }
});

test("attempts are bounded, numbered in order and served on loopback", () => {
    assert.equal(playtestLaunchReceiptSchema.safeParse(receipt({ attemptLimit: 0 })).success, false);
    assert.equal(playtestLaunchReceiptSchema.safeParse(receipt({ attempts: [{ ...attempt, ordinal: 2 }] })).success, false);
    for (const origin of ["https://127.0.0.1:5173", "http://192.168.1.4:5173", "http://203.0.113.7"]) {
        const elsewhere = { ...attempt, result: { ...attempt.result, origin } };
        assert.equal(playtestLaunchReceiptSchema.safeParse(receipt({ attempts: [elsewhere] })).success, false, origin);
    }
});

test("a commit snapshot names its commit and is never dirty", () => {
    const { snapshot } = readyLaunchReceipt;
    assert.equal(playtestLaunchReceiptSchema.safeParse(receipt({ snapshot: { ...snapshot, dirty: true } })).success, false);
    assert.equal(playtestLaunchReceiptSchema.safeParse(receipt({ snapshot: { ...snapshot, commit: null } })).success, false);
    assert.ok(
        playtestLaunchReceiptSchema.safeParse(receipt({ snapshot: { ...snapshot, source: "working-tree", commit: null, dirty: true } })).success
    );
});

test("a candidate names a package, script or document by snapshot path, and carries nothing else", () => {
    const parse = (candidate: unknown) =>
        playtestConsideredLaunchCandidateSchema.safeParse({ candidate, reason: "r", evidence: ["package.json"] }).success;
    assert.ok(parse({ kind: "script", packagePath: "packages/game", script: "dev", install: false, buildScript: "build" }));
    assert.ok(parse({ kind: "static", directory: "dist", entry: "index.html", build: { packagePath: ".", install: true, script: "build" } }));
    // A script name is passed as one argument, so it may not pass for an option.
    assert.equal(parse({ kind: "script", packagePath: ".", script: "--version", install: false, buildScript: null }), false);
    assert.equal(parse({ kind: "script", packagePath: "../other", script: "dev", install: false, buildScript: null }), false);
    assert.equal(parse({ kind: "static", directory: ".", entry: "game.js", build: null }), false);
    assert.equal(parse({ kind: "static", directory: "/etc", entry: "index.html", build: null }), false);
    assert.equal(parse({ kind: "script", packagePath: ".", script: "dev", install: false, buildScript: null, command: "rm -rf /" }), false);
    for (const path of ["..", "a/../b", "/abs", String.raw`a\b`, "", "a//b"]) assert.equal(isPlaytestSnapshotPath(path), false, path);
    for (const path of [".", "a", "a/b.html"]) assert.ok(isPlaytestSnapshotPath(path), path);
});

test("a conclusion needs evidence", () => {
    assert.ok(
        playtestLaunchConclusionSchema.safeParse({ result: "unsupported-platform", explanation: "A Godot project.", evidence: ["project.godot"] })
            .success
    );
    assert.equal(
        playtestLaunchConclusionSchema.safeParse({ result: "unsupported-platform", explanation: "A Godot project.", evidence: [] }).success,
        false
    );
});
