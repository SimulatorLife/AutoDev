/**
Benchmarks, experiments and comparisons through Runtime (measurement §4, §5):
a benchmark is frozen from batches that ran, an experiment has one comparison,
intervals come from the statistics worker with the benchmark's precision plan,
and an owner's disposition checks the revision and is immutable.
*/
import assert from "node:assert/strict";
import test from "node:test";

import type { PlaytestComparison } from "@simulatorlife/autodev-core";

import {
    createPlaytestBenchmark,
    decidePlaytestComparison,
    registerPlaytestExperiment,
    runPlaytestComparison
} from "../src/playtesting/comparisons.ts";
import type { PlaytestMcpSession } from "../src/playtesting/run-control.ts";
import {
    COMPARISON_CANDIDATE_BUILD,
    COMPARISON_REFERENCE_BUILD,
    COMPARISON_TERMS,
    comparisonArm,
    fixedComparisonStatistics,
    frozenComparisonBenchmark,
    inMemoryComparisonRepository,
    registeredComparisonExperiment
} from "./support/playtest-comparison-fixtures.ts";
import { createPlaytestMcpServer } from "./support/playtesting-mcp.ts";

const WORKSPACE_ID = "fixture/comet-drift";
const NOW = "2026-12-27T05:00:00.000Z";
const reference = comparisonArm(WORKSPACE_ID, "batch-ref", COMPARISON_REFERENCE_BUILD, "2026-12-27T00:00:00.000Z", [1, 1, 1, 1]);
const candidate = comparisonArm(WORKSPACE_ID, "batch-cand", COMPARISON_CANDIDATE_BUILD, "2026-12-27T03:00:00.000Z", [0, 0, 0, 1]);

function seeded() {
    const benchmark = frozenComparisonBenchmark(WORKSPACE_ID, reference);
    const experiment = registeredComparisonExperiment(benchmark, "experiment-1");
    const repository = inMemoryComparisonRepository({
        batches: [reference.batch, candidate.batch],
        episodes: [...reference.episodes, ...candidate.episodes],
        benchmarks: [benchmark],
        experiments: [experiment]
    });
    return { benchmark, experiment, repository };
}

async function refusal(promise: Promise<unknown>): Promise<{ readonly status: number; readonly code: string; readonly message: string }> {
    let error: unknown = null;
    try {
        await promise;
    } catch (error_) {
        error = error_;
    }
    assert.ok(error !== null, "expected a refusal");
    const { status, code, message } = error as { status: number; code: string; message: string };
    return { status, code, message };
}

test("a benchmark is frozen from reference batches, versioned, and hashed over its content", async () => {
    const { repository } = seeded();
    const benchmark = await createPlaytestBenchmark(repository, {
        workspaceId: WORKSPACE_ID,
        terms: COMPARISON_TERMS,
        referenceBatchIds: ["batch-ref"],
        actor: "operator-1",
        now: NOW
    });
    assert.equal(benchmark.version, 2, "the next version after the stored one");
    assert.equal(benchmark.referenceBuild, COMPARISON_REFERENCE_BUILD);
    assert.deepEqual(benchmark.cells, [{ persona: "first-time-player", areasOfFocus: "Reach the second level", episodes: 4 }]);
    assert.match(benchmark.contentHash, /^[a-f\d]{64}$/u);
    assert.deepEqual(repository.written, [benchmark]);

    const mixed = await refusal(
        createPlaytestBenchmark(repository, {
            workspaceId: WORKSPACE_ID,
            terms: COMPARISON_TERMS,
            referenceBatchIds: ["batch-ref", "batch-cand"],
            actor: "operator-1",
            now: NOW
        })
    );
    assert.equal(mixed.status, 409);
    assert.equal(mixed.code, "autodev_control_playtesting_benchmark_refused");
    const missing = await refusal(
        createPlaytestBenchmark(repository, {
            workspaceId: WORKSPACE_ID,
            terms: COMPARISON_TERMS,
            referenceBatchIds: ["batch-x"],
            actor: "operator-1",
            now: NOW
        })
    );
    assert.equal(missing.status, 404);
});

test("an experiment is registered once, against a benchmark version, for another build", async () => {
    const { benchmark, repository } = seeded();
    const input = {
        workspaceId: WORKSPACE_ID,
        experimentId: "experiment-2",
        benchmarkId: benchmark.benchmarkId,
        benchmarkVersion: 1,
        candidateBuild: COMPARISON_CANDIDATE_BUILD,
        hypothesis: "Guarding the lantern stops the uncaught error.",
        actor: "operator-1",
        now: NOW
    };
    const experiment = await registerPlaytestExperiment(repository, input);
    assert.deepEqual(experiment.benchmark, { benchmarkId: "smoke", version: 1, contentHash: benchmark.contentHash });
    assert.equal(experiment.registeredAt, NOW);
    assert.equal((await refusal(registerPlaytestExperiment(repository, input))).code, "autodev_control_playtesting_experiment_refused");
    assert.equal(
        (
            await refusal(
                registerPlaytestExperiment(repository, { ...input, experimentId: "experiment-3", candidateBuild: COMPARISON_REFERENCE_BUILD })
            )
        ).message,
        "The candidate build is the benchmark's reference build."
    );
    assert.equal(
        (await refusal(registerPlaytestExperiment(repository, { ...input, experimentId: "experiment-4", benchmarkVersion: 9 }))).status,
        404
    );
});

test("an experiment's one comparison pairs its cells and takes intervals from the statistics worker", async () => {
    const { benchmark, repository } = seeded();
    const statistics = fixedComparisonStatistics(0.25, 1);
    const comparison = await runPlaytestComparison(repository, statistics, {
        workspaceId: WORKSPACE_ID,
        experimentId: "experiment-1",
        candidateBatchIds: ["batch-cand"],
        actor: "operator-1",
        now: NOW
    });
    assert.equal(comparison.comparisonId, "comparison-experiment-1");
    assert.equal(comparison.mode, "matched-conditions");
    assert.deepEqual(comparison.reference.batchIds, benchmark.referenceBatchIds);
    assert.deepEqual(statistics.requests[0], { array: [1, 1, 1, 0], resamples: 1000, confidenceLevel: 0.95, seed: 42 });
    assert.deepEqual(
        comparison.measures.map((measure) => [measure.measureId, measure.verdict]),
        [
            ["stability.page-error", "improved"],
            ["stability.console-error", "passes"]
        ]
    );
    assert.deepEqual(comparison.coverage, { pairs: 4, expectedPairs: 4, adequate: true });
    assert.equal(comparison.decision, "eligible-for-owner-promotion");
    assert.equal(comparison.disposition, null);

    const second = await refusal(
        runPlaytestComparison(repository, statistics, {
            workspaceId: WORKSPACE_ID,
            experimentId: "experiment-1",
            candidateBatchIds: ["batch-cand"],
            actor: "operator-1",
            now: NOW
        })
    );
    assert.equal(second.status, 409, "a second comparison for one experiment is refused, not shopped for");
});

test("concurrent runs of one experiment store one comparison and refuse the rest", async () => {
    const { repository } = seeded();
    const statistics = fixedComparisonStatistics(0.25, 1);
    const run = (actor: string) =>
        runPlaytestComparison(repository, statistics, {
            workspaceId: WORKSPACE_ID,
            experimentId: "experiment-1",
            candidateBatchIds: ["batch-cand"],
            actor,
            now: NOW
        });
    const outcomes = await Promise.allSettled([run("operator-1"), run("operator-2"), run("operator-3")]);
    const stored = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const refused = outcomes.filter((outcome) => outcome.status === "rejected");
    assert.equal(stored.length, 1, "exactly one run stores revision 1");
    assert.equal(repository.written.length, 1);
    assert.deepEqual(repository.written[0], stored[0]!.value);
    for (const outcome of refused) {
        const { status, code } = outcome.reason as { status: number; code: string };
        assert.deepEqual([status, code], [409, "autodev_control_playtesting_comparison_refused"]);
    }
    assert.deepEqual(await repository.getComparison(WORKSPACE_ID, "comparison-experiment-1"), stored[0]!.value);
});

test("a candidate batch made before the experiment is spent, so no interval is computed", async () => {
    const early = comparisonArm(WORKSPACE_ID, "batch-early", COMPARISON_CANDIDATE_BUILD, "2026-12-27T01:30:00.000Z", [0, 0, 0, 0]);
    const benchmark = frozenComparisonBenchmark(WORKSPACE_ID, reference);
    const repository = inMemoryComparisonRepository({
        batches: [reference.batch, early.batch],
        episodes: [...reference.episodes, ...early.episodes],
        benchmarks: [benchmark],
        experiments: [registeredComparisonExperiment(benchmark, "experiment-1")]
    });
    const statistics = fixedComparisonStatistics(0.5, 1);
    const comparison = await runPlaytestComparison(repository, statistics, {
        workspaceId: WORKSPACE_ID,
        experimentId: "experiment-1",
        candidateBatchIds: ["batch-early"],
        actor: "operator-1",
        now: NOW
    });
    assert.equal(comparison.mode, "not-comparable");
    assert.equal(comparison.decision, "hold-not-comparable");
    assert.ok(comparison.reasons.some((reason) => reason.includes("predates the experiment")));
    assert.ok(comparison.measures.every((measure) => measure.interval === null && measure.verdict === "not-comparable"));
    assert.equal(statistics.requests.length, 0);
});

test("an unavailable statistics worker fails the comparison instead of inventing an interval", async () => {
    const { repository } = seeded();
    const failed = await refusal(
        runPlaytestComparison(
            repository,
            { pairedBootstrapPercentileInterval: () => Promise.reject(new Error("worker exited")) },
            { workspaceId: WORKSPACE_ID, experimentId: "experiment-1", candidateBatchIds: ["batch-cand"], actor: "operator-1", now: NOW }
        )
    );
    assert.equal(failed.status, 503);
    assert.equal(repository.written.length, 0);
});

test("an owner's disposition checks the revision, promotes only an eligible comparison, and is immutable", async () => {
    const { repository } = seeded();
    const comparison: PlaytestComparison = await runPlaytestComparison(repository, fixedComparisonStatistics(-0.05, 0.3), {
        workspaceId: WORKSPACE_ID,
        experimentId: "experiment-1",
        candidateBatchIds: ["batch-cand"],
        actor: "operator-1",
        now: NOW
    });
    assert.equal(comparison.decision, "hold-inconclusive");
    const decide = (expectedRevision: number, disposition: "promote" | "hold") =>
        decidePlaytestComparison(repository, {
            workspaceId: WORKSPACE_ID,
            comparisonId: comparison.comparisonId,
            expectedRevision,
            disposition,
            reason: "Owner review.",
            actor: "operator-1",
            now: NOW
        });
    assert.equal((await refusal(decide(1, "promote"))).message, "A comparison whose decision is hold-inconclusive cannot be promoted.");
    assert.equal((await refusal(decide(2, "hold"))).message, "The comparison is at revision 1, not 2.");
    const held = await decide(1, "hold");
    assert.equal(held.revision, 2);
    assert.deepEqual(held.disposition, { disposition: "hold", reason: "Owner review.", decidedAt: NOW, decidedBy: "operator-1" });
    assert.equal((await refusal(decide(2, "hold"))).message, "The comparison already has a recorded disposition, and it is immutable.");
    assert.equal(
        (
            await refusal(
                decidePlaytestComparison(repository, {
                    workspaceId: WORKSPACE_ID,
                    comparisonId: "comparison-x",
                    expectedRevision: 1,
                    disposition: "hold",
                    reason: "x",
                    actor: "a",
                    now: NOW
                })
            )
        ).status,
        404
    );
});

test("concurrent dispositions on one revision record one and refuse the rest", async () => {
    const { repository } = seeded();
    const comparison = await runPlaytestComparison(repository, fixedComparisonStatistics(-0.05, 0.3), {
        workspaceId: WORKSPACE_ID,
        experimentId: "experiment-1",
        candidateBatchIds: ["batch-cand"],
        actor: "operator-1",
        now: NOW
    });
    const decide = (reason: string) =>
        decidePlaytestComparison(repository, {
            workspaceId: WORKSPACE_ID,
            comparisonId: comparison.comparisonId,
            expectedRevision: 1,
            disposition: "hold",
            reason,
            actor: "operator-1",
            now: NOW
        });
    const outcomes = await Promise.allSettled([decide("First owner."), decide("Second owner.")]);
    const recorded = outcomes.filter((outcome) => outcome.status === "fulfilled");
    assert.equal(recorded.length, 1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    assert.deepEqual((rejected!.reason as { status: number }).status, 409);
    assert.deepEqual(await repository.getComparison(WORKSPACE_ID, comparison.comparisonId), recorded[0]!.value);
});

test("only root and the operator record a disposition", async () => {
    const { repository } = seeded();
    const session: PlaytestMcpSession = { workspaceId: WORKSPACE_ID, role: "validator", actor: "validator-1" };
    const server = createPlaytestMcpServer({
        sessionProvider: { current: () => session },
        artifactStoreForWorkspace: () => {
            throw new Error("no artifacts in this test");
        },
        playtestRunControl: null,
        playtestComparisonRepository: repository,
        readWorkspaceCatalog: () => ({
            status: "valid" as const,
            workspaces: [{ id: WORKSPACE_ID, baseBranch: "main", enabled: true, agentRoles: null }]
        })
    });
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown) => Promise<unknown> }> })._registeredTools;
    const result = (await tools["playtest.decideComparison"]!.handler({
        workspaceId: WORKSPACE_ID,
        comparisonId: "comparison-experiment-1",
        expectedRevision: 1,
        disposition: "hold",
        reason: "Owner review."
    })) as { isError?: boolean; content: { text?: string }[] };
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /playtest_forbidden/u);
    assert.equal(repository.written.length, 0);
});

test("one comparison is read by id at its latest revision, and a missing one is not found", async () => {
    const { repository } = seeded();
    const stored = await runPlaytestComparison(repository, fixedComparisonStatistics(-0.05, 0.3), {
        workspaceId: WORKSPACE_ID,
        experimentId: "experiment-1",
        candidateBatchIds: ["batch-cand"],
        actor: "operator-1",
        now: NOW
    });
    const decided = await decidePlaytestComparison(repository, {
        workspaceId: WORKSPACE_ID,
        comparisonId: stored.comparisonId,
        expectedRevision: 1,
        disposition: "hold",
        reason: "Owner review.",
        actor: "operator-1",
        now: NOW
    });
    const session: PlaytestMcpSession = { workspaceId: WORKSPACE_ID, role: "control-viewer", actor: "viewer-1" };
    const server = createPlaytestMcpServer({
        sessionProvider: { current: () => session },
        artifactStoreForWorkspace: () => {
            throw new Error("no artifacts in this test");
        },
        playtestRunControl: null,
        playtestComparisonRepository: repository,
        readWorkspaceCatalog: () => ({
            status: "valid" as const,
            workspaces: [{ id: WORKSPACE_ID, baseBranch: "main", enabled: true, agentRoles: null }]
        })
    });
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown) => Promise<unknown> }> })._registeredTools;
    const read = (comparisonId: string) =>
        tools["playtest.readComparison"]!.handler({ workspaceId: WORKSPACE_ID, comparisonId }) as Promise<{
            isError?: boolean;
            structuredContent?: unknown;
            content: { text?: string }[];
        }>;
    const found = await read(stored.comparisonId);
    assert.notEqual(found.isError, true);
    assert.deepEqual(JSON.parse(found.content[0]?.text ?? "null"), decided);
    const missing = await read("comparison-experiment-9");
    assert.equal(missing.isError, true);
    assert.match(missing.content[0]?.text ?? "", /autodev_control_playtesting_comparison_not_found/u);
});
