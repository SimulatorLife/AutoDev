import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import test from "node:test";

import { superviseChild } from "../src/platform/mcp-gateway-service.ts";

test("service stop starts cleanup before the child exits and waits for settlement", async () => {
    const cleanupStarted = Promise.withResolvers<void>();
    const settleCleanup = Promise.withResolvers<void>();
    let cleanupCalls = 0;
    let isSettled = false;
    const signals: NodeJS.Signals[] = [];
    const child = Object.assign(new EventEmitter(), {
        exitCode: null,
        signalCode: null,
        kill(signal: NodeJS.Signals) {
            signals.push(signal);
            return true;
        }
    });
    const completion = superviseChild(child as unknown as ChildProcess, "fixture", async () => {
        cleanupCalls++;
        cleanupStarted.resolve();
        await settleCleanup.promise;
    }).then((code) => {
        isSettled = true;
        return code;
    });
    try {
        process.emit("SIGTERM", "SIGTERM");
        await cleanupStarted.promise;
        assert.deepEqual(signals, ["SIGTERM"]);
        assert.equal(isSettled, false);
        // A second stop signal while the child or cleanup is pending must
        // not start another cleanup or restore default termination behavior.
        process.emit("SIGTERM", "SIGTERM");
        assert.equal(cleanupCalls, 1);
        child.emit("exit", 0);
        await Promise.resolve();
        assert.equal(isSettled, false);
        settleCleanup.resolve();
        assert.equal(await completion, 0);
        assert.equal(cleanupCalls, 1);
    } finally {
        child.emit("exit", 0);
        settleCleanup.resolve();
        await completion;
    }
});
