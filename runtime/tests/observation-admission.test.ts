/**
The host-wide observation bound.

Several backend processes serve one host, so the bound on concurrent input
observations cannot live in a single process. It lives in shared state that
every one of them reads, and the tests below show that a second process is
refused by the same bound, that a process which dies mid-observation does
not hold capacity forever, that an observation the host cannot admit fails
with a capacity failure instead of running without a proof, and that the
Runtime's own run directory -- the default shared state -- is where the
bound is actually enforced.
*/
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createRevisionObservationAdmission } from "../src/mcp/command-input-revision.ts";
import {
    acquireHostObservationSlot,
    DEFAULT_COMMAND_SLOTS,
    type HostObservationAdmission,
    hostObservationAdmissionDirectory
} from "../src/mcp/observation-admission.ts";

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "..", "..");
const ADMISSION_MODULE = path.join(REPOSITORY_ROOT, "runtime/src/mcp/observation-admission.ts");

interface OtherProcessAdmission {
    readonly admitted: boolean;
    readonly reason?: string;
    readonly directory: string | null;
}

function admissionDirectory(root: string): string {
    const directory = path.join(root, "admission");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return directory;
}

function assertAdmitted(result: HostObservationAdmission): asserts result is { admitted: true; release: () => void } {
    assert.equal(result.admitted, true, "the observation is admitted");
}

/**
What another process makes of the same shared state. The child is given the
same directory and the same bound the parent holds, so its answer is about
the same state the parent is in.
*/
function admissionInAnotherProcess(directory?: string, commandSlots?: number): OtherProcessAdmission {
    const options =
        directory === undefined
            ? "undefined"
            : `{ directory: ${JSON.stringify(directory)}, commandSlots: ${JSON.stringify(commandSlots ?? DEFAULT_COMMAND_SLOTS)} }`;
    const script = `
const module_ = await import(${JSON.stringify(`file://${ADMISSION_MODULE}`)});
const options = ${options};
const shared = module_.hostObservationAdmissionDirectory(options);
const result = module_.acquireHostObservationSlot("command", options);
process.stdout.write(JSON.stringify({ admitted: result.admitted, reason: result.admitted ? undefined : result.reason, directory: shared }));
if (result.admitted) result.release();
`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: REPOSITORY_ROOT,
        encoding: "utf8",
        timeout: 60_000
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim()) as OtherProcessAdmission;
}

test("the host bound refuses an observation beyond its limit and a released slot admits the next", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const directory = admissionDirectory(root.path);
    const first = acquireHostObservationSlot("command", { directory, commandSlots: 1 });
    assertAdmitted(first);
    const refused = acquireHostObservationSlot("command", { directory, commandSlots: 1 });
    assert.equal(refused.admitted, false, "the host is at its bound");
    assert.equal(refused.admitted === false ? refused.reason : undefined, "host_capacity");
    first.release();
    const afterRelease = acquireHostObservationSlot("command", { directory, commandSlots: 1 });
    assertAdmitted(afterRelease);
    afterRelease.release();
});

test("a goal observation uses a standard slot when no goal slot is free", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const directory = admissionDirectory(root.path);
    const goal = acquireHostObservationSlot("goal", { directory, goalSlots: 0, commandSlots: 1 });
    assertAdmitted(goal);
    const refused = acquireHostObservationSlot("goal", { directory, goalSlots: 0, commandSlots: 1 });
    assert.equal(refused.admitted, false, "the standard lane is full too");
    goal.release();
    const next = acquireHostObservationSlot("goal", { directory, goalSlots: 0, commandSlots: 1 });
    assertAdmitted(next);
    next.release();
});

test("the shared state is where the bound is enforced", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const directory = admissionDirectory(root.path);
    const shared = hostObservationAdmissionDirectory({ directory });
    assert.ok(shared, "the shared state directory is resolved");
    const slot = acquireHostObservationSlot("command", { directory, commandSlots: 1 });
    assertAdmitted(slot);
    assert.ok(
        readdirSync(shared).some((entry) => entry.startsWith("slot-command-")),
        "the admitted observation is recorded in the shared state"
    );
    slot.release();
    assert.equal(
        readdirSync(shared).some((entry) => entry.startsWith("slot-")),
        false,
        "the released observation leaves no slot behind"
    );
});

test("a slot whose owner is gone is reaped instead of holding capacity", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const directory = admissionDirectory(root.path);
    const stale = path.join(directory, "slot-command-4194303-0000000000000000");
    writeFileSync(stale, "4194303", { mode: 0o600 });
    const slot = acquireHostObservationSlot("command", { directory, commandSlots: 1 });
    assertAdmitted(slot);
    slot.release();
    assert.equal(
        readdirSync(directory).some((entry) => entry.includes("4194303")),
        false,
        "the stale slot is removed"
    );
});

test("the bound is enforced across processes, not only inside one", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const directory = admissionDirectory(root.path);
    const held = acquireHostObservationSlot("command", { directory, commandSlots: 1 });
    assertAdmitted(held);
    const refused = admissionInAnotherProcess(directory, 1);
    assert.equal(refused.directory, hostObservationAdmissionDirectory({ directory }), "the other process read the same shared state");
    assert.equal(refused.admitted, false, "another backend process is refused by the same bound");
    assert.equal(refused.reason, "host_capacity");
    held.release();
    const admitted = admissionInAnotherProcess(directory, 1);
    assert.equal(admitted.admitted, true, "the released slot admits the next process");
});

test("concurrent processes never exceed the host's bound", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const directory = admissionDirectory(root.path);
    const log = path.join(root.path, "events.log");
    const bound = 2;
    const children = 6;
    const script = String.raw`
const { appendFileSync } = await import("node:fs");
const module_ = await import(${JSON.stringify(`file://${ADMISSION_MODULE}`)});
const log = process.argv[1];
const options = { directory: process.argv[2], commandSlots: ${bound} };
const result = module_.acquireHostObservationSlot("command", options);
if (!result.admitted) {
    appendFileSync(log, "refused\n");
} else {
    appendFileSync(log, "in\n");
    await new Promise((resolve) => setTimeout(resolve, 250));
    appendFileSync(log, "out\n");
    result.release();
}
`;
    const running = Array.from({ length: children }, () =>
        spawn(process.execPath, ["--input-type=module", "-e", script, log, directory], {
            cwd: REPOSITORY_ROOT,
            stdio: ["ignore", "pipe", "pipe"]
        })
    );
    const exits = await Promise.all(
        running.map(
            (child) =>
                new Promise<number>((resolve, reject) => {
                    child.once("error", reject);
                    child.once("exit", (code) => resolve(code ?? 1));
                })
        )
    );
    for (const code of exits) assert.equal(code, 0, "every competing process finished");
    const events = readFileSync(log, "utf8").trim().split("\n");
    let inside = 0;
    let peak = 0;
    for (const event of events) {
        if (event === "in") inside++;
        else if (event === "out") inside--;
        peak = Math.max(peak, inside);
    }
    assert.ok(peak <= bound, `at most ${bound} observations run at once (peak ${peak})`);
    assert.ok(events.includes("refused"), "the processes beyond the bound are refused rather than queued");
});

test("the Runtime's own run directory is the shared state the host is bound in", () => {
    const shared = hostObservationAdmissionDirectory();
    assert.ok(shared, "the default shared state directory is resolved");
    assert.ok(shared.endsWith(path.join("run", "observation-admission")), "the default shared state lives in the run directory");
    const held: Array<{ release: () => void }> = [];
    try {
        for (let index = 0; index < DEFAULT_COMMAND_SLOTS; index++) {
            const slot = acquireHostObservationSlot("command");
            assertAdmitted(slot);
            held.push(slot);
        }
        const refused = admissionInAnotherProcess();
        assert.equal(refused.directory, shared, "the other process read the same shared state");
        assert.equal(refused.admitted, false, "another backend process is refused by the host's bound");
        assert.equal(refused.reason, "host_capacity");
    } finally {
        for (const slot of held) slot.release();
    }
    const admitted = admissionInAnotherProcess();
    assert.equal(admitted.admitted, true, "the released slots admit the next process");
});

test("a run directory reached through a link still yields one shared state", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const home = path.join(root.path, "home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const real = path.join(root.path, "elsewhere");
    mkdirSync(real, { recursive: true, mode: 0o700 });
    symlinkSync(real, path.join(home, "run"));
    const previous = process.env.AUTODEV_HOME;
    process.env.AUTODEV_HOME = home;
    try {
        const shared = hostObservationAdmissionDirectory();
        assert.ok(shared, "the shared state is resolved physically");
        assert.ok(shared.startsWith(realpathSync(real)), "the shared state lives where the link leads");
        const slot = acquireHostObservationSlot("command");
        assertAdmitted(slot);
        slot.release();
    } finally {
        if (previous === undefined) delete process.env.AUTODEV_HOME;
        else process.env.AUTODEV_HOME = previous;
    }
});

test("a default shared state that is a link cannot hold the bound", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const home = path.join(root.path, "home");
    const run = path.join(home, "run");
    mkdirSync(run, { recursive: true, mode: 0o700 });
    const elsewhere = path.join(root.path, "elsewhere");
    mkdirSync(elsewhere, { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, path.join(run, "observation-admission"));
    const previous = process.env.AUTODEV_HOME;
    process.env.AUTODEV_HOME = home;
    try {
        const result = acquireHostObservationSlot("command");
        assert.equal(result.admitted, false, "a planted link cannot hold the host's bound");
        assert.equal(result.admitted === false ? result.reason : undefined, "shared_state_unavailable");
        assert.equal(hostObservationAdmissionDirectory(), null, "the default shared state is not usable");
    } finally {
        if (previous === undefined) delete process.env.AUTODEV_HOME;
        else process.env.AUTODEV_HOME = previous;
    }
});

test("a shared state another account could write cannot hold the bound", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const directory = path.join(root.path, "shared");
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    chmodSync(directory, 0o755);
    const result = acquireHostObservationSlot("command", { directory });
    assert.equal(result.admitted, false, "a directory open to other accounts cannot hold the host's bound");
    assert.equal(result.admitted === false ? result.reason : undefined, "shared_state_unavailable");
});

test("an observation the host cannot admit fails with a capacity failure", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const directory = admissionDirectory(root.path);
    const admission = createRevisionObservationAdmission({ directory, goalSlots: 0, commandSlots: 1 });
    const held = acquireHostObservationSlot("command", { directory, commandSlots: 1 });
    assertAdmitted(held);
    let isObserved = false;
    const refused = await admission(false, "command_coalescing", async () => {
        isObserved = true;
        return { revision: "b".repeat(64) };
    });
    assert.equal(refused.revision, null);
    assert.equal(refused.failure, "observation_capacity");
    assert.equal(refused.diagnostics?.hostBound, "enforced", "the host's bound was in force and had no room");
    assert.equal(isObserved, false, "the observation never starts");
    held.release();
    const admitted = await admission(false, "command_coalescing", async () => ({ revision: "c".repeat(64) }));
    assert.equal(admitted.revision, "c".repeat(64));
});

test("an observation without a usable shared state fails as an unavailable bound", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observation-admission-"));
    const directory = admissionDirectory(root.path);
    const link = path.join(root.path, "linked");
    symlinkSync(directory, link);
    const admission = createRevisionObservationAdmission({ directory: link });
    let isObserved = false;
    const refused = await admission(false, "command_coalescing", async () => {
        isObserved = true;
        return { revision: "b".repeat(64) };
    });
    assert.equal(refused.revision, null);
    assert.equal(refused.failure, "observation_capacity");
    assert.equal(refused.diagnostics?.hostBound, "unavailable", "the host could not enforce its bound");
    assert.equal(isObserved, false, "the observation never starts");
});
