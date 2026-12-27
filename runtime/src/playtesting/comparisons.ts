/**
Benchmarks, experiments and build comparisons on matched launch conditions
(docs/playtesting-measurement-contract.md §4, §5).

Runtime freezes a benchmark from reference batches that already ran, so its
conditions are read from their manifests and episodes rather than supplied.
An experiment predeclares one candidate build against one benchmark version,
and has exactly one comparison: the comparison id is derived from the
experiment, so a second run is refused instead of shopped for a better
result. The comparison pairs each cell's episodes, sends the oriented
differences to the pinned statistics worker, and applies Core's §4 rules. An
owner records an immutable disposition on the current revision; nothing here
deploys.
*/

import { createHash } from "node:crypto";

import {
    isPlaytestCoverageAdequate,
    playtestArmRates,
    type PlaytestBatch,
    type PlaytestBenchmark,
    playtestBenchmarkContentHashInput,
    playtestBenchmarkFromReferenceBatches,
    type PlaytestBenchmarkTerms,
    type PlaytestComparison,
    playtestComparisonConditions,
    playtestComparisonDecision,
    type PlaytestComparisonDisposition,
    playtestComparisonDispositionRefusal,
    type PlaytestComparisonMeasureResult,
    type PlaytestEpisode,
    type PlaytestExperiment,
    playtestGuardrailVerdict,
    playtestPairedDifferences,
    playtestPrimaryVerdict,
    PLAYTESTS_COMPARISON_SCHEMA,
    PLAYTESTS_EXPERIMENT_SCHEMA
} from "@simulatorlife/autodev-core";
import { type PlaytestRepository, PlaytestRevisionConflictError } from "@simulatorlife/autodev-data/playtesting";
import type { RuntimePlaytestStatAnalysis } from "@simulatorlife/autodev-runtime/playtesting/statistics";

import { PlaytestSessionContextError } from "./run-control.ts";

export const PLAYTEST_COMPARISON_HTTP_ERROR_STATUSES = {
    autodev_control_playtesting_batch_not_found: 404,
    autodev_control_playtesting_benchmark_not_found: 404,
    autodev_control_playtesting_benchmark_refused: 409,
    autodev_control_playtesting_experiment_not_found: 404,
    autodev_control_playtesting_experiment_refused: 409,
    autodev_control_playtesting_comparison_not_found: 404,
    autodev_control_playtesting_comparison_refused: 409,
    autodev_control_playtesting_statistics_unavailable: 503
} as const;

export type PlaytestComparisonRepository = Pick<
    PlaytestRepository,
    | "getBatch"
    | "listEpisodes"
    | "insertBenchmark"
    | "getBenchmark"
    | "listBenchmarks"
    | "insertExperiment"
    | "getExperiment"
    | "listExperiments"
    | "insertComparison"
    | "getComparison"
    | "listComparisons"
>;

export type PlaytestComparisonStatistics = Pick<RuntimePlaytestStatAnalysis, "pairedBootstrapPercentileInterval">;

const EPISODE_PAGE_SIZE = 500;

/**
Store a record, refusing with 409 when another request stored the same
revision first. Data keeps one row per revision, so of concurrent requests for
it exactly one succeeds.
*/
async function storeRevision(insert: Promise<void>, code: keyof typeof PLAYTEST_COMPARISON_HTTP_ERROR_STATUSES, message: string): Promise<void> {
    try {
        await insert;
    } catch (error) {
        if (error instanceof PlaytestRevisionConflictError) refuse(409, code, message);
        throw error;
    }
}

function refuse(status: number, code: keyof typeof PLAYTEST_COMPARISON_HTTP_ERROR_STATUSES, message: string): never {
    throw new PlaytestSessionContextError(status, code, message);
}

async function armEvidence(
    repository: Pick<PlaytestComparisonRepository, "getBatch" | "listEpisodes">,
    workspaceId: string,
    batchIds: readonly string[]
): Promise<{ readonly batches: readonly PlaytestBatch[]; readonly episodes: readonly PlaytestEpisode[] }> {
    const batches = await Promise.all(
        batchIds.map(async (batchId) => {
            const batch = await repository.getBatch(workspaceId, batchId);
            if (batch === null) refuse(404, "autodev_control_playtesting_batch_not_found", `The batch ${batchId} was not found.`);
            return batch;
        })
    );
    const episodes = await Promise.all(
        batchIds.map(async (batchId) => {
            const collected: PlaytestEpisode[] = [];
            let cursor: string | null | undefined;
            do {
                // eslint-disable-next-line no-await-in-loop -- each page resumes from the previous page's cursor.
                const page = await repository.listEpisodes({ workspaceId, batchId }, { limit: EPISODE_PAGE_SIZE, ...(cursor && { cursor }) });
                collected.push(...page.rows);
                cursor = page.nextCursor;
            } while (cursor);
            return collected;
        })
    );
    return { batches, episodes: episodes.flat() };
}

/**
Freeze the next version of a benchmark from reference batches on one build.
*/
export async function createPlaytestBenchmark(
    repository: Pick<PlaytestComparisonRepository, "getBatch" | "listEpisodes" | "getBenchmark" | "insertBenchmark">,
    input: {
        readonly workspaceId: string;
        readonly terms: PlaytestBenchmarkTerms;
        readonly referenceBatchIds: readonly string[];
        readonly actor: string;
        readonly now: string;
    }
): Promise<PlaytestBenchmark> {
    const [latest, evidence] = await Promise.all([
        repository.getBenchmark(input.workspaceId, input.terms.benchmarkId),
        armEvidence(repository, input.workspaceId, input.referenceBatchIds)
    ]);
    let frozen: Omit<PlaytestBenchmark, "contentHash">;
    try {
        frozen = playtestBenchmarkFromReferenceBatches({
            workspaceId: input.workspaceId,
            version: (latest?.version ?? 0) + 1,
            terms: input.terms,
            batches: evidence.batches,
            episodes: evidence.episodes,
            createdAt: input.now,
            createdBy: input.actor
        });
    } catch (error) {
        refuse(409, "autodev_control_playtesting_benchmark_refused", error instanceof Error ? error.message : "The benchmark was refused.");
    }
    const benchmark: PlaytestBenchmark = {
        ...frozen,
        contentHash: createHash("sha256").update(playtestBenchmarkContentHashInput(frozen)).digest("hex")
    };
    await storeRevision(
        repository.insertBenchmark(benchmark),
        "autodev_control_playtesting_benchmark_refused",
        `Another request froze version ${benchmark.version} of this benchmark first.`
    );
    return benchmark;
}

/**
Register an experiment: one candidate build and its hypothesis, before any of
the candidate's confirming episodes exist.
*/
export async function registerPlaytestExperiment(
    repository: Pick<PlaytestComparisonRepository, "getBenchmark" | "getExperiment" | "insertExperiment">,
    input: {
        readonly workspaceId: string;
        readonly experimentId: string;
        readonly benchmarkId: string;
        readonly benchmarkVersion: number;
        readonly candidateBuild: string;
        readonly hypothesis: string;
        readonly actor: string;
        readonly now: string;
    }
): Promise<PlaytestExperiment> {
    const [benchmark, existing] = await Promise.all([
        repository.getBenchmark(input.workspaceId, input.benchmarkId, input.benchmarkVersion),
        repository.getExperiment(input.workspaceId, input.experimentId)
    ]);
    if (benchmark === null) refuse(404, "autodev_control_playtesting_benchmark_not_found", "The benchmark version was not found.");
    if (existing !== null) refuse(409, "autodev_control_playtesting_experiment_refused", "An experiment with this id is already registered.");
    if (input.candidateBuild === benchmark.referenceBuild) {
        refuse(409, "autodev_control_playtesting_experiment_refused", "The candidate build is the benchmark's reference build.");
    }
    const experiment: PlaytestExperiment = {
        schema: PLAYTESTS_EXPERIMENT_SCHEMA,
        experimentId: input.experimentId,
        workspaceId: input.workspaceId,
        benchmark: { benchmarkId: benchmark.benchmarkId, version: benchmark.version, contentHash: benchmark.contentHash },
        candidateBuild: input.candidateBuild,
        hypothesis: input.hypothesis,
        registeredAt: input.now,
        registeredBy: input.actor
    };
    await storeRevision(
        repository.insertExperiment(experiment),
        "autodev_control_playtesting_experiment_refused",
        "An experiment with this id is already registered."
    );
    return experiment;
}

/**
The one comparison an experiment has.
*/
export function playtestComparisonIdForExperiment(experimentId: string): string {
    return `comparison-${experimentId}`;
}

function measureResults(
    statistics: PlaytestComparisonStatistics,
    benchmark: PlaytestBenchmark,
    conditions: ReturnType<typeof playtestComparisonConditions>
): Promise<readonly PlaytestComparisonMeasureResult[]> {
    const isComparable = conditions.mode !== "not-comparable";
    return Promise.all(
        benchmark.measures.map(async (measure) => {
            const { differences, pairs, expectedPairs } = playtestPairedDifferences(conditions.cells, measure);
            let interval = null;
            if (isComparable && differences.length > 0) {
                try {
                    interval = await statistics.pairedBootstrapPercentileInterval({
                        array: differences,
                        resamples: benchmark.precision.resamples,
                        confidenceLevel: benchmark.precision.confidenceLevel,
                        seed: benchmark.precision.seed
                    });
                } catch {
                    refuse(503, "autodev_control_playtesting_statistics_unavailable", "The pinned statistics worker could not compute the interval.");
                }
            }
            const verdict = isComparable
                ? measure.role === "primary"
                    ? playtestPrimaryVerdict(interval, measure.margin)
                    : playtestGuardrailVerdict(interval, measure.margin)
                : "not-comparable";
            return {
                ...measure,
                reference: playtestArmRates(conditions.cells, "reference", measure.measureId),
                candidate: playtestArmRates(conditions.cells, "candidate", measure.measureId),
                pairs,
                expectedPairs,
                interval,
                verdict
            };
        })
    );
}

/**
Run an experiment's one comparison over persisted batches on both builds.
*/
export async function runPlaytestComparison(
    repository: Pick<
        PlaytestComparisonRepository,
        "getBatch" | "listEpisodes" | "getBenchmark" | "getExperiment" | "getComparison" | "insertComparison"
    >,
    statistics: PlaytestComparisonStatistics,
    input: {
        readonly workspaceId: string;
        readonly experimentId: string;
        readonly referenceBatchIds?: readonly string[];
        readonly candidateBatchIds: readonly string[];
        readonly actor: string;
        readonly now: string;
    }
): Promise<PlaytestComparison> {
    const comparisonId = playtestComparisonIdForExperiment(input.experimentId);
    const [experiment, existing] = await Promise.all([
        repository.getExperiment(input.workspaceId, input.experimentId),
        repository.getComparison(input.workspaceId, comparisonId)
    ]);
    if (experiment === null) refuse(404, "autodev_control_playtesting_experiment_not_found", "The experiment was not found.");
    if (existing !== null) {
        refuse(409, "autodev_control_playtesting_comparison_refused", "This experiment already has its one comparison; a second run is not allowed.");
    }
    const benchmark = await repository.getBenchmark(input.workspaceId, experiment.benchmark.benchmarkId, experiment.benchmark.version);
    if (benchmark === null) refuse(404, "autodev_control_playtesting_benchmark_not_found", "The experiment's benchmark version was not found.");
    const referenceBatchIds = input.referenceBatchIds ?? benchmark.referenceBatchIds;
    const [reference, candidate] = await Promise.all([
        armEvidence(repository, input.workspaceId, referenceBatchIds),
        armEvidence(repository, input.workspaceId, input.candidateBatchIds)
    ]);
    const conditions = playtestComparisonConditions({
        benchmark,
        experiment,
        reference: { build: benchmark.referenceBuild, ...reference },
        candidate: { build: experiment.candidateBuild, ...candidate }
    });
    const measures = await measureResults(statistics, benchmark, conditions);
    const primary = measures.find((measure) => measure.role === "primary");
    const pairs = primary?.pairs ?? 0;
    const expectedPairs = primary?.expectedPairs ?? 0;
    const coverage = { pairs, expectedPairs, adequate: isPlaytestCoverageAdequate(pairs, expectedPairs, benchmark.missingnessBound) };
    const { decision, reason } = playtestComparisonDecision({ mode: conditions.mode, coverageAdequate: coverage.adequate, measures });
    const episodeIds = (cells: typeof conditions.cells, arm: "reference" | "candidate") =>
        cells.flatMap((entry) => entry[arm].map((episode) => episode.episodeId));
    const comparison: PlaytestComparison = {
        schema: PLAYTESTS_COMPARISON_SCHEMA,
        comparisonId,
        revision: 1,
        workspaceId: input.workspaceId,
        experimentId: experiment.experimentId,
        benchmark: experiment.benchmark,
        reference: { build: benchmark.referenceBuild, batchIds: referenceBatchIds, episodeIds: episodeIds(conditions.cells, "reference") },
        candidate: { build: experiment.candidateBuild, batchIds: input.candidateBatchIds, episodeIds: episodeIds(conditions.cells, "candidate") },
        mode: conditions.mode,
        reasons: conditions.reasons,
        coverage,
        measures,
        decision,
        decisionReason: reason,
        computedAt: input.now,
        computedBy: input.actor,
        disposition: null
    };
    await storeRevision(
        repository.insertComparison(comparison),
        "autodev_control_playtesting_comparison_refused",
        "This experiment already has its one comparison; a second run is not allowed."
    );
    return comparison;
}

/**
Record the owner's disposition as the comparison's next revision. It checks
the revision the owner read, refuses to promote anything not eligible, and
never deploys.
*/
export async function decidePlaytestComparison(
    repository: Pick<PlaytestComparisonRepository, "getComparison" | "insertComparison">,
    input: {
        readonly workspaceId: string;
        readonly comparisonId: string;
        readonly expectedRevision: number;
        readonly disposition: PlaytestComparisonDisposition;
        readonly reason: string;
        readonly actor: string;
        readonly now: string;
    }
): Promise<PlaytestComparison> {
    const comparison = await repository.getComparison(input.workspaceId, input.comparisonId);
    if (comparison === null) refuse(404, "autodev_control_playtesting_comparison_not_found", "The comparison was not found.");
    const refusal = playtestComparisonDispositionRefusal(comparison, input.expectedRevision, input.disposition);
    if (refusal !== null) refuse(409, "autodev_control_playtesting_comparison_refused", refusal);
    const decided: PlaytestComparison = {
        ...comparison,
        revision: comparison.revision + 1,
        disposition: { disposition: input.disposition, reason: input.reason, decidedAt: input.now, decidedBy: input.actor }
    };
    await storeRevision(
        repository.insertComparison(decided),
        "autodev_control_playtesting_comparison_refused",
        `The comparison is no longer at revision ${input.expectedRevision}; another disposition was recorded first.`
    );
    return decided;
}
