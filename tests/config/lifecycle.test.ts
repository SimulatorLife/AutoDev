import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { type CommandResult, LaunchdClient, LaunchdError, launchdReplacementPid } from "@simulatorlife/autodev-runtime/platform/launchd";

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

test("replacement requires a safe single PID or explicitly stopped launchd evidence", () => {
    assert.equal(launchdReplacementPid("\tstate = running\n\tpid = 4242\n", "fixture"), 4242);
    assert.equal(launchdReplacementPid("\tactive count = 0\n\tstate = not running\n", "fixture"), null);
    const spaced = "gui/501/fixture = {\n    state = running\n    endpoints = {\n        pid = 9999\n    }\n    pid = 4242\n}";
    assert.equal(launchdReplacementPid(spaced, "fixture"), 4242);
    for (const output of [
        "",
        "\tstate = running\n",
        "\tpid = 1\n",
        "\tpid = 4242\n\tpid = 4243\n",
        "\tactive count = 0\n\tstate = not running\n\tpid = invalid\n",
        "\t\tstate = not running\n\t\tactive count = 0\n",
        "\tstate = running\n\t\tpid = 4242\n",
        "\tstate = not running\n\tpid = 4242\n",
        "\tstate = running\n\tstate = not running\n\tactive count = 0\n",
        "gui/501/fixture = {\n    state = running\n    endpoints = {\n    pid = 9999\n    }\n}",
        "gui/501/fixture = {\n    state = running\n    pid = 4242\n",
        "gui/501/fixture = {\n    state = running\n}\ngui/501/other = {\n    pid = 9999\n}"
    ]) {
        assert.throws(() => launchdReplacementPid(output, "fixture"), /PID.*unverified/u);
    }
});

test("guarded replacement refuses a newly appeared or changed owner immediately before bootout", () => {
    for (const [expected, observed] of [
        [null, 4242],
        [4242, 4243]
    ] as const) {
        const calls: string[] = [];
        const client = new LaunchdClient({
            runner: (_command, [verb = ""]) => {
                calls.push(verb);
                return { stdout: `\tstate = running\n\tpid = ${observed}\n`, stderr: "", status: 0 };
            },
            uid: 501,
            unloadAttempts: 1,
            sleep: () => {}
        });
        assert.throws(() => client.bootout("fixture", expected), /owner changed/u);
        assert.deepEqual(calls, ["print"], "no new or undrained process was stopped");
    }
});

test("guarded replacement distinguishes verified absence from unreadable launchd state", () => {
    for (const [status, stderr, expected] of [
        [1, "permission denied", null],
        [113, "Could not find service", 4242]
    ] as const) {
        const client = new LaunchdClient({ runner: () => ({ stdout: "", stderr, status }), uid: 501 });
        assert.throws(() => client.bootout("fixture", expected), /owner.*unverified/u);
    }
});

test("guarded replacement allows the same drained PID, a stopped job, or verified absence", () => {
    for (const [expected, output] of [
        [4242, "\tpid = 4242\n"],
        [null, "\tactive count = 0\n\tstate = not running\n"],
        [null, ""]
    ] as const) {
        let isLoaded = output !== "";
        const calls: string[] = [];
        const client = new LaunchdClient({
            runner: (_command, [verb = ""]) => {
                calls.push(verb);
                if (verb === "bootout") isLoaded = false;
                return isLoaded || verb === "bootout"
                    ? { stdout: output, stderr: "", status: 0 }
                    : { stdout: "", stderr: "Could not find service", status: 113 };
            },
            uid: 501
        });
        client.bootout("fixture", expected);
        assert.deepEqual(calls, output ? ["print", "bootout", "print"] : ["print"]);
    }
});

test("an installation never unloads or disables a job that another home's launch agent started", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-launchd-home-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const plist = (home: string) => path.join(root, home, "Library", "LaunchAgents", "com.autodev.router.plist");
    for (const home of ["mine", "theirs"]) {
        mkdirSync(path.dirname(plist(home)), { recursive: true });
        writeFileSync(plist(home), "");
    }
    const unload = (loadedFrom: string, action: "bootout" | "disable", isRunning: boolean | null = false) => {
        let isLoaded = true;
        const changes: string[] = [];
        const client = new LaunchdClient({
            runner: (_command, [verb = ""]) => {
                if (verb !== "print") changes.push(verb);
                if (verb === "bootout") isLoaded = false;
                return {
                    stdout: `gui/501/com.autodev.router = {\n\tpath = ${loadedFrom}\n${isRunning === null ? "\tstate = running\n" : isRunning ? "\tstate = running\n\tpid = 42\n" : "\tactive count = 0\n\tstate = not running\n"}}`,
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
        assert.throws(() => unload(plist("removed"), action, null), /removed.*left running/u);
        assert.throws(() => unload("(unknown)", action, null), /unreadable launch agent.*left running/u);
        assert.throws(() => unload("(unknown)", action), /unreadable launch agent.*left running/u);
        assert.throws(() => unload(`${plist("mine")}\n\tpath = ${plist("theirs")}`, action), /unreadable launch agent.*left running/u);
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
