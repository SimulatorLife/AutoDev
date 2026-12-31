import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { type CommandResult, LaunchdClient, LaunchdError } from "@simulatorlife/autodev-runtime/platform/launchd";

test("launchd operations are typed argv, and bootout waits for the unload before a bootstrap", () => {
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
    client.bootout("com.autodev.router");
    client.bootstrap("/tmp/router.plist");
    client.start("com.autodev.router");
    client.kickstart("com.autodev.router");
    assert.deepEqual(calls, [
        ["print", "gui/501/com.autodev.router"],
        ["bootout", "gui/501/com.autodev.router"],
        ["print", "gui/501/com.autodev.router"],
        ["print", "gui/501/com.autodev.router"],
        ["bootstrap", "gui/501", "/tmp/router.plist"],
        ["kickstart", "gui/501/com.autodev.router"],
        ["kickstart", "-k", "gui/501/com.autodev.router"]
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

test("an installation never unloads or disables a job that another home's launch agent started", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-launchd-home-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const plist = (home: string) => path.join(root, home, "Library", "LaunchAgents", "com.autodev.router.plist");
    for (const home of ["mine", "theirs"]) {
        mkdirSync(path.dirname(plist(home)), { recursive: true });
        writeFileSync(plist(home), "");
    }
    const unload = (loadedFrom: string, action: "bootout" | "disable", isRunning = false) => {
        let isLoaded = true;
        const changes: string[] = [];
        const client = new LaunchdClient({
            runner: (_command, [verb = ""]) => {
                if (verb !== "print") changes.push(verb);
                if (verb === "bootout") isLoaded = false;
                return {
                    stdout: `gui/501/com.autodev.router = {\n\tpath = ${loadedFrom}\n${isRunning ? "\tpid = 42\n" : ""}}`,
                    stderr: "",
                    status: verb !== "print" || isLoaded ? 0 : 113
                };
            },
            uid: 501,
            home: path.join(root, "mine")
        });
        client[action]("com.autodev.router");
        return changes;
    };
    for (const action of ["bootout", "disable"] as const) {
        assert.throws(() => unload(plist("theirs"), action), /belongs to another installation .*theirs.*left running/u);
        assert.deepEqual(unload(plist("mine"), action), [action]);
        assert.deepEqual(unload(plist("mine"), action, true), [action]);
        assert.deepEqual(unload(plist("removed"), action), [action], "a stopped job whose home is gone belongs to nobody");
        assert.throws(() => unload(plist("removed"), action, true), /removed.*left running/u, "its process outlives a deleted launch agent");
        assert.throws(() => unload("(unknown)", action, true), /unreadable launch agent.*left running/u);
    }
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
