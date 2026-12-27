import assert from "node:assert/strict";
import test from "node:test";

import {
    evaluateJudgeCalibration,
    evaluatePlaytestDiagnosticCorpus,
    type PlaytestDiagnosticCorpusInput,
    type PlaytestDiagnosticPrediction,
    type PlaytestDiagnosticReference,
    type PlaytestJudgeValidation
} from "@simulatorlife/autodev-core";

const protocolHash = "a".repeat(64);

function reference(overrides: Partial<PlaytestDiagnosticReference> = {}): PlaytestDiagnosticReference {
    return {
        instanceId: "reference-1",
        episodeId: "episode-1",
        stratumId: "injected-defects",
        category: "correctness",
        mechanicKey: "collision",
        startStep: 10,
        endStep: 12,
        label: "positive",
        reviewerCount: 2,
        blindToPredictions: true,
        adjudication: "agreement",
        ...overrides
    };
}

function prediction(overrides: Partial<PlaytestDiagnosticPrediction> = {}): PlaytestDiagnosticPrediction {
    return {
        predictionId: "prediction-1",
        source: "critic",
        episodeId: "episode-1",
        stratumId: "injected-defects",
        category: "correctness",
        mechanicKey: "collision",
        startStep: 11,
        endStep: 13,
        ...overrides
    };
}

function input(overrides: Partial<PlaytestDiagnosticCorpusInput> = {}): PlaytestDiagnosticCorpusInput {
    return {
        referenceCorpusVersion: "fixture-v1",
        labelProtocolHash: protocolHash,
        coverage: [
            {
                stratumId: "injected-defects",
                eligibleEpisodeIds: ["episode-1", "episode-2", "episode-3"],
                reviewedEpisodeIds: ["episode-1", "episode-2", "episode-3"]
            }
        ],
        references: [
            reference(),
            reference({
                instanceId: "reference-2",
                episodeId: "episode-2",
                mechanicKey: "stalled-progress",
                startStep: 20,
                endStep: 21
            }),
            reference({
                instanceId: "reference-3",
                episodeId: "episode-3",
                mechanicKey: "lost-state",
                startStep: 30,
                endStep: 30
            })
        ],
        predictions: [
            prediction(),
            prediction({
                predictionId: "prediction-2",
                episodeId: "episode-2",
                mechanicKey: "stalled-progress",
                startStep: 21,
                endStep: 22
            }),
            prediction({
                predictionId: "prediction-false-alarm",
                episodeId: "episode-3",
                mechanicKey: "unrelated-mechanic",
                startStep: 30,
                endStep: 30
            })
        ],
        ...overrides
    };
}

test("diagnostic precision and recall use one-to-one witness matching", () => {
    const result = evaluatePlaytestDiagnosticCorpus(input());
    assert.equal(result.critic.matchedInstances, 2);
    assert.equal(result.critic.falsePositiveInstances, 1);
    assert.equal(result.critic.precision, 2 / 3);
    assert.equal(result.critic.positiveReferenceInstances, 3);
    assert.equal(result.critic.recall, 2 / 3);
    assert.equal(result.critic.coverageComplete, true);
    assert.equal(result.critic.matches.length, 2);
});

test("empty critic has zero recall and undefined precision, never an invented perfect score", () => {
    const result = evaluatePlaytestDiagnosticCorpus(input({ predictions: [] }));
    assert.equal(result.critic.matchedInstances, 0);
    assert.equal(result.critic.precision, null);
    assert.equal(result.critic.recall, 0);
});

test("duplicate prediction flood contributes false positives after the first match", () => {
    const result = evaluatePlaytestDiagnosticCorpus(
        input({
            coverage: [
                {
                    stratumId: "injected-defects",
                    eligibleEpisodeIds: ["episode-1"],
                    reviewedEpisodeIds: ["episode-1"]
                }
            ],
            references: [reference()],
            predictions: [prediction(), prediction({ predictionId: "prediction-duplicate" })]
        })
    );
    assert.equal(result.critic.matchedInstances, 1);
    assert.equal(result.critic.falsePositiveInstances, 1);
    assert.equal(result.critic.duplicatePredictions, 1);
    assert.equal(result.critic.precision, 0.5);
    assert.equal(result.critic.recall, 1);
});

test("recall is unavailable when eligible hard episodes are missing from reference coverage", () => {
    const result = evaluatePlaytestDiagnosticCorpus(
        input({
            coverage: [
                {
                    stratumId: "injected-defects",
                    eligibleEpisodeIds: ["episode-1", "hard-episode"],
                    reviewedEpisodeIds: ["episode-1"]
                }
            ],
            references: [reference()],
            predictions: [prediction(), prediction({ predictionId: "hard-missed", episodeId: "hard-episode" })]
        })
    );
    assert.equal(result.critic.coverageComplete, false);
    assert.equal(result.critic.recallAvailable, false);
    assert.equal(result.critic.recall, null);
    assert.equal(result.critic.outOfCoveragePredictions, 1);
    assert.equal(result.critic.scoredPredictions, 1);
});

test("unresolved references are counted and overlapping predictions are not called false positives", () => {
    const result = evaluatePlaytestDiagnosticCorpus(
        input({
            coverage: [
                {
                    stratumId: "injected-defects",
                    eligibleEpisodeIds: ["episode-1"],
                    reviewedEpisodeIds: ["episode-1"]
                }
            ],
            references: [
                reference({
                    label: "unresolved",
                    adjudication: "unresolved"
                })
            ],
            predictions: [prediction()]
        })
    );
    assert.equal(result.critic.unresolvedReferenceInstances, 1);
    assert.equal(result.critic.unresolvedExcludedPredictions, 1);
    assert.equal(result.critic.falsePositiveInstances, 0);
    assert.equal(result.critic.precision, null);
});

test("critic and deterministic-only baselines and injected/natural strata stay separate", () => {
    const result = evaluatePlaytestDiagnosticCorpus(
        input({
            coverage: [
                {
                    stratumId: "injected-defects",
                    eligibleEpisodeIds: ["episode-1"],
                    reviewedEpisodeIds: ["episode-1"]
                },
                {
                    stratumId: "natural-problems",
                    eligibleEpisodeIds: ["episode-4"],
                    reviewedEpisodeIds: ["episode-4"]
                }
            ],
            references: [
                reference(),
                reference({
                    instanceId: "natural-reference",
                    episodeId: "episode-4",
                    stratumId: "natural-problems",
                    mechanicKey: "resource-loss",
                    startStep: 40,
                    endStep: 41
                })
            ],
            predictions: [
                prediction(),
                prediction({
                    predictionId: "critic-natural-false-alarm",
                    episodeId: "episode-4",
                    stratumId: "natural-problems",
                    mechanicKey: "unrelated",
                    startStep: 40,
                    endStep: 41
                }),
                prediction({
                    predictionId: "deterministic-correct",
                    source: "deterministic",
                    episodeId: "episode-4",
                    stratumId: "natural-problems",
                    mechanicKey: "resource-loss",
                    startStep: 40,
                    endStep: 41
                })
            ]
        })
    );
    assert.equal(result.critic.precision, 0.5);
    assert.equal(result.deterministic.precision, 1);
    assert.equal(result.deterministic.recall, 0.5);
    assert.equal(result.combined.matchedInstances, 2);
    assert.equal(result.combined.falsePositiveInstances, 1);
    assert.equal(result.combined.precision, 2 / 3);
    assert.equal(result.combined.recall, 1);
    assert.equal(result.byStratum["injected-defects"]?.critic.recall, 1);
    assert.equal(result.byStratum["natural-problems"]?.critic.recall, 0);
});

test("diagnostic labels must be blind, independently reviewed and adjudication-consistent", () => {
    assert.throws(
        () =>
            evaluatePlaytestDiagnosticCorpus(
                input({
                    references: [reference({ reviewerCount: 1 })]
                })
            ),
        /at least two reviewers/u
    );
    assert.throws(
        () =>
            evaluatePlaytestDiagnosticCorpus(
                input({
                    references: [reference({ blindToPredictions: false })]
                })
            ),
        /blind to critic predictions/u
    );
    assert.throws(
        () =>
            evaluatePlaytestDiagnosticCorpus(
                input({
                    references: [reference({ label: "unresolved" })]
                })
            ),
        /label and adjudication state disagree/u
    );
});

test("diagnostic windows and reference protocol hashes reject invalid inputs", () => {
    assert.throws(
        () =>
            evaluatePlaytestDiagnosticCorpus(
                input({
                    predictions: [prediction({ startStep: 5, endStep: 4 })]
                })
            ),
        /ordered, non-negative step window/u
    );
    assert.throws(() => evaluatePlaytestDiagnosticCorpus(input({ labelProtocolHash: "bad" })), /SHA-256/u);
});

test("evaluateJudgeCalibration passes within tolerances and quarantines claims on drift", () => {
    const tolerances = {
        minRepeatAgreement: 0.85,
        minSecondJudgeAgreement: 0.8,
        minDiagnosticPrecision: 0.75,
        minDiagnosticRecall: 0.7,
        maxHumanPredictionError: 0.2,
        maxCostPerEpisode: 0.5
    };

    const passingValidation: PlaytestJudgeValidation = {
        validationId: "val-1",
        workspaceId: "ws-1",
        measurementVersion: "m-1",
        referenceCorpusVersion: "corpus-v1",
        repeatAgreement: 0.9,
        secondJudgeAgreement: 0.85,
        diagnosticPrecision: 0.82,
        diagnosticRecall: 0.78,
        humanPredictionError: 0.12,
        costPerReviewedEpisode: 0.35,
        thresholdsHash: "h-1",
        status: "passed",
        quarantinedClaimTypes: [],
        createdAt: "2026-10-10T00:00:00Z"
    };

    const passingResult = evaluateJudgeCalibration(passingValidation, tolerances);
    assert.equal(passingResult.passed, true);
    assert.equal(passingResult.status, "passed");
    assert.equal(passingResult.quarantinedClaimTypes.length, 0);

    const driftedValidation: PlaytestJudgeValidation = {
        ...passingValidation,
        repeatAgreement: 0.72, // Below 0.85
        diagnosticPrecision: 0.6 // Below 0.75
    };

    const driftedResult = evaluateJudgeCalibration(driftedValidation, tolerances);
    assert.equal(driftedResult.passed, false);
    assert.equal(driftedResult.status, "failed");
    assert.equal(driftedResult.failures.length, 2);
    assert.ok(driftedResult.quarantinedClaimTypes.includes("agency-critique"));
    assert.ok(driftedResult.quarantinedClaimTypes.includes("clarity-critique"));
});

/**
An unmeasured judge is not a calibrated judge.

Every tolerance check in `evaluateJudgeCalibration` is written to skip a
null metric, which is correct in isolation — one absent measurement should
not invent a failure. Together they meant a validation with nothing measured
accumulated no failures and reported `passed`, and the artifact's own
`status: "insufficient"` was discarded. These tests pin the opposite.
*/
const calibrationTolerances = {
    minRepeatAgreement: 0.85,
    minSecondJudgeAgreement: 0.8,
    minDiagnosticPrecision: 0.75,
    minDiagnosticRecall: 0.7,
    maxHumanPredictionError: 0.2,
    maxCostPerEpisode: 0.5
};

function judgeValidation(overrides: Partial<PlaytestJudgeValidation> = {}): PlaytestJudgeValidation {
    return {
        validationId: "val-unmeasured",
        workspaceId: "ws-1",
        measurementVersion: "playtesting-measurement-v2",
        referenceCorpusVersion: "corpus-v1",
        repeatAgreement: null,
        secondJudgeAgreement: null,
        diagnosticPrecision: null,
        diagnosticRecall: null,
        humanPredictionError: null,
        costPerReviewedEpisode: null,
        thresholdsHash: "a".repeat(64),
        status: "insufficient",
        quarantinedClaimTypes: [],
        createdAt: "2026-10-10T00:00:00Z",
        ...overrides
    };
}

test("an entirely unmeasured judge is insufficient, never calibrated", () => {
    const result = evaluateJudgeCalibration(judgeValidation(), calibrationTolerances);
    assert.equal(result.passed, false);
    assert.equal(result.status, "insufficient");
    assert.match(result.failures.join(" "), /No calibration metric was measured/u);
    // Absent evidence must still withdraw the claims it never supported, or the
    // human-proxy generalizations stay authorized on the strength of nothing.
    assert.deepEqual(result.quarantinedClaimTypes, ["agency-critique", "clarity-critique", "pacing-critique"]);
});

test("one measured metric is enough to draw a conclusion", () => {
    // The null-skipping behaviour is correct for a *partially* measured judge:
    // a single real measurement must not be reported as unmeasured.
    const result = evaluateJudgeCalibration(judgeValidation({ repeatAgreement: 0.9 }), calibrationTolerances);
    assert.equal(result.passed, false, "a stale recorded status still blocks a pass");
    assert.equal(result.status, "insufficient");

    const measured = evaluateJudgeCalibration(
        judgeValidation({
            repeatAgreement: 0.9,
            status: "passed"
        }),
        calibrationTolerances
    );
    assert.equal(measured.passed, true);
    assert.equal(measured.status, "passed");
    assert.deepEqual(measured.failures, []);
});

test("a record the caller marked insufficient or stale cannot be upgraded to passed", () => {
    for (const status of ["insufficient", "stale"] as const) {
        const result = evaluateJudgeCalibration(
            judgeValidation({
                status,
                repeatAgreement: 0.99,
                secondJudgeAgreement: 0.99,
                diagnosticPrecision: 0.99,
                diagnosticRecall: 0.99,
                humanPredictionError: 0,
                costPerReviewedEpisode: 0
            }),
            calibrationTolerances
        );
        assert.equal(result.passed, false, `status "${status}" must not pass`);
        assert.equal(result.status, "insufficient");
        assert.match(result.failures.join(" "), /is not a passing state/u);
        assert.ok(result.quarantinedClaimTypes.length > 0);
    }
});

test("a measured judge that drifts is failed, not insufficient", () => {
    const result = evaluateJudgeCalibration(
        judgeValidation({
            status: "passed",
            repeatAgreement: 0.1,
            secondJudgeAgreement: 0.1
        }),
        calibrationTolerances
    );
    // Metrics were measured and missed the bar: that is a failure, and calling
    // it "insufficient" would hide a real regression behind an absence.
    assert.equal(result.passed, false);
    assert.equal(result.status, "failed");
    assert.equal(result.failures.length, 2);
    assert.ok(result.quarantinedClaimTypes.length > 0);
});
