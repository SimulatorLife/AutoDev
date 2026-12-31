import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { formatBoundedLogTailCoverageNote } from "@simulatorlife/autodev-data/files";
import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import {
    createDefaultRouterEnsureDependencies,
    resolveRouterEnsureOptions,
    type RouterEnsureDependencies,
    type RouterEnsureOptions,
    type RouterEnsureResult,
    runRouterEnsure
} from "@simulatorlife/autodev-runtime/platform";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

import { reportNativeSession } from "./native-session.ts";

export function runRepositoryBootstrapSync(cwd = process.cwd()): number {
    const sourceRoot = resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);
    const scriptCandidates = [
        path.join(process.env.HOME ?? homedir(), ".local", "bin", "autodev-bootstrap"),
        path.join(sourceRoot, "scripts", "bootstrap-repo-exclusions.sh")
    ];
    for (const script of scriptCandidates) {
        if (existsSync(script)) {
            return runCommandSync(script, [cwd], { stdio: "ignore" }).status === 0 ? 0 : 1;
        }
    }
    return 0;
}

export interface SessionStartRunner {
    runRouterEnsure(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions): Promise<RouterEnsureResult>;
    runRepoBootstrap?(cwd: string): Promise<number>;
    observeNativeSession?(input: string, observedAt: number): Promise<void>;
}

export const defaultSessionStartRunner: SessionStartRunner = {
    runRouterEnsure,
    observeNativeSession: (input, observedAt) => reportNativeSession(input, "start", observedAt),
    runRepoBootstrap: (cwd: string) => Promise.resolve(runRepositoryBootstrapSync(cwd))
};

export function createSessionStart(runner: SessionStartRunner = defaultSessionStartRunner): (input?: Buffer | string) => Promise<number> {
    return async function runSessionStart(input = readFileSync(0)): Promise<number> {
        const observedAt = Date.now();
        const options = resolveRouterEnsureOptions(process.env, process.pid);
        const dependencies = createDefaultRouterEnsureDependencies(options);
        const result = await runner.runRouterEnsure(dependencies, options);
        if (result.message && result.exitCode !== 0) process.stderr.write(`${result.message}\n`);
        const coverageNote = result.logTailCoverage ? formatBoundedLogTailCoverageNote(result.logTailCoverage) : null;
        if (coverageNote) process.stderr.write(`${coverageNote}\n`);
        if (result.logTail && result.logTail.length > 0) {
            for (const line of result.logTail) process.stderr.write(`${line}\n`);
        }
        if (result.exitCode === 0 && runner.observeNativeSession) {
            await runner.observeNativeSession(input.toString(), observedAt);
        }
        if (result.exitCode === 0 && runner.runRepoBootstrap) {
            await runner.runRepoBootstrap(process.cwd());
        }
        return result.exitCode;
    };
}

export const runSessionStart: (input?: Buffer | string) => Promise<number> = createSessionStart();

function setExitCode(exitCode: number): void {
    process.exitCode = exitCode;
}

if (isEntryPoint(import.meta.url)) {
    setExitCode(await runSessionStart());
}
