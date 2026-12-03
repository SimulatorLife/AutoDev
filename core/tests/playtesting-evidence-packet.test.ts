import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { canonicalPlaytestJson } from "../src/playtesting/canonical-json.ts";
import {
    aggregatePlaytestCrossSessionMetrics,
    assertPlaytestCrossSessionMetricAggregation,
    assertPlaytestEvidenceLocatorsWithinPacket,
    assertPlaytestEvidencePacket,
    assertPlaytestReviewNarrativeGroundedInPacket,
    assertPlaytestReviewNarrativeMinimums,
    buildPlaytestCoverageManifestDraft,
    buildPlaytestEvidencePacket,
    defaultPlaytestRegistryDefaults,
    expandPlaytestRegistry,
    type PlaytestBatchAssignment,
    type PlaytestCoverageEpisode,
    playtestCoverageManifestHashInput,
    playtestCoveragePlanForRegistry,
    playtestCrossSessionInventoryHashInput,
    type PlaytestEpisode,
    type PlaytestEvidenceLocator,
    type PlaytestEvidenceTraceStep,
    type PlaytestMetricRegistry,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_EVIDENCE_PACKET_SCHEMA,
    PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V1,
    PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V2,
    PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V3
} from "../src/playtesting/index.ts";
import { compareStrings } from "../src/shared/sorting.ts";

const WORKSPACE_ID = "owner/evidence-fixture";
const BATCH_ID = "batch-evidence-1";
const BUILD_SHA = "a".repeat(40);
const RUBRIC_HASH = "b".repeat(64);
const EVALUATOR_HASH = "c".repeat(64);
const GENERATED_AT = "2026-10-12T00:00:00.000Z";

function registry(analysisUnit: "episode" | "learner-identity" = "episode"): PlaytestMetricRegistry {
    return expandPlaytestRegistry({
        schemaVersion: 2,
        workspaceId: WORKSPACE_ID,
        audience: "first-time-adult",
        registryVersion: "evidence-fixture-v1",
        eventSchemaHash: "d".repeat(64),
        defaults: defaultPlaytestRegistryDefaults(),
        metricDefinitions: [
            {
                metricId: "decision-rate",
                version: 1,
                mechanicKey: "race-choice",
                analysisUnit,
                scenarioEligibility: ["tutorial"],
                aggregationWindow: "phase",
                exposurePredicate: "eligible-race-decision-v1",
                eventFields: ["decision.legalActions", "decision.selectedAction"],
                evaluatorRef: "game/evaluators.ts#decision-rate",
                evaluatorHash: EVALUATOR_HASH,
                numerator: "positive eligible decisions",
                denominator: "all eligible race decisions",
                unit: "proportion",
                polarity: "higher",
                targetBand: [0.4, 1],
                notObservable: ["unobserved"]
            }
        ],
        coverageRequirements: [
            {
                coverageMetricId: "decision-rate",
                mechanicKey: "race-choice",
                phaseId: "race",
                scenarioFamily: "tutorial-family",
                cohort: "novice",
                policy: "heuristic",
                modality: "headless",
                requiredOpportunities: 1,
                requiredIndependentUnits: 1,
                unsupportedReason: null
            }
        ],
        dimensionRubrics: []
    });
}

function assignment(): PlaytestBatchAssignment {
    return {
        assignmentId: "assignment-1",
        scenarioId: "tutorial",
        scenarioFamily: "tutorial-family",
        policyId: "heuristic",
        policyVersion: "heuristic-v1",
        cohort: "novice",
        seed: "seed-1",
        maxSteps: 12
    };
}

function metric() {
    return {
        metricId: "decision-rate",
        metricVersion: 1,
        phaseId: "race",
        numerator: 1,
        denominator: 1,
        opportunityCount: 1,
        coverage: 1,
        unit: "proportion",
        estimate: 1,
        missing: 0,
        missingReasons: [],
        independentUnits: 1,
        provenance: {
            workspaceId: WORKSPACE_ID,
            buildSha: BUILD_SHA,
            evaluatorHash: EVALUATOR_HASH,
            rubricHash: RUBRIC_HASH,
            measurementVersion: "playtesting-measurement-v2",
            generatedAt: GENERATED_AT
        },
        notes: "One observed opportunity."
    } as const;
}

function episode(): PlaytestEpisode {
    return {
        schema: PLAYTESTS_EPISODE_SCHEMA,
        episodeId: "episode-1",
        revision: 1,
        batchId: BATCH_ID,
        assignmentId: "assignment-1",
        branchLineage: null,
        executionProvenance: {
            mode: "adapter-accelerated",
            source: {
                kind: "repo-checkout",
                repository: WORKSPACE_ID,
                revision: BUILD_SHA,
                revisionConfidence: "verified",
                checkoutState: "clean",
                artifactFingerprint: null,
                targetId: null,
                targetOrigin: null
            },
            observationSource: "engine-adapter",
            actionSource: "engine-policy",
            derivedFrom: null
        },
        playerDebrief: {
            schema: "autodev-playtest-player-debrief-v1",
            status: "not-applicable",
            reason: "non-reflective-policy"
        },
        identity: {
            workspaceId: WORKSPACE_ID,
            repository: WORKSPACE_ID,
            buildSha: BUILD_SHA,
            gameBuild: "fixture-build-v1",
            scenarioId: "tutorial",
            configHash: "e".repeat(64),
            seed: "seed-1",
            rngInitialStateHash: null,
            rngAlgorithm: null,
            rngVersion: null,
            policyId: "heuristic",
            policyVersion: "heuristic-v1",
            modelId: null,
            modelRevision: null,
            observationSchemaHash: "f".repeat(64),
            actionSchemaHash: "1".repeat(64),
            eventSchemaHash: "2".repeat(64),
            protocolVersion: 1,
            runtimeVersion: "runtime-v1",
            environmentHash: "3".repeat(64)
        },
        scenarioFamily: "tutorial-family",
        policyCohort: "novice",
        strategy: "advance-first",
        status: "completed",
        termination: { reason: "game-terminal", step: 11 },
        outcome: "win",
        outcomeMetrics: { score: 14 },
        completionCounts: {
            assigned: 1,
            started: 1,
            completed: 1,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 0,
            reviewed: 0,
            eligible: 1
        },
        replayStatus: "trace-replayable",
        trace: { kind: "replay-segment", id: "trace-artifact-1" },
        frames: [{ kind: "frame", id: "frame-1", frameIndex: 0, step: 5 }],
        stepCount: 12,
        metrics: [metric()],
        findingIds: [],
        assignedAt: GENERATED_AT,
        startedAt: GENERATED_AT,
        completedAt: GENERATED_AT,
        simulationWallMs: 120,
        logicalTicks: 12,
        policyInferenceMs: 9,
        nativeDurationMs: null,
        completeness: "complete",
        missingReasons: []
    };
}

function traceSteps(shouldIncludeEvents = true): readonly PlaytestEvidenceTraceStep[] {
    return Array.from({ length: 12 }, (_, step) => ({
        step,
        phaseId: "race",
        revisionBefore: step,
        revisionAfter: step + 1,
        observationVisibility: "structured" as const,
        visibleObservation: { race: { fuel: 12 - step } },
        legalActionIds: ["advance", "wait"],
        selectedActionId: "advance",
        preActionPrediction: null,
        authoritativeOutcome: null,
        events:
            shouldIncludeEvents && step === 5
                ? [
                      {
                          eventId: "event-5",
                          type: "source-reported-event",
                          phaseId: "race",
                          revision: step + 1
                      }
                  ]
                : [],
        frameRefs:
            step === 5
                ? [
                      {
                          kind: "frame" as const,
                          id: "frame-1",
                          frameIndex: 0,
                          step
                      }
                  ]
                : []
    }));
}

function coverageManifest() {
    const run = assignment();
    const episodeEvidence: PlaytestCoverageEpisode = {
        episodeId: "episode-1",
        batchId: BATCH_ID,
        assignmentId: run.assignmentId,
        identity: {
            workspaceId: WORKSPACE_ID,
            buildSha: BUILD_SHA,
            scenarioId: run.scenarioId,
            policyId: run.policyId,
            policyVersion: run.policyVersion,
            seed: run.seed
        },
        scenarioFamily: run.scenarioFamily,
        policyCohort: "novice",
        metrics: [metric()]
    };
    const draft = buildPlaytestCoverageManifestDraft({
        rubricHash: RUBRIC_HASH,
        assignmentManifestHash: "4".repeat(64),
        mode: "headless",
        generatedAt: GENERATED_AT,
        batchId: BATCH_ID,
        workspaceId: WORKSPACE_ID,
        buildSha: BUILD_SHA,
        plan: playtestCoveragePlanForRegistry(registry()),
        assignments: [run],
        episodes: [episodeEvidence]
    });
    return {
        ...draft,
        contentHash: createHash("sha256").update(playtestCoverageManifestHashInput(draft)).digest("hex")
    };
}

function build(overrides: Record<string, unknown> = {}) {
    return buildPlaytestEvidencePacket({
        packetId: "packet-1",
        episode: episode(),
        assignment: assignment(),
        registry: registry(),
        coverageManifest: coverageManifest(),
        crossSessionCandidates: [],
        crossSessionSelectionSeed: "cross-session-fixture-seed-v1",
        crossSessionInventoryHash: hashCrossSessionInventory([]),
        rubricHash: RUBRIC_HASH,
        measurementVersion: "playtesting-measurement-v2",
        traceHash: "5".repeat(64),
        traceSteps: traceSteps(),
        frameHashes: { "frame-1": "6".repeat(64) },
        modelId: null,
        modelRevision: null,
        promptHash: null,
        tokenBudget: 32_768,
        generatedAt: GENERATED_AT,
        maxWindows: 4,
        maxSelectedSteps: 12,
        windowRadius: 0,
        ...overrides
    });
}

function hashCrossSessionInventory(candidates: Parameters<typeof playtestCrossSessionInventoryHashInput>[0]): string {
    return createHash("sha256").update(playtestCrossSessionInventoryHashInput(candidates)).digest("hex");
}

test("evidence packet always carries terminal and event-bearing steps plus deterministic ordinary context", () => {
    const packet = build();
    assert.equal(packet.schema, PLAYTESTS_EVIDENCE_PACKET_SCHEMA);
    assert.deepEqual(packet.executionProvenance, episode().executionProvenance);
    assert.match(packet.chronologicalSummary, /adapter-accelerated/u);
    assert.match(packet.chronologicalSummary, /headless observation channel/u);
    assert.doesNotMatch(packet.chronologicalSummary, /player-visible decisions/u);
    assert.deepEqual(
        packet.selectedWindows.map((window) => [window.startStep, window.endStep]),
        [
            [2, 2],
            [5, 5],
            [8, 8],
            [11, 11]
        ]
    );
    assert.ok(packet.selectedWindows.some((window) => window.selectionReasons.includes("event-bearing-step")));
    assert.ok(packet.selectedWindows.some((window) => window.selectionReasons.includes("terminal")));
    assert.deepEqual(packet.omittedWindows, [
        { startStep: 0, endStep: 1, reason: "ordinary-sampling" },
        { startStep: 3, endStep: 4, reason: "ordinary-sampling" },
        { startStep: 6, endStep: 7, reason: "ordinary-sampling" },
        { startStep: 9, endStep: 10, reason: "ordinary-sampling" }
    ]);
    assert.deepEqual(packet.suppliedArtifacts, [
        { kind: "frame", artifactId: "frame-1", sha256: "6".repeat(64) },
        {
            kind: "trace",
            artifactId: "trace-artifact-1",
            sha256: "5".repeat(64)
        }
    ]);
    assert.equal(packet.visibleEvidenceOnly, true);
    assert.equal(packet.modelId, null);
    assert.deepEqual(packet.crossSessionContext, {
        status: "unavailable",
        reason: "No other complete persisted episode exists in this batch.",
        inventoryHash: hashCrossSessionInventory([]),
        eligibleSessions: 0
    });
    assert.doesNotThrow(() => assertPlaytestEvidencePacket(packet));
});

test("cross-session aggregate uses ratio-of-sums and keeps exact metric strata", () => {
    const first = build();
    const second = {
        ...first,
        packetId: "packet-2",
        episodeId: "episode-2",
        assignmentId: "assignment-2",
        metrics: [
            {
                ...metric(),
                numerator: 1,
                denominator: 4,
                opportunityCount: 5,
                coverage: 0.8,
                estimate: 0.25,
                missing: 1
            }
        ]
    };
    const aggregation = aggregatePlaytestCrossSessionMetrics({
        workspaceId: WORKSPACE_ID,
        analysisId: "analysis-1",
        packets: [
            { episodeId: first.episodeId, batchId: first.batchId, packet: first },
            { episodeId: second.episodeId, batchId: second.batchId, packet: second }
        ]
    });

    assert.equal(aggregation.status, "available");
    assert.equal(aggregation.rows.length, 1);
    assert.deepEqual(aggregation.rows[0]?.sourcePacketIndices, [0, 1]);
    assert.deepEqual(
        aggregation.sourcePackets.map((packet) => packet.packetId),
        ["packet-1", "packet-2"]
    );
    assert.equal(aggregation.rows[0]?.numerator, 2);
    assert.equal(aggregation.rows[0]?.denominator, 5);
    assert.equal(aggregation.rows[0]?.opportunityCount, 6);
    assert.equal(aggregation.rows[0]?.missing, 1);
    assert.equal(aggregation.rows[0]?.estimate, 0.4);
    assert.equal(aggregation.rows[0]?.coverage, 5 / 6);
    assert.equal(aggregation.rows[0]?.independentUnits, 2);
    assert.doesNotThrow(() => assertPlaytestCrossSessionMetricAggregation(aggregation, WORKSPACE_ID, "analysis-1", ["episode-1", "episode-2"]));
    assert.throws(
        () => assertPlaytestCrossSessionMetricAggregation(aggregation, WORKSPACE_ID, "analysis-1", ["episode-1"]),
        /sorted trusted selection/u
    );
    assert.throws(
        () =>
            assertPlaytestCrossSessionMetricAggregation(
                {
                    ...aggregation,
                    rows: [{ ...aggregation.rows[0]!, estimate: 0.9 }]
                },
                WORKSPACE_ID,
                "analysis-1",
                ["episode-1", "episode-2"]
            ),
        /sufficient statistics/u
    );

    const differentCohort = {
        ...second,
        packetId: "packet-3",
        episodeId: "episode-3",
        assignmentId: "assignment-3",
        cohort: "expert"
    };
    const separated = aggregatePlaytestCrossSessionMetrics({
        workspaceId: WORKSPACE_ID,
        analysisId: "analysis-2",
        packets: [
            { episodeId: first.episodeId, batchId: first.batchId, packet: first },
            {
                episodeId: differentCohort.episodeId,
                batchId: differentCohort.batchId,
                packet: differentCohort
            }
        ]
    });
    assert.equal(separated.rows.length, 2);
    assert.deepEqual(separated.rows.map((row) => row.cohort).sort(compareStrings), ["expert", "novice"]);
});

test("cross-session aggregates never sum non-episode independent-unit counts", () => {
    const first = build({ registry: registry("learner-identity") });
    const second = {
        ...first,
        packetId: "packet-2",
        episodeId: "episode-2",
        assignmentId: "assignment-2",
        metrics: [
            {
                ...metric(),
                numerator: 1,
                denominator: 2,
                opportunityCount: 2,
                coverage: 1,
                estimate: 0.5,
                independentUnits: 1
            }
        ]
    };
    const aggregation = aggregatePlaytestCrossSessionMetrics({
        workspaceId: WORKSPACE_ID,
        analysisId: "analysis-learner",
        packets: [
            { episodeId: first.episodeId, batchId: first.batchId, packet: first },
            { episodeId: second.episodeId, batchId: second.batchId, packet: second }
        ]
    });
    assert.equal(aggregation.status, "available");
    assert.equal(aggregation.rows[0]?.independentUnits, null);
});

test("historical packets are not pooled when frozen aggregation semantics are absent", () => {
    const first = build();
    const { executionProvenance: _executionProvenance, ...legacyFields } = first;
    const oldIntent = first.metricIntent.map(({ analysisUnit: _unit, aggregationWindow: _window, aggregation: _aggregation, ...intent }) => intent);
    const historical = {
        ...legacyFields,
        schema: PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V2,
        packetId: "packet-2",
        episodeId: "episode-2",
        assignmentId: "assignment-2",
        metricIntent: oldIntent
    };
    const aggregation = aggregatePlaytestCrossSessionMetrics({
        workspaceId: WORKSPACE_ID,
        analysisId: "analysis-historical",
        packets: [
            { episodeId: first.episodeId, batchId: first.batchId, packet: first },
            {
                episodeId: historical.episodeId,
                batchId: historical.batchId,
                packet: historical
            }
        ]
    });
    assert.equal(aggregation.status, "unavailable");
    assert.equal(aggregation.reason, "historical-packet-predates-aggregation-semantics");
    assert.deepEqual(aggregation.rows, []);
});

test("cross-session packets include a deterministic bounded sibling sample and scoped citations", () => {
    const candidates = Array.from({ length: 5 }, (_, index) => {
        const assignmentId = `sibling-assignment-${String(index + 1)}`;
        const seed = `sibling-seed-${String(index + 1)}`;
        return {
            assignment: {
                ...assignment(),
                assignmentId,
                seed
            },
            episode: {
                ...episode(),
                episodeId: `sibling-episode-${String(index + 1)}`,
                assignmentId,
                identity: { ...episode().identity, seed }
            }
        };
    });
    const crossSessionInventoryHash = hashCrossSessionInventory(candidates);
    const packet = build({
        crossSessionCandidates: candidates,
        crossSessionSelectionSeed: "frozen-selection-seed-v1",
        crossSessionInventoryHash
    });
    assert.equal(packet.crossSessionContext.status, "included");
    if (packet.crossSessionContext.status !== "included") {
        assert.fail("Expected an included sibling sample.");
    }
    assert.equal(packet.crossSessionContext.eligibleSessions, 5);
    assert.equal(packet.crossSessionContext.sessions.length, 4);
    assert.equal(packet.crossSessionContext.inclusionProbability, 0.8);
    assert.deepEqual(
        build({
            crossSessionCandidates: [...candidates].reverse(),
            crossSessionSelectionSeed: "frozen-selection-seed-v1",
            crossSessionInventoryHash
        }).crossSessionContext,
        packet.crossSessionContext
    );
    const siblingEpisodeId = packet.crossSessionContext.sessions[0]!.episodeId;
    assert.doesNotThrow(() => assertPlaytestEvidenceLocatorsWithinPacket([{ kind: "episode", id: siblingEpisodeId }], packet));
    assert.throws(
        () => assertPlaytestEvidenceLocatorsWithinPacket([{ kind: "episode", id: siblingEpisodeId, step: 0 }], packet),
        /sibling at unsupported granularity/u
    );
});

test("packet validator preserves v1-v3 history and rejects malformed cross-session context", () => {
    const packet = build();
    const { crossSessionContext: _crossSessionContext, executionProvenance: _executionProvenance, ...legacyFields } = packet;
    const legacyIntent = packet.metricIntent.map(
        ({ analysisUnit: _analysisUnit, aggregationWindow: _window, aggregation: _aggregation, ...intent }) => intent
    );
    const legacyPacket = {
        ...legacyFields,
        schema: PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V1,
        metricIntent: legacyIntent
    };
    assert.doesNotThrow(() => assertPlaytestEvidencePacket(legacyPacket));
    assert.doesNotThrow(() =>
        assertPlaytestEvidencePacket({
            ...legacyFields,
            schema: PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V2,
            crossSessionContext: packet.crossSessionContext,
            metricIntent: legacyIntent
        })
    );
    assert.doesNotThrow(() =>
        assertPlaytestEvidencePacket({
            ...legacyFields,
            schema: PLAYTESTS_EVIDENCE_PACKET_SCHEMA_V3,
            crossSessionContext: packet.crossSessionContext,
            metricIntent: packet.metricIntent
        })
    );
    assert.throws(
        () =>
            assertPlaytestEvidencePacket({
                ...packet,
                crossSessionContext: {
                    status: "unavailable",
                    reason: "",
                    inventoryHash: hashCrossSessionInventory([]),
                    eligibleSessions: 0
                }
            }),
        /unavailable cross-session context is malformed/u
    );
});

test("review narratives must ground their words in cited packet facts, not merely meet a length floor", () => {
    const packet = build();
    const reference = { kind: "episode", id: packet.episodeId } as const;
    const eventReference = {
        kind: "event",
        id: "event-5",
        step: 5
    } as const;
    const placeholder = {
        reviewId: "review-generic-text",
        chronologicalSummary: "Test minimal chronological summary with enough words.",
        observations: [
            {
                text: "This is a test observation with enough words.",
                evidenceRefs: [reference]
            }
        ],
        interpretations: [
            {
                text: "This is a test interpretation with enough words.",
                evidenceRefs: [reference]
            }
        ],
        alternativeExplanations: [],
        experiments: [],
        reportCompleteness: {
            crossSessionContext: {
                status: "unavailable" as const,
                reason: "This packet contains one session and no sibling context."
            },
            alternatives: {
                status: "none-identified" as const,
                reason: "No alternative explanations were identified for this test."
            },
            experiments: {
                status: "none-recommended" as const,
                reason: "No experiments are recommended for this minimal test."
            },
            followUp: {
                status: "none" as const,
                reason: "No follow-up is proposed for this test."
            }
        },
        anchors: [],
        findings: []
    };
    assert.doesNotThrow(() => assertPlaytestReviewNarrativeMinimums(placeholder));
    assert.throws(() => assertPlaytestReviewNarrativeGroundedInPacket(placeholder, packet), /packet-specific/u);

    const grounded = {
        ...placeholder,
        chronologicalSummary: "The heuristic completed 12 tutorial steps and won the episode.",
        observations: [
            {
                text: "At step 5 in race, advance emitted source-reported-event while visible fuel was 7.",
                evidenceRefs: [eventReference]
            }
        ],
        interpretations: [
            {
                text: "In race, the advance decision may work because visible fuel was 7.",
                evidenceRefs: [eventReference]
            }
        ],
        alternativeExplanations: ["The heuristic may win this tutorial because it advances when fuel is high."],
        experiments: [
            {
                hypothesis: "In tutorial, wait rather than advance should change decision-rate.",
                falsifier: "If advance still outperforms wait on this same race step, the hypothesis is weakened.",
                metricId: "decision-rate",
                controls: ["same build", "same seed"],
                budget: "One follow-up episode on the tutorial build."
            }
        ],
        reportCompleteness: {
            ...placeholder.reportCompleteness,
            crossSessionContext: {
                status: "unavailable" as const,
                reason: "This packet contains one session and no sibling context."
            },
            alternatives: { status: "provided" as const },
            experiments: { status: "proposed" as const },
            followUp: {
                status: "proposed" as const,
                text: "Compare wait and advance on the tutorial race step before changing the policy."
            }
        }
    };
    assert.doesNotThrow(() => assertPlaytestReviewNarrativeGroundedInPacket(grounded, packet));
});

test("evidence packet refuses hidden/unverified trace data, assignment drift and missing mandatory windows", () => {
    assert.throws(
        () =>
            build({
                traceSteps: traceSteps().map((step, index) => (index === 3 ? ({ ...step, checkpoint: { stateHash: "hidden" } } as unknown) : step))
            }),
        /malformed or not player-visible/u
    );
    assert.throws(
        () =>
            build({
                traceSteps: traceSteps().map((step, index) => (index === 3 ? { ...step, observationVisibility: "unverified" } : step))
            }),
        /malformed or not player-visible/u
    );
    assert.throws(() => build({ assignment: { ...assignment(), cohort: "expert" } }), /frozen episode, rubric and coverage identities/u);
    assert.throws(
        () =>
            build({
                traceSteps: traceSteps().map((step) => ({
                    ...step,
                    events: [
                        {
                            eventId: `event-${String(step.step)}`,
                            type: "source-reported-event",
                            phaseId: "race",
                            revision: step.revisionBefore + 1
                        }
                    ]
                })),
                maxWindows: 4,
                maxSelectedSteps: 3
            }),
        /Mandatory event and terminal evidence exceeds/u
    );
});

test("packet byte/token cap may omit ordinary windows but never mandatory event or terminal evidence", () => {
    const minimal = build({ maxWindows: 2, maxSelectedSteps: 6 });
    const full = build();
    const minimalBytes = Buffer.byteLength(canonicalPlaytestJson(minimal), "utf8");
    const fullBytes = Buffer.byteLength(canonicalPlaytestJson(full), "utf8");
    const budget = Math.floor((minimalBytes + fullBytes) / 2);
    const packet = build({ tokenBudget: budget, maxPacketBytes: budget });
    assert.ok(packet.selectedWindows.some((window) => window.selectionReasons.includes("event-bearing-step")));
    assert.ok(packet.selectedWindows.some((window) => window.selectionReasons.includes("terminal")));
    assert.ok(packet.omittedWindows.some((window) => window.reason === "packet-budget"));
    assert.doesNotThrow(() => assertPlaytestEvidencePacket(packet));
    assert.throws(() => build({ tokenBudget: 1, maxPacketBytes: 1 }), /Mandatory event and terminal evidence exceeds/u);
});

test("generic decision events are sampled so long completed episodes retain review packets", () => {
    const trace = Array.from({ length: 1200 }, (_, step) => ({
        step,
        phaseId: "race_and_energy",
        revisionBefore: step,
        revisionAfter: step + 1,
        observationVisibility: "structured" as const,
        visibleObservation: { phaseId: "race_and_energy", progress: step },
        legalActionIds: ["advance-segment"],
        selectedActionId: "advance-segment",
        preActionPrediction: null,
        authoritativeOutcome: null,
        events: [
            {
                eventId: `decision-${String(step)}`,
                type: "decision_applied",
                phaseId: "race_and_energy",
                revision: step + 1
            }
        ],
        frameRefs: []
    }));
    const packet = build({
        episode: { ...episode(), stepCount: trace.length },
        traceSteps: trace,
        maxWindows: 32,
        maxSelectedSteps: 256,
        windowRadius: 2,
        tokenBudget: 32_768,
        maxPacketBytes: 64 * 1024
    });
    const selectedSteps = packet.selectedWindows.flatMap((window) => window.steps);
    assert.ok(packet.selectedWindows.length <= 32);
    assert.ok(selectedSteps.length <= 256);
    assert.ok(selectedSteps.some((step) => step.events.some((event) => event.type === "decision_applied")));
    assert.ok(packet.omittedWindows.length > 0);
    assert.doesNotThrow(() => assertPlaytestEvidencePacket(packet));
});

test("specific event anchors in a RacingGame-sized episode fit the runtime packet budget", () => {
    const eventAt = new Map<number, readonly string[]>([
        [3, ["race_started"]],
        ...[4, 5, 6, 8, 782, 783, 784, 785, 954, 955, 1275, 1276, 1277, 1461, 1635, 1636, 1637].map((step) => [step, ["card_played"]] as const),
        [610, ["race_settled"]],
        [612, ["reward_claimed"]],
        [619, ["race_started"]],
        [1267, ["race_settled"]],
        [1269, ["reward_claimed"]],
        [1274, ["race_started"]],
        [1984, ["race_settled", "run_ended"]]
    ]);
    const trace = Array.from({ length: 1985 }, (_, step) => {
        const eventTypes = eventAt.get(step) ?? ["decision_applied"];
        return {
            step,
            phaseId: "race_and_energy",
            revisionBefore: step,
            revisionAfter: step + 1,
            observationVisibility: "structured" as const,
            visibleObservation: {
                phaseId: "race_and_energy",
                bankroll_gold: 50,
                races_completed: step === 1984 ? 3 : 0,
                offered_ticket_ids: [
                    "ticket_dnf_team_velocity",
                    "ticket_podium_team_aurora",
                    "ticket_bottom3_team_apex",
                    "ticket_winner_team_aurora"
                ],
                selected_ticket_ids: ["ticket_winner_team_aurora", "ticket_bottom3_team_apex"],
                hand_card_ids: [4, 3, 8, 2],
                dsr_enabled: true,
                reward_template_ids: [],
                running_order: ["car_vel_1", "car_apex_1", "car_aurora_2", "car_apex_2", "car_vel_2", "car_aurora_1"],
                running_order_route_progress: [1180, 1082, 1082, 984, 592, 143.65],
                running_order_pit_phase: [null, null, "pit_lane", null, null, null],
                running_order_pit_route_progress: [null, null, 490.12, null, null, null],
                running_order_pit_service_remaining_seconds: [null, null, 10, null, null, null],
                running_order_pit_tire_service_duration_seconds: [null, null, 2.33, null, null, null]
            },
            legalActionIds: ["advance-segment"],
            selectedActionId: "advance-segment",
            preActionPrediction: null,
            authoritativeOutcome: null,
            events: eventTypes.map((type, index) => ({
                eventId: `event-${String(step)}-${String(index)}`,
                type,
                phaseId: "race_and_energy",
                revision: step + 1
            })),
            frameRefs: []
        };
    });
    const packet = build({
        episode: {
            ...episode(),
            stepCount: trace.length,
            termination: { reason: "game-terminal", step: trace.length - 1 }
        },
        traceSteps: trace,
        maxWindows: 32,
        maxSelectedSteps: 256,
        windowRadius: 2,
        tokenBudget: 32_768,
        maxPacketBytes: 64 * 1024
    });
    assert.ok(packet.selectedWindows.length <= 32);
    assert.ok(packet.selectedWindows.some((window) => window.selectionReasons.includes("terminal")));
    const selectedEventTypes = packet.selectedWindows.flatMap((window) => window.steps.flatMap((step) => step.events.map((event) => event.type)));
    assert.ok(selectedEventTypes.includes("race_settled"));
    assert.ok(packet.omittedWindows.some((window) => window.reason === "ordinary-sampling"));
    assert.doesNotThrow(() => assertPlaytestEvidencePacket(packet));
});

test("packet validator rejects omissions that do not partition the complete source trace", () => {
    const packet = build();
    assert.throws(
        () =>
            assertPlaytestEvidencePacket({
                ...packet,
                omittedWindows: []
            }),
        /do not partition the source trace|leave source steps unaccounted/u
    );
});

test("review citations resolve only to selected packet windows and supplied artifacts", () => {
    const packet = build();
    const validLocators: PlaytestEvidenceLocator[] = [
        { kind: "episode", id: "episode-1", step: 5 },
        { kind: "replay-segment", id: "trace-artifact-1", step: 2 },
        {
            kind: "event",
            id: "event-5",
            step: 5,
            revision: 6,
            phaseId: "race"
        },
        { kind: "frame", id: "frame-1", frameIndex: 0, step: 5 }
    ];
    assert.doesNotThrow(() => assertPlaytestEvidenceLocatorsWithinPacket(validLocators, packet));

    const outsidePacket: PlaytestEvidenceLocator[] = [
        { kind: "episode", id: "episode-1", step: 4 },
        { kind: "replay-segment", id: "another-trace", step: 5 },
        { kind: "event", id: "event-5", step: 8 },
        { kind: "frame", id: "frame-unseen", frameIndex: 1, step: 5 }
    ];
    for (const locator of outsidePacket) {
        assert.throws(() => assertPlaytestEvidenceLocatorsWithinPacket([locator], packet), /outside|absent/u);
    }
});

test("packet construction rejects event IDs that cannot identify one source event", () => {
    assert.throws(
        () =>
            build({
                traceSteps: traceSteps().map((step) =>
                    step.step === 8
                        ? {
                              ...step,
                              events: [
                                  {
                                      eventId: "event-5",
                                      type: "source-reported-event",
                                      phaseId: "race",
                                      revision: step.revisionAfter!
                                  }
                              ]
                          }
                        : step
                )
            }),
        /duplicate event ID/u
    );
});

test("packet records a missing frame explicitly without fabricating a frame locator", () => {
    const packet = build({
        traceSteps: traceSteps().map((step) => (step.step === 5 ? { ...step, frameRefs: [] } : step)),
        frameHashes: {},
        omittedArtifacts: [
            {
                kind: "frame",
                artifactId: "frame-1",
                step: 5,
                reason: "missing"
            }
        ]
    });
    assert.deepEqual(packet.omittedArtifacts, [{ kind: "frame", artifactId: "frame-1", step: 5, reason: "missing" }]);
    assert.equal(
        packet.selectedWindows.some((window) => window.steps.some((step) => step.frameRefs.some((frame) => frame.id === "frame-1"))),
        false
    );
    assert.deepEqual(packet.suppliedArtifacts, [
        {
            kind: "trace",
            artifactId: "trace-artifact-1",
            sha256: "5".repeat(64)
        }
    ]);
    assert.doesNotThrow(() => assertPlaytestEvidencePacket(packet));
});
