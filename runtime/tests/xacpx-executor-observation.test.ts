import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { CommandProcessTree } from "../src/mcp/command-process-tree.ts";
import { ExecutorCleanupFailure, startExecutor } from "../src/xacpx/executor-supervisor.ts";

test("[host] an ACP executor stops further work when process observation becomes persistently uncertain", { timeout: 20_000 }, async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-observation-failure-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const diagnosticPath = path.join(root, "diagnostics");
    const diagnostics = openSync(diagnosticPath, "w", 0o600);
    t.after(() => closeSync(diagnostics));
    const executor = await startExecutor(
        {
            program: process.execPath,
            programArgs: [],
            args: ["-e", "setInterval(() => {}, 1000)"],
            env: {},
            cwd: root,
            command: "fixture",
            provider: "fixture",
            routingProvider: "fixture"
        },
        { diagnostics }
    );
    const originalObserve = CommandProcessTree.prototype.observe;
    let failures = 0;
    t.mock.method(CommandProcessTree.prototype, "observe", function (this: CommandProcessTree) {
        if (failures < 5) {
            failures += 1;
            return Promise.reject(new Error("fixture unavailable process snapshot"));
        }
        return originalObserve.call(this);
    });
    const timeout = new AbortController();
    try {
        const waitForExit = async () => {
            await executor.exited;
            return true;
        };
        const didExit = await Promise.race([waitForExit(), delay(8000, false, { signal: timeout.signal })]);
        assert.equal(failures, 5);
        assert.equal(didExit, true, "the executor must not keep running after the observation failure has made cleanup uncertain");
        await assert.rejects(executor.close(), (error: unknown) => error instanceof ExecutorCleanupFailure && error.reason === "observation_failed");
        assert.equal(executor.isAlive(), false);
        const events = readFileSync(diagnosticPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assert.ok(events.some((event) => event.event === "observation_warning" && event.consecutiveFailures === 5));
    } finally {
        timeout.abort();
        await Promise.allSettled([executor.close()]);
    }
});
