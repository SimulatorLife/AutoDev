import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
    assertPlaytestDiscoveryEvidencePacket,
    assertPlaytestDiscoveryReviewDraft,
    assertPlaytestDiscoverySessionReview,
    assertPlaytestEvidenceLocatorsWithinPacket,
    assertPlaytestObservationalMeasureValues,
    buildPlaytestDiscoveryEvidencePacket,
    canonicalPlaytestJson,
    computePlaytestObservationalMeasures,
    groundPlaytestDiscoveryReviewInPacket,
    type PlaytestAssignmentManifest,
    playtestAssignmentManifestHashInput,
    type PlaytestDiscoveryEpisodeEvidence,
    type PlaytestDiscoveryEvidencePacket,
    playtestDiscoveryEvidencePacketHashInput,
    type PlaytestDiscoveryHypothesis,
    type PlaytestDiscoveryVisibleControl,
    type PlaytestDiscoveryVisibleState,
    type PlaytestEpisode,
    playtestObservationalMeasureValues,
    PLAYTESTS_ANALYST_ROLE,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    PLAYTESTS_DISCOVERY_CONTROL_NAME_MAX_LENGTH,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA,
    PLAYTESTS_DISCOVERY_MAX_CONTROLS_PER_STEP,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_MEASUREMENT_VERSION
} from "../src/playtesting/index.ts";

const PLAYER = { agentRole: "playtester", skillVersion: "a".repeat(64), toolSurfaceVersion: "b".repeat(64) } as const;

const WORKSPACE = "SimulatorLife/RacingGame";
const BATCH_ID = "batch-visual-discovery-1";
const EPISODE_ID = "ep-visual-discovery-1";

function visualManifest(): PlaytestAssignmentManifest {
    const draft = {
        schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: "autonomous-visual" as const,
        batchId: BATCH_ID,
        workspaceId: WORKSPACE,
        launchSource: { kind: "url" as const, origin: "http://127.0.0.1:5173" },
        grant: { grantId: "grant-racinggame-1", revision: 1 },
        persona: "first-time-player" as const,
        player: PLAYER,
        areasOfFocus: "Explore the race setup screen.",
        limits: {
            episodeCount: 1,
            wallTimeMs: 60_000,
            inputsPerEpisode: 2,
            toolCallsPerEpisode: 100,
            modelCostUsdCentsPerEpisode: 50,
            artifactBytesPerEpisode: 1024 * 1024,
            launchAttemptsPerEpisode: 1
        },
        createdAt: "2026-10-17T12:00:00.000Z",
        assignments: [{ assignmentId: "vis-assign-1", ordinal: 0, maxSteps: 2 }]
    };
    return {
        ...draft,
        contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(draft)).digest("hex")
    };
}

function visualEpisode(manifest = visualManifest()): PlaytestEpisode {
    return {
        schema: PLAYTESTS_EPISODE_SCHEMA,
        episodeId: EPISODE_ID,
        revision: 3,
        batchId: manifest.batchId,
        assignmentId: manifest.assignments[0]!.assignmentId,
        executionProvenance: {
            mode: "autonomous-visual",
            source: {
                kind: "URL-only",
                repository: null,
                revision: null,
                revisionConfidence: "not-applicable",
                checkoutState: "not-applicable",
                artifactFingerprint: null
            },
            observationSource: "browser-ui",
            actionSource: "browser-input"
        },
        launchSource: manifest.launchSource,
        grant: manifest.grant,
        persona: manifest.persona,
        launchReceipt: null,
        playerDebrief: {
            schema: "autodev-playtest-player-debrief-v2",
            status: "unavailable",
            reason: "player-report-not-authored"
        },
        identity: {
            workspaceId: manifest.workspaceId,
            repository: null,
            buildSha: null,
            gameBuild: null,
            player: PLAYER,
            modelId: "autodev/smart",
            modelRevision: null,
            observationSchemaHash: "a".repeat(64),
            actionSchemaHash: "b".repeat(64),
            eventSchemaHash: "c".repeat(64),
            runtimeVersion: "runtime-test",
            environmentHash: "d".repeat(64)
        },
        status: "completed",
        termination: { reason: "step-limit", step: 2 },
        outcome: "unknown",
        completionCounts: {
            assigned: 1,
            started: 1,
            completed: 0,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 1,
            reviewed: 0,
            eligible: 0
        },
        replayStatus: "unavailable",
        trace: { kind: "replay-segment", id: "trace-visual-1" },
        toolTimeline: null,
        launchLogs: [],
        pageSignals: null,
        toolCounts: null,
        reproduction: null,
        frames: [
            { kind: "frame", id: "frame-visual-0", step: 0, frameIndex: 0 },
            { kind: "frame", id: "frame-visual-1", step: 1, frameIndex: 1 }
        ],
        stepCount: 2,
        findingIds: [],
        assignedAt: "2026-10-17T12:00:00.000Z",
        startedAt: "2026-10-17T12:00:01.000Z",
        completedAt: "2026-10-17T12:00:05.000Z",
        simulationWallMs: 4000,
        logicalTicks: null,
        nativeDurationMs: null,
        completeness: "partial",
        missingReasons: ["budget-truncated"]
    };
}

function frame(frameId: string, step: number, sha256: string) {
    return {
        frameId,
        step,
        frameIndex: step,
        sha256,
        capturedAt: "2026-10-17T12:00:0" + String(step + 1) + ".000Z",
        captureWidthPx: 1280,
        captureHeightPx: 720,
        visibleStateRef: null,
        reason: "captured" as const,
        redactedSurfaces: []
    };
}

function visibleState(
    step: number,
    controls: readonly {
        readonly controlId: string;
        readonly role: string;
        readonly name: string;
        readonly enabled: boolean;
    }[]
): PlaytestDiscoveryVisibleState {
    return {
        capturedAt: "2026-10-17T12:00:0" + String(step + 1) + ".000Z",
        viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
        privacyState: "clear",
        phase: "race-setup",
        progress: null,
        warnings: [],
        controls,
        observedControlCount: controls.length,
        omittedControlCount: 0,
        truncatedNameCount: 0
    };
}

function stepEvidence(step: number, frameId: string) {
    const controlId = "control-" + String(step + 1);
    const intention = "Inspect visible stage " + String(step + 1) + ".";
    const prediction = "The stage " + String(step + 1) + " panel will remain visible.";
    return {
        step,
        phaseId: "race-setup",
        observationVisibility: "visual-only" as const,
        visibleObservation: visibleState(step, [
            {
                controlId,
                role: "button",
                name: "Stage " + String(step + 1),
                enabled: true
            }
        ]),
        selectedActionId: controlId,
        legalActionIds: [controlId],
        preActionPrediction: { intention, predictedVisibleEffect: prediction },
        authoritativeOutcome: { status: "dispatched" },
        actionReceipt: {
            receiptId: "receipt-" + String(step + 1),
            step,
            observationId: "observation-" + String(step + 1),
            status: "dispatched" as const,
            refusalReason: null,
            selectedActionId: controlId,
            inputKind: "semantic-control" as const,
            controlId,
            safeKey: null,
            coordinates: null,
            intention,
            predictedVisibleEffect: prediction,
            visibleConsequence: { status: "not-observed" },
            receivedAt: "2026-10-17T12:00:0" + String(step + 1) + ".000Z"
        },
        observationNotes: [],
        frameIds: [frameId]
    };
}

type PacketInput = Parameters<typeof buildPlaytestDiscoveryEvidencePacket>[0];
type EpisodeInput = PacketInput["episodes"][number];
const PACKET_INPUT_KEYS = new Set(["packetId", "workspaceId", "measurementVersion", "tokenBudget", "generatedAt"]);

function episodeInput(overrides: Partial<EpisodeInput> = {}): EpisodeInput {
    const manifest = visualManifest();
    const episode = visualEpisode(manifest);
    const frames = [frame("frame-visual-0", 0, "1".repeat(64)), frame("frame-visual-1", 1, "2".repeat(64))];
    return {
        episode,
        visualBatch: {
            batchId: manifest.batchId,
            workspaceId: manifest.workspaceId,
            assignmentManifest: manifest
        },
        stepEvidence: [stepEvidence(0, "frame-visual-0"), stepEvidence(1, "frame-visual-1")],
        frames,
        frameHashes: Object.fromEntries(frames.map((candidate) => [candidate.frameId, candidate.sha256])),
        traceHash: "3".repeat(64),
        modelId: "autodev/smart",
        modelRevision: null,
        promptHash: null,
        chronologicalSummary: "The player-visible run opened the race setup and showed two selectable stages.",
        ...overrides
    };
}

/**
A one-episode packet; packet-level overrides apply to the packet and the rest
to its episode.
*/
function buildPacket(overrides: Partial<EpisodeInput> & Partial<Omit<PacketInput, "episodes">> = {}): PlaytestDiscoveryEvidencePacket {
    const packetOverrides = Object.fromEntries(Object.entries(overrides).filter(([key]) => PACKET_INPUT_KEYS.has(key)));
    const episodeOverrides = Object.fromEntries(Object.entries(overrides).filter(([key]) => !PACKET_INPUT_KEYS.has(key)));
    return buildPlaytestDiscoveryEvidencePacket({
        packetId: "packet-discovery-visual-1",
        workspaceId: WORKSPACE,
        episodes: [episodeInput(episodeOverrides)],
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        tokenBudget: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS,
        generatedAt: "2026-10-17T12:01:00.000Z",
        ...packetOverrides
    });
}

function only(packet: PlaytestDiscoveryEvidencePacket): PlaytestDiscoveryEpisodeEvidence {
    return packet.episodes[0]!;
}

/**
The packet with its one episode's fields changed, unhashed: a tampered packet.
*/
function withEpisode(packet: PlaytestDiscoveryEvidencePacket, changes: Readonly<Record<string, unknown>>): PlaytestDiscoveryEvidencePacket {
    return { ...packet, episodes: [{ ...only(packet), ...changes } as PlaytestDiscoveryEpisodeEvidence] };
}

test("a discovery packet names the launch and refuses fields outside its contract", () => {
    const packet = buildPacket();
    assert.equal(packet.schema, PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA);
    assert.deepEqual(only(packet).playerSelfReport, visualEpisode().playerDebrief);
    const { launch, playerSelfReport: _playerSelfReport, ...rest } = only(packet);
    for (const incomplete of [
        { ...packet, extra: true },
        { ...packet, schema: "autodev-playtest-discovery-evidence-packet-v7" }
    ]) {
        assert.throws(() => assertPlaytestDiscoveryEvidencePacket(incomplete), /unknown or missing fields/u);
    }
    for (const incomplete of [
        { ...rest, launch },
        { ...only(packet), extra: true }
    ]) {
        assert.throws(() => assertPlaytestDiscoveryEvidencePacket({ ...packet, episodes: [incomplete] }), /episode has unknown or missing fields/u);
    }
    for (const malformed of [
        { ...launch, persona: "expert" },
        { ...launch, grant: { grantId: "grant-racinggame-1" } },
        { ...launch, source: { kind: "url", origin: "http://127.0.0.1:5173/private" } }
    ]) {
        assert.throws(() => assertPlaytestDiscoveryEvidencePacket(withEpisode(packet, { launch: malformed })), /launch identity is malformed/u);
    }
});

test("the packet hash covers playerSelfReport and validates report states and frame receipts", () => {
    const packet = buildPacket();
    const hash = (value: PlaytestDiscoveryEvidencePacket) =>
        createHash("sha256").update(playtestDiscoveryEvidencePacketHashInput(value)).digest("hex");
    assert.equal(hash(packet), packet.packetHash);
    assert.notEqual(
        hash(
            withEpisode(packet, {
                playerSelfReport: {
                    schema: "autodev-playtest-player-debrief-v2",
                    status: "absent",
                    reason: "legacy-no-report"
                }
            })
        ),
        packet.packetHash
    );

    const reports = [
        {
            schema: "autodev-playtest-player-debrief-v2",
            status: "absent",
            reason: "legacy-no-report"
        },
        {
            schema: "autodev-playtest-player-debrief-v2",
            status: "pending",
            reason: "episode-in-progress"
        },
        {
            schema: "autodev-playtest-player-debrief-v2",
            status: "unavailable",
            reason: "player-report-not-authored"
        },
        {
            schema: "autodev-playtest-player-debrief-v2",
            status: "partial",
            reason: "checkpoint-only",
            source: {
                authorRole: "player",
                player: PLAYER,
                modelId: "autodev/smart",
                modelVersion: null
            },
            checkpoint: {
                schema: "autodev-playtest-player-checkpoint-v1",
                intention: "Inspect stage",
                predictedVisibleEffect: "Stage remains visible",
                evidence: {
                    kind: "frame",
                    id: "frame-visual-0",
                    step: 0,
                    frameIndex: 0
                }
            }
        },
        {
            schema: "autodev-playtest-player-debrief-v2",
            status: "complete",
            source: {
                authorRole: "player",
                player: PLAYER,
                modelId: "autodev/smart",
                modelVersion: null
            },
            focusInterpretation: {
                schema: "autodev-playtest-focus-interpretation-v2",
                requestedFocus: null,
                objective: null,
                inScope: [],
                forbiddenScope: [],
                stopCriteria: [],
                outcome: "unattempted",
                assessmentSource: "player-self-report",
                evidence: [{ kind: "frame", id: "frame-visual-0", step: 0, frameIndex: 0 }]
            },
            summary: "I inspected the stages."
        }
    ];
    for (const report of reports) assert.doesNotThrow(() => assertPlaytestDiscoveryEvidencePacket(withEpisode(packet, { playerSelfReport: report })));
    const invalidReference = {
        ...reports[3]!,
        checkpoint: {
            ...(reports[3] as { checkpoint: object }).checkpoint,
            evidence: { kind: "frame", id: "unknown", step: 9, frameIndex: 0 }
        }
    };
    assert.throws(() => assertPlaytestDiscoveryEvidencePacket(withEpisode(packet, { playerSelfReport: invalidReference })), /does not resolve/u);

    const omittedReport = {
        ...reports[3]!,
        checkpoint: {
            ...(reports[3] as { checkpoint: object }).checkpoint,
            evidence: { kind: "frame", id: "receipt-frame", step: 1, frameIndex: 0 }
        }
    };
    const omittedPacket = withEpisode(packet, {
        playerSelfReport: omittedReport,
        omittedFrames: [...only(packet).omittedFrames, { frameId: "receipt-frame", step: 1, reason: "missing" as const }]
    });
    assert.doesNotThrow(() => assertPlaytestDiscoveryEvidencePacket(omittedPacket));
    assert.throws(
        () => assertPlaytestEvidenceLocatorsWithinPacket([{ kind: "frame", id: "receipt-frame", step: 1, frameIndex: 0 }], only(omittedPacket)),
        /frame locator is absent/u
    );
});

test("visual discovery packet is content-addressed, hypothesis-only, and contains visible evidence", () => {
    const packet = buildPacket();
    assertPlaytestDiscoveryEvidencePacket(packet);
    assert.match(packet.packetHash, /^[a-f0-9]{64}$/u);
    assert.equal(packet.analysisKind, "discovery");
    assert.deepEqual(only(packet).launch, {
        source: { kind: "url", origin: "http://127.0.0.1:5173" },
        grant: { grantId: "grant-racinggame-1", revision: 1 },
        persona: "first-time-player"
    });
    assert.equal(only(packet).model.modelId, "autodev/smart");
    assert.equal(only(packet).model.modelRevision, null);
    assert.equal(only(packet).stepEvidence.length, 2);
    assert.equal(only(packet).frames.length, 2);
    assert.equal(packet.visibleEvidenceOnly, true);
    assert.equal("metrics" in packet, false);
});

test("the packet carries a step's visible evidence once, so a real session fits its budget", () => {
    // A real game's visible state is large: one step carries every visible
    // control and its name. The packet carries that state once per step, so a
    // session of a real game fits the analyst's budget.
    const marker = (step: number, index: number) => "Racer " + String(step) + "-" + String(index) + " - Position 1 - Lap 1";
    const bulky = (step: number, frameId: string) => ({
        ...stepEvidence(step, frameId),
        visibleObservation: visibleState(
            step,
            Array.from({ length: 20 }, (_, index) => ({
                controlId: "control-" + String(step) + "-" + String(index),
                role: "button",
                name: (
                    marker(step, index) +
                    ", 99% of the lap - Delta gap unavailable before race start - " +
                    "mechanically healthy - Tire age 0 laps"
                ).slice(0, PLAYTESTS_DISCOVERY_CONTROL_NAME_MAX_LENGTH),
                enabled: true
            }))
        )
    });
    const packet = buildPacket({
        tokenBudget: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS,
        stepEvidence: [bulky(0, "frame-visual-0"), bulky(1, "frame-visual-1")]
    });
    assertPlaytestDiscoveryEvidencePacket(packet);
    const window = only(packet).selectedWindows[0];
    assert.ok(window);
    // The window says which steps it covers and which frames they captured;
    // the visible state itself is carried once, in the step evidence.
    assert.deepEqual(
        window.steps.map((step) => step.step),
        [0, 1]
    );
    assert.ok(
        window.steps.every((step) => !("visibleObservation" in step)),
        "the window does not repeat the step's visible observation"
    );
    assert.equal(canonicalPlaytestJson(packet).split(marker(1, 7)).length - 1, 1, "the visible state of a step is in the packet exactly once");
});

test("the packet refuses a visible state outside its bounded contract", () => {
    const tooLong = "n".repeat(PLAYTESTS_DISCOVERY_CONTROL_NAME_MAX_LENGTH + 1);
    const base = stepEvidence(0, "frame-visual-0");
    const withControls = (controls: readonly PlaytestDiscoveryVisibleControl[]) => ({
        ...base,
        visibleObservation: {
            ...base.visibleObservation,
            controls
        }
    });
    const second = stepEvidence(1, "frame-visual-1");
    // A name longer than the contract allows.
    assert.throws(
        () =>
            buildPacket({
                stepEvidence: [
                    withControls([
                        {
                            controlId: "control-1",
                            role: "button",
                            name: tooLong,
                            enabled: true
                        }
                    ]),
                    second
                ]
            }),
        /visible (state|control) is malformed or outside its bounded contract/u
    );
    // More controls than the contract allows.
    assert.throws(
        () =>
            buildPacket({
                stepEvidence: [
                    withControls(
                        Array.from({ length: PLAYTESTS_DISCOVERY_MAX_CONTROLS_PER_STEP + 1 }, (_, index) => ({
                            controlId: "control-" + String(index),
                            role: "button",
                            name: "Stage",
                            enabled: true
                        }))
                    ),
                    second
                ]
            }),
        /visible (state|control) is malformed or outside its bounded contract/u
    );
    // A visible state that does not account for every observed control.
    assert.throws(
        () =>
            buildPacket({
                stepEvidence: [
                    {
                        ...base,
                        visibleObservation: {
                            ...base.visibleObservation,
                            observedControlCount: 7
                        }
                    },
                    second
                ]
            }),
        /does not account for every observed control/u
    );
});

test("discovery packet rejects adapter episodes and a manifest that names another launch", () => {
    const manifest = visualManifest();
    const packetInput = {
        packetId: "packet-discovery-visual-1",
        episode: visualEpisode(manifest),
        visualBatch: {
            batchId: manifest.batchId,
            workspaceId: manifest.workspaceId,
            assignmentManifest: manifest
        },
        stepEvidence: [stepEvidence(0, "frame-visual-0"), stepEvidence(1, "frame-visual-1")],
        frames: [frame("frame-visual-0", 0, "1".repeat(64)), frame("frame-visual-1", 1, "2".repeat(64))],
        frameHashes: {
            "frame-visual-0": "1".repeat(64),
            "frame-visual-1": "2".repeat(64)
        },
        traceHash: "3".repeat(64),
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        modelId: null,
        modelRevision: null,
        promptHash: null,
        tokenBudget: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS,
        chronologicalSummary: "The visible stages were selectable.",
        generatedAt: "2026-10-17T12:01:00.000Z"
    } as const;
    const visualProvenance = visualEpisode(manifest).executionProvenance;
    const foreignModeEpisode = {
        ...visualEpisode(manifest),
        executionProvenance: {
            ...visualProvenance,
            mode: "unknown-mode"
        }
    } as unknown as PlaytestEpisode;
    assert.throws(
        () =>
            buildPacket({
                ...packetInput,
                episode: foreignModeEpisode
            }),
        /unsupported value/u
    );
    for (const other of [
        { launchSource: { kind: "url" as const, origin: "http://127.0.0.1:5174" } },
        { grant: { grantId: "grant-racinggame-1", revision: 2 } },
        { persona: "exploratory-stress-tester" as const }
    ]) {
        assert.throws(
            () =>
                buildPacket({
                    ...packetInput,
                    visualBatch: { ...packetInput.visualBatch, assignmentManifest: { ...manifest, ...other } }
                }),
            /does not match the frozen manifest's launch/u
        );
    }
});

test("discovery packet rejects mismatched frame hash and invalid packet citations", () => {
    const manifest = visualManifest();
    const packet = buildPacket();
    assert.throws(
        () =>
            buildPacket({
                packetId: "packet-discovery-visual-2",
                episode: visualEpisode(manifest),
                visualBatch: {
                    batchId: manifest.batchId,
                    workspaceId: manifest.workspaceId,
                    assignmentManifest: manifest
                },
                stepEvidence: [stepEvidence(0, "frame-visual-0"), stepEvidence(1, "frame-visual-1")],
                frames: [frame("frame-visual-0", 0, "4".repeat(64)), frame("frame-visual-1", 1, "2".repeat(64))],
                frameHashes: {
                    "frame-visual-0": "1".repeat(64),
                    "frame-visual-1": "2".repeat(64)
                },
                traceHash: "3".repeat(64),
                measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
                modelId: null,
                modelRevision: null,
                promptHash: null,
                tokenBudget: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS,
                chronologicalSummary: "The visible stages were selectable.",
                generatedAt: "2026-10-17T12:01:00.000Z"
            }),
        /frame sha256 contradicts/u
    );

    const draft = {
        reviewId: "review-discovery-1",
        packetId: packet.packetId,
        chronologicalSummary: "Two stage controls were visible in the selected frames.",
        observations: [
            {
                hypothesisId: "obs-1",
                status: "hypothesis" as const,
                text: "The stage controls were visible.",
                evidenceRefs: [{ kind: "episode" as const, id: EPISODE_ID }]
            }
        ],
        interpretations: [
            {
                hypothesisId: "int-1",
                status: "not-observed" as const,
                text: "The packet does not show whether selecting a stage starts the race.",
                evidenceRefs: [{ kind: "replay-segment" as const, id: "trace-visual-1" }]
            }
        ],
        alternativeExplanations: [
            {
                hypothesisId: "alt-1",
                status: "hypothesis" as const,
                text: "The stage label may refer only to preview selection.",
                evidenceRefs: [{ kind: "episode" as const, id: EPISODE_ID }]
            }
        ],
        experiments: [
            {
                hypothesis: "Check whether the selected stage starts a race.",
                falsifier: "The same control leaves the setup screen unchanged.",
                controls: ["Stage 1"],
                budget: "One visual decision.",
                evidenceRefs: [{ kind: "replay-segment" as const, id: "trace-visual-1" }]
            }
        ],
        crossSessionContext: [],
        authorRole: PLAYTESTS_ANALYST_ROLE
    };
    assertPlaytestDiscoveryReviewDraft(draft);
    const grounded = groundPlaytestDiscoveryReviewInPacket(draft, packet);
    // Every citation names the packet episode that holds it.
    assert.deepEqual(grounded.interpretations[0]?.evidenceRefs, [{ kind: "replay-segment", id: "trace-visual-1", episodeId: EPISODE_ID }]);
    assert.deepEqual(grounded.experiments[0]?.evidenceRefs, [{ kind: "replay-segment", id: "trace-visual-1", episodeId: EPISODE_ID }]);
    assert.throws(
        () =>
            groundPlaytestDiscoveryReviewInPacket(
                {
                    ...draft,
                    observations: [
                        {
                            ...draft.observations[0]!,
                            evidenceRefs: [{ kind: "frame", id: "frame-not-supplied", step: 99 }]
                        }
                    ]
                },
                packet
            ),
        /frame locator is absent from the selected evidence packet/u
    );
    assert.throws(
        () =>
            groundPlaytestDiscoveryReviewInPacket(
                {
                    ...draft,
                    alternativeExplanations: [
                        {
                            ...draft.alternativeExplanations[0]!,
                            evidenceRefs: [{ kind: "episode", id: "not-in-packet" }]
                        }
                    ]
                },
                packet
            ),
        /episode locator points outside/u
    );
    assert.throws(
        () =>
            assertPlaytestDiscoveryReviewDraft({
                ...draft,
                score: 9
            }),
        /unknown or missing fields/u
    );
});

test("persisted discovery review schema refuses metric and rubric claims", () => {
    const review = {
        schema: PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
        analysisKind: "discovery",
        reviewId: "review-discovery-1",
        version: 1,
        workspaceId: WORKSPACE,
        episodes: [{ batchId: BATCH_ID, episodeId: EPISODE_ID }],
        supersedes: null,
        evidencePacket: {
            packetId: "packet-discovery-visual-1",
            artifact: {
                artifactId: "packet-discovery-visual-1",
                sha256: "4".repeat(64),
                bytes: 512,
                mediaType: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE
            }
        },
        authorRole: PLAYTESTS_ANALYST_ROLE,
        authorId: "analyst-1",
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        chronologicalSummary: "The selected frames show two selectable stages.",
        observations: [
            {
                hypothesisId: "obs-1",
                status: "hypothesis",
                text: "The stage options were visible.",
                evidenceRefs: [{ kind: "frame", id: "frame-visual-0", step: 0, episodeId: EPISODE_ID }]
            }
        ],
        interpretations: [],
        alternativeExplanations: [],
        crossSessionContext: [],
        experiments: [],
        measures: null,
        evidenceRefs: [{ kind: "frame", id: "frame-visual-0", step: 0 }],
        createdAt: "2026-10-17T12:02:00.000Z",
        status: "hypothesis"
    };
    assertPlaytestDiscoverySessionReview(review);
    assert.throws(
        () =>
            assertPlaytestDiscoverySessionReview({
                ...review,
                score: 3
            }),
        /unknown or missing fields/u
    );
    // Each stored citation names one of the review's own episodes.
    const citing = (evidenceReferences: readonly Record<string, unknown>[]) => ({
        ...review,
        observations: [{ ...review.observations[0]!, evidenceRefs: evidenceReferences }]
    });
    assert.throws(() => assertPlaytestDiscoverySessionReview(citing([{ kind: "frame", id: "frame-visual-0", step: 0 }])), /episodeId/u);
    assert.throws(
        () => assertPlaytestDiscoverySessionReview(citing([{ kind: "frame", id: "frame-visual-0", step: 0, episodeId: "ep-not-reviewed" }])),
        /an episode it does not cover/u
    );
    assert.throws(
        () => assertPlaytestDiscoverySessionReview(citing([{ kind: "episode", id: "ep-not-reviewed", episodeId: EPISODE_ID }])),
        /an episode it does not cover/u
    );
    // A stored cross-session claim reaches two of the review's episodes.
    const siblings = { ...review, episodes: [...review.episodes, { batchId: BATCH_ID, episodeId: "ep-visual-discovery-2" }] };
    const crossSession = (evidenceReferences: readonly Record<string, unknown>[]) => ({
        ...siblings,
        crossSessionContext: [
            { hypothesisId: "cross-1", status: "hypothesis", text: "Both sessions stopped at the stage choice.", evidenceRefs: evidenceReferences }
        ]
    });
    assertPlaytestDiscoverySessionReview(
        crossSession([
            { kind: "frame", id: "frame-visual-0", step: 0, episodeId: EPISODE_ID },
            { kind: "episode", id: "ep-visual-discovery-2", episodeId: "ep-visual-discovery-2" }
        ])
    );
    assert.throws(
        () =>
            assertPlaytestDiscoverySessionReview(
                crossSession([
                    { kind: "frame", id: "frame-visual-0", step: 0, episodeId: EPISODE_ID },
                    { kind: "episode", id: EPISODE_ID, episodeId: EPISODE_ID }
                ])
            ),
        /at least two of the packet's episodes/u
    );
});

function nullFocusManifest(): PlaytestAssignmentManifest {
    const draft = {
        schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: "autonomous-visual" as const,
        batchId: BATCH_ID,
        workspaceId: WORKSPACE,
        launchSource: { kind: "url" as const, origin: "http://127.0.0.1:5173" },
        grant: { grantId: "grant-racinggame-1", revision: 1 },
        persona: "first-time-player" as const,
        player: PLAYER,
        areasOfFocus: null,
        limits: {
            episodeCount: 1,
            wallTimeMs: 60_000,
            inputsPerEpisode: 2,
            toolCallsPerEpisode: 100,
            modelCostUsdCentsPerEpisode: 50,
            artifactBytesPerEpisode: 1024 * 1024,
            launchAttemptsPerEpisode: 1
        },
        createdAt: "2026-10-17T12:00:00.000Z",
        assignments: [{ assignmentId: "vis-assign-1", ordinal: 0, maxSteps: 2 }]
    };
    return {
        ...draft,
        contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(draft)).digest("hex")
    };
}

test("discovery packet propagates operator-requested focus from the frozen manifest and refuses to treat it as evidence", () => {
    const packet = buildPacket();
    assert.equal(
        only(packet).areasOfFocus,
        "Explore the race setup screen.",
        "Discovery packet must copy areasOfFocus verbatim from the frozen manifest."
    );
    assert.equal(only(packet).areasOfFocus !== null, true, "areasOfFocus must remain a non-null operator prompt when the manifest declares one.");
    assert.doesNotMatch(
        JSON.stringify(only(packet).stepEvidence),
        /Explore the race setup screen/u,
        "areasOfFocus must not appear as recorded evidence."
    );
});

test("discovery packet keeps areasOfFocus as null when the frozen manifest declares null", () => {
    const manifest = nullFocusManifest();
    const packet = buildPacket({
        visualBatch: {
            batchId: manifest.batchId,
            workspaceId: manifest.workspaceId,
            assignmentManifest: manifest
        }
    });
    assertPlaytestDiscoveryEvidencePacket(packet);
    assert.equal(only(packet).areasOfFocus, null, "A null operator focus must travel as null, not as an empty string.");
});

test("discovery packet content-hash identity covers areasOfFocus so tamper changes the hash", () => {
    const packet = buildPacket();
    const originalFocus = only(packet).areasOfFocus;
    const hashInput = (value: PlaytestDiscoveryEvidencePacket) =>
        createHash("sha256").update(playtestDiscoveryEvidencePacketHashInput(value)).digest("hex");
    assert.equal(packet.packetHash, hashInput(packet), "Recorded packetHash must match the canonical hash of the packet value.");
    const tamperedFocus: PlaytestDiscoveryEvidencePacket = withEpisode(packet, { areasOfFocus: "Switch to a different operator focus." });
    const tamperedNull: PlaytestDiscoveryEvidencePacket = withEpisode(packet, { areasOfFocus: null });
    assert.notEqual(hashInput(packet), hashInput(tamperedFocus), "Changing areasOfFocus must invalidate the content hash.");
    assert.notEqual(hashInput(packet), hashInput(tamperedNull), "Nulling areasOfFocus must invalidate the content hash.");
    assert.equal(originalFocus, "Explore the race setup screen.", "Tampering comparison must not mutate the source packet.");
});

test("discovery packet rejects an areasOfFocus outside the bounded focus contract", () => {
    const packet = buildPacket();
    const oversized: PlaytestDiscoveryEvidencePacket = withEpisode(packet, { areasOfFocus: "x".repeat(2001) });
    assert.throws(() => assertPlaytestDiscoveryEvidencePacket(oversized), /areasOfFocus is outside its bounded focus contract/u);
    const blank: PlaytestDiscoveryEvidencePacket = withEpisode(packet, { areasOfFocus: "" });
    assert.throws(() => assertPlaytestDiscoveryEvidencePacket(blank), /areasOfFocus is outside its bounded focus contract/u);
});

test("discovery packet binds an episode to its matching non-first assignment in a multi-assignment manifest", () => {
    const base = visualManifest();
    const { contentHash: _contentHash, ...baseDraft } = base;
    const draft = {
        ...baseDraft,
        limits: {
            ...baseDraft.limits,
            episodeCount: 3
        },
        assignments: [
            { assignmentId: "vis-assign-1", ordinal: 0, maxSteps: 2 },
            { assignmentId: "vis-assign-2", ordinal: 1, maxSteps: 2 },
            { assignmentId: "vis-assign-3", ordinal: 2, maxSteps: 2 }
        ]
    };
    const multiManifest: PlaytestAssignmentManifest = {
        ...draft,
        contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(draft)).digest("hex")
    };
    const episode: PlaytestEpisode = {
        ...visualEpisode(multiManifest),
        assignmentId: "vis-assign-2"
    };
    const packet = buildPacket({
        episode,
        visualBatch: {
            batchId: multiManifest.batchId,
            workspaceId: multiManifest.workspaceId,
            assignmentManifest: multiManifest
        }
    });
    assertPlaytestDiscoveryEvidencePacket(packet);
    assert.equal(only(packet).assignmentId, episode.assignmentId);
    assert.equal(only(packet).assignmentId, "vis-assign-2");

    assert.throws(
        () =>
            buildPacket({
                episode: { ...episode, assignmentId: "vis-assign-missing" },
                visualBatch: {
                    batchId: multiManifest.batchId,
                    workspaceId: multiManifest.workspaceId,
                    assignmentManifest: multiManifest
                }
            }),
        /does not match its frozen visual assignment identity/u
    );
});

/**
A second episode of its own batch: another assignment's run with its own
episode, trace and frame ids, assigned after the first.
*/
function siblingInput(): EpisodeInput {
    const { contentHash: _contentHash, ...draft } = visualManifest();
    const siblingDraft = { ...draft, batchId: "batch-visual-discovery-2" };
    const manifest: PlaytestAssignmentManifest = {
        ...siblingDraft,
        contentHash: createHash("sha256").update(playtestAssignmentManifestHashInput(siblingDraft)).digest("hex")
    };
    const renamed = (value: unknown): unknown =>
        JSON.parse(JSON.stringify(value).replaceAll("frame-visual-", "frame-sibling-").replaceAll("trace-visual-1", "trace-visual-2"));
    const first = episodeInput();
    const episode = {
        ...(renamed(visualEpisode(manifest)) as PlaytestEpisode),
        episodeId: "ep-visual-discovery-2",
        assignedAt: "2026-10-17T12:30:00.000Z"
    };
    return {
        ...first,
        episode,
        visualBatch: { batchId: manifest.batchId, workspaceId: manifest.workspaceId, assignmentManifest: manifest },
        stepEvidence: renamed(first.stepEvidence) as EpisodeInput["stepEvidence"],
        frames: renamed(first.frames) as EpisodeInput["frames"],
        frameHashes: renamed(first.frameHashes) as EpisodeInput["frameHashes"]
    };
}

function siblingPacket(): PlaytestDiscoveryEvidencePacket {
    return buildPlaytestDiscoveryEvidencePacket({
        packetId: "packet-discovery-visual-siblings",
        workspaceId: WORKSPACE,
        // Requested sibling first: the packet still orders its episodes by assignment.
        episodes: [siblingInput(), episodeInput()],
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        tokenBudget: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS,
        generatedAt: "2026-10-17T12:31:00.000Z"
    });
}

test("a packet covers sibling episodes in assignment order, with measures computed over exactly them", () => {
    const packet = siblingPacket();
    assertPlaytestDiscoveryEvidencePacket(packet);
    assert.deepEqual(
        packet.episodes.map((episode) => episode.episodeId),
        [EPISODE_ID, "ep-visual-discovery-2"]
    );
    const measures = computePlaytestObservationalMeasures([visualEpisode(), siblingInput().episode]);
    assert.deepEqual(packet.measures, playtestObservationalMeasureValues(measures));
    assert.equal(packet.measures.episodes, 2);
    const hash = createHash("sha256").update(playtestDiscoveryEvidencePacketHashInput(packet)).digest("hex");
    assert.equal(hash, packet.packetHash);

    assert.throws(
        () => assertPlaytestDiscoveryEvidencePacket({ ...packet, measures: { ...packet.measures, episodes: 1 } }),
        /measures must cover exactly/u
    );
    assert.throws(() => assertPlaytestDiscoveryEvidencePacket({ ...packet, episodes: [only(packet), only(packet)] }), /each episode once/u);
    const collidingFrames = { ...packet.episodes[1]!, frames: only(packet).frames };
    assert.throws(() => assertPlaytestDiscoveryEvidencePacket({ ...packet, episodes: [only(packet), collidingFrames] }));
    const input = (episodes: readonly EpisodeInput[]) => ({
        packetId: "packet-discovery-visual-many",
        workspaceId: WORKSPACE,
        episodes,
        measurementVersion: PLAYTESTS_MEASUREMENT_VERSION,
        tokenBudget: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS,
        generatedAt: "2026-10-17T12:31:00.000Z"
    });
    assert.throws(() => buildPlaytestDiscoveryEvidencePacket(input([])), /between 1 and 4 episodes/u);
    assert.throws(() => buildPlaytestDiscoveryEvidencePacket(input([episodeInput(), episodeInput()])), /each episode once/u);
    assert.throws(
        () => buildPlaytestDiscoveryEvidencePacket({ ...input([episodeInput()]), workspaceId: "SimulatorLife/OtherGame" }),
        /one workspace/u
    );
});

test("a cross-session claim must cite evidence from two of the packet's episodes", () => {
    const packet = siblingPacket();
    const claim = (hypothesisId: string, evidenceReferences: PlaytestDiscoveryHypothesis["evidenceRefs"]): PlaytestDiscoveryHypothesis => ({
        hypothesisId,
        status: "hypothesis",
        text: "Both sessions stalled on the same race setup screen.",
        evidenceRefs: evidenceReferences
    });
    const draft = {
        reviewId: "review-discovery-siblings",
        packetId: packet.packetId,
        chronologicalSummary: "Two sessions opened the race setup and stopped there.",
        observations: [claim("obs-1", [{ kind: "frame", id: "frame-sibling-0", step: 0 }])],
        interpretations: [],
        alternativeExplanations: [],
        crossSessionContext: [
            claim("cross-1", [
                { kind: "frame", id: "frame-visual-0", step: 0 },
                { kind: "episode", id: "ep-visual-discovery-2" }
            ])
        ],
        experiments: [],
        authorRole: PLAYTESTS_ANALYST_ROLE
    };
    // A sibling's frame is cited as that sibling's, and a cross-session
    // claim's citations name each session they come from.
    const grounded = groundPlaytestDiscoveryReviewInPacket(draft, packet);
    assert.deepEqual(grounded.observations[0]?.evidenceRefs, [{ kind: "frame", id: "frame-sibling-0", step: 0, episodeId: "ep-visual-discovery-2" }]);
    assert.deepEqual(grounded.crossSessionContext[0]?.evidenceRefs, [
        { kind: "frame", id: "frame-visual-0", step: 0, episodeId: EPISODE_ID },
        { kind: "episode", id: "ep-visual-discovery-2", episodeId: "ep-visual-discovery-2" }
    ]);
    assert.throws(
        () =>
            groundPlaytestDiscoveryReviewInPacket(
                {
                    ...draft,
                    crossSessionContext: [
                        claim("cross-1", [
                            { kind: "frame", id: "frame-visual-0", step: 0 },
                            { kind: "episode", id: EPISODE_ID }
                        ])
                    ]
                },
                packet
            ),
        /at least two of the packet's episodes/u
    );
    assert.throws(
        () =>
            groundPlaytestDiscoveryReviewInPacket(
                {
                    ...draft,
                    crossSessionContext: [
                        claim("cross-1", [
                            { kind: "frame", id: "frame-visual-0", step: 0 },
                            { kind: "episode", id: "ep-not-in-packet" }
                        ])
                    ]
                },
                packet
            ),
        /episode locator points outside/u
    );
    // A one-episode packet has no sibling to cite.
    const single = buildPacket();
    assert.throws(
        () =>
            groundPlaytestDiscoveryReviewInPacket(
                {
                    ...draft,
                    packetId: single.packetId,
                    observations: [claim("obs-1", [{ kind: "episode", id: EPISODE_ID }])],
                    crossSessionContext: [
                        claim("cross-1", [
                            { kind: "frame", id: "frame-visual-0", step: 0 },
                            { kind: "episode", id: EPISODE_ID }
                        ])
                    ]
                },
                single
            ),
        /at least two of the packet's episodes/u
    );
});

test("a packet carries each measure's value, not the facts its id fixes", () => {
    const measures = computePlaytestObservationalMeasures([visualEpisode()]);
    const values = playtestObservationalMeasureValues(measures);
    assertPlaytestObservationalMeasureValues(values);
    assert.deepEqual(
        values.values.map((value) => value.measureId),
        measures.measures.map((measure) => measure.measureId)
    );
    const [first] = values.values;
    assert.ok(first);
    for (const malformed of [
        { ...values, values: [{ ...first, label: "Episodes whose game reached ready" }] },
        { ...values, values: [{ ...first, status: "observed" }] },
        { ...values, episodes: -1 },
        { ...values, version: "autodev-playtest-observational-measures-v0" }
    ]) {
        assert.throws(() => assertPlaytestObservationalMeasureValues(malformed), TypeError);
    }
});
