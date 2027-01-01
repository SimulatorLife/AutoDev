import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import test from "node:test";

import { CLEANUP_BUDGET_MS, CommandProcessLedger } from "../src/mcp/command-process-ledger.ts";
import { CommandProcessTree, didReleaseObservedExecutor, observeExecutorGate } from "../src/mcp/command-process-tree.ts";
import { encodeExecutorLaunch, observedExecutorGate } from "../src/mcp/executor-gate.ts";
import { parsePosixProcessSnapshot, type ProcessRecord } from "../src/shared/os-observation.ts";

const BROKER = "10 1 10 S broker-start";
const ROOT = "20 10 20 S root-start";

function snapshot(...rows: string[]) {
    return parsePosixProcessSnapshot([BROKER, ...rows].join("\n"), 10);
}

test("a malformed or incomplete process snapshot cannot prove cleanup", () => {
    assert.throws(() => snapshot("invalid row"), /Invalid host process snapshot/u);
    assert.throws(() => snapshot(ROOT, ROOT), /Invalid host process snapshot/u);
    assert.throws(() => parsePosixProcessSnapshot(ROOT, 10), /Host process snapshot is unavailable/u);
});

test("zombie ancestry and reparented descendants remain discoverable without signaling zombies", () => {
    const ledger = new CommandProcessLedger();
    const first = ledger.observe(snapshot(ROOT, "21 20 21 Z zombie-start", "22 21 22 S child-start"), 20, 10, false);
    assert.deepEqual(
        first.map((node) => node.pid),
        [20, 22]
    );
    assert.equal(first[1]?.depth, 2);
    const later = ledger.observe(snapshot("22 1 22 S child-start", "23 22 23 S grandchild-start"), 20, 10, true);
    assert.deepEqual(
        later.map((node) => node.pid),
        [22, 23]
    );
});

test("an anchored independent root group recovers previously unobserved orphans", () => {
    const ledger = new CommandProcessLedger();
    ledger.observe(snapshot(ROOT, "21 20 20 S child-start"), 20, 10, false);
    const later = ledger.observe(
        snapshot("21 1 20 S child-start", "22 1 20 S orphan-start", "23 22 23 S detached-start", "99 1 99 S unrelated-start"),
        20,
        10,
        true
    );
    assert.deepEqual(
        later.map((node) => node.pid),
        [21, 22, 23]
    );
});

test("a disappeared group or reused PID cannot establish new ownership", () => {
    const ledger = new CommandProcessLedger();
    ledger.observe(snapshot(ROOT, "21 20 20 S child-start"), 20, 10, false);
    assert.deepEqual(ledger.observe(snapshot(), 20, 10, true), []);
    assert.deepEqual(ledger.observe(snapshot("20 1 20 S unrelated-root", "21 20 20 S reused-pid"), 20, 10, true), []);
    const reused = new CommandProcessLedger();
    reused.observe(snapshot(ROOT, "21 20 21 S child-start"), 20, 10, false);
    assert.deepEqual(reused.observe(snapshot("21 1 21 S reused-pid"), 20, 10, true), []);
});

function cleanupFixture() {
    const root = process.pid + 100;
    const child = root + 1;
    const unrelated = root + 2;
    const record = (parent: number, group: number, started: string): ProcessRecord => ({
        parent,
        group,
        started,
        state: "S"
    });
    const processes = new Map([
        [process.pid, record(1, process.pid, "broker")],
        [root, record(process.pid, root, "root")],
        [child, record(root, child, "child")],
        [unrelated, record(1, unrelated, "unrelated")]
    ]);
    const signals: [number, NodeJS.Signals][] = [];
    let time = 0;
    let snapshots = 0;
    let onPause = () => {
        time += CLEANUP_BUDGET_MS + 1000;
    };
    let onSnapshot = () => {};
    const tree = new CommandProcessTree(root, {
        snapshot: async () => {
            snapshots++;
            onSnapshot();
            return new Map(processes);
        },
        signal: (pid, signal) => {
            signals.push([pid, signal]);
            if (signal === "SIGKILL") processes.delete(pid);
        },
        now: () => time,
        pause: async () => {
            onPause();
        }
    });
    return {
        tree,
        root,
        child,
        unrelated,
        processes,
        signals,
        snapshots: () => snapshots,
        setPause: (callback: () => void) => {
            onPause = callback;
        },
        setSnapshot: (callback: () => void) => {
            onSnapshot = callback;
        },
        exhaustBudget: () => {
            time += CLEANUP_BUDGET_MS + 1000;
        },
        record
    };
}

test("cleanup budget exhaustion still terminates freshly verified frozen descendants", async () => {
    const fixture = cleanupFixture();
    await assert.rejects(fixture.tree.terminate(), /observation budget/u);
    assert.deepEqual(fixture.signals, [
        [fixture.root, "SIGSTOP"],
        [fixture.child, "SIGSTOP"],
        [fixture.child, "SIGKILL"],
        [fixture.root, "SIGKILL"]
    ]);
    assert.equal(fixture.processes.has(fixture.root), false);
    assert.equal(fixture.processes.has(fixture.child), false);
    assert.equal(fixture.processes.has(fixture.unrelated), true);
    assert.equal(fixture.snapshots(), 3);
});

test("emergency cleanup never signals a reused frozen PID", async () => {
    const fixture = cleanupFixture();
    fixture.setPause(() => {
        fixture.processes.delete(fixture.root);
        fixture.processes.set(fixture.child, fixture.record(1, fixture.child, "replacement"));
        fixture.tree.markRootExited();
        fixture.exhaustBudget();
    });
    await assert.rejects(fixture.tree.terminate(), /observation budget/u);
    assert.deepEqual(fixture.signals, [
        [fixture.root, "SIGSTOP"],
        [fixture.child, "SIGSTOP"]
    ]);
    assert.equal(fixture.processes.get(fixture.child)?.started, "replacement");
});

test("a failed emergency snapshot retains uncertainty without signaling stale PIDs", async () => {
    const fixture = cleanupFixture();
    fixture.setSnapshot(() => {
        if (fixture.snapshots() > 1) throw new Error("host observation unavailable");
    });
    await assert.rejects(fixture.tree.terminate(), /observation budget/u);
    assert.deepEqual(fixture.signals, [
        [fixture.root, "SIGSTOP"],
        [fixture.child, "SIGSTOP"]
    ]);
    assert.equal(fixture.snapshots(), 2);
});

test("cleanup verifies a slow-to-exit process beyond the initial freeze rounds", async () => {
    const root = process.pid + 100;
    const unrelated = root + 1;
    const processes = new Map<number, ProcessRecord>([
        [process.pid, { parent: 1, group: process.pid, state: "S", started: "broker" }],
        [root, { parent: process.pid, group: root, state: "S", started: "root" }],
        [unrelated, { parent: 1, group: unrelated, state: "S", started: "unrelated" }]
    ]);
    let time = 0;
    let killAt: number | undefined;
    const tree = new CommandProcessTree(root, {
        snapshot: async () => new Map(processes),
        signal: (pid, signal) => {
            assert.equal(pid, root);
            if (signal === "SIGKILL") killAt ??= time;
        },
        now: () => time,
        pause: async (milliseconds) => {
            time += milliseconds;
            if (killAt !== undefined && time - killAt >= 500) processes.delete(root);
        }
    });
    await tree.terminate();
    assert.equal(tree.hasObservedRoot, true);
    assert.equal(processes.has(root), false);
    assert.equal(processes.has(unrelated), true);
    assert.ok(time >= 500 && time < 5000);
});

test("in-flight snapshot preserves root ownership evidence after child exit", async () => {
    const root = process.pid + 100;
    const pending = Promise.withResolvers<Map<number, ProcessRecord>>();
    const tree = new CommandProcessTree(root, {
        snapshot: () => pending.promise,
        signal: () => assert.fail("observation must not signal"),
        now: () => 0,
        pause: async () => {}
    });
    const observing = tree.observe();
    tree.markRootExited();
    pending.resolve(
        new Map([
            [process.pid, { parent: 1, group: process.pid, state: "S", started: "broker" }],
            [root, { parent: process.pid, group: root, state: "Z", started: "root" }]
        ])
    );
    assert.deepEqual(await observing, []);
    assert.equal(tree.hasObservedRoot, true);
});

test("pre-release observation retries are bounded and cancellation prevents launch", async () => {
    const fixture = cleanupFixture();
    fixture.setSnapshot(() => {
        if (fixture.snapshots() < 3) throw new Error("fixture snapshot unavailable");
    });
    await observeExecutorGate(fixture.tree, () => true);
    assert.equal(fixture.snapshots(), 3);
    assert.equal(fixture.tree.hasObservedIndependentRoot, true);
    const failed = cleanupFixture();
    failed.setSnapshot(() => {
        throw new Error("fixture snapshot unavailable");
    });
    await assert.rejects(
        observeExecutorGate(failed.tree, () => true),
        /could not establish process ownership/u
    );
    assert.equal(failed.snapshots(), 3);
    const cancelled = cleanupFixture();
    await observeExecutorGate(cancelled.tree, () => false);
    assert.equal(cancelled.snapshots(), 0);
});

test(
    "a launched program and its children run below the services' priority",
    { timeout: 10_000, skip: typeof process.execve !== "function" },
    async () => {
        const gate = observedExecutorGate();
        const child = spawn(gate.program, gate.args, { env: gate.env, stdio: ["ignore", "pipe", "inherit", "pipe"] });
        let stdout = "";
        child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
        });
        const closed = once(child, "close");
        const report = "process.stdout.write(require('node:os').getPriority() + ' ')";
        (child.stdio[3] as Writable).end(
            encodeExecutorLaunch({
                program: process.execPath,
                args: [
                    "-e",
                    `${report}; require('node:child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(report)}], { stdio: 'inherit' })`
                ],
                env: {}
            })
        );
        await closed;
        const expected = Math.max(os.getPriority(), os.constants.priority.PRIORITY_BELOW_NORMAL);
        assert.deepEqual(stdout.trim().split(" ").map(Number), [expected, expected]);
    }
);

test(
    "[host] real private launch gate preserves observed PID, exact argv and environment",
    {
        timeout: 10_000,
        skip: typeof process.execve !== "function"
    },
    async () => {
        const gate = observedExecutorGate();
        const child = spawn(gate.program, gate.args, {
            env: gate.env,
            detached: true,
            stdio: ["ignore", "pipe", "pipe", "pipe", "ignore"]
        });
        const tree = new CommandProcessTree(child.pid);
        let stdout = "";
        let stderr = "";
        child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
        });
        child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
        });
        child.stdio[3]!.on("error", () => {});
        const closed = once(child, "close");
        child.once("exit", () => tree.markRootExited());
        try {
            await observeExecutorGate(tree, () => child.exitCode === null && child.signalCode === null);
            assert.equal(tree.hasObservedIndependentRoot, true);
            assert.ok(tree.observedIdentities.rootStart);
            assert.equal(stdout, "");
            const payload = encodeExecutorLaunch({
                program: process.execPath,
                args: [
                    "-e",
                    "process.stdout.write(JSON.stringify({pid:process.pid, value:process.env.FIXTURE, argv:process.argv.slice(1)}))",
                    "--",
                    "literal $argument"
                ],
                env: { FIXTURE: "gate fixture" }
            });
            assert.equal(
                didReleaseObservedExecutor(
                    child,
                    tree,
                    payload,
                    () => false,
                    () => assert.fail("cancelled gate released")
                ),
                false
            );
            let isReleased = false;
            assert.equal(
                didReleaseObservedExecutor(
                    child,
                    tree,
                    payload,
                    () => true,
                    () => {
                        isReleased = true;
                    }
                ),
                true
            );
            assert.equal(isReleased, true);
            const [code, signal] = await closed;
            assert.equal(code, 0, stderr);
            assert.equal(signal, null);
            assert.deepEqual(JSON.parse(stdout), {
                pid: child.pid,
                value: "gate fixture",
                argv: ["literal $argument"]
            });
            await tree.terminate();
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await closed;
        }
    }
);

test(
    "[host] private launch gate preserves redirected file output and ignored stderr",
    { timeout: 10_000, skip: typeof process.execve !== "function" },
    async () => {
        const directory = mkdtempSync(path.join(tmpdir(), "executor-gate-"));
        const output = path.join(directory, "stdout");
        const fd = openSync(output, "w");
        const gate = observedExecutorGate();
        const child = spawn(gate.program, gate.args, {
            env: gate.env,
            detached: true,
            stdio: ["ignore", fd, "ignore", "pipe"]
        });
        closeSync(fd);
        const tree = new CommandProcessTree(child.pid);
        child.stdio[3]!.on("error", () => {});
        const closed = once(child, "close");
        child.once("exit", () => tree.markRootExited());
        try {
            await observeExecutorGate(tree, () => child.exitCode === null && child.signalCode === null);
            assert.equal(tree.hasObservedIndependentRoot, true);
            assert.equal(
                didReleaseObservedExecutor(
                    child,
                    tree,
                    encodeExecutorLaunch({
                        program: process.execPath,
                        args: ["-e", "process.stdout.write(String(process.pid)); process.stderr.write('ignored')"],
                        env: {}
                    }),
                    () => true,
                    () => {}
                ),
                true
            );
            assert.deepEqual(await closed, [0, null]);
            assert.equal(readFileSync(output, "utf8"), String(child.pid));
            await tree.terminate();
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await closed;
            rmSync(directory, { recursive: true, force: true });
        }
    }
);

test(
    "[host] closing an unreleased or incomplete private launch gate never executes a payload",
    {
        timeout: 10_000,
        skip: typeof process.execve !== "function"
    },
    async () => {
        for (const incomplete of [false, true]) {
            const gate = observedExecutorGate();
            const child = spawn(gate.program, gate.args, {
                env: gate.env,
                detached: true,
                stdio: ["ignore", "pipe", "pipe", "pipe"]
            });
            let stdout = "";
            child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
                stdout += chunk;
            });
            child.stderr!.resume();
            const closed = once(child, "close");
            try {
                const tree = new CommandProcessTree(child.pid);
                await observeExecutorGate(tree, () => child.exitCode === null && child.signalCode === null);
                const channel = child.stdio[3];
                assert.ok(channel && "end" in channel);
                channel.on("error", () => {});
                if (incomplete) {
                    const payload = encodeExecutorLaunch({
                        program: "/bin/echo",
                        args: ["MUST NOT RUN"],
                        env: {}
                    });
                    channel.end(payload.slice(0, -1));
                } else channel.end();
                const [code] = await closed;
                assert.equal(code, incomplete ? 126 : 0);
                assert.equal(stdout, "");
            } finally {
                if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
                await closed;
            }
        }
    }
);

test("an observed root disappearing before its first child observation cannot certify an unanchored surviving group", async () => {
    const fixture = cleanupFixture();
    fixture.processes.delete(fixture.child);
    await fixture.tree.observe();
    assert.equal(fixture.tree.hasObservedIndependentRoot, true);
    fixture.tree.markRootExited();
    fixture.processes.delete(fixture.root);
    fixture.processes.set(fixture.child, fixture.record(1, fixture.root, "unseen-or-reused"));
    await assert.rejects(fixture.tree.terminate(), /Unanchored executor group members/u);
    assert.deepEqual(fixture.signals, []);
    assert.equal(fixture.processes.has(fixture.child), true);
    assert.equal(fixture.processes.has(fixture.unrelated), true);
});
