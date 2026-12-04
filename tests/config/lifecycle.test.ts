import assert from "node:assert/strict";
import test from "node:test";

import { createMacosServiceLifecycle } from "@simulatorlife/autodev-runtime/hooks";
import { type CommandResult, LaunchdClient, LaunchdError } from "@simulatorlife/autodev-runtime/platform/launchd";

test("macOS lifecycle uses typed launchd operations without shell interpolation", () => {
    const calls: string[][] = [];
    // launchd's bootout is asynchronous: the label stays printable for one more
    // poll after the command returns.
    let isLoaded = true;
    let unloadPolls = 0;
    const runner = (_command: string, arguments_: string[]): CommandResult => {
        calls.push(arguments_);
        if (arguments_[0] === "bootout") {
            unloadPolls = 1;
            return { stdout: "", stderr: "", status: 0 };
        }
        if (arguments_[0] === "bootstrap") {
            isLoaded = true;
            return { stdout: "", stderr: "", status: 0 };
        }
        if (arguments_[0] === "print") {
            if (unloadPolls > 0) {
                unloadPolls -= 1;
                if (unloadPolls === 0) isLoaded = false;
                return { stdout: "gui/501/com.autodev.router", stderr: "", status: 0 };
            }
            return isLoaded ? { stdout: "gui/501/com.autodev.router", stderr: "", status: 0 } : { stdout: "", stderr: "not loaded", status: 1 };
        }
        return { stdout: "", stderr: "", status: 0 };
    };
    const sleeps: number[] = [];
    const client = new LaunchdClient({
        runner,
        uid: 501,
        sleep: (ms) => {
            sleeps.push(ms);
        }
    });
    const lifecycle = createMacosServiceLifecycle(client);
    const service = { label: "com.autodev.router", plist: "/tmp/router.plist" };
    lifecycle.bootstrap(service);
    lifecycle.restart(service);
    assert.equal(lifecycle.isHealthy(service), true);
    assert.deepEqual(calls, [
        ["print", "gui/501/com.autodev.router"],
        ["bootout", "gui/501/com.autodev.router"],
        ["print", "gui/501/com.autodev.router"],
        ["print", "gui/501/com.autodev.router"],
        ["bootstrap", "gui/501", "/tmp/router.plist"],
        ["print", "gui/501/com.autodev.router"],
        ["kickstart", "-k", "gui/501/com.autodev.router"],
        ["print", "gui/501/com.autodev.router"],
        ["print", "gui/501/com.autodev.router"]
    ]);
    assert.deepEqual(sleeps, [100]);
});

test("bootout throws when the job is still loaded after the bounded wait, so no caller bootstraps over it", () => {
    const calls: string[][] = [];
    const runner = (_command: string, arguments_: string[]): CommandResult => {
        calls.push(arguments_);
        return {
            stdout: arguments_[0] === "print" ? "gui/501/com.autodev.router" : "",
            stderr: "",
            status: 0
        };
    };
    const sleeps: number[] = [];
    const client = new LaunchdClient({
        runner,
        uid: 501,
        unloadAttempts: 3,
        unloadDelayMs: 25,
        sleep: (ms) => {
            sleeps.push(ms);
        }
    });
    assert.throws(
        () => client.bootout("com.autodev.router"),
        (error: unknown) => {
            assert.equal(error instanceof LaunchdError, true);
            assert.match((error as Error).message, /gui\/501\/com\.autodev\.router was still loaded 75ms after bootout/u);
            return true;
        }
    );
    assert.deepEqual(sleeps, [25, 25, 25]);
    assert.equal(calls.filter((arguments_) => arguments_[0] === "bootout").length, 1, "bootout is issued once and then polled for completion");
});

test("bootout of a job that is not loaded is a no-op", () => {
    const calls: string[][] = [];
    const client = new LaunchdClient({
        runner: (_command, arguments_) => {
            calls.push(arguments_);
            return { stdout: "", stderr: "Could not find service", status: 113 };
        },
        uid: 501
    });
    client.bootout("com.autodev.router");
    assert.deepEqual(calls, [["print", "gui/501/com.autodev.router"]]);
});

test("launchd failures preserve structured command evidence", () => {
    const client = new LaunchdClient({
        runner: () => ({ stdout: "", stderr: "denied", status: 1 }),
        uid: 501
    });
    assert.throws(
        () => client.bootstrap("/tmp/router.plist"),
        (error: unknown) => {
            assert.equal(error instanceof LaunchdError, true);
            assert.equal((error as LaunchdError).result?.stderr, "denied");
            return true;
        }
    );
});
