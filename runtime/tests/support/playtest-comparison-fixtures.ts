/**
Batches, episodes and an in-memory store for benchmark, experiment and
comparison operations. A batch's page error count is the only fact that varies
between episodes, so a comparison's measures follow from the counts a test
chooses.
*/
import { createHash } from "node:crypto";

import {
    EMPTY_PLAYTEST_PAGE_SIGNALS,
    type PlaytestBatch,
    type PlaytestBenchmark,
    playtestBenchmarkContentHashInput,
    playtestBenchmarkFromReferenceBatches,
    type PlaytestComparison,
    type PlaytestEpisode,
    type PlaytestExperiment,
    PLAYTESTS_EXPERIMENT_SCHEMA
} from "@simulatorlife/autodev-core";
import { PlaytestRevisionConflictError } from "@simulatorlife/autodev-data/playtesting";

import type { PlaytestComparisonRepository, PlaytestComparisonStatistics } from "../../src/playtesting/comparisons.ts";

export const COMPARISON_REFERENCE_BUILD = "a".repeat(40);
export const COMPARISON_CANDIDATE_BUILD = "b".repeat(40);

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

export const COMPARISON_TERMS = {
    benchmarkId: "smoke",
    measures: [
        { measureId: "stability.page-error", role: "primary", direction: "lower-is-better", margin: 0.1 },
        { measureId: "stability.console-error", role: "guardrail", direction: "lower-is-better", margin: 0.2 }
    ],
    batchWindowMs: 24 * 60 * 60 * 1000,
    missingnessBound: 0.25,
    precision: { confidenceLevel: 0.95, resamples: 1000, seed: 42 }
} as const;

export function comparisonBatch(workspaceId: string, batchId: string, build: string, createdAt: string): PlaytestBatch {
    return {
        batchId,
        workspaceId,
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
                limits: LIMITS
            }
        }
    } as unknown as PlaytestBatch;
}

export function comparisonEpisode(episodeId: string, batchId: string, startedAt: string, pageErrors: number): PlaytestEpisode {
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

/**
A batch of four episodes, each with the given page error count.
*/
export function comparisonArm(
    workspaceId: string,
    batchId: string,
    build: string,
    createdAt: string,
    pageErrors: readonly number[]
): { readonly batch: PlaytestBatch; readonly episodes: readonly PlaytestEpisode[] } {
    const start = Date.parse(createdAt);
    return {
        batch: comparisonBatch(workspaceId, batchId, build, createdAt),
        episodes: pageErrors.map((count, index) =>
            comparisonEpisode(`${batchId}-episode-${String(index)}`, batchId, new Date(start + (index + 1) * 60_000).toISOString(), count)
        )
    };
}

export function frozenComparisonBenchmark(workspaceId: string, reference: ReturnType<typeof comparisonArm>): PlaytestBenchmark {
    const frozen = playtestBenchmarkFromReferenceBatches({
        workspaceId,
        version: 1,
        terms: COMPARISON_TERMS,
        batches: [reference.batch],
        episodes: reference.episodes,
        createdAt: "2026-12-27T01:00:00.000Z",
        createdBy: "operator-1"
    });
    return { ...frozen, contentHash: createHash("sha256").update(playtestBenchmarkContentHashInput(frozen)).digest("hex") };
}

export function registeredComparisonExperiment(benchmark: PlaytestBenchmark, experimentId: string): PlaytestExperiment {
    return {
        schema: PLAYTESTS_EXPERIMENT_SCHEMA,
        experimentId,
        workspaceId: benchmark.workspaceId,
        benchmark: { benchmarkId: benchmark.benchmarkId, version: benchmark.version, contentHash: benchmark.contentHash },
        candidateBuild: COMPARISON_CANDIDATE_BUILD,
        hypothesis: "Guarding the lantern stops the uncaught error.",
        registeredAt: "2026-12-27T02:00:00.000Z",
        registeredBy: "operator-1"
    };
}

/**
An in-memory comparison store. With `persist: false` writes are recorded but
never read back, so repeated calls observe the same state.
*/
export function inMemoryComparisonRepository(
    seed: {
        readonly batches?: readonly PlaytestBatch[];
        readonly episodes?: readonly PlaytestEpisode[];
        readonly benchmarks?: readonly PlaytestBenchmark[];
        readonly experiments?: readonly PlaytestExperiment[];
        readonly comparisons?: readonly PlaytestComparison[];
    },
    { persist = true }: { readonly persist?: boolean } = {}
): PlaytestComparisonRepository & { readonly written: unknown[] } {
    const benchmarks = [...(seed.benchmarks ?? [])];
    const experiments = [...(seed.experiments ?? [])];
    const comparisons = [...(seed.comparisons ?? [])];
    const written: unknown[] = [];
    const page = <T>(rows: readonly T[]) => Promise.resolve({ rows: rows.toReversed(), total: rows.length, nextCursor: null });
    // Like Data, keep one row per workspace, id and revision: a later write of
    // a stored revision is refused, after a turn so racing writers interleave.
    const store = async <T extends { readonly workspaceId: string }>(list: T[], record: T, id: (row: T) => string, revision: (row: T) => number) => {
        await Promise.resolve();
        if (list.some((row) => row.workspaceId === record.workspaceId && id(row) === id(record) && revision(row) === revision(record))) {
            throw new PlaytestRevisionConflictError("in-memory", id(record), revision(record));
        }
        written.push(record);
        if (persist) list.push(record);
    };
    return {
        written,
        getBatch: (workspaceId, batchId) =>
            Promise.resolve(seed.batches?.find((batch) => batch.workspaceId === workspaceId && batch.batchId === batchId) ?? null),
        listEpisodes: (filter) => {
            const rows = (seed.episodes ?? []).filter((episode) => episode.batchId === filter.batchId);
            return Promise.resolve({ rows, total: rows.length, nextCursor: null });
        },
        insertBenchmark: (benchmark) =>
            store(
                benchmarks,
                benchmark,
                (row) => row.benchmarkId,
                (row) => row.version
            ),
        getBenchmark: (workspaceId, benchmarkId, version) =>
            Promise.resolve(
                benchmarks.findLast(
                    (benchmark) =>
                        benchmark.workspaceId === workspaceId &&
                        benchmark.benchmarkId === benchmarkId &&
                        (version === undefined || benchmark.version === version)
                ) ?? null
            ),
        listBenchmarks: (workspaceId) => page(benchmarks.filter((benchmark) => benchmark.workspaceId === workspaceId)),
        insertExperiment: (experiment) =>
            store(
                experiments,
                experiment,
                (row) => row.experimentId,
                () => 1
            ),
        getExperiment: (workspaceId, experimentId) =>
            Promise.resolve(
                experiments.find((experiment) => experiment.workspaceId === workspaceId && experiment.experimentId === experimentId) ?? null
            ),
        listExperiments: (workspaceId) => page(experiments.filter((experiment) => experiment.workspaceId === workspaceId)),
        insertComparison: (comparison) =>
            store(
                comparisons,
                comparison,
                (row) => row.comparisonId,
                (row) => row.revision
            ),
        getComparison: (workspaceId, comparisonId) =>
            Promise.resolve(
                comparisons.findLast((comparison) => comparison.workspaceId === workspaceId && comparison.comparisonId === comparisonId) ?? null
            ),
        listComparisons: (workspaceId) => page(comparisons.filter((comparison) => comparison.workspaceId === workspaceId))
    };
}

/**
A statistics worker stand-in that returns one interval and records each request.
*/
export function fixedComparisonStatistics(
    lower: number,
    upper: number
): PlaytestComparisonStatistics & { readonly requests: Parameters<PlaytestComparisonStatistics["pairedBootstrapPercentileInterval"]>[0][] } {
    const requests: Parameters<PlaytestComparisonStatistics["pairedBootstrapPercentileInterval"]>[0][] = [];
    return {
        requests,
        pairedBootstrapPercentileInterval: (input) => {
            requests.push(input);
            return Promise.resolve({
                lower,
                upper,
                method: "scipy-bootstrap-percentile",
                libraryVersion: "fixture",
                confidenceLevel: input.confidenceLevel ?? 0.95,
                resamples: input.resamples ?? null,
                seed: input.seed === undefined ? null : String(input.seed)
            });
        }
    };
}
