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

test("session-start ensures the code graph after a successful startup", async () => {
    let ensuredCwd = "";
    const runner = {
        async runRouterEnsure(): Promise<RouterEnsureResult> {
            return { status: "healthy-launchd", exitCode: 0 };
        },
        async ensureCodeGraph(cwd: string): Promise<void> {
            ensuredCwd = cwd;
        }
    };
    assert.equal(await createSessionStart(runner)(Buffer.from("{}")), 0);
    assert.equal(ensuredCwd, process.cwd());
});

test("session-start skips the code graph when the router is not healthy", async () => {
    let isEnsured = false;
    const runner = {
        async runRouterEnsure(): Promise<RouterEnsureResult> {
            return { status: "launchd-failed", exitCode: 1 };
        },
        async ensureCodeGraph(): Promise<void> {
            isEnsured = true;
        }
    };
    assert.equal(await createSessionStart(runner)(Buffer.from("{}")), 1);
    assert.equal(isEnsured, false);
});

test("a code graph failure does not fail the session", async () => {
    const runner = {
        async runRouterEnsure(): Promise<RouterEnsureResult> {
            return { status: "healthy-launchd", exitCode: 0 };
        },
        async ensureCodeGraph(): Promise<void> {
            throw new Error("spawn failed");
        }
    };
    assert.equal(await createSessionStart(runner)(Buffer.from("{}")), 0);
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
