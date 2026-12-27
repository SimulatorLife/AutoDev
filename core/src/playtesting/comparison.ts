/**
Build comparisons on matched launch conditions, the frozen benchmarks and
experiments they run under, and the cadence that schedules them
(docs/playtesting-measurement-contract.md §4, §5 and §10).

A **benchmark** freezes the launch conditions of a set of reference batches
on one build: the launch kind, the player (agent role, skill and tool-surface
versions), the model route its episodes report, the limits, the measurement
version, and the persona × focus cells with the number of episodes each holds.
A cell's weight is its share of those episodes, so a comparison that fills
every cell as frozen weights the cells as the benchmark does. Its measures
name one primary and any guardrails, each with a direction and a meaningful
margin (for a guardrail, the harm it tolerates). Its content hash covers every
field but the hash itself; Data validates it on write and read.

An **experiment** predeclares one confirmation: the benchmark and the
candidate build, registered before the candidate's episodes run. Its one
comparison may use only candidate batches created after it was registered,
because the episodes that suggested a fix are spent for confirming it, and a
second comparison of the same experiment is optional stopping.

A **comparison** pairs the reference and candidate episodes cell by cell, in
the order they started, and reports for every measure the oriented benefit
delta's interval (from the Runtime statistics worker, never computed here),
its verdict and the cells' raw and fixed-weight rates. Its mode says what the
evidence permits: `matched-conditions` when every condition matches and the
allocation is the benchmark's, `observational` when the conditions match but
the allocation or batch window does not, and `not-comparable` when a measure,
model, tool surface, launch kind, limit or build differs.

Nothing here is a model's judgement, and nothing here deploys.
*/

import type { PlaytestBatch, PlaytestCadenceConfig, PlaytestEpisode } from "./artifacts.ts";
import { canonicalPlaytestJson } from "./canonical-json.ts";
import type { PlaytestPersona } from "./launch-request.ts";
import { computePlaytestObservationalMeasures } from "./observational-measures.ts";
import { PLAYTEST_PLAYER_FOCUS_OUTCOMES, type PlaytestPlayerIdentity } from "./player-debrief.ts";
import type { PlaytestNumericInterval, PlaytestRecordedLimits } from "./types.ts";

export const PLAYTESTS_BENCHMARK_SCHEMA = "autodev-playtest-benchmark-v1" as const;
export const PLAYTESTS_EXPERIMENT_SCHEMA = "autodev-playtest-experiment-v1" as const;
export const PLAYTESTS_COMPARISON_SCHEMA = "autodev-playtest-comparison-v1" as const;

/**
The measures a comparison can compare: each is a per-episode yes or no, so the
episode stays the independent unit. Rates per input or per hour are exposures
inside an episode and are not compared.
*/
export const PLAYTEST_COMPARISON_MEASURE_IDS = [
    "launch.ready",
    "launch.install-or-build-failed",
    "stability.page-error",
    "stability.console-error",
    "stability.failed-request",
    "progress.stuck",
    "progress.blocked-by-setup",
    "progress.out-of-budget",
    ...PLAYTEST_PLAYER_FOCUS_OUTCOMES.map((outcome) => `progress.focus.${outcome}` as const)
] as const;
export type PlaytestComparisonMeasureId = (typeof PLAYTEST_COMPARISON_MEASURE_IDS)[number];

const NOT_COMPARABLE = "not-comparable" as const;
const HOLD_INCONCLUSIVE = "hold-inconclusive" as const;

export const PLAYTEST_BENCHMARK_MEASURE_ROLES = ["primary", "guardrail"] as const;
export const PLAYTEST_MEASURE_DIRECTIONS = ["higher-is-better", "lower-is-better"] as const;
export const PLAYTEST_COMPARISON_MODES = ["matched-conditions", "observational", NOT_COMPARABLE] as const;
export const PLAYTEST_PRIMARY_VERDICTS = ["improved", "regressed", "no-material-change", "inconclusive", NOT_COMPARABLE] as const;
export const PLAYTEST_GUARDRAIL_VERDICTS = ["passes", "breaches", "uncertain", NOT_COMPARABLE] as const;
export const PLAYTEST_COMPARISON_DECISIONS = ["eligible-for-owner-promotion", "hold-regression", HOLD_INCONCLUSIVE, "hold-not-comparable"] as const;
export const PLAYTEST_COMPARISON_DISPOSITIONS = ["promote", "hold"] as const;

export type PlaytestComparisonMode = (typeof PLAYTEST_COMPARISON_MODES)[number];
export type PlaytestPrimaryVerdict = (typeof PLAYTEST_PRIMARY_VERDICTS)[number];
export type PlaytestGuardrailVerdict = (typeof PLAYTEST_GUARDRAIL_VERDICTS)[number];
export type PlaytestComparisonDecision = (typeof PLAYTEST_COMPARISON_DECISIONS)[number];
export type PlaytestComparisonDisposition = (typeof PLAYTEST_COMPARISON_DISPOSITIONS)[number];

/**
Episode states that are observed outcomes. A cancelled, infrastructure-failed
or unfinished episode is missing from its cell, never a zero.
*/
const OBSERVED_EPISODE_STATES: ReadonlySet<PlaytestEpisode["status"]> = new Set(["completed", "crashed", "budget-truncated"]);

const BUILD_PATTERN = /^[a-f\d]{40}$/u;
const SHA256_HEX_PATTERN = /^[a-f\d]{64}$/u;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const WORKSPACE_ID_PATTERN = /^[^/\\\s]+\/[^/\\\s]+$/u;
const MAX_BENCHMARK_CELLS = 64;
const MAX_BENCHMARK_MEASURES = 16;
const MAX_BATCH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface PlaytestBenchmarkCell {
    readonly persona: PlaytestPersona | null;
    readonly areasOfFocus: string | null;
    /**
  Episodes the cell holds on each build; its weight is its share of the total.
  */
    readonly episodes: number;
}

export interface PlaytestBenchmarkMeasure {
    readonly measureId: PlaytestComparisonMeasureId;
    readonly role: (typeof PLAYTEST_BENCHMARK_MEASURE_ROLES)[number];
    readonly direction: (typeof PLAYTEST_MEASURE_DIRECTIONS)[number];
    /**
  The meaningful margin m (primary) or tolerated harm g (guardrail), as a
  difference in episode share, in (0, 1].
  */
    readonly margin: number;
}

/**
The model route episodes report, as routing reported it. Null fields are a
stand-in or an unreported route, and must be equally null on both builds.
*/
export interface PlaytestBenchmarkModelRoute {
    readonly modelId: string | null;
    readonly modelRevision: string | null;
}

export interface PlaytestBenchmarkConditions {
    readonly launchKind: "commit" | "working-tree";
    readonly player: PlaytestPlayerIdentity | null;
    readonly model: PlaytestBenchmarkModelRoute;
    readonly limits: PlaytestRecordedLimits;
    readonly measurementVersion: string;
}

export interface PlaytestBenchmarkPrecision {
    readonly confidenceLevel: number;
    readonly resamples: number;
    readonly seed: number;
}

export interface PlaytestBenchmark {
    readonly schema: typeof PLAYTESTS_BENCHMARK_SCHEMA;
    readonly benchmarkId: string;
    readonly version: number;
    readonly workspaceId: string;
    readonly referenceBuild: string;
    readonly referenceBatchIds: readonly string[];
    readonly conditions: PlaytestBenchmarkConditions;
    readonly cells: readonly PlaytestBenchmarkCell[];
    readonly measures: readonly PlaytestBenchmarkMeasure[];
    /**
  The longest time between the first and last batch of one comparison.
  */
    readonly batchWindowMs: number;
    /**
  The largest share of frozen pairs a comparison may miss and still claim
  adequate coverage, in [0, 1).
  */
    readonly missingnessBound: number;
    readonly precision: PlaytestBenchmarkPrecision;
    readonly createdAt: string;
    readonly createdBy: string;
    readonly contentHash: string;
}

export interface PlaytestBenchmarkReference {
    readonly benchmarkId: string;
    readonly version: number;
    readonly contentHash: string;
}

export interface PlaytestExperiment {
    readonly schema: typeof PLAYTESTS_EXPERIMENT_SCHEMA;
    readonly experimentId: string;
    readonly workspaceId: string;
    readonly benchmark: PlaytestBenchmarkReference;
    readonly candidateBuild: string;
    /**
  What the candidate is expected to change, written before it is measured.
  */
    readonly hypothesis: string;
    readonly registeredAt: string;
    readonly registeredBy: string;
}

/**
A cell's raw and fixed-weight rates are reported side by side so a changed
persona mix cannot read as an improvement.
*/
export interface PlaytestCohortRates {
    /**
  Episodes matching over episodes observed, across every cell; null with none.
  */
    readonly raw: number | null;
    /**
  The cells' rates weighted by the benchmark's frozen weights; null when any
  weighted cell has no observed episode.
  */
    readonly fixedWeight: number | null;
    readonly observedEpisodes: number;
    readonly unknownCells: number;
}

export interface PlaytestComparisonMeasureResult extends PlaytestBenchmarkMeasure {
    readonly reference: PlaytestCohortRates;
    readonly candidate: PlaytestCohortRates;
    readonly pairs: number;
    readonly expectedPairs: number;
    /**
  The interval of the oriented benefit delta (positive is better); null when
  too few pairs were observed or the conditions are not comparable.
  */
    readonly interval: PlaytestNumericInterval | null;
    readonly verdict: PlaytestPrimaryVerdict | PlaytestGuardrailVerdict;
}

export interface PlaytestComparisonArm {
    readonly build: string;
    readonly batchIds: readonly string[];
    readonly episodeIds: readonly string[];
}

export interface PlaytestComparisonDispositionRecord {
    readonly disposition: PlaytestComparisonDisposition;
    readonly reason: string;
    readonly decidedAt: string;
    readonly decidedBy: string;
}

export interface PlaytestComparison {
    readonly schema: typeof PLAYTESTS_COMPARISON_SCHEMA;
    readonly comparisonId: string;
    readonly revision: number;
    readonly workspaceId: string;
    readonly experimentId: string;
    readonly benchmark: PlaytestBenchmarkReference;
    readonly reference: PlaytestComparisonArm;
    readonly candidate: PlaytestComparisonArm;
    readonly mode: PlaytestComparisonMode;
    /**
  Every condition or allocation difference found; empty when matched.
  */
    readonly reasons: readonly string[];
    readonly coverage: { readonly pairs: number; readonly expectedPairs: number; readonly adequate: boolean };
    readonly measures: readonly PlaytestComparisonMeasureResult[];
    readonly decision: PlaytestComparisonDecision;
    readonly decisionReason: string;
    readonly computedAt: string;
    readonly computedBy: string;
    /**
  The owner's immutable disposition; null until one is recorded.
  */
    readonly disposition: PlaytestComparisonDispositionRecord | null;
}

function isProportion(value: unknown, { open }: { readonly open: boolean }): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && (open ? value < 1 : value <= 1);
}

function cellKey(persona: PlaytestPersona | null, areasOfFocus: string | null): string {
    return canonicalPlaytestJson({ persona, areasOfFocus });
}

/**
Canonical JSON of everything a benchmark freezes except its content hash.
Runtime hashes it with SHA-256 when it creates the benchmark; Data recomputes
it on every write and read.
*/
export function playtestBenchmarkContentHashInput(benchmark: Omit<PlaytestBenchmark, "contentHash">): string {
    const { contentHash: _contentHash, ...frozen } = benchmark as PlaytestBenchmark;
    return canonicalPlaytestJson(frozen);
}

/**
Validate a benchmark's shape. The content hash itself is checked by its
owner, which can compute SHA-256.
*/
export function assertPlaytestBenchmark(value: PlaytestBenchmark): void {
    const problem = benchmarkProblem(value);
    if (problem !== null) throw new TypeError(`Playtest benchmark is invalid: ${problem}`);
}

function cellsProblem(cells: readonly PlaytestBenchmarkCell[]): string | null {
    if (cells.length === 0 || cells.length > MAX_BENCHMARK_CELLS) return `a benchmark has 1 to ${String(MAX_BENCHMARK_CELLS)} cells`;
    const keys = new Set(cells.map((cell) => cellKey(cell.persona, cell.areasOfFocus)));
    if (keys.size !== cells.length) return "cells must be distinct persona and focus pairs";
    if (cells.some((cell) => !Number.isSafeInteger(cell.episodes) || cell.episodes < 1)) return "every cell holds at least one episode";
    return null;
}

function measuresProblem(measures: readonly PlaytestBenchmarkMeasure[]): string | null {
    if (measures.length === 0 || measures.length > MAX_BENCHMARK_MEASURES) return `a benchmark has 1 to ${String(MAX_BENCHMARK_MEASURES)} measures`;
    if (measures.filter((entry) => entry.role === "primary").length !== 1) return "a benchmark names exactly one primary measure";
    if (new Set(measures.map((entry) => entry.measureId)).size !== measures.length) return "measures must be distinct";
    for (const entry of measures) {
        if (!(PLAYTEST_COMPARISON_MEASURE_IDS as readonly string[]).includes(entry.measureId))
            return `${entry.measureId} is not a comparable measure`;
        if (!(PLAYTEST_BENCHMARK_MEASURE_ROLES as readonly string[]).includes(entry.role)) return `${entry.measureId} has an unknown role`;
        if (!(PLAYTEST_MEASURE_DIRECTIONS as readonly string[]).includes(entry.direction)) return `${entry.measureId} has an unknown direction`;
        if (!isProportion(entry.margin, { open: false }) || entry.margin === 0) return `${entry.measureId} margin must be in (0, 1]`;
    }
    return null;
}

function planProblem(value: Pick<PlaytestBenchmark, "batchWindowMs" | "missingnessBound" | "precision">): string | null {
    if (!Number.isSafeInteger(value.batchWindowMs) || value.batchWindowMs < 1 || value.batchWindowMs > MAX_BATCH_WINDOW_MS)
        return "batchWindowMs must be a positive duration of at most 30 days";
    if (!isProportion(value.missingnessBound, { open: true })) return "missingnessBound must be in [0, 1)";
    const { confidenceLevel, resamples, seed } = value.precision;
    if (!Number.isFinite(confidenceLevel) || confidenceLevel <= 0 || confidenceLevel >= 1) return "confidenceLevel must be in (0, 1)";
    if (!Number.isSafeInteger(resamples) || resamples < 100 || resamples > 100_000) return "resamples must be 100 to 100000";
    if (!Number.isSafeInteger(seed) || seed < 0) return "seed must be a non-negative integer";
    return null;
}

function benchmarkProblem(value: PlaytestBenchmark): string | null {
    if (value.schema !== PLAYTESTS_BENCHMARK_SCHEMA) return "unknown schema";
    if (!IDENTIFIER_PATTERN.test(value.benchmarkId)) return "benchmarkId must be a short identifier";
    if (!Number.isSafeInteger(value.version) || value.version < 1) return "version must be a positive integer";
    if (!WORKSPACE_ID_PATTERN.test(value.workspaceId)) return "workspaceId must be owner/repository";
    if (!BUILD_PATTERN.test(value.referenceBuild)) return "referenceBuild must be a full commit";
    if (value.referenceBatchIds.length === 0) return "a benchmark freezes at least one reference batch";
    if (value.conditions.launchKind !== "commit" && value.conditions.launchKind !== "working-tree")
        return "a benchmark launches a commit or a working tree; a URL attests no build";
    if (Number.isNaN(Date.parse(value.createdAt))) return "createdAt must be a timestamp";
    if (!SHA256_HEX_PATTERN.test(value.contentHash)) return "contentHash must be a lowercase SHA-256 digest";
    return cellsProblem(value.cells) ?? measuresProblem(value.measures) ?? planProblem(value);
}

/**
The latest revision of each episode that is not a reproduction: a replay is
evidence about one symptom, not part of an allocation.
*/
function allocatedEpisodes(episodes: readonly PlaytestEpisode[]): PlaytestEpisode[] {
    const latest = new Map<string, PlaytestEpisode>();
    for (const episode of episodes) {
        if (episode.reproduction !== null) continue;
        const previous = latest.get(episode.episodeId);
        if (previous === undefined || episode.revision > previous.revision) latest.set(episode.episodeId, episode);
    }
    return latest.values().toArray();
}

function modelRoute(episode: PlaytestEpisode): PlaytestBenchmarkModelRoute {
    return { modelId: episode.identity.modelId, modelRevision: episode.identity.modelRevision };
}

function isSameJson(first: unknown, second: unknown): boolean {
    return canonicalPlaytestJson(first) === canonicalPlaytestJson(second);
}

export interface PlaytestBenchmarkTerms {
    readonly benchmarkId: string;
    readonly measures: readonly PlaytestBenchmarkMeasure[];
    readonly batchWindowMs: number;
    readonly missingnessBound: number;
    readonly precision: PlaytestBenchmarkPrecision;
}

/**
Freeze a benchmark from reference batches on one build. The conditions are
read from the batches' frozen manifests and their episodes, never supplied;
the cells are the batches' persona × focus pairs, each holding the observed
episodes it has. Throws with the reason when the batches do not share one set
of conditions.
*/
export function playtestBenchmarkFromReferenceBatches(input: {
    readonly workspaceId: string;
    readonly version: number;
    readonly terms: PlaytestBenchmarkTerms;
    readonly batches: readonly PlaytestBatch[];
    readonly episodes: readonly PlaytestEpisode[];
    readonly createdAt: string;
    readonly createdBy: string;
}): Omit<PlaytestBenchmark, "contentHash"> {
    const { batches, terms } = input;
    const first = batches[0];
    if (first === undefined) throw new TypeError("A benchmark freezes at least one reference batch.");
    const manifest = first.assignmentInventory.manifest;
    if (first.buildSha === null || !BUILD_PATTERN.test(first.buildSha)) throw new TypeError("A reference batch must attest its build.");
    if (manifest.launchSource.kind === "url") throw new TypeError("A URL launch attests no build and cannot be a benchmark.");
    const observed = allocatedEpisodes(input.episodes).filter((episode) => OBSERVED_EPISODE_STATES.has(episode.status));
    const conditions: PlaytestBenchmarkConditions = {
        launchKind: manifest.launchSource.kind,
        player: manifest.player,
        model: observed[0] === undefined ? { modelId: null, modelRevision: null } : modelRoute(observed[0]),
        limits: manifest.limits,
        measurementVersion: first.measurementVersion
    };
    const counts = new Map<string, PlaytestBenchmarkCell>();
    for (const batch of batches) {
        const problem = armBatchProblem(batch, conditions, first.buildSha, input.workspaceId);
        if (problem !== null) throw new TypeError(`Reference batch ${batch.batchId} ${problem}.`);
        const { persona, areasOfFocus } = batch.assignmentInventory.manifest;
        const key = cellKey(persona, areasOfFocus);
        const episodes = observed.filter((episode) => episode.batchId === batch.batchId).length;
        counts.set(key, { persona, areasOfFocus, episodes: (counts.get(key)?.episodes ?? 0) + episodes });
    }
    for (const episode of observed) {
        if (!isSameJson(modelRoute(episode), conditions.model))
            throw new TypeError(`Reference episode ${episode.episodeId} reports another model route.`);
    }
    const benchmark: Omit<PlaytestBenchmark, "contentHash"> = {
        schema: PLAYTESTS_BENCHMARK_SCHEMA,
        benchmarkId: terms.benchmarkId,
        version: input.version,
        workspaceId: input.workspaceId,
        referenceBuild: first.buildSha,
        referenceBatchIds: batches.map((batch) => batch.batchId),
        conditions,
        cells: counts
            .values()
            .filter((cell) => cell.episodes > 0)
            .toArray(),
        measures: terms.measures,
        batchWindowMs: terms.batchWindowMs,
        missingnessBound: terms.missingnessBound,
        precision: terms.precision,
        createdAt: input.createdAt,
        createdBy: input.createdBy
    };
    const problem = benchmarkProblem({ ...benchmark, contentHash: "0".repeat(64) });
    if (problem !== null) throw new TypeError(`Playtest benchmark is invalid: ${problem}`);
    return benchmark;
}

/**
Why one batch does not run under a benchmark's conditions on a build, or null.
*/
function armBatchProblem(batch: PlaytestBatch, conditions: PlaytestBenchmarkConditions, build: string, workspaceId: string): string | null {
    if (batch.workspaceId !== workspaceId) return "belongs to another workspace";
    if (batch.buildSha !== build) return `ran build ${batch.buildSha ?? "unknown"}, not ${build}`;
    if (batch.measurementVersion !== conditions.measurementVersion) return "has another measurement version";
    const manifest = batch.assignmentInventory.manifest;
    if (manifest.launchSource.kind !== conditions.launchKind) return `launched ${manifest.launchSource.kind}, not ${conditions.launchKind}`;
    if (!isSameJson(manifest.player, conditions.player)) return "was played by another agent role, skill or tool surface";
    if (!isSameJson(manifest.limits, conditions.limits)) return "ran under other limits";
    return null;
}

export interface PlaytestComparisonArmEvidence {
    readonly build: string;
    readonly batches: readonly PlaytestBatch[];
    readonly episodes: readonly PlaytestEpisode[];
}

/**
Each cell's observed episodes on both builds, in the order they started.
*/
export interface PlaytestComparisonCellEpisodes {
    readonly cell: PlaytestBenchmarkCell;
    readonly reference: readonly PlaytestEpisode[];
    readonly candidate: readonly PlaytestEpisode[];
}

export interface PlaytestComparisonConditions {
    readonly mode: PlaytestComparisonMode;
    readonly reasons: readonly string[];
    readonly cells: readonly PlaytestComparisonCellEpisodes[];
}

function startOrder(first: PlaytestEpisode, second: PlaytestEpisode): number {
    const byStart = (first.startedAt ?? "").localeCompare(second.startedAt ?? "");
    return byStart === 0 ? (first.episodeId < second.episodeId ? -1 : first.episodeId > second.episodeId ? 1 : 0) : byStart;
}

function armProblems(
    label: string,
    arm: PlaytestComparisonArmEvidence,
    benchmark: PlaytestBenchmark,
    notBefore: string | null
): { readonly notComparable: string[]; readonly observational: string[] } {
    const notComparable: string[] = [];
    const observational: string[] = [];
    if (arm.batches.length === 0) notComparable.push(`The ${label} build has no batch.`);
    const cells = new Set(benchmark.cells.map((cell) => cellKey(cell.persona, cell.areasOfFocus)));
    for (const batch of arm.batches) {
        const problem = armBatchProblem(batch, benchmark.conditions, arm.build, benchmark.workspaceId);
        if (problem !== null) notComparable.push(`The ${label} batch ${batch.batchId} ${problem}.`);
        if (notBefore !== null && Date.parse(batch.createdAt) < Date.parse(notBefore)) {
            notComparable.push(`The ${label} batch ${batch.batchId} predates the experiment; its episodes are spent.`);
        }
        const { persona, areasOfFocus } = batch.assignmentInventory.manifest;
        if (!cells.has(cellKey(persona, areasOfFocus))) observational.push(`The ${label} batch ${batch.batchId} is outside the benchmark's cells.`);
    }
    for (const episode of allocatedEpisodes(arm.episodes)) {
        if (OBSERVED_EPISODE_STATES.has(episode.status) && !isSameJson(modelRoute(episode), benchmark.conditions.model)) {
            notComparable.push(`The ${label} episode ${episode.episodeId} reports another model route.`);
        }
    }
    return { notComparable, observational };
}

/**
Check two builds' batches against a benchmark and an experiment, and collect
each cell's episodes. The reference arm runs the benchmark's reference build;
the candidate arm runs the experiment's candidate build and was created after
the experiment was registered.
*/
export function playtestComparisonConditions(input: {
    readonly benchmark: PlaytestBenchmark;
    readonly experiment: PlaytestExperiment;
    readonly reference: PlaytestComparisonArmEvidence;
    readonly candidate: PlaytestComparisonArmEvidence;
}): PlaytestComparisonConditions {
    const { benchmark, experiment, reference, candidate } = input;
    const notComparable: string[] = [];
    const observational: string[] = [];
    if (experiment.workspaceId !== benchmark.workspaceId || experiment.benchmark.contentHash !== benchmark.contentHash) {
        notComparable.push("The experiment was registered against another benchmark.");
    }
    if (reference.build !== benchmark.referenceBuild) notComparable.push("The reference arm is not the benchmark's reference build.");
    if (candidate.build !== experiment.candidateBuild) notComparable.push("The candidate arm is not the experiment's candidate build.");
    if (candidate.build === reference.build) notComparable.push("Both arms ran the same build.");
    for (const [label, arm, notBefore] of [
        ["reference", reference, null],
        ["candidate", candidate, experiment.registeredAt]
    ] as const) {
        const problems = armProblems(label, arm, benchmark, notBefore);
        notComparable.push(...problems.notComparable);
        observational.push(...problems.observational);
    }
    const created = [...reference.batches, ...candidate.batches].map((batch) => Date.parse(batch.createdAt));
    if (created.length > 0 && Math.max(...created) - Math.min(...created) > benchmark.batchWindowMs) {
        observational.push("The batches were not created within the benchmark's batch window.");
    }
    const observedOf = (arm: PlaytestComparisonArmEvidence) =>
        allocatedEpisodes(arm.episodes).filter((episode) => OBSERVED_EPISODE_STATES.has(episode.status));
    const batchCell = (arm: PlaytestComparisonArmEvidence) =>
        new Map(
            arm.batches.map((batch) => [
                batch.batchId,
                cellKey(batch.assignmentInventory.manifest.persona, batch.assignmentInventory.manifest.areasOfFocus)
            ])
        );
    const referenceCells = batchCell(reference);
    const candidateCells = batchCell(candidate);
    const referenceObserved = observedOf(reference);
    const candidateObserved = observedOf(candidate);
    const cells = benchmark.cells.map((cell) => {
        const key = cellKey(cell.persona, cell.areasOfFocus);
        const inCell = (episodes: readonly PlaytestEpisode[], batchCells: ReadonlyMap<string, string>) =>
            episodes.filter((episode) => batchCells.get(episode.batchId) === key).toSorted(startOrder);
        const entry = { cell, reference: inCell(referenceObserved, referenceCells), candidate: inCell(candidateObserved, candidateCells) };
        for (const [label, episodes] of [
            ["reference", entry.reference],
            ["candidate", entry.candidate]
        ] as const) {
            if (episodes.length !== cell.episodes) {
                observational.push(
                    `The ${label} build has ${String(episodes.length)} of the ${String(cell.episodes)} episodes frozen for ${cell.persona ?? "no persona"} / ${cell.areasOfFocus ?? "no focus"}.`
                );
            }
        }
        return entry;
    });
    const mode: PlaytestComparisonMode =
        notComparable.length > 0 ? "not-comparable" : observational.length > 0 ? "observational" : "matched-conditions";
    return { mode, reasons: [...notComparable, ...observational], cells };
}

/**
One episode's value of a comparable measure: 1 when it matched, 0 when it had
the opportunity and did not, null when the measure is unobserved for it.
*/
export function playtestEpisodeMeasureValue(episode: PlaytestEpisode, measureId: PlaytestComparisonMeasureId): 0 | 1 | null {
    const entry = computePlaytestObservationalMeasures([episode]).measures.find((candidate) => candidate.measureId === measureId);
    if (entry?.status !== "observed" || entry.denominator !== 1 || entry.numerator === null) return null;
    return entry.numerator > 0 ? 1 : 0;
}

/**
The oriented paired differences of one measure: the i-th observed candidate
episode of a cell minus the i-th observed reference episode, positive when the
candidate is better. A pair with either value unobserved is missing.
*/
export function playtestPairedDifferences(
    cells: readonly PlaytestComparisonCellEpisodes[],
    measure: Pick<PlaytestBenchmarkMeasure, "measureId" | "direction">
): { readonly differences: readonly number[]; readonly pairs: number; readonly expectedPairs: number } {
    const isHigherBetter = measure.direction === "higher-is-better";
    const differences: number[] = [];
    let expectedPairs = 0;
    for (const { cell, reference, candidate } of cells) {
        expectedPairs += cell.episodes;
        for (let index = 0; index < Math.min(reference.length, candidate.length, cell.episodes); index += 1) {
            const before = playtestEpisodeMeasureValue(reference[index]!, measure.measureId);
            const after = playtestEpisodeMeasureValue(candidate[index]!, measure.measureId);
            if (before !== null && after !== null) differences.push(isHigherBetter ? after - before : before - after);
        }
    }
    return { differences, pairs: differences.length, expectedPairs };
}

/**
Raw and fixed-weight rates over cells. A weighted cell with no observed
episode makes the fixed-weight rate unknown rather than silently re-weighted.
*/
export function standardizePlaytestCohortRates(
    cells: readonly { readonly weight: number; readonly matches: number; readonly observed: number }[]
): PlaytestCohortRates {
    const weightTotal = cells.reduce((total, cell) => total + cell.weight, 0);
    const observed = cells.reduce((total, cell) => total + cell.observed, 0);
    const matches = cells.reduce((total, cell) => total + cell.matches, 0);
    const unknownCells = cells.filter((cell) => cell.weight > 0 && cell.observed === 0).length;
    return {
        raw: observed === 0 ? null : matches / observed,
        fixedWeight:
            unknownCells > 0 || weightTotal <= 0
                ? null
                : cells.reduce((total, cell) => total + (cell.observed === 0 ? 0 : (cell.weight / weightTotal) * (cell.matches / cell.observed)), 0),
        observedEpisodes: observed,
        unknownCells
    };
}

/**
A measure's rates on one arm, weighted by the benchmark's cells.
*/
export function playtestArmRates(
    cells: readonly PlaytestComparisonCellEpisodes[],
    arm: "reference" | "candidate",
    measureId: PlaytestComparisonMeasureId
): PlaytestCohortRates {
    return standardizePlaytestCohortRates(
        cells.map((entry) => {
            const values = entry[arm].map((episode) => playtestEpisodeMeasureValue(episode, measureId)).filter((value) => value !== null);
            return { weight: entry.cell.episodes, matches: values.filter((value) => value === 1).length, observed: values.length };
        })
    );
}

/**
§4: improved if L > m; regressed if U < −m; no material change if [L, U] lies
within [−m, m]; otherwise inconclusive.
*/
export function playtestPrimaryVerdict(interval: Pick<PlaytestNumericInterval, "lower" | "upper"> | null, margin: number): PlaytestPrimaryVerdict {
    if (interval === null) return "inconclusive";
    if (interval.lower > margin) return "improved";
    if (interval.upper < -margin) return "regressed";
    if (interval.lower >= -margin && interval.upper <= margin) return "no-material-change";
    return "inconclusive";
}

/**
§4: a guardrail with tolerated harm g passes when L > −g, breaches when U < −g,
and is uncertain otherwise.
*/
export function playtestGuardrailVerdict(
    interval: Pick<PlaytestNumericInterval, "lower" | "upper"> | null,
    toleratedHarm: number
): PlaytestGuardrailVerdict {
    if (interval === null) return "uncertain";
    if (interval.lower > -toleratedHarm) return "passes";
    if (interval.upper < -toleratedHarm) return "breaches";
    return "uncertain";
}

/**
The decision a comparison supports. Only matched conditions with adequate
coverage, an improving primary and every guardrail passing are eligible for
the owner to promote; any regression or breach holds as a regression.
*/
export function playtestComparisonDecision(input: {
    readonly mode: PlaytestComparisonMode;
    readonly coverageAdequate: boolean;
    readonly measures: readonly Pick<PlaytestComparisonMeasureResult, "measureId" | "role" | "verdict">[];
}): { readonly decision: PlaytestComparisonDecision; readonly reason: string } {
    if (input.mode === "not-comparable")
        return { decision: "hold-not-comparable", reason: "The builds did not run under the benchmark's conditions." };
    const primary = input.measures.find((entry) => entry.role === "primary");
    if (primary?.verdict === "regressed") return { decision: "hold-regression", reason: `The primary measure ${primary.measureId} regressed.` };
    const guardrails = input.measures.filter((entry) => entry.role === "guardrail");
    const breached = guardrails.filter((entry) => entry.verdict === "breaches");
    if (breached.length > 0) {
        return { decision: "hold-regression", reason: `Guardrails breached: ${breached.map((entry) => entry.measureId).join(", ")}.` };
    }
    if (input.mode === "observational") {
        return {
            decision: HOLD_INCONCLUSIVE,
            reason: "The allocation is not the benchmark's, so the result is an association, not a matched comparison."
        };
    }
    if (!input.coverageAdequate) return { decision: HOLD_INCONCLUSIVE, reason: "Too many frozen pairs are missing for adequate coverage." };
    if (primary?.verdict !== "improved") {
        return {
            decision: HOLD_INCONCLUSIVE,
            reason: `The primary measure ${primary?.measureId ?? "none"} is ${primary?.verdict ?? "missing"}, not improved.`
        };
    }
    const uncertain = guardrails.filter((entry) => entry.verdict !== "passes");
    if (uncertain.length > 0) {
        return { decision: HOLD_INCONCLUSIVE, reason: `Guardrails not shown to pass: ${uncertain.map((entry) => entry.measureId).join(", ")}.` };
    }
    return { decision: "eligible-for-owner-promotion", reason: "The primary improved and every guardrail passed with adequate coverage." };
}

/**
Whether a comparison's missing pairs are within the benchmark's bound.
*/
export function isPlaytestCoverageAdequate(pairs: number, expectedPairs: number, missingnessBound: number): boolean {
    return expectedPairs > 0 && (expectedPairs - pairs) / expectedPairs <= missingnessBound;
}

/**
Why an owner's disposition cannot be recorded on this revision, or null.
`promote` is refused unless the comparison is eligible; a recorded
disposition is immutable.
*/
export function playtestComparisonDispositionRefusal(
    comparison: Pick<PlaytestComparison, "revision" | "decision" | "disposition">,
    expectedRevision: number,
    disposition: PlaytestComparisonDisposition
): string | null {
    if (comparison.revision !== expectedRevision) {
        return `The comparison is at revision ${String(comparison.revision)}, not ${String(expectedRevision)}.`;
    }
    if (comparison.disposition !== null) return "The comparison already has a recorded disposition, and it is immutable.";
    if (disposition === "promote" && comparison.decision !== "eligible-for-owner-promotion") {
        return `A comparison whose decision is ${comparison.decision} cannot be promoted.`;
    }
    return null;
}

// Cadence (§10). Existing orchestration, CI events and schedules trigger runs;
// Playtesting has no scheduler. These helpers decide what a trigger asks for.

export interface PlaytestCadenceTriggerEvent {
    readonly workspaceId: string;
    readonly buildSha: string;
    /**
  The frozen benchmark the trigger runs: a new benchmark version is a new trigger.
  */
    readonly benchmark: Pick<PlaytestBenchmarkReference, "benchmarkId" | "version">;
    readonly tier: string;
    readonly event: string;
    readonly triggeredAt: string;
}

export type PlaytestCadenceWorkItemKind = "reproducible-regression" | "uncovered-critical-cell" | "rotating-discovery";

export interface PlaytestCadenceWorkItem {
    readonly workItemId: string;
    readonly kind: PlaytestCadenceWorkItemKind;
    readonly targetId: string;
    readonly estimatedAssignments: number;
}

export function validatePlaytestCadenceConfig(config: PlaytestCadenceConfig): void {
    if (!config.workspaceId || typeof config.workspaceId !== "string") {
        throw new TypeError("workspaceId must be a non-empty string.");
    }
    if (typeof config.enabled !== "boolean") {
        throw new TypeError("enabled must be a boolean.");
    }
    if (!config.tiers || typeof config.tiers !== "object") {
        throw new TypeError("tiers must be an object.");
    }
    for (const [tierName, tier] of Object.entries(config.tiers)) {
        if (!tierName || typeof tierName !== "string") {
            throw new TypeError("Tier name must be non-empty.");
        }
        if (
            typeof tier.assignments !== "number" ||
            tier.assignments <= 0 ||
            typeof tier.critiques !== "number" ||
            tier.critiques <= 0 ||
            typeof tier.wallTimeMs !== "number" ||
            tier.wallTimeMs <= 0
        ) {
            throw new TypeError(`Invalid budget parameters for tier ${tierName}.`);
        }
    }
    if (![0, 1, 2].includes(config.retryableInfrastructureAttempts)) {
        throw new TypeError("retryableInfrastructureAttempts must be 0, 1, or 2.");
    }
}

/**
Deduplicate triggers by workspace, build, benchmark version, tier and event.
*/
export function deduplicateCadenceTriggers(triggers: readonly PlaytestCadenceTriggerEvent[]): readonly PlaytestCadenceTriggerEvent[] {
    const seen = new Set<string>();
    const result: PlaytestCadenceTriggerEvent[] = [];
    for (const trigger of triggers) {
        const key = canonicalPlaytestJson({
            workspaceId: trigger.workspaceId,
            buildSha: trigger.buildSha,
            benchmark: trigger.benchmark,
            tier: trigger.tier,
            event: trigger.event
        });
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(trigger);
    }
    return result;
}

const WORK_KIND_PRIORITY: Record<PlaytestCadenceWorkItemKind, number> = {
    "reproducible-regression": 0,
    "uncovered-critical-cell": 1,
    "rotating-discovery": 2
};
const WORK_ITEM_ID_COLLATOR = new Intl.Collator();

/**
Reproducible regressions first, then uncovered benchmark cells, then rotating
discovery.
*/
export function prioritizeCadenceWork(items: readonly PlaytestCadenceWorkItem[]): readonly PlaytestCadenceWorkItem[] {
    return [...items].sort((a, b) => {
        const diff = WORK_KIND_PRIORITY[a.kind] - WORK_KIND_PRIORITY[b.kind];
        if (diff !== 0) return diff;
        return WORK_ITEM_ID_COLLATOR.compare(a.workItemId, b.workItemId);
    });
}

/**
Infrastructure failures retry at most as often as the configuration allows
(never more than twice); a game failure is an observation and never retried.
*/
export function evaluateCadenceRetry(
    attemptCount: number,
    failureClass: "infrastructure" | "game-failure",
    config: PlaytestCadenceConfig
): { readonly shouldRetry: boolean; readonly reason: string } {
    if (failureClass === "game-failure") {
        return {
            shouldRetry: false,
            reason: "Game failure is an observation, not an infrastructure error; retries to obtain favorable statistics are strictly forbidden."
        };
    }
    if (attemptCount < config.retryableInfrastructureAttempts) {
        return {
            shouldRetry: true,
            reason: `Transient infrastructure failure retry allowed (attempt ${attemptCount + 1} of ${config.retryableInfrastructureAttempts}).`
        };
    }
    return {
        shouldRetry: false,
        reason: `Exceeded maximum infrastructure retries (${config.retryableInfrastructureAttempts}).`
    };
}
