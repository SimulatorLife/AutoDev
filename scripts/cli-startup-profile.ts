import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { runCheckedCommandSync } from "@simulatorlife/autodev-data/subprocess";

interface BenchmarkOptions {
    readonly command: string;
    readonly iterations: number;
}

const DEFAULT_COMMAND = "gateway";
const DEFAULT_ITERATIONS = 7;
const MAX_ITERATIONS = 30;
const COMMAND_NAME_PATTERN = /^[a-z][a-z0-9-]*$/u;

function parseOptions(arguments_: readonly string[]): BenchmarkOptions {
    const values = new Map<string, string>();
    for (const argument of arguments_) {
        if (!argument.startsWith("--")) {
            throw new Error("Usage: pnpm run bench:cli-startup -- --command=gateway --iterations=7");
        }
        const separator = argument.indexOf("=");
        if (separator === -1) {
            throw new Error("Usage: pnpm run bench:cli-startup -- --command=gateway --iterations=7");
        }
        values.set(argument.slice(2, separator), argument.slice(separator + 1));
    }
    for (const name of values.keys()) {
        if (name !== "command" && name !== "iterations") {
            throw new Error("Usage: pnpm run bench:cli-startup -- --command=gateway --iterations=7");
        }
    }

    const command = values.get("command") ?? DEFAULT_COMMAND;
    const iterations = Number(values.get("iterations") ?? DEFAULT_ITERATIONS);
    if (!COMMAND_NAME_PATTERN.test(command) || !Number.isSafeInteger(iterations) || iterations < 1 || iterations > MAX_ITERATIONS) {
        throw new RangeError("The CLI benchmark command or iteration count is outside its supported bounds.");
    }
    return { command, iterations };
}

function roundMilliseconds(value: number): number {
    return Number(value.toFixed(2));
}

function percentile(sorted: readonly number[], quantile: number): number {
    const index = Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1);
    const sample = sorted[index];
    if (sample === undefined) throw new Error("A performance summary requires at least one sample.");
    return roundMilliseconds(sample);
}

function main(): void {
    const { command, iterations } = parseOptions(process.argv.slice(2).filter((argument) => argument !== "--"));
    const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
    const cliEntry = path.join(repositoryRoot, "runtime/src/cli/autodev.ts");
    const samples: number[] = [];

    for (let iteration = 0; iteration < iterations; iteration += 1) {
        const started = performance.now();
        try {
            runCheckedCommandSync(process.execPath, [cliEntry, command, "--help"], {
                cwd: repositoryRoot,
                stdio: "ignore",
                timeoutMs: 30_000
            });
        } catch (error) {
            const reason = error instanceof Error ? error.message : "command failed";
            throw new Error(`CLI startup sample ${iteration + 1} failed: ${reason}`, { cause: error });
        }
        samples.push(performance.now() - started);
    }

    const sorted = [...samples].sort((left, right) => left - right);
    const minimum = sorted[0];
    const maximum = sorted.at(-1);
    if (minimum === undefined || maximum === undefined) {
        throw new Error("A performance summary requires at least one sample.");
    }
    process.stdout.write(
        JSON.stringify(
            {
                command: `${command} --help`,
                samples: samples.length,
                first_ms: roundMilliseconds(samples[0]!),
                min_ms: roundMilliseconds(minimum),
                median_ms: percentile(sorted, 0.5),
                p95_ms: percentile(sorted, 0.95),
                max_ms: roundMilliseconds(maximum)
            },
            null,
            2
        ) + "\n"
    );
}

main();
