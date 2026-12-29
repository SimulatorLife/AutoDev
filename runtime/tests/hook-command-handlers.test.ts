import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { RouterEnsureDependencies, RouterEnsureOptions, RouterEnsureResult } from "@simulatorlife/autodev-runtime/platform/router-ensure";

import { createSessionStart, runRepositoryBootstrapSync } from "../src/hooks/session-start.ts";

function withCodexHome<T>(callback: (home: string) => T): T {
    const previous = process.env.CODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "autodev-hooks-"));
    process.env.CODEX_HOME = home;
    try {
        return callback(home);
    } finally {
        if (previous === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previous;
        rmSync(home, { recursive: true, force: true });
    }
}

test("session-start delegates the typed ensure runner and preserves a healthy status", async () =>
    withCodexHome(async (home) => {
        const seen: { deps: RouterEnsureDependencies; options: RouterEnsureOptions }[] = [];
        const runner = {
            async runRouterEnsure(dependencies: RouterEnsureDependencies, options: RouterEnsureOptions): Promise<RouterEnsureResult> {
                seen.push({ deps: dependencies, options });
                return { status: "healthy-launchd", exitCode: 0 };
            }
        };
        const run = createSessionStart(runner);
        assert.equal(await run(Buffer.from('{"event":"start"}')), 0);
        assert.equal(seen.length, 1);
        assert.equal(seen[0]?.options.paths.codexHome, home);
    }));

test("session-start runs repository bootstrap on successful startup", async () => {
    let bootstrappedCwd = "";
    const runner = {
        async runRouterEnsure(): Promise<RouterEnsureResult> {
            return { status: "healthy-launchd", exitCode: 0 };
        },
        async runRepoBootstrap(cwd: string): Promise<number> {
            bootstrappedCwd = cwd;
            return 0;
        }
    };
    const run = createSessionStart(runner);
    assert.equal(await run(Buffer.from("{}")), 0);
    assert.equal(bootstrappedCwd, process.cwd());
});

test("session-start surfaces the typed exit code from the ensure runner", async () => {
    const runner = {
        async runRouterEnsure(): Promise<RouterEnsureResult> {
            return { status: "launchd-failed", exitCode: 1, message: "launchd down" };
        }
    };
    const run = createSessionStart(runner);
    assert.equal(await run(Buffer.from("{}")), 1);
});

test("session-start reports partial bounded Router tail coverage before printing its lines", async () => {
    const runner = {
        async runRouterEnsure(): Promise<RouterEnsureResult> {
            return {
                status: "fallback-failed",
                exitCode: 1,
                message: "Codex model router fallback failed to start.",
                logTail: ["row-25-kkkk"],
                logTailCoverage: {
                    status: "partial",
                    fileBytes: 40_351,
                    startOffset: 23_967,
                    endOffset: 40_351,
                    scannedBytes: 16_384,
                    droppedLines: 0,
                    reasons: ["byte_budget", "partial_first_line_omitted"]
                }
            };
        }
    };
    let stderr = "";
    const originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
        stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
    }) as typeof process.stderr.write;

    try {
        const run = createSessionStart(runner);
        assert.equal(await run(Buffer.from("{}")), 1);
    } finally {
        process.stderr.write = originalWrite;
    }

    assert.match(stderr, /Codex model router fallback failed to start\./u);
    assert.match(stderr, /\(log tail partial: byte_budget, partial_first_line_omitted; scanned 16384\/40351 bytes\)/u);
    assert.ok(stderr.indexOf("log tail partial") < stderr.indexOf("row-25-kkkk"));
});

test("runRepositoryBootstrapSync resolves repository bootstrap directly through resolveRuntimeSourceRoot", () => {
    const previousHome = process.env.HOME;
    const previousRepositoryRoot = process.env.AUTODEV_REPO_ROOT;
    const sandbox = mkdtempSync(join(tmpdir(), "autodev-bootstrap-root-"));
    try {
        mkdirSync(join(sandbox, "scripts"), { recursive: true });
        const scriptPath = join(sandbox, "scripts", "bootstrap-repo-exclusions.sh");
        writeFileSync(scriptPath, "#!/bin/sh\nexit 0\n");
        chmodSync(scriptPath, 0o755);
        process.env.HOME = sandbox;
        process.env.AUTODEV_REPO_ROOT = sandbox;
        assert.equal(runRepositoryBootstrapSync(sandbox), 0);
    } finally {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
        if (previousRepositoryRoot === undefined) delete process.env.AUTODEV_REPO_ROOT;
        else process.env.AUTODEV_REPO_ROOT = previousRepositoryRoot;
        rmSync(sandbox, { recursive: true, force: true });
    }
});
