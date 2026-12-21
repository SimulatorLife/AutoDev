import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
    assertPlaytestAssignmentManifest,
    playtestAssignmentManifestHashInput,
    playtestBatchCountsFromAssignments,
    playtestBatchTerminalState,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    playtestVisualEpisodeRecordId
} from "../src/playtesting/index.ts";

test("batch aggregates keep all nine denominators with game and infrastructure apart", () => {
    const counts = playtestBatchCountsFromAssignments({
        assignmentCount: 8,
        reviewed: 2,
        outcomes: [
            {
                assignmentId: "a-1",
                episodeId: "ep-1",
                state: "completed",
                started: true,
                eligible: true
            },
            {
                assignmentId: "a-2",
                episodeId: "ep-2",
                state: "completed",
                started: true,
                eligible: true
            },
            {
                assignmentId: "a-3",
                episodeId: "ep-3",
                state: "crashed",
                started: true,
                eligible: false
            },
            {
                assignmentId: "a-4",
                episodeId: null,
                state: "infrastructure-failed",
                started: false,
                eligible: false
            },
            {
                assignmentId: "a-5",
                episodeId: "ep-5",
                state: "cancelled",
                started: true,
                eligible: false
            },
            {
                assignmentId: "a-6",
                episodeId: "ep-6",
                state: "budget-truncated",
                started: true,
                eligible: false
            }
        ]
    });
    assert.deepEqual(counts, {
        assigned: 8,
        started: 5,
        completed: 2,
        crashed: 1,
        infrastructureFailed: 1,
        cancelled: 1,
        budgetTruncated: 1,
        reviewed: 2,
        eligible: 2
    });
    assert.throws(
        () =>
            playtestBatchCountsFromAssignments({
                assignmentCount: 1,
                reviewed: 2,
                outcomes: []
            }),
        RangeError
    );
});

test("batch terminal state separates cancellation, infrastructure loss and truncation", () => {
    const completed = [
        {
            assignmentId: "a-1",
            episodeId: "ep-1",
            state: "completed" as const,
            started: true,
            eligible: true
        }
    ];
    assert.equal(
        playtestBatchTerminalState({
            assignmentCount: 1,
            outcomes: completed,
            cancelled: false,
            aborted: false
        }),
        "completed"
    );
    assert.equal(
        playtestBatchTerminalState({
            assignmentCount: 1,
            outcomes: [
                {
                    assignmentId: "a-1",
                    episodeId: "ep-1",
                    state: "crashed",
                    started: true,
                    eligible: false
                }
            ],
            cancelled: false,
            aborted: false
        }),
        "completed"
    );
    assert.equal(
        playtestBatchTerminalState({
            assignmentCount: 1,
            outcomes: [
                {
                    assignmentId: "a-1",
                    episodeId: null,
                    state: "infrastructure-failed",
                    started: false,
                    eligible: false
                }
            ],
            cancelled: false,
            aborted: false
        }),
        "failed"
    );
    assert.equal(
        playtestBatchTerminalState({
            assignmentCount: 1,
            outcomes: completed,
            cancelled: true,
            aborted: false
        }),
        "cancelled"
    );
    assert.equal(
        playtestBatchTerminalState({
            assignmentCount: 2,
            outcomes: completed,
            cancelled: false,
            aborted: false
        }),
        "failed"
    );
});

test("assignment manifests preserve URL-only identity and a bounded inventory", () => {
    const limits = {
        episodeCount: 2,
        wallTimeMs: 60_000,
        inputsPerEpisode: 40,
        toolCallsPerEpisode: 100,
        modelCostUsdCentsPerEpisode: 50,
        artifactBytesPerEpisode: 1024 * 1024,
        launchAttemptsPerEpisode: 1
    } as const;
    const base = {
        schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: "autonomous-visual" as const,
        batchId: "visual-batch-1",
        workspaceId: "owner/game",
        launchSource: { kind: "url", origin: "http://localhost:5173" },
        grant: { grantId: "grant-1", revision: 2 },
        persona: "exploratory-stress-tester",
        policyId: "smart-direct" as const,
        policyVersion: "smart-direct-v1",
        areasOfFocus: "Explore the tutorial; do not submit or purchase.",
        limits,
        decisionBudget: { requestsPerEpisode: 4, tokensPerEpisode: 1000, screenshotsPerEpisode: 4 },
        createdAt: "2026-10-17T12:00:00.000Z",
        assignments: [
            { assignmentId: "v-0001", ordinal: 0, maxSteps: 30 },
            { assignmentId: "v-0002", ordinal: 1, maxSteps: 40 }
        ]
    } as const;
    const frozen = {
        ...base,
        contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(base)).digest("hex")
    };
    assert.doesNotThrow(() => assertPlaytestAssignmentManifest(frozen));
    assert.throws(() => assertPlaytestAssignmentManifest({ ...frozen, unexpected: true }), /Assignment manifest is malformed/u);
    assert.throws(
        () => assertPlaytestAssignmentManifest({ ...frozen, limits: { ...limits, unexpected: true } }),
        /Assignment manifest is malformed/u
    );

    assert.throws(
        () =>
            assertPlaytestAssignmentManifest({
                ...frozen,
                launchSource: { kind: "url", origin: "http://game.example" }
            }),
        /malformed/u
    );
    assert.throws(
        () =>
            assertPlaytestAssignmentManifest({
                ...frozen,
                assignments: [
                    { assignmentId: "v-0001", ordinal: 0, maxSteps: 30, seed: "fake" },
                    { assignmentId: "v-0002", ordinal: 1, maxSteps: 40 }
                ]
            }),
        /Batch assignment is malformed/u
    );
    assert.throws(
        () =>
            assertPlaytestAssignmentManifest({
                ...frozen,
                assignments: [
                    { assignmentId: "v-0001", ordinal: 1, maxSteps: 30 },
                    { assignmentId: "v-0002", ordinal: 0, maxSteps: 40 }
                ]
            }),
        /Batch assignment is malformed/u
    );
});

test("session reference ids are deterministic per batch assignment", () => {
    assert.equal(playtestVisualEpisodeRecordId("batch-0123456789abcdef-run", "vis-assign-0001"), "ep-0123456789abcdef-vis-assign-0001");
});
