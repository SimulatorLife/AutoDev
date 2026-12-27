import assert from "node:assert/strict";
import test from "node:test";

/**
Build comparisons on matched launch conditions (measurement contract §4, §5)
and the cadence that runs them (§10). Every number here is a synthetic
fixture, not a validated default.
*/
import {
    deduplicateCadenceTriggers,
    EMPTY_PLAYTEST_PAGE_SIGNALS,
    evaluateCadenceRetry,
    isPlaytestCoverageAdequate,
    type PlaytestBatch,
    type PlaytestBenchmark,
    playtestBenchmarkContentHashInput,
    playtestBenchmarkFromReferenceBatches,
    type PlaytestCadenceConfig,
    type PlaytestCadenceTriggerEvent,
    type PlaytestCadenceWorkItem,
    playtestComparisonConditions,
    playtestComparisonDecision,
    playtestComparisonDispositionRefusal,
    type PlaytestEpisode,
    playtestEpisodeMeasureValue,
    type PlaytestExperiment,
    playtestGuardrailVerdict,
    playtestPairedDifferences,
    playtestPrimaryVerdict,
    PLAYTESTS_BENCHMARK_SCHEMA,
    PLAYTESTS_EXPERIMENT_SCHEMA,
    prioritizeCadenceWork,
    standardizePlaytestCohortRates,
    validatePlaytestCadenceConfig
} from "../src/playtesting/index.ts";
import { sha256 } from "./support/hash.ts";

const validConfig: PlaytestCadenceConfig = {
    workspaceId: "test-workspace",
    enabled: true,
    tiers: {
        pr: {
            assignments: 20,
            critiques: 4,
            wallTimeMs: 10 * 60 * 1000
        },
        merged: {
            assignments: 200,
            critiques: 16,
            wallTimeMs: 30 * 60 * 1000
        },
        nightly: {
            assignments: 1000,
            critiques: 40,
            wallTimeMs: 60 * 60 * 1000
        }
    },
    retryableInfrastructureAttempts: 2,
    retentionDays: 90
};

test("validatePlaytestCadenceConfig accepts standard tiers and rejects malformed configs", () => {
    assert.doesNotThrow(() => validatePlaytestCadenceConfig(validConfig));

    assert.throws(
        () =>
            validatePlaytestCadenceConfig({
                ...validConfig,
                workspaceId: ""
            }),
        /workspaceId/u
    );

    assert.throws(
        () =>
            validatePlaytestCadenceConfig({
                ...validConfig,
                retryableInfrastructureAttempts: 5 as any
            }),
        /retryableInfrastructureAttempts/u
    );
});

test("deduplicateCadenceTriggers collapses duplicate events for the same workspace/build/benchmark version/tier", () => {
    const triggers: PlaytestCadenceTriggerEvent[] = [
        {
            workspaceId: "ws-1",
            buildSha: "sha-1",
            benchmark: { benchmarkId: "bm-1", version: 1 },
            tier: "pr",
            event: "push",
            triggeredAt: "2026-10-10T00:00:00Z"
        },
        {
            workspaceId: "ws-1",
            buildSha: "sha-1",
            benchmark: { benchmarkId: "bm-1", version: 1 },
            tier: "pr",
            event: "push",
            triggeredAt: "2026-10-10T00:01:00Z"
        },
        {
            workspaceId: "ws-1",
            buildSha: "sha-2",
            benchmark: { benchmarkId: "bm-1", version: 1 },
            tier: "pr",
            event: "push",
            triggeredAt: "2026-10-10T00:02:00Z"
        }
    ];

    const deduped = deduplicateCadenceTriggers([
        ...triggers,
        { ...triggers[0]!, benchmark: { benchmarkId: "bm-1", version: 2 }, triggeredAt: "2026-10-10T00:03:00Z" }
    ]);
    assert.equal(deduped.length, 3, "a new benchmark version is a new trigger");
    assert.equal(deduped[0]!.buildSha, "sha-1");
    assert.equal(deduped[1]!.buildSha, "sha-2");
    assert.equal(deduped[2]!.benchmark.version, 2);
});

test("prioritizeCadenceWork orders reproducible regressions before uncovered cells before rotating discovery", () => {
    const items: PlaytestCadenceWorkItem[] = [
        {
            workItemId: "work-disc",
            kind: "rotating-discovery",
            targetId: "target-1",
            estimatedAssignments: 10
        },
        {
            workItemId: "work-regr",
            kind: "reproducible-regression",
            targetId: "target-2",
            estimatedAssignments: 5
        },
        {
            workItemId: "work-cell",
            kind: "uncovered-critical-cell",
            targetId: "target-3",
            estimatedAssignments: 15
        }
    ];

    const sorted = prioritizeCadenceWork(items);
    assert.equal(sorted[0]!.kind, "reproducible-regression");
    assert.equal(sorted[1]!.kind, "uncovered-critical-cell");
    assert.equal(sorted[2]!.kind, "rotating-discovery");
});

test("evaluateCadenceRetry strictly refuses game failure retries while allowing bounded infrastructure retries", () => {
    // Game failure must never be retried for favorable statistics!
    const gameFailure = evaluateCadenceRetry(0, "game-failure", validConfig);
    assert.equal(gameFailure.shouldRetry, false);
    assert.match(gameFailure.reason, /Game failure is an observation/u);

    // Transient infrastructure failures allowed up to retryableInfrastructureAttempts (2)
    const infraFirst = evaluateCadenceRetry(0, "infrastructure", validConfig);
    assert.equal(infraFirst.shouldRetry, true);

    const infraSecond = evaluateCadenceRetry(1, "infrastructure", validConfig);
    assert.equal(infraSecond.shouldRetry, true);

    const infraThird = evaluateCadenceRetry(2, "infrastructure", validConfig);
    assert.equal(infraThird.shouldRetry, false);
    assert.match(infraThird.reason, /Exceeded maximum infrastructure retries/u);
});

const WORKSPACE = "fixture/comet-drift";
const BUILD_A = "a".repeat(40);
const BUILD_B = "b".repeat(40);
const PLAYER = { agentRole: "playtester", skillVersion: "1".repeat(64), toolSurfaceVersion: "2".repeat(64) } as const;
const LIMITS = {
    episodeCount: 4,
    wallTimeMs: 60_000,
    inputsPerEpisode: 50,
    toolCallsPerEpisode: 100,
    modelCostUsdCentsPerEpisode: 100,
    artifactBytesPerEpisode: 1024,
    launchAttemptsPerEpisode: 1
};

function batch(batchId: string, build: string, createdAt: string, limits = LIMITS): PlaytestBatch {
    return {
        batchId,
        workspaceId: WORKSPACE,
        buildSha: build,
        measurementVersion: "measurement-v1",
        createdAt,
        assignmentInventory: {
            status: "frozen-visual",
            manifest: {
                launchSource: { kind: "commit" },
                persona: "first-time-player",
                player: PLAYER,
                areasOfFocus: "Reach the second level",
                limits
            }
        }
    } as unknown as PlaytestBatch;
}

/**
An episode whose page error state is the only fact that varies.
*/
function episode(episodeId: string, batchId: string, startedAt: string, pageErrors: number): PlaytestEpisode {
    return {
        episodeId,
        batchId,
        revision: 1,
        status: "completed",
        startedAt,
        completedAt: startedAt,
        reproduction: null,
        termination: { reason: "unknown", step: null },
        launchSource: { kind: "commit" },
        launchReceipt: null,
        toolCounts: null,
        playerDebrief: { status: "absent" },
        identity: { modelId: "model-x", modelRevision: "r1" },
        pageSignals: {
            ...EMPTY_PLAYTEST_PAGE_SIGNALS,
            pageErrors: { ...EMPTY_PLAYTEST_PAGE_SIGNALS.pageErrors, count: pageErrors },
            observedMs: 60_000
        }
    } as unknown as PlaytestEpisode;
}

const TERMS = {
    benchmarkId: "smoke",
    measures: [
        { measureId: "stability.page-error", role: "primary", direction: "lower-is-better", margin: 0.1 },
        { measureId: "stability.console-error", role: "guardrail", direction: "lower-is-better", margin: 0.2 }
    ],
    batchWindowMs: 24 * 60 * 60 * 1000,
    missingnessBound: 0.25,
    precision: { confidenceLevel: 0.95, resamples: 1000, seed: 42 }
} as const;

function frozenBenchmark(): PlaytestBenchmark {
    const reference = batch("batch-ref", BUILD_A, "2026-12-27T00:00:00.000Z");
    const frozen = playtestBenchmarkFromReferenceBatches({
        workspaceId: WORKSPACE,
        version: 1,
        terms: TERMS,
        batches: [reference],
        episodes: [0, 1, 2, 3].map((index) => episode(`ref-${String(index)}`, "batch-ref", `2026-12-27T00:0${String(index)}:00.000Z`, 1)),
        createdAt: "2026-12-27T01:00:00.000Z",
        createdBy: "operator-1"
    });
    return { ...frozen, contentHash: sha256(playtestBenchmarkContentHashInput(frozen)) };
}

function experiment(benchmark: PlaytestBenchmark): PlaytestExperiment {
    return {
        schema: PLAYTESTS_EXPERIMENT_SCHEMA,
        experimentId: "experiment-1",
        workspaceId: WORKSPACE,
        benchmark: { benchmarkId: benchmark.benchmarkId, version: benchmark.version, contentHash: benchmark.contentHash },
        candidateBuild: BUILD_B,
        hypothesis: "Guarding the lantern stops the uncaught error.",
        registeredAt: "2026-12-27T02:00:00.000Z",
        registeredBy: "operator-1"
    };
}

function arms(candidateErrors: readonly number[], candidateBatch = batch("batch-cand", BUILD_B, "2026-12-27T03:00:00.000Z")) {
    const reference = {
        build: BUILD_A,
        batches: [batch("batch-ref", BUILD_A, "2026-12-27T00:00:00.000Z")],
        episodes: [0, 1, 2, 3].map((index) => episode(`ref-${String(index)}`, "batch-ref", `2026-12-27T00:0${String(index)}:00.000Z`, 1))
    };
    const candidate = {
        build: candidateBatch.buildSha!,
        batches: [candidateBatch],
        episodes: candidateErrors.map((count, index) =>
            episode(`cand-${String(index)}`, candidateBatch.batchId, `2026-12-27T03:0${String(index)}:00.000Z`, count)
        )
    };
    return { reference, candidate };
}

test("a benchmark freezes the reference batches' conditions and cells, and its hash covers everything but itself", () => {
    const benchmark = frozenBenchmark();
    assert.equal(benchmark.schema, PLAYTESTS_BENCHMARK_SCHEMA);
    assert.equal(benchmark.referenceBuild, BUILD_A);
    assert.deepEqual(benchmark.cells, [{ persona: "first-time-player", areasOfFocus: "Reach the second level", episodes: 4 }]);
    assert.deepEqual(benchmark.conditions.model, { modelId: "model-x", modelRevision: "r1" });
    assert.deepEqual(benchmark.conditions.player, PLAYER);
    assert.doesNotMatch(playtestBenchmarkContentHashInput(benchmark), /contentHash/u);
    assert.notEqual(playtestBenchmarkContentHashInput({ ...benchmark, missingnessBound: 0.3 }), playtestBenchmarkContentHashInput(benchmark));
});

test("a benchmark refuses batches that do not share one set of conditions, a URL source, and a second primary", () => {
    const base = { workspaceId: WORKSPACE, version: 1, terms: TERMS, episodes: [], createdAt: "2026-12-27T01:00:00.000Z", createdBy: "operator-1" };
    assert.throws(
        () =>
            playtestBenchmarkFromReferenceBatches({
                ...base,
                batches: [batch("b1", BUILD_A, "2026-12-27T00:00:00Z"), batch("b2", BUILD_B, "2026-12-27T00:00:00Z")]
            }),
        /ran build b{40}/u
    );
    assert.throws(
        () =>
            playtestBenchmarkFromReferenceBatches({
                ...base,
                batches: [
                    batch("b1", BUILD_A, "2026-12-27T00:00:00Z"),
                    batch("b2", BUILD_A, "2026-12-27T00:00:00Z", { ...LIMITS, inputsPerEpisode: 10 })
                ]
            }),
        /other limits/u
    );
    const urlBatch = batch("b1", BUILD_A, "2026-12-27T00:00:00Z");
    (urlBatch.assignmentInventory.manifest as { launchSource: unknown }).launchSource = { kind: "url", origin: "http://127.0.0.1:1" };
    assert.throws(() => playtestBenchmarkFromReferenceBatches({ ...base, batches: [urlBatch] }), /URL/u);
    assert.throws(
        () =>
            playtestBenchmarkFromReferenceBatches({
                ...base,
                batches: [batch("b1", BUILD_A, "2026-12-27T00:00:00Z")],
                episodes: [episode("e1", "b1", "2026-12-27T00:00:00Z", 0)],
                terms: { ...TERMS, measures: TERMS.measures.map((entry) => ({ ...entry, role: "primary" as const })) }
            }),
        /exactly one primary/u
    );
});

test("matched conditions pair each cell's episodes in start order and orient the difference by direction", () => {
    const benchmark = frozenBenchmark();
    const conditions = playtestComparisonConditions({ benchmark, experiment: experiment(benchmark), ...arms([0, 0, 0, 1]) });
    assert.equal(conditions.mode, "matched-conditions");
    assert.deepEqual(conditions.reasons, []);
    const paired = playtestPairedDifferences(conditions.cells, TERMS.measures[0]);
    // Fewer page errors is better: three pairs improve, one is unchanged.
    assert.deepEqual(paired, { differences: [1, 1, 1, 0], pairs: 4, expectedPairs: 4 });
    assert.equal(playtestEpisodeMeasureValue(conditions.cells[0]!.candidate[3]!, "stability.page-error"), 1);
});

test("a changed model, a spent candidate batch or a wrong build is not comparable; a short allocation is observational", () => {
    const benchmark = frozenBenchmark();
    const changedModel = arms([0, 0, 0, 0]);
    const modelChanged = {
        ...changedModel.candidate,
        episodes: changedModel.candidate.episodes.map((entry) => ({ ...entry, identity: { ...entry.identity, modelRevision: "r2" } }))
    };
    const notComparable = playtestComparisonConditions({
        benchmark,
        experiment: experiment(benchmark),
        reference: changedModel.reference,
        candidate: modelChanged
    });
    assert.equal(notComparable.mode, "not-comparable");
    assert.ok(notComparable.reasons.some((reason) => /another model route/u.test(reason)));

    const spent = playtestComparisonConditions({
        benchmark,
        experiment: experiment(benchmark),
        ...arms([0, 0, 0, 0], batch("batch-early", BUILD_B, "2026-12-27T01:30:00.000Z"))
    });
    assert.equal(spent.mode, "not-comparable");
    assert.ok(spent.reasons.some((reason) => /predates the experiment/u.test(reason)));

    const wrongBuild = playtestComparisonConditions({
        benchmark,
        experiment: { ...experiment(benchmark), candidateBuild: "c".repeat(40) },
        ...arms([0, 0, 0, 0])
    });
    assert.equal(wrongBuild.mode, "not-comparable");

    const short = playtestComparisonConditions({ benchmark, experiment: experiment(benchmark), ...arms([0, 0]) });
    assert.equal(short.mode, "observational");
    assert.ok(short.reasons.some((reason) => /2 of the 4 episodes/u.test(reason)));
    assert.equal(isPlaytestCoverageAdequate(2, 4, benchmark.missingnessBound), false);
    assert.equal(isPlaytestCoverageAdequate(3, 4, benchmark.missingnessBound), true);
});

test("the primary and guardrail verdicts follow the margins exactly", () => {
    assert.equal(playtestPrimaryVerdict({ lower: 0.11, upper: 0.4 }, 0.1), "improved");
    assert.equal(playtestPrimaryVerdict({ lower: -0.4, upper: -0.11 }, 0.1), "regressed");
    assert.equal(playtestPrimaryVerdict({ lower: -0.05, upper: 0.08 }, 0.1), "no-material-change");
    assert.equal(playtestPrimaryVerdict({ lower: -0.05, upper: 0.3 }, 0.1), "inconclusive");
    assert.equal(playtestPrimaryVerdict(null, 0.1), "inconclusive");
    assert.equal(playtestGuardrailVerdict({ lower: -0.1, upper: 0.2 }, 0.2), "passes");
    assert.equal(playtestGuardrailVerdict({ lower: -0.6, upper: -0.3 }, 0.2), "breaches");
    assert.equal(playtestGuardrailVerdict({ lower: -0.3, upper: 0.1 }, 0.2), "uncertain");
});

test("a fix that clears the primary but breaches a guardrail holds as a regression; only a clean result is eligible", () => {
    const primary = { measureId: "stability.page-error", role: "primary", verdict: "improved" } as const;
    const guardrail = { measureId: "stability.console-error", role: "guardrail" } as const;
    assert.equal(
        playtestComparisonDecision({ mode: "matched-conditions", coverageAdequate: true, measures: [primary, { ...guardrail, verdict: "breaches" }] })
            .decision,
        "hold-regression"
    );
    assert.equal(
        playtestComparisonDecision({ mode: "matched-conditions", coverageAdequate: true, measures: [primary, { ...guardrail, verdict: "passes" }] })
            .decision,
        "eligible-for-owner-promotion"
    );
    assert.equal(
        playtestComparisonDecision({ mode: "matched-conditions", coverageAdequate: false, measures: [primary, { ...guardrail, verdict: "passes" }] })
            .decision,
        "hold-inconclusive"
    );
    assert.equal(
        playtestComparisonDecision({
            mode: "matched-conditions",
            coverageAdequate: true,
            measures: [primary, { ...guardrail, verdict: "uncertain" }]
        }).decision,
        "hold-inconclusive"
    );
    assert.equal(
        playtestComparisonDecision({ mode: "observational", coverageAdequate: true, measures: [primary, { ...guardrail, verdict: "passes" }] })
            .decision,
        "hold-inconclusive"
    );
    assert.equal(playtestComparisonDecision({ mode: "not-comparable", coverageAdequate: true, measures: [] }).decision, "hold-not-comparable");
});

test("an owner's disposition checks the revision, is immutable, and cannot promote a held comparison", () => {
    const eligible = { revision: 1, decision: "eligible-for-owner-promotion", disposition: null } as const;
    assert.equal(playtestComparisonDispositionRefusal(eligible, 1, "promote"), null);
    assert.match(playtestComparisonDispositionRefusal(eligible, 2, "promote") ?? "", /revision 1, not 2/u);
    assert.match(
        playtestComparisonDispositionRefusal({ ...eligible, decision: "hold-regression" }, 1, "promote") ?? "",
        /hold-regression cannot be promoted/u
    );
    assert.equal(playtestComparisonDispositionRefusal({ ...eligible, decision: "hold-regression" }, 1, "hold"), null);
    assert.match(
        playtestComparisonDispositionRefusal(
            { ...eligible, disposition: { disposition: "hold", reason: "r", decidedAt: "2026-12-27T00:00:00Z", decidedBy: "operator-1" } },
            1,
            "hold"
        ) ?? "",
        /immutable/u
    );
});

test("a changed persona mix cannot masquerade as improvement: raw and fixed-weight rates stay side by side (§10 fixture)", () => {
    // The easy cell completes 90% on every build; the hard cell's rate and the sample mix change.
    const rates = (hard: number, easyShare: number) =>
        standardizePlaytestCohortRates([
            { weight: 50, matches: Math.round(0.9 * easyShare * 100), observed: Math.round(easyShare * 100) },
            { weight: 50, matches: Math.round(hard * (1 - easyShare) * 100), observed: Math.round((1 - easyShare) * 100) }
        ]);
    const a = rates(0.5, 0.5);
    const b = rates(0.4, 0.9);
    const c = rates(0.5, 0.9);
    assert.ok(Math.abs(a.fixedWeight! - 0.7) < 1e-9 && Math.abs(a.raw! - 0.7) < 1e-9);
    assert.ok(Math.abs(b.fixedWeight! - 0.65) < 1e-9 && Math.abs(b.raw! - 0.85) < 1e-9);
    assert.ok(Math.abs(c.fixedWeight! - 0.7) < 1e-9 && Math.abs(c.raw! - 0.86) < 1e-9);
    const missingCell = standardizePlaytestCohortRates([
        { weight: 50, matches: 9, observed: 10 },
        { weight: 50, matches: 0, observed: 0 }
    ]);
    assert.equal(missingCell.fixedWeight, null, "a missing cell is an explicit unknown");
    assert.equal(missingCell.unknownCells, 1);
});
