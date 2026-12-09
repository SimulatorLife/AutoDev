import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import test from "node:test";

import { superviseChild } from "../src/platform/mcp-gateway-service.ts";

/**
A stand-in for a Node child process. A real ChildProcess reports its lifecycle
through emitter events, so the fixture models the same notifications with the
standard EventTarget and adapts the emitter calls the supervisor makes.
*/
class FakeChildProcess extends EventTarget {
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    readonly signals: NodeJS.Signals[] = [];

    once(event: string, listener: (...arguments_: unknown[]) => void): this {
        const handler = (dispatched: Event): void => {
            listener(...((dispatched as CustomEvent<unknown[]>).detail ?? []));
        };
        this.addEventListener(event, handler, { once: true });
        return this;
    }

    emit(event: string, ...arguments_: unknown[]): boolean {
        return this.dispatchEvent(new CustomEvent(event, { detail: arguments_ }));
    }

    kill(signal: NodeJS.Signals): boolean {
        this.signals.push(signal);
        return true;
    }
}

test("service stop starts cleanup before the child exits and waits for settlement", async () => {
    const cleanupStarted = Promise.withResolvers<void>();
    const settleCleanup = Promise.withResolvers<void>();
    let cleanupCalls = 0;
    let isSettled = false;
    const child = new FakeChildProcess();
    const supervise = async (): Promise<number> => {
        const code = await superviseChild(child as unknown as ChildProcess, "fixture", async () => {
            cleanupCalls++;
            cleanupStarted.resolve();
            await settleCleanup.promise;
        });
        isSettled = true;
        return code;
    };
    const completion = supervise();
    try {
        process.emit("SIGTERM", "SIGTERM");
        await cleanupStarted.promise;
        assert.deepEqual(child.signals, ["SIGTERM"]);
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
