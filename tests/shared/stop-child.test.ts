import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { didStopChild } from "@simulatorlife/autodev-runtime/shared/bounded-wait";

class ErrorOnSignalChild extends ChildProcess {
    private readonly doesExitOnKill: boolean;
    readonly signals: NodeJS.Signals[] = [];

    constructor(doesExitOnKill: boolean) {
        super();
        this.doesExitOnKill = doesExitOnKill;
    }

    override kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
        assert.ok(typeof signal === "string");
        this.signals.push(signal);
        if (signal === "SIGKILL" && this.doesExitOnKill) {
            this.signalCode = signal;
            this.emit("exit", null, signal);
            return true;
        }
        this.emit("error", new Error("signal could not be delivered"));
        return false;
    }
}

for (const doesExit of [false, true]) {
    test(`a signal error is not child exit evidence, even when the subsequent kill ${doesExit ? "succeeds" : "also fails"}`, async () => {
        const child = new ErrorOnSignalChild(doesExit);
        // Keep the fixture event loop alive while the helper's non-ref'ed deadline expires.
        const [stopped] = await Promise.all([didStopChild(child, { termGraceMs: 5, killGraceMs: 5 }), delay(30)]);
        assert.equal(stopped, doesExit);
        assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
        assert.equal(child.signalCode, doesExit ? "SIGKILL" : null);
        assert.equal(child.listenerCount("exit"), 0);
        assert.equal(child.listenerCount("error"), 0);
    });
}

test("a graceful exit during the passive wait needs no signal", async () => {
    const child = new ErrorOnSignalChild(false);
    const gracefulExit = async (): Promise<void> => {
        await delay(5);
        child.exitCode = 0;
        child.emit("exit", 0, null);
    };
    const [stopped] = await Promise.all([didStopChild(child, { gracefulExitMs: 50, termGraceMs: 5, killGraceMs: 5 }), gracefulExit()]);
    assert.equal(stopped, true);
    assert.deepEqual(child.signals, []);
    assert.equal(child.listenerCount("exit"), 0);
    assert.equal(child.listenerCount("error"), 0);
});
