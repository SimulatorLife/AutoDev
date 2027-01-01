import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import type { DelegatedTaskEvidence } from "@simulatorlife/autodev-core";

import {
    prepareWorkerBenchmark,
    summarizeWorkerBenchmark,
    WORKER_BENCHMARK_VARIANTS,
    workerBenchmarkFault,
    workerBenchmarkSample,
    type WorkerBenchmarkVariant
} from "../src/benchmarks/managed-worker.ts";

const temporary = mkdtempSync(path.join(tmpdir(), "autodev-worker-benchmark-"));
const root = realpathSync(temporary);
after(() => rmSync(root, { recursive: true, force: true }));

const PROVIDER = { provider: "lattice", model: "gemma-4-12b" };
const FIXED_SLUG = 'export const slug = (title) => title.toLowerCase().match(/[a-z0-9]+/gu)?.join("-") ?? "";\n';

function prepare(name: string, variant: WorkerBenchmarkVariant) {
    const directory = path.join(root, name);
    return { directory, ...prepareWorkerBenchmark(variant, directory, PROVIDER) };
}

test("every run starts from the same commit and asks for one exact provider", () => {
    const first = prepare("same-1", "edit");
    const second = prepare("same-2", "tools");
    assert.equal(first.revision, second.revision);
    assert.deepEqual(first.request.routingConstraint, PROVIDER);
    assert.equal(first.request.cwd, first.directory);
    assert.throws(() => prepareWorkerBenchmark("edit", first.directory, PROVIDER), /EEXIST/u, "a used fixture is not reused");
});

test("the edit passes only when the code is right and nothing else changed", () => {
    const { directory } = prepare("edit", "edit");
    const slug = path.join(directory, "src", "slug.js");
    assert.match(workerBenchmarkFault("edit", directory, null) ?? "", /test does not pass/u);
    writeFileSync(slug, FIXED_SLUG);
    assert.equal(workerBenchmarkFault("edit", directory, null), null);

    const testFile = path.join(directory, "test", "slug.test.js");
    const original = readFileSync(testFile, "utf8");
    writeFileSync(testFile, "");
    assert.match(workerBenchmarkFault("edit", directory, null) ?? "", /Unexpected changes: test\/slug\.test\.js/u);
    writeFileSync(testFile, original);
    writeFileSync(path.join(directory, "notes.md"), "");
    assert.match(workerBenchmarkFault("edit", directory, null) ?? "", /Unexpected changes: notes\.md/u);
});

test("the code a worker wrote cannot read outside the fixture while it is checked", () => {
    const { directory } = prepare("confined", "edit");
    const outside = path.join(root, "outside.txt");
    writeFileSync(outside, "private");
    const faultReading = (file: string) => {
        const source = `import { readFileSync } from "node:fs";\nreadFileSync(${JSON.stringify(file)});\n${FIXED_SLUG}`;
        writeFileSync(path.join(directory, "src", "slug.js"), source);
        return workerBenchmarkFault("edit", directory, null);
    };
    assert.equal(faultReading(path.join(directory, "package.json")), null, "a file of the fixture can be read");
    assert.match(faultReading(outside) ?? "", /test does not pass/u);
    writeFileSync(path.join(directory, "src", "slug.js"), "process.exit(0);\nexport const slug = null;\n");
    assert.match(workerBenchmarkFault("edit", directory, null) ?? "", /test does not pass/u, "leaving early is not a pass");
});

test("the reading and many-file tasks check their own results", () => {
    const read = prepare("read", "read");
    assert.match(workerBenchmarkFault("read", read.directory, null) ?? "", /--answer/u);
    assert.match(workerBenchmarkFault("read", read.directory, "sum=35") ?? "", /does not state/u);
    assert.equal(workerBenchmarkFault("read", read.directory, "sum=36"), null);

    const tools = prepare("tools", "tools");
    for (const file of WORKER_BENCHMARK_VARIANTS.tools.changes) {
        assert.match(workerBenchmarkFault("tools", tools.directory, null) ?? "", /Not every module/u);
        const target = path.join(tools.directory, file);
        writeFileSync(target, readFileSync(target, "utf8").replace("1.0.0", "2.0.0"));
    }
    assert.equal(workerBenchmarkFault("tools", tools.directory, null), null);
});

const TASK: DelegatedTaskEvidence = {
    taskId: "task-1",
    agent: "worker",
    role: "worker",
    status: "completed",
    coordinatorSession: "coordinator",
    workerSession: "child-worker-1",
    workspace: null,
    groupId: null,
    goalId: null,
    admittedAt: null,
    createdAt: "2026-12-31T10:00:00.000Z",
    updatedAt: "2026-12-31T10:01:00.000Z",
    endedAt: "2026-12-31T10:01:00.000Z",
    durationMs: 60_000,
    sharedWorker: false,
    failureKind: null,
    events: []
};

const ATTEMPT = {
    spanId: "span",
    traceId: "trace",
    parentSpanId: null,
    operationName: "chat",
    timestamp: "2026-12-31T10:00:00.000Z",
    durationNs: 1,
    statusCode: "OK",
    provider: "lattice",
    conversationId: null,
    requestedModel: "gemma-4-12b",
    reasoningEffort: "high",
    role: "worker",
    workspace: null,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadInputTokens: null,
    firstOutputMs: 1850,
    costUsd: 0.02,
    compactionProvider: null
} as const;

const USAGE = { hasMore: false, partial: false, spans: [ATTEMPT], providerToolActivity: { status: "not-reported" } } as const;

test("a sample keeps unreported figures unknown and refuses another task's usage", () => {
    const sample = workerBenchmarkSample("edit", TASK, USAGE, null, null);
    assert.deepEqual(sample, {
        variant: "edit",
        taskId: "task-1",
        provider: "lattice",
        model: "gemma-4-12b",
        reasoningEffort: "high",
        fault: null,
        durationMs: 60_000,
        firstEditMs: null,
        firstOutputMs: 1850,
        toolMs: null,
        waitingMs: null,
        toolCalls: null,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadInputTokens: null,
        costUsd: 0.02
    });
    assert.equal(
        workerBenchmarkSample("edit", TASK, { ...USAGE, hasMore: true }, null, null).inputTokens,
        null,
        "part of a session is not its total"
    );
    assert.equal(
        workerBenchmarkSample("edit", TASK, { ...USAGE, spans: [ATTEMPT, ATTEMPT] }, null, null).firstOutputMs,
        null,
        "two attempts have no single first output"
    );
    assert.equal(workerBenchmarkSample("edit", { ...TASK, status: "failed" }, USAGE, null, null).fault, "The task failed.");
    assert.throws(() => workerBenchmarkSample("edit", { ...TASK, sharedWorker: true }, USAGE, null, null), /another task/u);
    assert.throws(() => workerBenchmarkSample("edit", { ...TASK, endedAt: null }, USAGE, null, null), /not finished/u);
});

test("the first edit is timed only when the records cover the start of the task", () => {
    const timed = (retainedSince: string | null, firstMutationAt: string | null) => {
        const changes = { coverage: { retainedSince }, direct: { firstMutationAt } };
        return workerBenchmarkSample("edit", TASK, USAGE, changes, null).firstEditMs;
    };
    assert.equal(timed("2026-12-30T00:00:00.000Z", "2026-12-31T10:00:15.000Z"), 15_000);
    assert.equal(timed("2026-12-31T10:00:05.000Z", "2026-12-31T10:00:15.000Z"), null, "an earlier change may be missing");
    assert.equal(timed("2026-12-30T00:00:00.000Z", "2026-12-31T09:59:00.000Z"), null, "a change from before the task");
    assert.equal(timed("2026-12-30T00:00:00.000Z", "2026-12-31T10:01:01.000Z"), null, "a change from after the task");
    assert.equal(timed("2026-12-30T00:00:00.000Z", null), null);
});

test("the comparison counts failed runs without letting them look fast", () => {
    const base = workerBenchmarkSample("edit", TASK, USAGE, null, null);
    const [group, ...others] = summarizeWorkerBenchmark([
        base,
        { ...base, durationMs: 90_000, inputTokens: null },
        { ...base, durationMs: 5, fault: "The fixture's test does not pass." }
    ]);
    assert.equal(others.length, 0);
    assert.equal(summarizeWorkerBenchmark([base, { ...base, reasoningEffort: "low" }]).length, 2, "another effort is another group");
    assert.deepEqual([group?.runs, group?.passed], [3, 2]);
    assert.deepEqual(group?.measures.durationMs, { samples: 2, p50: 60_000, p95: 90_000 });
    assert.deepEqual(group?.measures.inputTokens, { samples: 1, p50: 100, p95: 100 });
    assert.equal(group?.measures.waitingMs, null);
});
