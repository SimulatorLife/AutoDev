import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { SUPERVISED_NOT_STARTED_KEY, SUPERVISED_SETTLED_KEY } from "../src/mcp/command-recovery-record.ts";
import { createWorkspaceLease, inspectCommandLeases, releaseCommandLease } from "../src/mcp/commands-main.ts";

const WORKSPACE = "handshake-fixture";

function deadPid(): number {
    return Number(
        execFileSync(process.execPath, ["-p", "process.pid"], {
            encoding: "utf8"
        }).trim()
    );
}

function fixture() {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-recovery-handshake-"));
    const guard = path.join(directory, `command-${WORKSPACE}.lock`);
    return {
        directory,
        guard,
        lease: createWorkspaceLease(directory, WORKSPACE),
        inspect: () => inspectCommandLeases(directory)[0],
        dispose: () => rmSync(directory, { recursive: true, force: true })
    };
}

test("abandoned preparation is recoverable only with explicit no-launch evidence", () => {
    const f = fixture();
    try {
        const held = f.lease.tryAcquire();
        assert.ok(held);
        assert.equal(f.inspect()?.settlement, "not_started");
        assert.equal(f.inspect()?.state, "held");
        assert.equal(f.lease.tryAcquire(), null);
        held.release();

        const holder = deadPid();
        writeFileSync(f.guard, `holder=${holder}\nprepared=1\n`, { mode: 0o600 });
        assert.equal(f.inspect()?.state, "abandoned");
        assert.equal(f.inspect()?.settlement, "not_started");
        const next = f.lease.tryAcquire();
        assert.ok(next);
        next.release();

        writeFileSync(f.guard, `holder=${holder}\nprepared=1\n`, { mode: 0o600 });
        const released = releaseCommandLease(f.directory, WORKSPACE, {
            force: false
        });
        assert.equal(released.released, true);
        assert.match(released.reason, /before registering/u);

        // A pre-supervision holder-only record is still ambiguous.
        writeFileSync(f.guard, `holder=${holder}\n`, { mode: 0o600 });
        assert.equal(f.inspect()?.state, "unverifiable");
        assert.equal(f.lease.tryAcquire(), null);

        // Registration alone does not prove that the start gate closed.
        writeFileSync(f.guard, `holder=${holder}\nprepared=1\ncommand=${deadPid()}\n`, { mode: 0o600 });
        assert.equal(f.inspect()?.settlement, "unrecorded");
        assert.equal(f.lease.tryAcquire(), null);
        assert.equal(releaseCommandLease(f.directory, WORKSPACE, { force: false }).released, false);
    } finally {
        f.dispose();
    }
});

test("supervisor settlement remains authoritative after broker reply timeout", () => {
    const f = fixture();
    try {
        const prefix = `holder=${deadPid()}\nprepared=1\ncommand=${deadPid()}\n`;
        for (const proof of [SUPERVISED_SETTLED_KEY, SUPERVISED_NOT_STARTED_KEY]) {
            for (const evidence of [`uncertain=1\n${proof}=1\n`, `${proof}=1\nuncertain=1\n`]) {
                writeFileSync(f.guard, prefix + evidence, { mode: 0o600 });
                assert.equal(f.inspect()?.settlement, "settled");
                assert.equal(f.inspect()?.state, "abandoned");
                const recovered = f.lease.tryAcquire();
                assert.ok(recovered);
                recovered.release();
            }
        }
        writeFileSync(f.guard, prefix + "uncertain=1\n", { mode: 0o600 });
        assert.equal(f.inspect()?.state, "unverifiable");
        assert.equal(f.lease.tryAcquire(), null);
    } finally {
        f.dispose();
    }
});

test("real supervisor records a closed start gate when IPC disconnects before launch", { timeout: 15_000 }, async () => {
    const f = fixture();
    const held = f.lease.tryAcquire();
    assert.ok(held);
    assert.notEqual(held.supervisorDescriptor, undefined);
    const supervisor = fork(fileURLToPath(new URL("../src/mcp/command-supervisor.ts", import.meta.url)), ["--recovery"], {
        detached: true,
        execArgv: [],
        env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
        stdio: ["ignore", "ignore", "ignore", "ipc", held.supervisorDescriptor!]
    });
    const exited = once(supervisor, "exit");
    try {
        assert.ok(supervisor.pid);
        held.noteCommand(supervisor.pid);
        supervisor.disconnect();
        await exited;
        assert.match(readFileSync(f.guard, "utf8"), /supervised-not-started=1\n/u);
        assert.equal(f.inspect()?.settlement, "settled");
        assert.equal(f.inspect()?.isCommandAlive, false);
        assert.equal(f.lease.tryAcquire(), null);
        held.release();
        assert.equal(f.inspect(), undefined);
    } finally {
        if (supervisor.connected) supervisor.disconnect();
        try {
            await exited;
        } catch {
            // The supervisor already exited.
        }
        held.release();
        f.dispose();
    }
});

test("a replaced guard cannot authorize supervisor registration", () => {
    const f = fixture();
    try {
        const held = f.lease.tryAcquire();
        assert.ok(held);
        renameSync(f.guard, f.guard + ".old");
        writeFileSync(f.guard, "replacement\n", { mode: 0o600 });
        assert.throws(() => held.noteCommand(process.pid), /identity changed before launch/u);
        assert.throws(() => held.release(), /guard could not be settled/u);
        assert.equal(readFileSync(f.guard, "utf8"), "replacement\n");
    } finally {
        f.dispose();
    }
});
