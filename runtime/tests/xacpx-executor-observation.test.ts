import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { CommandProcessTree, type ProcessObservationFailureCause, startProcessTreeObserver } from "../src/mcp/command-process-tree.ts";
import type { ProcessRecord, ProcessSnapshotWait } from "../src/shared/os-observation.ts";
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
        assert.ok(events.some((event) => event.event === "observation_warning" && event.consecutiveFailures === 5 && event.cause === "unclassified"));
    } finally {
        timeout.abort();
        await Promise.allSettled([executor.close()]);
    }
});

const ROOT_PID = 424_244;

/**
A process tree whose host answers when the test decides, and that ends an
observation when its owner does.
*/
function slowHostTree(): {
    readonly tree: CommandProcessTree;
    readonly waits: ProcessSnapshotWait[];
    readonly answer: () => void;
} {
    const waits: ProcessSnapshotWait[] = [];
    let answer = (): void => {};
    const tree = new CommandProcessTree(ROOT_PID, {
        snapshot: (wait = {}) => {
            waits.push(wait);
            const pending = Promise.withResolvers<Map<number, ProcessRecord>>();
            answer = () => {
                pending.resolve(
                    new Map([
                        [process.pid, { parent: 1, group: process.pid, state: "S", started: "observer" }],
                        [ROOT_PID, { parent: process.pid, group: ROOT_PID, state: "S", started: "root" }]
                    ])
                );
            };
            wait.signal?.addEventListener("abort", () => {
                pending.reject(new Error("ended by its owner"));
            });
            return pending.promise;
        },
        signal: () => {},
        now: () => performance.now(),
        pause: delay
    });
    return {
        tree,
        waits,
        answer: () => {
            answer();
        }
    };
}

test("a process listing slower than one attempt is left to finish instead of being restarted", async () => {
    const { tree, waits, answer } = slowHostTree();
    const failures: ProcessObservationFailureCause[] = [];
    const late = Promise.withResolvers<void>();
    const recovered = Promise.withResolvers<number>();
    const observer = startProcessTreeObserver(tree, {
        intervalMs: 5,
        attemptMs: 20,
        maxConsecutiveFailures: 1000,
        isActive: () => waits.length === 0,
        onTransientFailure: (count, cause) => {
            failures.push(cause);
            if (count === 3) late.resolve();
        },
        onRecovered: recovered.resolve
    });
    try {
        await late.promise;
        answer();
        assert.ok((await recovered.promise) >= 3, "every period it was outstanding is reported as part of the gap");
        assert.equal(waits.length, 1, "one listing served the whole wait");
        assert.ok(failures.every((cause) => cause === "timeout"));
        assert.equal(observer.persistentlyFailed, false);
        assert.equal(tree.hasObservedRoot, true, "the late answer is still an observation");
    } finally {
        await observer.stop();
    }
});

test("an outstanding process listing fails closed at the budget of the attempts it replaces", async () => {
    const { tree, waits } = slowHostTree();
    const persistent = Promise.withResolvers<readonly [number, ProcessObservationFailureCause]>();
    const observer = startProcessTreeObserver(tree, {
        intervalMs: 5,
        attemptMs: 20,
        maxConsecutiveFailures: 3,
        isActive: () => waits.length === 0,
        onPersistentFailure: (count, cause) => {
            persistent.resolve([count, cause]);
        }
    });
    try {
        assert.deepEqual(await persistent.promise, [3, "timeout"]);
        assert.equal(waits.length, 1);
        assert.equal(waits[0]?.timeoutMs, 60);
        assert.equal(waits[0]?.signal?.aborted, true, "the listing is ended with the observation");
    } finally {
        await observer.stop();
    }
});

test("stopping the observer gives a listing in flight one ordinary attempt, not the whole budget", { timeout: 5000 }, async () => {
    const { tree, waits } = slowHostTree();
    const observer = startProcessTreeObserver(tree, {
        intervalMs: 5,
        attemptMs: 50,
        maxConsecutiveFailures: 1000,
        isActive: () => waits.length === 0
    });
    while (waits.length === 0) {
        await delay(5);
    }
    await observer.stop();
    assert.equal(waits[0]?.signal?.aborted, true);
    assert.equal(observer.persistentlyFailed, false, "an observation its owner ended is not a failure of the host");
});
