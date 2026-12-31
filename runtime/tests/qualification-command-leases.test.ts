import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { createWorkspaceLease, inspectCommandLeaseRoots, readCommandLeaseDirectory } from "../src/mcp/commands-main.ts";
import { HostedCommandIndex, hostedCommandIndexFile } from "../src/mcp/hosted-command-index.ts";
import { commandsChecks } from "../src/qualification/checks/commands.ts";
import type { QualificationContext } from "../src/qualification/types.ts";

function fixture(t: TestContext): { context: QualificationContext; cliRun: string; gatewayRun: string } {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-qualify-command-leases-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const codexHome = path.join(root, "codex");
    const stateHome = path.join(root, "autodev");
    return {
        context: {
            codexHome,
            stateHome,
            home: root,
            repositoryRoot: root,
            environment: { HOME: root, CODEX_HOME: codexHome, AUTODEV_HOME: stateHome },
            platform: process.platform,
            generation: "fixture",
            now: () => new Date()
        },
        cliRun: path.join(stateHome, "run"),
        gatewayRun: path.join(codexHome, "run")
    };
}

async function qualify(context: QualificationContext, id = "commands.receipts") {
    const check = commandsChecks.find((candidate) => candidate.id === id);
    assert.ok(check);
    return check.run(context);
}

function exitedProcessId(): number {
    const child = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(child.status, 0);
    assert.ok(child.pid > 0);
    return child.pid;
}

function writeGuard(directory: string, name: string, record: string): string {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, `command-${name}.lock`);
    writeFileSync(file, record, { mode: 0o600 });
    return file;
}

test("held command lease in the gateway root cannot pass as a settled receipt", async (t) => {
    const { context, gatewayRun } = fixture(t);
    const held = createWorkspaceLease(gatewayRun, "held").tryAcquire();
    assert.ok(held);
    try {
        const file = path.join(gatewayRun, "command-held.lock");
        const before = readFileSync(file);
        const prepared = await qualify(context);
        assert.equal(prepared.status, "blocked");
        assert.match(prepared.detail ?? "", /1 active/u);
        assert.deepEqual(readFileSync(file), before);
        held.noteCommand(process.pid);
        assert.equal((readCommandLeaseDirectory(gatewayRun)?.leases ?? [])[0]?.settlement, "unrecorded");
        const active = await qualify(context);
        assert.equal(active.status, "blocked");
        assert.match(active.detail ?? "", /1 active/u);
    } finally {
        held.release();
    }
});

test("qualification reads the distinct Runtime lease root and preserves missing roots", async (t) => {
    const { context, cliRun, gatewayRun } = fixture(t);
    const held = createWorkspaceLease(cliRun, "runtime-held").tryAcquire();
    assert.ok(held);
    try {
        held.noteCommand(process.pid);
        const roots = inspectCommandLeaseRoots(context.environment, context.home, context.codexHome);
        assert.equal(roots.find((root) => root.status === "observed")?.leases[0]?.workspaceKey, "runtime-held");
        assert.equal(roots.find((root) => root.directory === gatewayRun)?.status, "absent");
        const verdict = await qualify(context);
        assert.equal(verdict.status, "blocked");
        assert.match(verdict.detail ?? "", /1 active/u);
        assert.equal(existsSync(gatewayRun), false);
    } finally {
        held.release();
    }
});

test("retained positive nonlaunch proof is not counted as execution settlement", async (t) => {
    const { context, gatewayRun } = fixture(t);
    const holder = exitedProcessId();
    const supervisor = exitedProcessId();
    const proof = writeGuard(gatewayRun, "not-launched", `holder=${holder}\nprepared=1\ncommand=${supervisor}\nsupervised-not-started=1\n`);
    const before = readFileSync(proof);
    const nonlaunch = (readCommandLeaseDirectory(gatewayRun)?.leases ?? [])[0];
    assert.equal(nonlaunch?.settlement, "settled", "cleanup settlement remains available to the existing scheduler");
    const absentExecution = await qualify(context);
    assert.equal(absentExecution.status, "untested");
    assert.match(absentExecution.detail ?? "", /0 verified settled, 1 proven not launched/u);
    assert.deepEqual(readFileSync(proof), before);
    const settled = writeGuard(gatewayRun, "settled", `holder=${holder}\nprepared=1\ncommand=${supervisor}\nsupervised-settled=1\n`);
    const settledBytes = readFileSync(settled);
    const verified = await qualify(context);
    assert.equal(verified.status, "passed");
    assert.match(verified.detail ?? "", /1 verified settled, 1 proven not launched/u);
    assert.match(verified.detail ?? "", /not terminal MCP command-task results/u);
    assert.deepEqual(readFileSync(settled), settledBytes);

    const uncertain = writeGuard(gatewayRun, "uncertain", `holder=${holder}\nprepared=1\ncommand=${supervisor}\nuncertain=1\n`);
    const uncertainBytes = readFileSync(uncertain);
    const blocked = await qualify(context);
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.detail ?? "", /1 unresolved/u);
    assert.deepEqual(readFileSync(uncertain), uncertainBytes);
});

test("direct lease inspection never materializes an absent run root", (t) => {
    const { cliRun } = fixture(t);
    assert.deepEqual(readCommandLeaseDirectory(cliRun)?.leases ?? [], []);
    assert.equal(existsSync(cliRun), false);
});

test("direct lease inspection does not discard a retained recovery guard without its lock", (t) => {
    const { cliRun } = fixture(t);
    const guard = path.join(cliRun, "command-interrupted.lock.recovery");
    mkdirSync(guard, { recursive: true, mode: 0o700 });
    const evidence = readCommandLeaseDirectory(cliRun)?.leases ?? [];
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0]?.workspaceKey, "interrupted");
    assert.equal(evidence[0]?.recoveryGuardPresent, true);
    assert.equal(evidence[0]?.state, "unverifiable");
    assert.equal(existsSync(guard), true);
});

test("two lexical state roots for the same physical run directory are observed once", async (t) => {
    const { context, cliRun } = fixture(t);
    const held = createWorkspaceLease(cliRun, "shared").tryAcquire();
    assert.ok(held);
    try {
        const linkedStateHome = path.join(context.home, "linked-autodev");
        symlinkSync(path.dirname(cliRun), linkedStateHome, "junction");
        const linkedContext = {
            ...context,
            codexHome: linkedStateHome,
            environment: { ...context.environment, CODEX_HOME: linkedStateHome }
        };
        const roots = inspectCommandLeaseRoots(linkedContext.environment, linkedContext.home, linkedContext.codexHome);
        assert.equal(roots.length, 1);
        assert.equal(roots[0]?.leases.length, 1);
        const verdict = await qualify(linkedContext);
        assert.equal(verdict.status, "blocked");
        assert.match(verdict.detail ?? "", /1 active/u);
    } finally {
        held.release();
    }
});

test("missing lease roots are untested without creating them, while unsafe or guard-only roots block", async (t) => {
    const { context, cliRun, gatewayRun } = fixture(t);
    assert.deepEqual(readCommandLeaseDirectory(cliRun)?.leases ?? [], []);
    assert.equal(existsSync(cliRun), false);
    const absent = await qualify(context);
    assert.equal(absent.status, "untested");
    assert.equal(existsSync(gatewayRun), false);
    assert.equal(existsSync(cliRun), false);

    mkdirSync(path.dirname(gatewayRun), { recursive: true });
    const redirected = path.join(context.home, "other");
    mkdirSync(redirected);
    writeFileSync(path.join(redirected, "marker"), "untouched");
    symlinkSync(redirected, gatewayRun, "junction");
    const unreadable = await qualify(context);
    assert.equal(unreadable.status, "blocked");
    assert.match(unreadable.detail ?? "", /1 unreadable run directories/u);
    assert.deepEqual(readdirSync(redirected), ["marker"]);

    rmSync(gatewayRun);
    mkdirSync(path.join(cliRun, "command-interrupted.lock.recovery"), { recursive: true, mode: 0o700 });
    const guard = await qualify(context);
    assert.equal(guard.status, "blocked");
    assert.match(guard.detail ?? "", /1 unresolved/u);
    assert.equal(existsSync(path.join(cliRun, "command-interrupted.lock.recovery")), true);
    assert.equal(existsSync(path.join(cliRun, "command-interrupted.lock")), false);
});

test("a hosted command scope that cannot be read or has no room is blocked, not healthy", async (t) => {
    const { context } = fixture(t);
    // The gateway keeps its records under its own state root, not the CLI's.
    const gateway = { ...context.environment, AUTODEV_HOME: context.codexHome };
    const verdict = () => qualify(context, "commands.hosted-capacity");
    assert.equal((await verdict()).status, "untested");
    const index = new HostedCommandIndex(hostedCommandIndexFile(gateway, "worker.commands"));
    const submit = (number: number) => {
        const key = number.toString(16).padStart(64, "0");
        index.upsert({
            key,
            requestDigest: key,
            owner: "fixture",
            toolName: "test",
            taskId: "",
            submissionId: randomUUID(),
            createdAt: Date.now(),
            expiresAt: Date.now() + 60_000,
            status: "creating"
        });
    };
    submit(0);
    assert.equal((await verdict()).status, "passed");
    for (let number = 1; number < 64; number += 1) submit(number);
    const full = await verdict();
    assert.equal(full.status, "blocked");
    assert.match(full.detail ?? "", /1 full, 0 unreadable\. One holds 64 of 64 unresolved submissions \(64 in progress/u);

    writeFileSync(hostedCommandIndexFile(gateway, "worker.commands"), "{broken", { mode: 0o600 });
    const unreadable = await verdict();
    assert.equal(unreadable.status, "blocked");
    assert.match(unreadable.detail ?? "", /0 full, 1 unreadable/u);
});
