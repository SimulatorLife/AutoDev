import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { SUPERVISED_NOT_STARTED_KEY, SUPERVISED_SETTLED_KEY } from "../src/mcp/command-recovery-record.ts";
import { CommandScheduler, type ScheduledCommand } from "../src/mcp/command-scheduler.ts";
import { parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { inspectCommandLeaseRoots, releaseCommandLease, type ResolvedCommandsScope, startCommandsServer } from "../src/mcp/commands-main.ts";
import type { CommandWorkspaceLease } from "../src/mcp/commands-server.ts";

const WORKSPACE = "handshake-fixture";

function deadPid(): number {
    return Number(
        execFileSync(process.execPath, ["-p", "process.pid"], {
            encoding: "utf8"
        }).trim()
    );
}

async function openWorkspaceLease(
    runDirectory: string,
    workspace: string,
    scratch: string,
    cache: string,
    workspaceKey: string
): Promise<{ tryAcquire: () => CommandWorkspaceLease | null }> {
    const printf = process.platform === "win32" ? process.execPath : realpathSync("/usr/bin/printf");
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
        taskDirectory: path.join(runDirectory, "command-tasks", `worker-${workspaceKey}`),
        currentScripts: () => new Map(),
        scopedCommands: new Map(),
        currentScopedCommands: () => new Map(),
        refusePostSettle: () => Promise.resolve(null),
        startPostSettle: () => "failed"
    };
    let tryAcquire: (() => CommandWorkspaceLease | null) | undefined;
    const scheduler = new CommandScheduler();
    scheduler.submit = async (request: ScheduledCommand) => {
        tryAcquire = request.acquire;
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
    const running = await startCommandsServer(resolved, serverTransport, { scheduler });
    const client = new Client({ name: "recovery-handshake-probe", version: "1.0.0" });
    await client.connect(clientTransport);
    try {
        await client.callTool({ name: "test", arguments: {} });
    } finally {
        await client.close();
        await running.close();
    }
    assert.ok(tryAcquire);
    return { tryAcquire };
}

async function fixture() {
    const autodevHome = mkdtempSync(path.join(tmpdir(), "autodev-recovery-handshake-"));
    const directory = path.join(autodevHome, "run");
    const workspace = path.join(autodevHome, "workspace");
    const scratch = path.join(autodevHome, "scratch");
    const cache = path.join(autodevHome, "cache");
    for (const candidate of [workspace, scratch, cache]) {
        mkdirSync(candidate, { mode: 0o700 });
    }
    const guard = path.join(directory, `command-${WORKSPACE}.lock`);
    const lease = await openWorkspaceLease(directory, workspace, scratch, cache, WORKSPACE);
    return {
        directory,
        guard,
        lease,
        inspect: () =>
            inspectCommandLeaseRoots({ AUTODEV_HOME: autodevHome }, autodevHome, autodevHome)
                .flatMap((root) => root.leases)
                .find((entry) => entry.workspaceKey === WORKSPACE),
        dispose: () => rmSync(autodevHome, { recursive: true, force: true })
    };
}

test("abandoned preparation is recoverable only with explicit no-launch evidence", async () => {
    const f = await fixture();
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

test("supervisor settlement remains authoritative after broker reply timeout", async () => {
    const f = await fixture();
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
    const f = await fixture();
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

test("a replaced guard cannot authorize supervisor registration", async () => {
    const f = await fixture();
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
