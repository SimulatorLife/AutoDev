/**
A repeatable task for comparing managed workers.

The benchmark owns the fixture, the check of the result and the comparison. It
starts no worker: the printed request goes through ordinary XACPX delegation,
so admission, permissions and telemetry are the ones every task has, and
nothing is spent until an operator submits it.
*/

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
    type DelegatedTaskEvidence,
    delegatedTaskLookupSchema,
    isRecord,
    isSessionDiagnosticsReport,
    type ProviderRoutingIntent,
    providerRoutingIntentSchema,
    type SessionChangeAttributionReport,
    usageOperationResponseSchema,
    type UsageSessionEvidence,
    type UsageSessionSpanSummary
} from "@simulatorlife/autodev-core";
import { runCheckedCommandSync, runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { isEntryPoint } from "../shared/entry-point.ts";
import { errorMessage } from "../shared/error-message.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MODULE_COUNT = 8;
const MODULES = Array.from({ length: MODULE_COUNT }, (_, index) => `src/part-${index + 1}.js`);
const FIXTURE_DATE = "2026-01-01T00:00:00Z";

const FIXTURE: Readonly<Record<string, string>> = {
    "package.json": `${JSON.stringify({ name: "worker-benchmark", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
    "src/slug.js":
        "/** Turn a title into a URL slug: lower case, words joined by single dashes. */\n" +
        'export function slug(title) {\n    return title.toLowerCase().replaceAll(" ", "-");\n}\n',
    "test/slug.test.js":
        'import assert from "node:assert/strict";\nimport test from "node:test";\n\nimport { slug } from "../src/slug.js";\n\n' +
        'test("words are joined by single dashes", () => {\n    assert.equal(slug("Hello World"), "hello-world");\n' +
        '    assert.equal(slug("  Hello,   World!  "), "hello-world");\n});\n',
    ...Object.fromEntries(MODULES.map((file, index) => [file, `export const part = ${index + 1};\nexport const revision = "1.0.0";\n`]))
};

interface Variant {
    readonly role: "worker" | "explorer";
    readonly task: string;
    /**
    The only files the task may change.
    */
    readonly changes: readonly string[];
    /**
    Why the finished work is wrong, or null.
    */
    readonly fault: (directory: string, answer: string | null) => string | null;
}

const PASSING_TEST = /^# pass 1$/mu;
const EXPECTED_SUM = /\bsum=36\b/u;

/**
Run the fixture's own test. The agent wrote the code under test, so it may read
the fixture and nothing else, and leaving early does not count as passing.
*/
function testFault(directory: string): string | null {
    const result = runCommandSync(
        process.execPath,
        ["--permission", `--allow-fs-read=${directory}`, "--test-reporter=tap", path.join(directory, "test", "slug.test.js")],
        { cwd: directory, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 30_000 }
    );
    return result.status === 0 && PASSING_TEST.test(result.stdout) ? null : "The fixture's test does not pass.";
}

export const WORKER_BENCHMARK_VARIANTS = {
    edit: {
        role: "worker",
        task: "In src/slug.js, make `slug` pass test/slug.test.js: drop punctuation, and join words by single dashes with none at either end. Change only that file. Run `node --test`.",
        changes: ["src/slug.js"],
        fault: testFault
    },
    read: {
        role: "explorer",
        task: "Without changing anything, answer with one line: the sum of the `part` values exported by the src/part-*.js files, as `sum=<number>`.",
        changes: [],
        fault: (_directory, answer) =>
            answer === null ? "Pass the worker's answer with --answer." : EXPECTED_SUM.test(answer) ? null : "The answer does not state the sum."
    },
    tools: {
        role: "worker",
        task: 'Set `revision` to "2.0.0" in every src/part-*.js file. Read each file before you change it and change nothing else.',
        changes: MODULES,
        fault: (directory) =>
            MODULES.every((file) => readFileSync(path.join(directory, file), "utf8") === FIXTURE[file]!.replace("1.0.0", "2.0.0"))
                ? null
                : "Not every module has only its revision changed."
    }
} as const satisfies Readonly<Record<string, Variant>>;

export type WorkerBenchmarkVariant = keyof typeof WORKER_BENCHMARK_VARIANTS;

function git(directory: string, ...arguments_: readonly string[]): string {
    return runCheckedCommandSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...arguments_], {
        cwd: directory,
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "benchmark",
            GIT_AUTHOR_EMAIL: "benchmark@example.invalid",
            GIT_AUTHOR_DATE: FIXTURE_DATE,
            GIT_COMMITTER_NAME: "benchmark",
            GIT_COMMITTER_EMAIL: "benchmark@example.invalid",
            GIT_COMMITTER_DATE: FIXTURE_DATE
        }
    });
}

export interface PreparedWorkerBenchmark {
    /**
    The fixture's commit. Every run of the benchmark starts from the same one.
    */
    readonly revision: string;
    readonly request: {
        readonly targetAgent: string;
        readonly cwd: string;
        readonly task: string;
        readonly parallel: true;
        readonly routingConstraint: ProviderRoutingIntent;
    };
}

/**
Write a clean fixture into a directory that does not exist yet and describe the
delegation that runs the task on one exact provider.
*/
export function prepareWorkerBenchmark(
    variant: WorkerBenchmarkVariant,
    directory: string,
    routingConstraint: ProviderRoutingIntent
): PreparedWorkerBenchmark {
    mkdirSync(path.dirname(directory), { recursive: true });
    mkdirSync(directory);
    for (const [file, content] of Object.entries(FIXTURE)) {
        const target = path.join(directory, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content);
    }
    git(directory, "init", "--quiet", "--initial-branch=main");
    git(directory, "add", "--all");
    git(directory, "commit", "--quiet", "--message=fixture");
    const { role, task } = WORKER_BENCHMARK_VARIANTS[variant];
    return {
        revision: git(directory, "rev-parse", "HEAD").trim(),
        request: { targetAgent: role, cwd: directory, task, parallel: true, routingConstraint }
    };
}

/**
Why a finished fixture does not hold the expected result, or null when it does.
*/
export function workerBenchmarkFault(variant: WorkerBenchmarkVariant, directory: string, answer: string | null): string | null {
    const { changes, fault } = WORKER_BENCHMARK_VARIANTS[variant];
    const root = git(directory, "rev-list", "--max-parents=0", "HEAD").trim();
    const tracked = git(directory, "diff", "--name-only", root).split("\n").filter(Boolean);
    const untracked = git(directory, "ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean);
    const stray = [...tracked, ...untracked].filter((file) => !(changes as readonly string[]).includes(file));
    if (stray.length > 0) return `Unexpected changes: ${stray.join(", ")}.`;
    return fault(directory, answer);
}

export interface WorkerBenchmarkSample {
    readonly variant: WorkerBenchmarkVariant;
    readonly taskId: string;
    readonly provider: string | null;
    readonly model: string | null;
    readonly reasoningEffort: string | null;
    readonly fault: string | null;
    readonly durationMs: number | null;
    /**
    From the start of the task to its first recorded file change.
    */
    readonly firstEditMs: number | null;
    /**
    From the prompt to the model's first output. Null unless the task was one attempt.
    */
    readonly firstOutputMs: number | null;
    /**
    Time in tools, waiting for the model, and neither. Null when not observed.
    */
    readonly toolMs: number | null;
    readonly waitingMs: number | null;
    readonly toolCalls: number | null;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly cacheReadInputTokens: number | null;
    readonly costUsd: number | null;
}

type AttemptFigures =
    | "cacheReadInputTokens"
    | "costUsd"
    | "firstOutputMs"
    | "inputTokens"
    | "operationName"
    | "outputTokens"
    | "provider"
    | "reasoningEffort"
    | "requestedModel";

type BenchmarkUsage = Pick<UsageSessionEvidence, "hasMore" | "partial" | "providerToolActivity"> & {
    readonly spans: readonly Pick<UsageSessionSpanSummary, AttemptFigures>[];
};

function total(values: readonly (number | null)[]): number | null {
    if (values.length === 0) return null;
    let sum = 0;
    for (const value of values) {
        if (value === null) return null;
        sum += value;
    }
    return sum;
}

interface BenchmarkChanges {
    readonly coverage: Pick<SessionChangeAttributionReport["coverage"], "retainedSince">;
    readonly direct: Pick<SessionChangeAttributionReport["direct"], "firstMutationAt">;
}

/**
Known only when the change records reach back to the start of the task.
*/
function firstEditMs(task: DelegatedTaskEvidence, changes: BenchmarkChanges | null): number | null {
    const firstAt = changes?.direct.firstMutationAt ?? null;
    const since = changes?.coverage.retainedSince ?? null;
    if (firstAt === null || since === null || Date.parse(since) > Date.parse(task.createdAt)) return null;
    const elapsed = Date.parse(firstAt) - Date.parse(task.createdAt);
    // A change from outside the task belongs to other work in the session.
    return elapsed < 0 || task.durationMs === null || elapsed > task.durationMs ? null : elapsed;
}

function only<T>(values: readonly T[]): T | null {
    return new Set(values).size === 1 ? values[0]! : null;
}

/**
One finished task as a sample. A figure the source did not report stays null.
*/
export function workerBenchmarkSample(
    variant: WorkerBenchmarkVariant,
    task: DelegatedTaskEvidence,
    usage: BenchmarkUsage,
    changes: BenchmarkChanges | null,
    fault: string | null
): WorkerBenchmarkSample {
    if (task.endedAt === null) throw new Error("The delegated task has not finished.");
    if (task.sharedWorker) throw new Error("The worker session also ran another task, so its usage is not this task's.");
    // An attempt reads as the GenAI operation it declares, not its span's name.
    const attempts = usage.spans.filter((span) => span.operationName === "chat");
    // A page that is not the whole session would undercount.
    const counted = usage.hasMore || usage.partial ? [] : attempts;
    const activity = usage.providerToolActivity.status === "reported" ? usage.providerToolActivity : null;
    return {
        variant,
        taskId: task.taskId,
        provider: only(attempts.map((span) => span.provider)),
        model: only(attempts.map((span) => span.requestedModel)),
        reasoningEffort: only(attempts.map((span) => span.reasoningEffort)),
        fault: task.status === "completed" ? fault : `The task ${task.status}.`,
        durationMs: task.durationMs,
        firstEditMs: firstEditMs(task, changes),
        firstOutputMs: counted.length === 1 ? counted[0]!.firstOutputMs : null,
        toolMs: activity?.runningMs ?? null,
        waitingMs: activity?.waitingMs ?? null,
        toolCalls: activity === null || activity.partial ? null : activity.observedCalls,
        inputTokens: total(counted.map((span) => span.inputTokens)),
        outputTokens: total(counted.map((span) => span.outputTokens)),
        cacheReadInputTokens: total(counted.map((span) => span.cacheReadInputTokens)),
        costUsd: total(counted.map((span) => span.costUsd))
    };
}

const MEASURES = [
    "durationMs",
    "firstEditMs",
    "firstOutputMs",
    "toolMs",
    "waitingMs",
    "toolCalls",
    "inputTokens",
    "outputTokens",
    "cacheReadInputTokens",
    "costUsd"
] as const;

function percentile(sorted: readonly number[], quantile: number): number {
    return sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)]!;
}

export interface WorkerBenchmarkGroup {
    readonly variant: string;
    readonly provider: string | null;
    readonly model: string | null;
    readonly reasoningEffort: string | null;
    readonly runs: number;
    readonly passed: number;
    /**
    Over the passing runs that reported the figure; `samples` says how many did.
    */
    readonly measures: Readonly<Record<(typeof MEASURES)[number], { readonly samples: number; readonly p50: number; readonly p95: number } | null>>;
}

/**
Compare the samples by variant, provider, model and effort. A failed run counts against
its group and never makes it look faster.
*/
export function summarizeWorkerBenchmark(samples: readonly WorkerBenchmarkSample[]): WorkerBenchmarkGroup[] {
    const groups = Map.groupBy(samples, ({ variant, provider, model, reasoningEffort }) =>
        JSON.stringify([variant, provider, model, reasoningEffort])
    );
    return Array.from(groups.values(), (group) => {
        const passed = group.filter((sample) => sample.fault === null);
        const measures = MEASURES.map((measure) => {
            const values = passed.map((sample) => sample[measure]).filter((value) => value !== null);
            values.sort((left, right) => left - right);
            const summary = values.length === 0 ? null : { samples: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95) };
            return [measure, summary] as const;
        });
        const { variant, provider, model, reasoningEffort } = group[0]!;
        return {
            variant,
            provider,
            model,
            reasoningEffort,
            runs: group.length,
            passed: passed.length,
            measures: Object.fromEntries(measures) as unknown as WorkerBenchmarkGroup["measures"]
        };
    });
}

function readOperation(...arguments_: readonly string[]): unknown {
    const entry = path.join(REPOSITORY_ROOT, "runtime", "src", "cli", "autodev.ts");
    const output = runCheckedCommandSync(process.execPath, [entry, "operations", ...arguments_, "--json"], {
        cwd: REPOSITORY_ROOT,
        timeoutMs: 60_000
    });
    return JSON.parse(output) as unknown;
}

function readUsage(session: string): BenchmarkUsage {
    const answer = usageOperationResponseSchema.parse(
        readOperation("get-usage", "--scope", "session-spans", "--session-id", session, "--range", "7D", "--limit", "200")
    );
    if (!("scope" in answer) || answer.scope !== "session-spans" || answer.result.kind !== "ok") {
        const reason = "result" in answer && isRecord(answer.result) ? String(answer.result.kind) : "no session answer";
        throw new Error(`The worker's Usage could not be read (${reason}); nothing was recorded.`);
    }
    return answer.result.data;
}

function readChanges(session: string): BenchmarkChanges | null {
    const report = readOperation("get-session-diagnostics", "--session-id", session);
    return isSessionDiagnosticsReport(report) ? (report.changeAttribution ?? null) : null;
}

const USAGE = `Usage: pnpm run bench:managed-worker -- <step> [options]
  prepare --variant=<edit|read|tools> --directory=<new folder> --provider=<id> [--model=<id>]
  record  --variant=<edit|read|tools> --directory=<folder> --task-id=<id> --results=<file> [--answer=<text>]
  summary --results=<file>`;

function runCli(arguments_: readonly string[]): unknown {
    const { positionals, values } = parseArgs({
        args: arguments_.filter((argument) => argument !== "--"),
        allowPositionals: true,
        options: {
            variant: { type: "string" },
            directory: { type: "string" },
            provider: { type: "string" },
            model: { type: "string" },
            "task-id": { type: "string" },
            results: { type: "string" },
            answer: { type: "string" }
        }
    });
    const required = (name: keyof typeof values): string => {
        const value = values[name];
        if (!value) throw new Error(`--${name} is required.\n${USAGE}`);
        return value;
    };
    const variant = (): WorkerBenchmarkVariant => {
        const name = required("variant");
        if (!Object.hasOwn(WORKER_BENCHMARK_VARIANTS, name)) throw new Error(`Unknown variant '${name}'.\n${USAGE}`);
        return name as WorkerBenchmarkVariant;
    };
    switch (positionals.join(" ")) {
        case "prepare": {
            const constraint = providerRoutingIntentSchema.parse({ provider: required("provider"), ...(values.model && { model: values.model }) });
            return prepareWorkerBenchmark(variant(), path.resolve(required("directory")), constraint);
        }
        case "record": {
            const results = path.resolve(required("results"));
            const fault = workerBenchmarkFault(variant(), path.resolve(required("directory")), values.answer ?? null);
            const lookup = delegatedTaskLookupSchema.parse(readOperation("get-delegated-task-lookup", "--task-id", required("task-id")));
            if (lookup.status !== "resolved") throw new Error(`The delegated task is ${lookup.status}.`);
            const session = lookup.task.workerSession;
            const sample = workerBenchmarkSample(variant(), lookup.task, readUsage(session), readChanges(session), fault);
            appendFileSync(results, `${JSON.stringify(sample)}\n`);
            return sample;
        }
        case "summary": {
            const results = path.resolve(required("results"));
            if (!existsSync(results)) throw new Error(`No results at ${results}.`);
            const lines = readFileSync(results, "utf8").split("\n").filter(Boolean);
            const samples = lines.map((line) => JSON.parse(line) as WorkerBenchmarkSample);
            return summarizeWorkerBenchmark(samples);
        }
        default: {
            throw new Error(USAGE);
        }
    }
}

function main(): void {
    try {
        const answer = runCli(process.argv.slice(2));
        process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
    } catch (error) {
        process.stderr.write(`${errorMessage(error)}\n`);
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) main();
