/**
The workspace lease, and the recovery from a lease nobody released.

A lease keeps two sessions from running commands against one workspace at the
same time. It is taken when a command starts and released when it finishes,
so a server that dies in between leaves the lease behind and the workspace
closed. The lease records who held it and which command it protected, so
that an abandoned lease can be told from a live one instead of blocking the
workspace forever.
*/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { CommandScheduler, type ScheduledCommand } from "../src/mcp/command-scheduler.ts";
import { parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { commandWorkspaceKey, runConfinedCommand } from "../src/mcp/commands-execution.ts";
import {
    createWorkspaceLease,
    inspectCommandLeaseRoots,
    inspectCommandWorkspaceActivityAcrossRoots,
    releaseCommandLease,
    type ResolvedCommandsScope,
    startCommandsServer
} from "../src/mcp/commands-main.ts";
import type { CommandWorkspaceLease } from "../src/mcp/commands-server.ts";

const WORKSPACE_KEY = "workspace-key";

function inspectLeases(autodevHome: string) {
    return inspectCommandLeaseRoots({ AUTODEV_HOME: autodevHome }, autodevHome, autodevHome).flatMap((entry) => entry.leases);
}

function inspectWorkspaceActivity(autodevHome: string, workspaces: readonly string[], quarantined?: ReadonlySet<string>) {
    return inspectCommandWorkspaceActivityAcrossRoots(workspaces, {
        environment: { AUTODEV_HOME: autodevHome },
        home: autodevHome,
        gatewayHome: autodevHome,
        ...(quarantined && { quarantined })
    });
}

async function openWorkspaceLeaseThroughMcp(
    runDirectory: string,
    workspaceKey: string
): Promise<{ tryAcquire: () => CommandWorkspaceLease | null; describeBlock: () => string }> {
    const probeRoot = mkdtempSync(path.join(tmpdir(), "autodev-lease-probe-"));
    const workspace = path.join(probeRoot, "workspace");
    const scratch = path.join(probeRoot, "scratch");
    const cache = path.join(probeRoot, "cache");
    for (const directory of [workspace, scratch, cache]) {
        mkdirSync(directory, { mode: 0o700 });
    }
    const printf = realpathSync("/usr/bin/printf");
    const resolved: ResolvedCommandsScope = {
        role: "worker",
        workspace,
        workspaceId: null,
        isGithubWorkspace: false,
        delivery: "local",
        observedProjectId: null,
        commandProfile: null,
        scope: {
            workspace,
            scratch,
            cache,
            toolchainRoots: [path.dirname(printf)],
            executables: { printf }
        },
        catalogue: parseCommandCatalogue({
            version: 1,
            commands: {
                test: {
                    description: "Lease probe",
                    executable: "printf",
                    args: ["%s", "ok"],
                    parameters: {},
                    timeoutMs: 5000,
                    executionClass: "validation",
                    concurrency: "exclusive"
                }
            }
        }),
        digest: "sha256:" + "0".repeat(64),
        isAuthorized: () => true,
        workspaceKey,
        runDirectory,
        taskDirectory: path.join(probeRoot, "tasks"),
        currentScripts: () => new Map(),
        scopedCommands: new Map(),
        currentScopedCommands: () => new Map(),
        refusePostSettle: () => Promise.resolve(null),
        startPostSettle: () => "failed"
    };
    let captured: { tryAcquire: () => CommandWorkspaceLease | null; describeBlock: () => string } | undefined;
    const scheduler = new CommandScheduler();
    scheduler.submit = async (request: ScheduledCommand) => {
        captured = {
            tryAcquire: request.acquire,
            describeBlock: request.describeBlock ?? (() => "")
        };
        return {
            cleanupVerified: true,
            result: {
                commandId: request.commandId,
                status: "succeeded",
                exitCode: 0,
                durationMs: 0,
                stdout: "ok",
                stderr: "",
                outputTruncated: false
            }
        };
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
        const running = await startCommandsServer(resolved, serverTransport, { scheduler });
        const client = new Client({ name: "workspace-lease-probe", version: "1.0.0" });
        await client.connect(clientTransport);
        try {
            const result = await client.callTool({ name: "test", arguments: {} });
            assert.notEqual(result.isError, true, "host-qualified Commands fixture must reach the actual scheduler");
        } finally {
            await client.close();
            await running.close();
        }
    } finally {
        rmSync(probeRoot, { recursive: true, force: true });
    }
    assert.ok(captured);
    return captured;
}

/**
A process ID from a child that has already exited. Use Node rather than
a POSIX shell so the portable recovery tests exercise the same fixture
on all hosts.
*/
function exitedProcessId(): number {
    const result = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(result.status, 0);
    assert.ok(Number.isSafeInteger(result.pid) && result.pid > 0);
    return result.pid;
}

test("a workspace lease is exclusive across sessions and released on completion", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const lease = createWorkspaceLease(path.join(root, "run"), WORKSPACE_KEY);
        const held = lease.tryAcquire();
        assert.ok(held);
        assert.equal(lease.tryAcquire(), null);
        held.release();
        const second = lease.tryAcquire();
        assert.ok(second);
        second.release();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("workspace activity observes recovery guards without reclaiming them", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-activity-"));
    try {
        const workspace = path.join(root, "workspace");
        const other = path.join(root, "other");
        const run = path.join(root, "run");
        mkdirSync(workspace);
        mkdirSync(other);
        assert.equal(inspectWorkspaceActivity(root, [workspace]), "idle");
        assert.equal(existsSync(run), false);
        assert.equal(inspectWorkspaceActivity(root, [workspace], new Set([workspace])), "unavailable");
        const key = commandWorkspaceKey(workspace);
        const lease = createWorkspaceLease(run, key).tryAcquire();
        assert.ok(lease);
        assert.equal(inspectWorkspaceActivity(root, [workspace]), "busy");
        assert.equal(inspectWorkspaceActivity(root, [other]), "idle");
        lease.noteCommand(exitedProcessId());
        lease.release(false);
        const lock = path.join(run, `command-${key}.lock`);
        assert.equal(inspectWorkspaceActivity(root, [workspace]), "unavailable");
        appendFileSync(lock, "supervised-settled=1\n");
        assert.equal(inspectWorkspaceActivity(root, [workspace]), "idle");
        assert.equal(existsSync(lock), true);
        mkdirSync(`${lock}.recovery`, { mode: 0o700 });
        assert.equal(inspectWorkspaceActivity(root, [workspace]), "unavailable");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("goal activity checks both trusted run roots without creating or scanning unrelated leases", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-two-root-activity-"));
    try {
        const workspace = path.join(root, "workspace");
        const other = path.join(root, "other");
        const runtimeHome = path.join(root, "runtime");
        const gatewayHome = path.join(root, "gateway");
        const gatewayRun = path.join(gatewayHome, "run");
        const runtimeRun = path.join(runtimeHome, "run");
        mkdirSync(workspace);
        mkdirSync(other);
        const options = { environment: { AUTODEV_HOME: runtimeHome }, home: root, gatewayHome };
        assert.equal(inspectCommandWorkspaceActivityAcrossRoots([workspace], options), "idle");
        assert.equal(existsSync(gatewayRun), false);
        assert.equal(existsSync(runtimeRun), false);
        const unrelated = createWorkspaceLease(runtimeRun, commandWorkspaceKey(other)).tryAcquire();
        assert.ok(unrelated);
        try {
            assert.equal(inspectCommandWorkspaceActivityAcrossRoots([workspace], options), "idle");
            const lease = createWorkspaceLease(runtimeRun, commandWorkspaceKey(workspace)).tryAcquire();
            assert.ok(lease);
            assert.equal(inspectCommandWorkspaceActivityAcrossRoots([workspace], options), "busy");
            lease.noteCommand(exitedProcessId());
            lease.release(false);
            assert.equal(inspectCommandWorkspaceActivityAcrossRoots([workspace], options), "unavailable");
            appendFileSync(path.join(runtimeRun, `command-${commandWorkspaceKey(workspace)}.lock`), "supervised-settled=1\n");
            assert.equal(inspectCommandWorkspaceActivityAcrossRoots([workspace], options), "idle");
        } finally {
            unrelated.release();
        }
        // The gateway quarantine requires its own actual settlement, even
        // if the independently observed Runtime lease is settled.
        assert.equal(inspectCommandWorkspaceActivityAcrossRoots([workspace], { ...options, quarantined: new Set([workspace]) }), "unavailable");
        const gatewayLease = createWorkspaceLease(gatewayRun, commandWorkspaceKey(workspace)).tryAcquire();
        assert.ok(gatewayLease);
        assert.equal(inspectCommandWorkspaceActivityAcrossRoots([workspace], options), "busy");
        gatewayLease.release();

        // An unobservable root is not equivalent to an absent root. This
        // fixture-owned invalid directory cannot hide a same-scope guard.
        rmSync(runtimeRun, { recursive: true });
        writeFileSync(runtimeRun, "not a run directory");
        assert.equal(inspectCommandWorkspaceActivityAcrossRoots([workspace], options), "unavailable");
        assert.equal(
            inspectCommandWorkspaceActivityAcrossRoots([workspace], { ...options, environment: { AUTODEV_HOME: "relative" } }),
            "unavailable"
        );
        assert.equal(readFileSync(runtimeRun, "utf8"), "not a run directory");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("an old lease is not proof that its command stopped", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const held = lease.tryAcquire();
        assert.ok(held);
        const lock = path.join(run, `command-${WORKSPACE_KEY}.lock`);
        const old = new Date(0);
        utimesSync(lock, old, old);
        assert.equal(lease.tryAcquire(), null);
        // Even an operator-replaced lock is not ours to release.
        rmSync(lock);
        writeFileSync(lock, "replacement");
        assert.throws(() => held.release(), /guard could not be settled/u);
        assert.equal(readFileSync(lock, "utf8"), "replacement");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a lease never acquires or removes a lock in a replacement run directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-replaced-run-"));
    try {
        const run = path.join(root, "run");
        const retired = path.join(root, "retired");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const held = lease.tryAcquire();
        assert.ok(held);
        // Windows can prevent renaming a directory containing an open file.
        // In that case verify exclusivity while the descriptor is held, then
        // replace the directory after releasing it. Hosts that permit the
        // move must still record settlement on the original open inode.
        let isMovedWhileHeld = false;
        try {
            renameSync(run, retired);
            isMovedWhileHeld = true;
        } catch (error) {
            if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
            assert.equal(lease.tryAcquire(), null);
            held.release();
            renameSync(run, retired);
        }
        mkdirSync(run, { mode: 0o700 });
        const lock = path.join(run, `command-${WORKSPACE_KEY}.lock`);
        writeFileSync(lock, "replacement");
        assert.equal(lease.tryAcquire(), null);
        if (isMovedWhileHeld) {
            assert.throws(() => held.release(), /guard could not be settled/u);
            assert.match(readFileSync(path.join(retired, `command-${WORKSPACE_KEY}.lock`), "utf8"), /settled=1\n$/u);
        }
        assert.equal(readFileSync(lock, "utf8"), "replacement");
        rmSync(lock);
        assert.equal(lease.tryAcquire(), null);
        assert.equal(existsSync(lock), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a settled lease whose holder and command are both gone is taken over", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const held = lease.tryAcquire();
        assert.ok(held);
        // The executor proved cleanup before the server died, but the lock
        // survived. Dead root and holder PIDs alone would not prove this.
        held.noteCommand(exitedProcessId());
        writeLeaseRecord(run, {
            holder: exitedProcessId(),
            command: exitedProcessId(),
            settled: true
        });
        const taken = lease.tryAcquire();
        assert.ok(taken, "an abandoned lease kept the workspace closed");
        taken.release();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("recovery cannot remove a lease while another recovery owns its guard", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const lock = path.join(run, `command-${WORKSPACE_KEY}.lock`);
        const guard = `${lock}.recovery`;
        writeLeaseRecord(run, {
            holder: exitedProcessId(),
            command: exitedProcessId(),
            settled: true
        });
        const original = readFileSync(lock, "utf8");
        mkdirSync(guard, { mode: 0o700 });
        assert.equal(inspectLeases(root)[0]!.recoveryGuardPresent, true);
        assert.equal(lease.tryAcquire(), null);
        assert.match(lease.describeBlock(), /recovery/u);
        assert.equal(releaseCommandLease(run, WORKSPACE_KEY, { force: true }).released, false);
        assert.equal(readFileSync(lock, "utf8"), original);
        rmSync(guard, { recursive: true });
        const held = lease.tryAcquire();
        assert.ok(held);
        assert.equal(existsSync(guard), false);
        held.release();

        // A guard alone does not prevent ordinary exclusive acquisition.
        mkdirSync(guard, { mode: 0o700 });
        const next = lease.tryAcquire();
        assert.ok(next);
        next.release();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("unsettled leases remain closed even after the holder and root exit", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const held = lease.tryAcquire();
        assert.ok(held);
        const command = exitedProcessId();
        held.noteCommand(command);
        held.release(false);
        const lock = path.join(run, `command-${WORKSPACE_KEY}.lock`);
        // The record carries the holder's OS start identity as well, and that
        // value is observed rather than declared, so the record is read field by
        // field instead of compared as one literal.
        const fields = new Map(
            readFileSync(lock, "utf8")
                .split("\n")
                .filter((line) => line.length > 0)
                .map((line) => {
                    const separator = line.indexOf("=");
                    return [line.slice(0, separator), line.slice(separator + 1)] as const;
                })
        );
        assert.equal(fields.get("holder"), String(process.pid));
        assert.equal(fields.get("prepared"), "1");
        assert.equal(fields.get("command"), String(command));
        assert.equal(fields.get("uncertain"), "1");
        assert.equal(inspectLeases(root)[0]!.settlement, "uncertain");
        assert.equal(lease.tryAcquire(), null);
        assert.match(lease.describeBlock(), /cleanup is uncertain/u);
        // Simulate the broker later exiting. Its root also exited, but the
        // unverified descendants may still be running.
        writeLeaseRecord(run, { holder: exitedProcessId(), command });
        assert.equal(inspectLeases(root)[0]!.state, "unverifiable");
        assert.equal(lease.tryAcquire(), null);
        assert.equal(releaseCommandLease(run, WORKSPACE_KEY, { force: false }).released, false);
        assert.equal(releaseCommandLease(run, WORKSPACE_KEY, { force: true }).released, true);
        const next = lease.tryAcquire();
        assert.ok(next);
        next.release();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a lease whose holder is still running is never taken over, even when its command has finished", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        // The holder is this very process and the command it protected has
        // finished: the holder is still there to release the lease itself.
        writeLeaseRecord(run, {
            holder: process.pid,
            command: exitedProcessId()
        });
        assert.equal(lease.tryAcquire(), null);
        assert.match(lease.describeBlock(), /holder is live but no recorded command PID is live/u);
        assert.match(lease.describeBlock(), /settlement is unrecorded/u);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a lease whose command is still running is never taken over", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        // The holder is gone, but the command it protected is this very
        // process, so the workspace is not idle.
        writeLeaseRecord(run, {
            holder: exitedProcessId(),
            command: process.pid,
            settled: true
        });
        assert.equal(lease.tryAcquire(), null);
        const forced = releaseCommandLease(run, WORKSPACE_KEY, { force: true });
        assert.equal(forced.released, false);
        assert.match(forced.reason, /running command/u);
        assert.match(lease.describeBlock(), /running command whose broker is gone/u);
        assert.match(lease.describeBlock(), /Do not release until cleanup is verified/u);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a lease whose command was never recorded is never taken over", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        // The holder is gone and no command was ever recorded, so the lease
        // cannot say whether a command is still running.
        writeLeaseRecord(run, { holder: exitedProcessId() });
        assert.equal(lease.tryAcquire(), null);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a lease with an unreadable record is never taken over", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        writeFileSync(path.join(run, `command-${WORKSPACE_KEY}.lock`), "holder=not-a-pid\n", { mode: 0o600 });
        assert.equal(lease.tryAcquire(), null);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("lease keys are exact and unsafe records never authorize removal", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const lock = path.join(run, `command-${WORKSPACE_KEY}.lock`);
        assert.throws(() => releaseCommandLease(run, "../workspace-key", { force: true }), /Invalid command workspace lease key/u);
        const target = path.join(root, "other-record");
        writeFileSync(target, `holder=${exitedProcessId()}\nsettled=1\n`, {
            mode: 0o600
        });
        symlinkSync(target, lock);
        assert.equal(inspectLeases(root)[0]!.settlement, "unreadable");
        assert.equal(lease.tryAcquire(), null);
        assert.equal(releaseCommandLease(run, WORKSPACE_KEY, { force: true }).released, false);
        assert.ok(existsSync(target));
        rmSync(lock);
        for (const content of [`holder=${exitedProcessId()}\nsettled=1`, "x".repeat(1025)]) {
            writeFileSync(lock, content, { mode: 0o600 });
            assert.equal(inspectLeases(root)[0]!.settlement, "unreadable");
            assert.equal(lease.tryAcquire(), null);
            assert.equal(releaseCommandLease(run, WORKSPACE_KEY, { force: true }).released, false);
            rmSync(lock);
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("the operator sees what each lease is, and releases only what is provable", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const held = lease.tryAcquire();
        assert.ok(held);
        held.noteCommand(process.pid);

        const reports = inspectLeases(root);
        assert.equal(reports.length, 1);
        assert.equal(reports[0]!.workspaceKey, WORKSPACE_KEY);
        assert.equal(reports[0]!.state, "held");
        assert.equal(reports[0]!.holder, process.pid);
        assert.equal(reports[0]!.isHolderAlive, true);
        assert.equal(reports[0]!.command, process.pid);
        assert.equal(reports[0]!.isCommandAlive, true);
        assert.equal(reports[0]!.settlement, "unrecorded");

        // A lease that is held is never released, however it is asked for.
        const refused = releaseCommandLease(run, WORKSPACE_KEY, { force: true });
        assert.equal(refused.released, false);
        assert.match(refused.reason, /running server/u);

        // The lease is released on recorded settlement and dead processes.
        writeLeaseRecord(run, {
            holder: exitedProcessId(),
            command: exitedProcessId(),
            settled: true
        });
        const released = releaseCommandLease(run, WORKSPACE_KEY, { force: false });
        assert.equal(released.released, true);
        assert.equal(existsSync(path.join(run, `command-${WORKSPACE_KEY}.lock`)), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("the operator releases a lease that cannot be verified only by force", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        mkdirSync(run, { mode: 0o700 });
        writeLeaseRecord(run, { holder: exitedProcessId() });
        const reports = inspectLeases(root);
        assert.equal(reports[0]!.state, "unverifiable");

        const refused = releaseCommandLease(run, WORKSPACE_KEY, { force: false });
        assert.equal(refused.released, false);
        assert.match(refused.reason, /cannot be verified/u);
        assert.equal(existsSync(path.join(run, `command-${WORKSPACE_KEY}.lock`)), true);

        const forced = releaseCommandLease(run, WORKSPACE_KEY, { force: true });
        assert.equal(forced.released, true);
        assert.equal(existsSync(path.join(run, `command-${WORKSPACE_KEY}.lock`)), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("there is no lease to release for a workspace that holds none", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const outcome = releaseCommandLease(path.join(root, "run"), WORKSPACE_KEY, { force: true });
        assert.equal(outcome.released, false);
        assert.match(outcome.reason, /no readable lease/u);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] the lease records the command that ran, and the operating system agrees it ran", async () => {
    const printf = realpathSync("/usr/bin/printf");
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = await openWorkspaceLeaseThroughMcp(run, WORKSPACE_KEY);
        const held = lease.tryAcquire();
        assert.ok(held);
        const workspace = path.join(root, "workspace");
        const scratch = path.join(root, "scratch");
        const cache = path.join(root, "cache");
        for (const directory of [workspace, scratch, cache]) {
            mkdirSync(directory, { mode: 0o700 });
        }
        const result = await runConfinedCommand(
            "fixture",
            {
                description: "Print a literal",
                executable: "printf",
                args: ["%s", "literal"],
                parameters: {},
                timeoutMs: 3000,
                executionClass: "validation",
                concurrency: "exclusive"
            },
            ["%s", "literal"],
            {
                workspace,
                scratch,
                cache,
                toolchainRoots: [path.dirname(printf)],
                executables: { printf }
            },
            AbortSignal.timeout(30_000),
            (pid) => held.noteCommand(pid)
        );
        assert.equal(result.status, "succeeded", result.stderr);
        const reports = inspectLeases(root);
        assert.equal(reports.length, 1);
        // The holder is the server that took the lease; the command is the
        // separate process it started, and that process has finished.
        assert.equal(reports[0]!.holder, process.pid);
        assert.equal(reports[0]!.isHolderAlive, true);
        assert.ok(reports[0]!.command !== null && reports[0]!.command !== process.pid, "the lease did not record the command it started");
        assert.equal(reports[0]!.isCommandAlive, false);
        held.release();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

/**
Write the record a lease file holds, as the server that took it would have.
*/
function writeLeaseRecord(
    run: string,
    record: {
        readonly holder: number;
        readonly command?: number;
        readonly settled?: boolean;
    }
): void {
    const lines = [`holder=${record.holder}`];
    if (record.command !== undefined) lines.push(`command=${record.command}`);
    if (record.settled) lines.push("settled=1");
    writeFileSync(path.join(run, `command-${WORKSPACE_KEY}.lock`), lines.join("\n") + "\n", { mode: 0o600 });
}

test("a disappeared recovery guard cannot silently certify settlement", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const held = lease.tryAcquire();
        assert.ok(held);
        const lock = path.join(run, `command-${WORKSPACE_KEY}.lock`);
        rmSync(lock);
        assert.throws(() => held.release(), /guard could not be settled/u);
        assert.equal(existsSync(lock), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("scheduler quarantines conflicting work when the actual guard cannot settle", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const scheduler = new CommandScheduler();
        const workspace = path.join(root, "workspace");
        const lock = path.join(run, `command-${WORKSPACE_KEY}.lock`);
        let launches = 0;
        const request = {
            workspace,
            commandId: "build",
            signal: new AbortController().signal,
            timeoutMs: 5000,
            authorize() {},
            acquire: lease.tryAcquire,
            run: async () => {
                launches++;
                rmSync(lock);
                writeFileSync(lock, "replacement");
                return {
                    commandId: "build",
                    status: "succeeded" as const,
                    exitCode: 0,
                    durationMs: 1,
                    stdout: "",
                    stderr: "",
                    outputTruncated: false
                };
            }
        };
        const outcome = await scheduler.submit(request);
        assert.equal(outcome.result.status, "infrastructure_error");
        assert.equal(outcome.cleanupVerified, false);
        assert.match(outcome.result.stderr, /guard could not be settled/u);
        assert.equal(scheduler.snapshot().quarantinedWorkspaces, 1);
        assert.deepEqual(scheduler.workspaceActivity(path.join(workspace, "nested")), {
            busy: false,
            quarantinedWorkspaces: [workspace]
        });
        assert.deepEqual(scheduler.workspaceActivity(path.join(root, "other")), {
            busy: false,
            quarantinedWorkspaces: []
        });
        assert.equal((await scheduler.submit(request)).result.status, "infrastructure_error");
        assert.equal(launches, 1);
        assert.equal(readFileSync(lock, "utf8"), "replacement");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("supervisor settlement is reclaimable only after both process identities are gone", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-supervised-lease-"));
    try {
        const run = path.join(root, "run");
        const lease = createWorkspaceLease(run, WORKSPACE_KEY);
        const lock = path.join(run, `command-${WORKSPACE_KEY}.lock`);
        const holder = exitedProcessId();
        writeFileSync(lock, `holder=${holder}\nprepared=1\ncommand=${process.pid}\nsupervised-settled=1\n`, { mode: 0o600 });
        assert.equal(inspectLeases(root)[0]?.settlement, "settled");
        assert.equal(lease.tryAcquire(), null);
        const supervisor = exitedProcessId();
        writeFileSync(lock, `holder=${holder}\nprepared=1\ncommand=${supervisor}\nsupervised-settled=1\n`);
        assert.equal(inspectLeases(root)[0]?.state, "abandoned");
        const reclaimed = lease.tryAcquire();
        assert.ok(reclaimed);
        reclaimed.release();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
