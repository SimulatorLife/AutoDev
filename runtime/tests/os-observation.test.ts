import assert from "node:assert/strict";
import test from "node:test";

import type { CommandOptions, CommandOutcome } from "@simulatorlife/autodev-data/subprocess";

import {
    type ObservationHost,
    observeParentPid,
    observeProcessCommandLine,
    observeProcessExists,
    observeProcessSnapshot,
    observeProcessSnapshotAsync,
    observeProcessStart,
    observeRecordedProcess,
    observeTcpListeners,
    observeWorkingDirectory,
    parsePosixProcessSnapshot,
    PROCESS_SNAPSHOT_TIMEOUT_MS
} from "../src/shared/os-observation.ts";

function outcome(fields: Partial<CommandOutcome>): CommandOutcome {
    return { status: 0, stdout: "", stderr: "", ...fields };
}

interface Call {
    readonly command: string;
    readonly arguments_: readonly string[];
    readonly timeoutMs: number | undefined;
    readonly maxOutput: unknown;
}

function host(
    platform: NodeJS.Platform,
    answer: (command: string, arguments_: readonly string[]) => CommandOutcome,
    extra: Partial<ObservationHost> = {}
): { readonly host: ObservationHost; readonly calls: Call[] } {
    const calls: Call[] = [];
    return {
        calls,
        host: {
            platform,
            run: (command, arguments_, options) => {
                calls.push({ command, arguments_, timeoutMs: options.timeoutMs, maxOutput: options.maxOutput });
                return answer(command, arguments_);
            },
            probePid: () => undefined,
            readLink: () => {
                throw Object.assign(new Error("no /proc"), { code: "ENOENT" });
            },
            ...extra
        }
    };
}

function errorWithCode(code: string): Error & { code: string } {
    return Object.assign(new Error(code), { code });
}

const errno = (code: string) => () => {
    throw errorWithCode(code);
};

test("an absent process is a successful observation, distinct from an inaccessible one", () => {
    const absent = host("darwin", () => outcome({ status: 1 }), { probePid: errno("ESRCH") });
    assert.deepEqual(observeProcessStart(4242, absent.host), { status: "observed", value: null });
    assert.deepEqual(observeProcessCommandLine(4242, absent.host), { status: "observed", value: null });
    assert.deepEqual(observeParentPid(4242, absent.host), { status: "observed", value: null });
    assert.deepEqual(observeProcessExists(4242, absent.host), { status: "observed", value: false });

    const denied = host("darwin", () => outcome({ status: 1, stderr: "ps: Operation not permitted" }));
    for (const observation of [
        observeProcessStart(4242, denied.host),
        observeProcessCommandLine(4242, denied.host),
        observeParentPid(4242, denied.host)
    ]) {
        assert.equal(observation.status, "unavailable");
        assert.equal(observation.status === "unavailable" ? observation.failure : "", "access-denied");
    }
});

test("a process under another owner exists, and a failed probe is unavailable", () => {
    const protectedProcess = host("linux", () => outcome({}), { probePid: errno("EPERM") }).host;
    assert.deepEqual(observeProcessExists(7, protectedProcess), { status: "observed", value: true });
    const failedProbe = host("linux", () => outcome({}), { probePid: errno("EINVAL") }).host;
    const failed = observeProcessExists(7, failedProbe);
    assert.equal(failed.status, "unavailable");
});

test("timeouts, missing commands, output overflow and malformed output are explicit failures", () => {
    const failureOf = (outcomeFields: Partial<CommandOutcome>) => {
        const fake = host("darwin", () => outcome({ status: null, ...outcomeFields })).host;
        const observation = observeProcessStart(9, fake);
        return observation.status === "unavailable" ? observation.failure : "observed";
    };
    assert.equal(failureOf({ failure: "timeout" }), "timeout");
    assert.equal(failureOf({ failure: "output_limit" }), "malformed");
    assert.equal(failureOf({ failure: "start", error: errorWithCode("ENOENT") }), "unsupported");
    assert.equal(failureOf({ failure: "start", error: errorWithCode("EMFILE") }), "command-failed");
    const malformed = observeParentPid(9, host("darwin", () => outcome({ stdout: "not-a-pid\n" })).host);
    assert.equal(malformed.status === "unavailable" ? malformed.failure : "", "malformed");
    const crashed = observeProcessStart(9, host("darwin", () => outcome({ status: 2 })).host);
    assert.equal(crashed.status === "unavailable" ? crashed.failure : "", "command-failed");
});

test("every query is bounded in runtime and output", () => {
    const { host: fake, calls } = host("darwin", () => outcome({ status: 1 }), { probePid: errno("ESRCH") });
    observeProcessStart(9, fake);
    observeProcessCommandLine(9, fake);
    observeTcpListeners(80, fake);
    observeWorkingDirectory(9, fake);
    observeProcessSnapshot(9, fake);
    assert.ok(calls.length >= 5);
    for (const call of calls) {
        assert.equal(typeof call.timeoutMs, "number", call.command);
        assert.equal(typeof call.maxOutput, "number", call.command);
    }
});

test("a PID is compared with its recorded start identity before it counts as the recorded process", () => {
    const starts = (start: string) => host("darwin", () => outcome({ stdout: `${start}\n` }));
    assert.equal(observeRecordedProcess(5, "Mon Jan  1 00:00:00 2026", starts("Mon Jan  1 00:00:00 2026").host), "same");
    assert.equal(observeRecordedProcess(5, "Mon Jan  1 00:00:00 2026", starts("Tue Jan  2 00:00:00 2026").host), "replaced");
    assert.equal(observeRecordedProcess(5, null, starts("x").host), "same");
    const absentHost = host("darwin", () => outcome({}), { probePid: errno("ESRCH") }).host;
    assert.equal(observeRecordedProcess(5, "x", absentHost), "absent");
    assert.equal(observeRecordedProcess(5, "x", host("darwin", () => outcome({ status: null, failure: "timeout" })).host), "unknown");
    // Seen by the probe but not by the listing: unresolved, never "replaced".
    assert.equal(observeRecordedProcess(5, "x", host("darwin", () => outcome({ status: 0, stdout: "" })).host), "unknown");
    const failedProbeHost = host("darwin", () => outcome({}), { probePid: errno("EINVAL") }).host;
    assert.equal(observeRecordedProcess(5, "x", failedProbeHost), "unknown");
});

test("listeners: none is observed, several are all reported, unreadable output is not a free port", () => {
    const lsof = (result: Partial<CommandOutcome>) => host("darwin", () => outcome(result)).host;
    assert.deepEqual(observeTcpListeners(80, lsof({ status: 1 })), { status: "observed", value: [] });
    assert.deepEqual(observeTcpListeners(80, lsof({ stdout: "300\n12\n300\n" })), { status: "observed", value: [12, 300] });
    for (const result of [
        { status: 1, stderr: "lsof: WARNING: can't stat() fs" },
        { status: 1, stderr: "lsof: Permission denied" },
        { status: 0, stdout: "12\nabc\n" },
        { status: 0, stdout: "" },
        { status: null, failure: "timeout" as const }
    ]) {
        assert.equal(observeTcpListeners(80, lsof(result)).status, "unavailable", JSON.stringify(result));
    }
    assert.equal(observeTcpListeners(70_000, lsof({ status: 1 })).status, "unavailable");
});

test("the working directory distinguishes an absent process from one that cannot be inspected", () => {
    const lsof = (result: Partial<CommandOutcome>, probe: Partial<ObservationHost>) => host("darwin", () => outcome(result), probe).host;
    const readable = lsof({ stdout: "p5\nfcwd\nn/work/dir\n" }, {});
    assert.deepEqual(observeWorkingDirectory(5, readable), { status: "observed", value: "/work/dir" });
    const absent = lsof({ status: 1 }, { probePid: errno("ESRCH") });
    assert.deepEqual(observeWorkingDirectory(5, absent), { status: "observed", value: null });
    const hiddenHost = lsof({ status: 1 }, {});
    const hidden = observeWorkingDirectory(5, hiddenHost);
    assert.equal(hidden.status === "unavailable" ? hidden.failure : "", "access-denied");
});

test("Linux reads the working directory from /proc", () => {
    const readable = host("linux", () => outcome({}), { readLink: (filePath) => (filePath === "/proc/5/cwd" ? "/srv/app" : "") });
    assert.deepEqual(observeWorkingDirectory(5, readable.host), { status: "observed", value: "/srv/app" });
    const denied = host("linux", () => outcome({}), { readLink: errno("EACCES") });
    assert.equal(observeWorkingDirectory(5, denied.host).status, "unavailable");
    assert.equal(readable.calls.length, 0);
});

const SNAPSHOT = ["    1     0     1 Ss   Mon Jan  1 00:00:00 2026", "  100     1   100 S    Mon Jan  1 00:00:01 2026"].join("\n");

test("POSIX snapshots reject malformed or incomplete output rather than reading absence", () => {
    assert.equal(parsePosixProcessSnapshot(SNAPSHOT, 100).get(100)?.group, 100);
    assert.throws(() => parsePosixProcessSnapshot("garbage", 100), /Invalid host process snapshot/u);
    assert.throws(() => parsePosixProcessSnapshot(`${SNAPSHOT}\n${SNAPSHOT}`, 100), /Invalid host process snapshot/u);
    assert.throws(() => parsePosixProcessSnapshot(SNAPSHOT, 999), /Host process snapshot is unavailable/u);
    const incomplete = observeProcessSnapshot(999, host("linux", () => outcome({ stdout: SNAPSHOT })).host);
    assert.equal(incomplete.status === "unavailable" ? incomplete.failure : "", "malformed");
});

test("an asynchronous process snapshot uses the asynchronous bounded command runner", async () => {
    let asyncCalls = 0;
    let options: CommandOptions | undefined;
    const { host: fake, calls } = host("linux", () => outcome({ stdout: SNAPSHOT }), {
        runAsync: async (_command, _arguments_, given) => {
            asyncCalls += 1;
            options = given;
            assert.equal(given.maxOutput, 8 * 1024 * 1024);
            return outcome({ stdout: SNAPSHOT });
        }
    });
    const snapshot = await observeProcessSnapshotAsync(100, { host: fake });
    assert.equal(snapshot.status, "observed");
    assert.equal(asyncCalls, 1);
    assert.equal(options?.timeoutMs, PROCESS_SNAPSHOT_TIMEOUT_MS, "an ordinary snapshot has the ordinary deadline");

    const { signal } = new AbortController();
    await observeProcessSnapshotAsync(100, { host: fake, timeoutMs: 20_000, signal });
    assert.equal(options?.timeoutMs, 20_000, "a caller may wait longer for one listing");
    assert.equal(options?.signal, signal, "and may end it");
    assert.equal(calls.length, 0, "the synchronous runner was not called");
});

test("Windows reports process evidence without manufacturing a process group, and no working directory", () => {
    const windows = host("win32", (command) =>
        outcome(command === "powershell.exe" ? { stdout: "100 1 2026-01-01T00:00:01.0000000Z\r\n7 100 2026-01-01T00:00:02.0000000Z\r\n" } : {})
    );
    const snapshot = observeProcessSnapshot(7, windows.host);
    assert.equal(snapshot.status, "observed");
    if (snapshot.status === "observed") {
        assert.deepEqual(snapshot.value.get(7), { parent: 100, group: null, state: "unknown", started: "2026-01-01T00:00:02.0000000Z" });
    }
    const cwd = observeWorkingDirectory(7, windows.host);
    assert.equal(cwd.status === "unavailable" ? cwd.failure : "", "unsupported");
});

test("Windows process queries distinguish absent, present and unreadable", () => {
    const query = (stdout: string) => host("win32", () => outcome({ stdout })).host;
    assert.deepEqual(observeProcessStart(7, query("absent\r\n")), { status: "observed", value: null });
    assert.deepEqual(observeProcessStart(7, query("present\r\n2026-01-01T00:00:00.0000000Z\r\n")), {
        status: "observed",
        value: "2026-01-01T00:00:00.0000000Z"
    });
    assert.deepEqual(observeProcessCommandLine(7, query("present\r\nnode app.js\r\n")), { status: "observed", value: "node app.js" });
    assert.deepEqual(observeParentPid(7, query("present\r\n42\r\n")), { status: "observed", value: 42 });
    assert.equal(observeProcessCommandLine(7, query("present\r\n")).status, "unavailable");
    assert.equal(observeProcessStart(7, query("surprise")).status, "unavailable");
});

test("Windows listeners use bounded structured PowerShell results", () => {
    const { host: fake, calls } = host("win32", (_command, arguments_) => {
        assert.match(arguments_.at(-1) ?? "", /Get-NetTCPConnection -State Listen -LocalPort 3000/u);
        return outcome({ stdout: "listeners\r\n10\r\n11\r\n10\r\n" });
    });
    assert.deepEqual(observeTcpListeners(3000, fake), { status: "observed", value: [10, 11] });
    assert.equal(calls[0]?.command, "powershell.exe");
    assert.equal(calls[0]?.timeoutMs, 15_000);
    assert.equal(calls[0]?.maxOutput, 256 * 1024);

    const none = host("win32", () => outcome({ stdout: "none\r\n" })).host;
    assert.deepEqual(observeTcpListeners(3999, none), { status: "observed", value: [] });
    const malformed = host("win32", () => outcome({ stdout: "listeners\r\nx\r\n" })).host;
    assert.equal(observeTcpListeners(3000, malformed).status, "unavailable");
    const failed = host("win32", () => outcome({ status: 1, stderr: "listener query failed" })).host;
    assert.equal(observeTcpListeners(3000, failed).status, "unavailable");
});
