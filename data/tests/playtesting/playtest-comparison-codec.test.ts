/**
Benchmarks, experiments and comparisons as Data stores them: new tables a
fresh database creates beside the retired names it drops, a benchmark whose
content hash is recomputed on every write and read, index columns that must
agree with their payload, and one stored row per revision however many
requests race for it.
*/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
    type PlaytestBenchmark,
    playtestBenchmarkContentHashInput,
    type PlaytestComparison,
    type PlaytestExperiment,
    PLAYTESTS_BENCHMARK_SCHEMA,
    PLAYTESTS_COMPARISON_SCHEMA,
    PLAYTESTS_EXPERIMENT_SCHEMA
} from "@simulatorlife/autodev-core";

import {
    PLAYTEST_BUILD_COMPARISONS_TABLE,
    PLAYTEST_FROZEN_BENCHMARKS_TABLE,
    PLAYTEST_REGISTERED_EXPERIMENTS_TABLE,
    PLAYTEST_RETIRED_EXECUTION_CLEANUP_STATEMENTS,
    PLAYTEST_REVISION_DEDUPLICATION_WINDOW,
    PLAYTEST_SCHEMA_STATEMENTS
} from "../../src/playtesting/clickhouse-schema.ts";
import { PlaytestRevisionConflictError } from "../../src/playtesting/errors.ts";
import { PlaytestRepository } from "../../src/playtesting/playtest-repository.ts";
import {
    decodeBenchmark,
    decodeComparison,
    decodeExperiment,
    encodeBenchmark,
    encodeComparison,
    encodeExperiment
} from "../../src/playtesting/row-codec.ts";

const WORKSPACE = "workspace-a/game";

function benchmark(): PlaytestBenchmark {
    const frozen: Omit<PlaytestBenchmark, "contentHash"> = {
        schema: PLAYTESTS_BENCHMARK_SCHEMA,
        benchmarkId: "smoke",
        version: 1,
        workspaceId: WORKSPACE,
        referenceBuild: "a".repeat(40),
        referenceBatchIds: ["batch-ref"],
        conditions: {
            launchKind: "commit",
            player: null,
            model: { modelId: null, modelRevision: null },
            limits: {
                episodeCount: 4,
                wallTimeMs: 60_000,
                inputsPerEpisode: 50,
                toolCallsPerEpisode: 100,
                modelCostUsdCentsPerEpisode: null,
                artifactBytesPerEpisode: 1024,
                launchAttemptsPerEpisode: 1
            },
            measurementVersion: "measurement-v1"
        },
        cells: [{ persona: "first-time-player", areasOfFocus: null, episodes: 4 }],
        measures: [{ measureId: "stability.page-error", role: "primary", direction: "lower-is-better", margin: 0.1 }],
        batchWindowMs: 86_400_000,
        missingnessBound: 0.25,
        precision: { confidenceLevel: 0.95, resamples: 1000, seed: 42 },
        createdAt: "2026-12-27T01:00:00.000Z",
        createdBy: "operator-1"
    };
    return { ...frozen, contentHash: createHash("sha256").update(playtestBenchmarkContentHashInput(frozen)).digest("hex") };
}

test("a fresh database creates the rebuilt tables under names the retirement migration never drops", () => {
    for (const table of [PLAYTEST_FROZEN_BENCHMARKS_TABLE, PLAYTEST_REGISTERED_EXPERIMENTS_TABLE, PLAYTEST_BUILD_COMPARISONS_TABLE]) {
        const create = PLAYTEST_SCHEMA_STATEMENTS.find((statement) => statement.includes(`CREATE TABLE IF NOT EXISTS ${table} (`));
        assert.ok(create);
        assert.ok(create.trimEnd().endsWith(`SETTINGS non_replicated_deduplication_window = ${PLAYTEST_REVISION_DEDUPLICATION_WINDOW}`));
        assert.ok(PLAYTEST_RETIRED_EXECUTION_CLEANUP_STATEMENTS.every((statement) => !statement.includes(table)));
    }
});

test("a benchmark's content hash is checked on write and on read", () => {
    const stored = benchmark();
    assert.deepEqual(decodeBenchmark(encodeBenchmark(stored)), stored);
    assert.throws(() => encodeBenchmark({ ...stored, missingnessBound: 0.3 }), /content hash does not match/u);
    const row = encodeBenchmark(stored);
    const tampered = { ...row, payload_json: JSON.stringify({ ...stored, missingnessBound: 0.3 }) };
    assert.throws(() => decodeBenchmark(tampered), /disagrees with its content hash/u);
    assert.throws(() => decodeBenchmark({ ...row, version: 2 }), /index column version/u);
    assert.throws(() => encodeBenchmark({ ...stored, measures: [] }), /measures/u);
});

function comparisonFixture(): PlaytestComparison {
    const frozen = benchmark();
    return {
        schema: PLAYTESTS_COMPARISON_SCHEMA,
        comparisonId: "comparison-experiment-1",
        revision: 1,
        workspaceId: WORKSPACE,
        experimentId: "experiment-1",
        benchmark: { benchmarkId: frozen.benchmarkId, version: frozen.version, contentHash: frozen.contentHash },
        reference: { build: frozen.referenceBuild, batchIds: ["batch-ref"], episodeIds: [] },
        candidate: { build: "b".repeat(40), batchIds: ["batch-cand"], episodeIds: [] },
        mode: "not-comparable",
        reasons: ["Both arms ran the same build."],
        coverage: { pairs: 0, expectedPairs: 4, adequate: false },
        measures: [],
        decision: "hold-not-comparable",
        decisionReason: "The builds did not run under the benchmark's conditions.",
        computedAt: "2026-12-27T04:00:00.000Z",
        computedBy: "operator-1",
        disposition: null
    };
}

/**
ClickHouse as a table with a deduplication window behaves: an insert whose
token was already stored is accepted and dropped, and a read of one revision
returns the row stored for it.
*/
function deduplicatingClickHouse() {
    const rows = new Map<string, Record<string, unknown>>();
    const tokens: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        await Promise.resolve();
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const query = url.searchParams.get("query") ?? "";
        if (query.startsWith("INSERT INTO")) {
            const token = url.searchParams.get("insert_deduplication_token");
            assert.ok(token !== null, "every revision insert carries a deduplication token");
            tokens.push(token);
            if (!rows.has(token)) rows.set(token, JSON.parse(String(init?.body)) as Record<string, unknown>);
            return new Response("");
        }
        const id = url.searchParams.get("param_id");
        const version = Number(url.searchParams.get("param_version"));
        const matching = rows.values().filter((row) => Object.values(row).includes(id) && row.version === version);
        return new Response(
            matching
                .map((row) => JSON.stringify(row) + "\n")
                .toArray()
                .join("")
        );
    };
    return { fetchImpl, rows, tokens };
}

test("of requests racing for one comparison revision, one row is stored and the rest are refused", async () => {
    const clickhouse = deduplicatingClickHouse();
    const repository = new PlaytestRepository({ fetchImpl: clickhouse.fetchImpl });
    const first = comparisonFixture();
    const second: PlaytestComparison = { ...first, computedBy: "operator-2" };
    const outcomes = await Promise.allSettled([repository.insertComparison(first), repository.insertComparison(second)]);
    assert.equal(clickhouse.rows.size, 1, "one row per workspace, comparison and revision");
    assert.deepEqual(new Set(clickhouse.tokens), new Set([JSON.stringify([PLAYTEST_BUILD_COMPARISONS_TABLE, WORKSPACE, first.comparisonId, 1])]));
    assert.deepEqual(
        outcomes.map((outcome) => outcome.status),
        ["fulfilled", "rejected"]
    );
    const refusal = (outcomes[1] as PromiseRejectedResult).reason as PlaytestRevisionConflictError;
    assert.ok(refusal instanceof PlaytestRevisionConflictError);
    assert.deepEqual([refusal.table, refusal.id, refusal.revision], [PLAYTEST_BUILD_COMPARISONS_TABLE, first.comparisonId, 1]);

    await repository.insertComparison(first);
    assert.equal(clickhouse.rows.size, 1, "a retried insert of the stored row is idempotent");
    await repository.insertComparison({
        ...first,
        revision: 2,
        disposition: { disposition: "hold", reason: "Not comparable.", decidedAt: "2026-12-27T05:00:00.000Z", decidedBy: "operator-1" }
    });
    assert.equal(clickhouse.rows.size, 2, "the next revision has its own token");
});

test("an experiment and a comparison round-trip, and their index columns must match the payload", () => {
    const frozen = benchmark();
    const experiment: PlaytestExperiment = {
        schema: PLAYTESTS_EXPERIMENT_SCHEMA,
        experimentId: "experiment-1",
        workspaceId: WORKSPACE,
        benchmark: { benchmarkId: frozen.benchmarkId, version: frozen.version, contentHash: frozen.contentHash },
        candidateBuild: "b".repeat(40),
        hypothesis: "Guarding the lantern stops the uncaught error.",
        registeredAt: "2026-12-27T02:00:00.000Z",
        registeredBy: "operator-1"
    };
    assert.deepEqual(decodeExperiment(encodeExperiment(experiment)), experiment);
    assert.throws(() => decodeExperiment({ ...encodeExperiment(experiment), candidate_build: "c".repeat(40) }), /candidate_build/u);

    const comparison: PlaytestComparison = {
        schema: PLAYTESTS_COMPARISON_SCHEMA,
        comparisonId: "comparison-1",
        revision: 1,
        workspaceId: WORKSPACE,
        experimentId: experiment.experimentId,
        benchmark: experiment.benchmark,
        reference: { build: frozen.referenceBuild, batchIds: ["batch-ref"], episodeIds: [] },
        candidate: { build: experiment.candidateBuild, batchIds: ["batch-cand"], episodeIds: [] },
        mode: "not-comparable",
        reasons: ["Both arms ran the same build."],
        coverage: { pairs: 0, expectedPairs: 4, adequate: false },
        measures: [],
        decision: "hold-not-comparable",
        decisionReason: "The builds did not run under the benchmark's conditions.",
        computedAt: "2026-12-27T04:00:00.000Z",
        computedBy: "operator-1",
        disposition: null
    };
    assert.deepEqual(decodeComparison(encodeComparison(comparison)), comparison);
    const decided: PlaytestComparison = {
        ...comparison,
        revision: 2,
        disposition: { disposition: "hold", reason: "Not comparable.", decidedAt: "2026-12-27T05:00:00.000Z", decidedBy: "operator-1" }
    };
    assert.equal(encodeComparison(decided).disposition, "hold");
    assert.throws(() => decodeComparison({ ...encodeComparison(decided), disposition: null }), /disposition disagrees/u);
    assert.throws(() => decodeComparison({ ...encodeComparison(comparison), decision: "eligible-for-owner-promotion" }), /index column decision/u);
});
