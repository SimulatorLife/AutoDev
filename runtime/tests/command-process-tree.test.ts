/**
Descendant termination for a confined command.

A process group is not a command's lifetime. Non-interactive package
scripts may use independent groups, and must remain alive until their work
finishes. These tests drive the real executor under macOS Seatbelt and
verify normal execution, completion, cancellation and timeout cleanup.
*/
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { CommandScheduler, type ScheduledCommand } from "../src/mcp/command-scheduler.ts";
import { type CommandDefinition, parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { type CommandExecutionScope, resolveTrustedExecutables, runConfinedCommand } from "../src/mcp/commands-execution.ts";
import { inspectCommandLeaseRoots, type ResolvedCommandsScope, startCommandsServer } from "../src/mcp/commands-main.ts";
import type { CommandWorkspaceLease } from "../src/mcp/commands-server.ts";

const SHELL = realpathSync("/bin/sh");
const NODE = realpathSync(process.execPath);
const SANDBOX = "/usr/bin/sandbox-exec";

const fixture = {
    description: "Harmless fixture",
    executable: "printf",
    args: ["%s", "literal; $HOME"],
    parameters: {},
    timeoutMs: 3000,
    executionClass: "validation",
    concurrency: "exclusive"
} satisfies CommandDefinition;

/**
A private workspace, scratch and cache, with the system binaries and the
running Node binary trusted -- the same toolchain roots the Runtime admits
for a real command.
*/
function scopeFixture(root: string): CommandExecutionScope {
    const base = mkdtempSync(path.join(root, "scope-"));
    const workspace = path.join(base, "workspace");
    const scratch = path.join(base, "scratch");
    const cache = path.join(base, "cache");
    for (const directory of [workspace, scratch, cache]) {
        mkdirSync(directory, { mode: 0o700 });
    }
    const nodeDirectory = path.dirname(NODE);
    return {
        workspace,
        scratch,
        cache,
        toolchainRoots: [path.dirname(SHELL), nodeDirectory, path.dirname(nodeDirectory)],
        executables: { sh: SHELL, node: NODE }
    };
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}

function killIfAlive(pid: number): void {
    try {
        process.kill(pid, "SIGKILL");
    } catch {
        /*
already gone
*/
    }
}

/**
The script a confined command runs: it starts one descendant in the command's
own process group and one that detaches into a session of its own, it records
both process ids in the workspace, and it then stays alive so the command's
tree is intact while the test observes it.
*/
function spawnScript(pidFile: string): string {
    return [
        'const { spawn } = require("node:child_process");',
        'const { writeFileSync } = require("node:fs");',
        'const group = spawn("/bin/sleep", ["120"], { stdio: "ignore" });',
        'const detached = spawn("/bin/sleep", ["120"], { detached: true, stdio: "ignore" });',
        "detached.unref();",
        `writeFileSync(${JSON.stringify(pidFile)}, group.pid + " " + detached.pid);`,
        "setInterval(() => {}, 1000);"
    ].join(" ");
}

function readPids(pidFile: string): { group: number; detached: number } {
    const [group, detached] = readFileSync(pidFile, "utf8").trim().split(/\s+/u, 2);
    return { group: Number(group), detached: Number(detached) };
}

/**
The process groups the operating system reports, recorded continuously.

Recording the listing continuously captures the process group transition
independently of the fixture's own report.

Every group a process was ever seen in is kept, because a process that
detaches is briefly visible in its parent's group before it has called
setsid().
*/
function startProcessGroupRecorder(): {
    readonly groupsByPid: Map<string, Set<string>>;
    stop(): void;
} {
    const groupsByPid = new Map<string, Set<string>>();
    let isRecording = true;
    const record = (): void => {
        if (!isRecording) return;
        let listing: string;
        try {
            listing = execFileSync("/bin/ps", ["-A", "-o", "pid=", "-o", "pgid="], {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"]
            });
        } catch {
            return;
        }
        for (const line of listing.split("\n")) {
            const [pid, group] = line.trim().split(/\s+/u, 2);
            if (!pid || !group) continue;
            let seen = groupsByPid.get(pid);
            if (!seen) {
                seen = new Set<string>();
                groupsByPid.set(pid, seen);
            }
            seen.add(group);
        }
    };
    record();
    const timer = setInterval(record, 50);
    timer.unref();
    return {
        groupsByPid,
        stop() {
            isRecording = false;
            clearInterval(timer);
        }
    };
}

/**
Wait until the operating system has reported both descendants.

The recording is sampled, so a descendant the fixture has just spawned may
not be in it yet.
*/
async function waitForRecorded(
    recorder: { readonly groupsByPid: Map<string, Set<string>> },
    pids: { group: number; detached: number }
): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
        if (recorder.groupsByPid.has(String(pids.group)) && recorder.groupsByPid.has(String(pids.detached))) return;
        await new Promise((resolve) => {
            setTimeout(resolve, 25);
        });
    }
}

async function waitForPids(pidFile: string): Promise<{ group: number; detached: number }> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
        if (existsSync(pidFile)) {
            const pids = readPids(pidFile);
            if (Number.isSafeInteger(pids.group) && Number.isSafeInteger(pids.detached)) {
                return pids;
            }
        }
        await new Promise((resolve) => {
            setTimeout(resolve, 50);
        });
    }
    throw new Error("The confined command never recorded its descendants.");
}

test("an already cancelled command never launches or records a process", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-pre-abort-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scope = scopeFixture(root);
    const controller = new AbortController();
    controller.abort();
    const result = await runConfinedCommand("cancelled", fixture, fixture.args, scope, controller.signal, () =>
        assert.fail("a cancelled command started")
    );
    assert.equal(result.status, "cancelled");
    assert.equal(result.exitCode, null);
});

test(
    "a failed lease registration stops the spawned command before returning",
    { skip: process.platform !== "darwin" || !existsSync(SANDBOX) },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-registration-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const launched = path.join(scope.workspace, "launched");
        const definition = {
            ...fixture,
            executable: "sh",
            args: ["-c", 'printf started > "$1"; sleep 120', "fixture", launched],
            timeoutMs: 30_000
        } satisfies CommandDefinition;
        let startedPid: number | undefined;
        const result = await runConfinedCommand("registration_failure", definition, definition.args, scope, AbortSignal.timeout(35_000), (pid) => {
            startedPid = pid;
            t.after(() => killIfAlive(pid));
            throw new Error("fixture lease recording failure");
        });
        assert.ok(startedPid);
        assert.equal(result.status, "infrastructure_error");
        assert.match(result.stderr, /workspace lease/u);
        assert.equal(isAlive(startedPid), false);
        assert.equal(existsSync(launched), false, "registration must precede command launch");
    }
);

test(
    "[host] a cancelled command leaves no descendant running, not even a detached one",
    {
        skip: process.platform !== "darwin" || !existsSync(SANDBOX)
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-tree-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const pidFile = path.join(scope.workspace, "descendants.pid");
        const definition = {
            ...fixture,
            executable: "sh",
            args: ["-c", `${JSON.stringify(NODE)} -e ${JSON.stringify(spawnScript(pidFile))}`],
            timeoutMs: 60_000
        } satisfies CommandDefinition;
        const controller = new AbortController();
        const pending = runConfinedCommand("cancelled", definition, definition.args, scope, controller.signal);
        const pids = await waitForPids(pidFile);
        t.after(() => {
            killIfAlive(pids.group);
            killIfAlive(pids.detached);
        });
        assert.equal(isAlive(pids.detached), true, "the detached descendant started");
        controller.abort();
        const result = await pending;
        assert.equal(result.status, "cancelled");
        // The descendant that stayed in the command's group is gone with it.
        assert.equal(isAlive(pids.group), false);
        // The descendant that detached into its own session is gone too.
        assert.equal(isAlive(pids.detached), false);
    }
);

test(
    "[host] an expired command leaves no descendant running, not even a detached one",
    {
        skip: process.platform !== "darwin" || !existsSync(SANDBOX)
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-timeout-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const pidFile = path.join(scope.workspace, "descendants.pid");
        const definition = {
            ...fixture,
            executable: "sh",
            args: ["-c", `${JSON.stringify(NODE)} -e ${JSON.stringify(spawnScript(pidFile))}`],
            timeoutMs: 2000
        } satisfies CommandDefinition;
        const pending = runConfinedCommand("expired", definition, definition.args, scope, AbortSignal.timeout(30_000));
        const pids = await waitForPids(pidFile);
        t.after(() => {
            killIfAlive(pids.group);
            killIfAlive(pids.detached);
        });
        const result = await pending;
        assert.equal(result.status, "timed_out");
        assert.equal(isAlive(pids.group), false);
        assert.equal(isAlive(pids.detached), false);
    }
);

test(
    "[host] a detached descendant can finish legitimate work while its command is running",
    {
        skip: process.platform !== "darwin" || !existsSync(SANDBOX)
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-stray-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const pidFile = path.join(scope.workspace, "descendants.pid");
        const definition = {
            ...fixture,
            executable: "sh",
            args: ["-c", `${JSON.stringify(NODE)} -e ${JSON.stringify(spawnScript(pidFile))}`],
            timeoutMs: 60_000
        } satisfies CommandDefinition;
        const controller = new AbortController();
        const pending = runConfinedCommand("stray", definition, definition.args, scope, controller.signal);
        const pids = await waitForPids(pidFile);
        t.after(() => {
            killIfAlive(pids.group);
            killIfAlive(pids.detached);
        });
        // Cross multiple observation intervals. A separate process group is
        // normal for pnpm scripts and must not trigger an unsolicited kill.
        await new Promise((resolve) => {
            setTimeout(resolve, 1000);
        });
        assert.equal(isAlive(pids.detached), true);
        assert.equal(isAlive(pids.group), true);
        controller.abort();
        const result = await pending;
        assert.equal(result.status, "cancelled");
        assert.equal(isAlive(pids.group), false);
        assert.equal(isAlive(pids.detached), false);
    }
);

test(
    "[host] normal completion reaps an observed detached descendant holding inherited output pipes",
    {
        skip: process.platform !== "darwin" || !existsSync(SANDBOX)
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-completion-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const pidFile = path.join(scope.workspace, "leftover.pid");
        const script = [
            'const { spawn } = require("node:child_process");',
            'const { writeFileSync } = require("node:fs");',
            'const leftover = spawn("/bin/sleep", ["120"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });',
            "leftover.unref();",
            `writeFileSync(${JSON.stringify(pidFile)}, String(leftover.pid));`,
            'const work = spawn("/bin/sleep", ["1"], { detached: true, stdio: "ignore" });',
            'work.on("exit", (code, signal) => { if (code !== 0 || signal) process.exitCode = 1; else console.log("awaited work finished"); });'
        ].join(" ");
        const definition = {
            ...fixture,
            executable: "node",
            args: ["-e", script],
            timeoutMs: 15_000
        } satisfies CommandDefinition;
        const result = await runConfinedCommand("completed", definition, definition.args, scope, AbortSignal.timeout(20_000));
        const leftover = Number(readFileSync(pidFile, "utf8"));
        t.after(() => killIfAlive(leftover));
        assert.equal(result.status, "succeeded", result.stderr);
        assert.equal(result.exitCode, 0);
        assert.match(result.stdout, /awaited work finished/u);
        assert.equal(result.outputTruncated, false);
        assert.ok(result.durationMs < definition.timeoutMs);
        assert.equal(isAlive(leftover), false);
    }
);

test(
    "pnpm runs nested lifecycle scripts non-interactively under the command sandbox",
    {
        skip: process.platform !== "darwin" || !existsSync(SANDBOX) || !resolveTrustedExecutables(["pnpm"]).executables.pnpm
    },
    async (t) => {
        const trusted = resolveTrustedExecutables(["pnpm"]);
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-pnpm-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = { ...scopeFixture(root), ...trusted };
        writeFileSync(
            path.join(scope.workspace, "package.json"),
            JSON.stringify({
                name: "command-lifecycle-fixture",
                private: true,
                scripts: {
                    typecheck: "pnpm run typecheck:root",
                    "typecheck:root": 'node -e "setTimeout(() => console.log(42), 1000)"'
                }
            })
        );
        const definition = {
            ...fixture,
            executable: "pnpm",
            args: ["run", "typecheck"],
            timeoutMs: 30_000
        } satisfies CommandDefinition;
        const result = await runConfinedCommand("typecheck", definition, definition.args, scope, AbortSignal.timeout(35_000));
        assert.equal(result.status, "succeeded", result.stdout + result.stderr);
        assert.equal(result.exitCode, 0);
        assert.match(result.stdout, /\b42\b/u);
    }
);

test(
    "[host] the process tree is read from the operating system, not from the command",
    {
        skip: process.platform !== "darwin" || !existsSync(SANDBOX)
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-tree-read-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const pidFile = path.join(scope.workspace, "descendants.pid");
        const definition = {
            ...fixture,
            executable: "sh",
            args: ["-c", `${JSON.stringify(NODE)} -e ${JSON.stringify(spawnScript(pidFile))}`],
            timeoutMs: 60_000
        } satisfies CommandDefinition;
        const controller = new AbortController();
        // Record from before the command starts to capture the group transition.
        const recorder = startProcessGroupRecorder();
        t.after(() => recorder.stop());
        const pending = runConfinedCommand("tree", definition, definition.args, scope, controller.signal);
        const pids = await waitForPids(pidFile);
        t.after(() => {
            killIfAlive(pids.group);
            killIfAlive(pids.detached);
        });
        // The operating system reports both descendants of the command, and it
        // reports the detached one in a process group of its own.
        await waitForRecorded(recorder, pids);
        const groupChild = recorder.groupsByPid.get(String(pids.group));
        const detachedChild = recorder.groupsByPid.get(String(pids.detached));
        assert.ok(groupChild, "the operating system never reported the descendant");
        assert.ok(detachedChild, "the operating system never reported the detached descendant");
        assert.ok(
            [...detachedChild].some((group) => !groupChild.has(group)),
            "the detached descendant left the command's process group"
        );
        controller.abort();
        await pending;
    }
);

function inspectLeases(autodevHome: string) {
    return inspectCommandLeaseRoots({ AUTODEV_HOME: autodevHome }, autodevHome, autodevHome).flatMap((entry) => entry.leases);
}

async function openWorkspaceLease(
    runDirectory: string,
    scope: CommandExecutionScope,
    workspaceKey: string
): Promise<{ tryAcquire: () => CommandWorkspaceLease | null }> {
    const resolved: ResolvedCommandsScope = {
        role: "worker",
        workspace: scope.workspace,
        workspaceId: null,
        isGithubWorkspace: false,
        delivery: "local",
        observedProjectId: null,
        commandProfile: null,
        scope,
        catalogue: parseCommandCatalogue({
            version: 1,
            commands: {
                test: {
                    ...fixture,
                    executable: "node",
                    args: ["-e", ""]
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
                stdout: "",
                stderr: "",
                outputTruncated: false
            }
        };
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const running = await startCommandsServer(resolved, serverTransport, { scheduler });
    const client = new Client({ name: "process-tree-lease-probe", version: "1.0.0" });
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

test(
    "[host] independent supervision cleans up observed descendants after abrupt broker death and permits verified reclaim",
    {
        skip: process.platform !== "darwin" || !existsSync(SANDBOX),
        timeout: 45_000
    },
    async (t) => {
        const brokerCrashPrefix = path.join(tmpdir(), "autodev-broker-crash-");
        const root = realpathSync(mkdtempSync(brokerCrashPrefix));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const run = path.join(root, "run");
        const workspaceKey = "broker-crash";
        const pidFile = path.join(scope.workspace, "descendants.pid");
        const definition = {
            ...fixture,
            executable: "node",
            args: ["-e", spawnScript(pidFile)],
            timeoutMs: 60_000
        } satisfies CommandDefinition;
        const brokerScript = [
            'import path from "node:path";',
            'import { Client } from "@modelcontextprotocol/sdk/client/index.js";',
            'import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";',
            `import { parseCommandCatalogue } from ${JSON.stringify(new URL("../src/mcp/commands-catalogue.ts", import.meta.url).href)};`,
            `import { startCommandsServer } from ${JSON.stringify(new URL("../src/mcp/commands-main.ts", import.meta.url).href)};`,
            `const scope = ${JSON.stringify(scope)};`,
            `const run = ${JSON.stringify(run)};`,
            `const workspaceKey = ${JSON.stringify(workspaceKey)};`,
            `const definition = ${JSON.stringify(definition)};`,
            "const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();",
            "const running = await startCommandsServer({",
            '  role: "worker",',
            "  workspace: scope.workspace,",
            "  workspaceId: null,",
            "  isGithubWorkspace: false,",
            "  observedProjectId: null,",
            "  commandProfile: null,",
            "  scope,",
            "  catalogue: parseCommandCatalogue({ version: 1, commands: { test: definition } }),",
            '  digest: "sha256:" + "0".repeat(64),',
            "  isAuthorized: () => true,",
            "  workspaceKey,",
            "  runDirectory: run,",
            '  taskDirectory: path.join(run, "command-tasks", `worker-${workspaceKey}`),',
            "  currentScripts: () => new Map(),",
            "  scopedCommands: new Map(),",
            "  currentScopedCommands: () => new Map(),",
            '  startPostSettle: () => "failed"',
            "}, serverTransport);",
            'const client = new Client({ name: "broker-crash-fixture", version: "1.0.0" });',
            "await client.connect(clientTransport);",
            'await client.callTool({ name: "test", arguments: {} });',
            "await client.close();",
            "await running.close();"
        ].join("\n");
        const broker = spawn(NODE, ["--input-type=module", "--eval", brokerScript], {
            // An evaluated module resolves its packages from where it starts.
            cwd: import.meta.dirname,
            stdio: "ignore"
        });
        const exited = once(broker, "exit");
        void exited.catch(() => {});
        let pids: { group: number; detached: number } | undefined;
        try {
            pids = await waitForPids(pidFile);
            // Give the independent observer multiple opportunities to record
            // both descendants before killing the initiating broker.
            await new Promise<void>((resolve) => setTimeout(resolve, 1000));
            const record = inspectLeases(root)[0];
            assert.ok(record?.command);
            assert.equal(record.holder, broker.pid);
            assert.equal(record.isCommandAlive, true);
            assert.equal(record.settlement, "unrecorded");
            assert.equal(broker.kill("SIGKILL"), true);
            const [, signal] = await exited;
            assert.equal(signal, "SIGKILL");
            const deadline = Date.now() + 15_000;
            while (Date.now() < deadline) {
                const current = inspectLeases(root)[0];
                if (current?.state === "abandoned" && !isAlive(pids.group) && !isAlive(pids.detached)) break;
                await new Promise<void>((resolve) => setTimeout(resolve, 50));
            }
            const recovered = inspectLeases(root)[0];
            assert.equal(recovered?.settlement, "settled");
            assert.equal(recovered?.state, "abandoned");
            assert.equal(recovered?.isHolderAlive, false);
            assert.equal(recovered?.isCommandAlive, false);
            assert.equal(isAlive(pids.group), false);
            assert.equal(isAlive(pids.detached), false);
            const next = (await openWorkspaceLease(run, scope, workspaceKey)).tryAcquire();
            assert.ok(next, "verified crash settlement must not require force release");
            next.release();
            assert.deepEqual(inspectLeases(root), []);
        } finally {
            if (broker.exitCode === null && broker.signalCode === null) broker.kill("SIGKILL");
            try {
                await exited;
            } catch {
                // The broker already exited.
            }
            if (pids) {
                killIfAlive(pids.group);
                killIfAlive(pids.detached);
            }
        }
    }
);

test(
    "[host] confined command cannot inherit the supervisor recovery descriptor",
    { skip: process.platform !== "darwin" || !existsSync(SANDBOX) },
    async (t) => {
        const supervisorFdPrefix = path.join(tmpdir(), "autodev-supervisor-fd-");
        const root = realpathSync(mkdtempSync(supervisorFdPrefix));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const run = path.join(root, "run");
        const lease = (await openWorkspaceLease(run, scope, "descriptor-isolation")).tryAcquire();
        assert.ok(lease);
        const identity = statSync(path.join(run, "command-descriptor-isolation.lock"));
        const script = [
            'const { fstatSync } = require("node:fs");',
            "for (const fd of [3, 4]) {",
            "  let stat; try { stat = fstatSync(fd); } catch { continue; }",
            `  if (stat.dev === ${identity.dev} && stat.ino === ${identity.ino}) process.exitCode = 9;`,
            "}"
        ].join("\n");
        const definition = {
            ...fixture,
            executable: "node",
            args: ["-e", script]
        } satisfies CommandDefinition;
        let isVerified = true;
        try {
            const result = await runConfinedCommand(
                "descriptor_isolation",
                definition,
                definition.args,
                scope,
                AbortSignal.timeout(10_000),
                (pid) => lease.noteCommand(pid),
                () => {
                    isVerified = false;
                },
                lease.supervisorDescriptor
            );
            assert.equal(result.status, "succeeded", result.stderr);
            assert.equal(isVerified, true);
            assert.equal(inspectLeases(root)[0]?.settlement, "settled");
        } finally {
            lease.release(isVerified);
        }
    }
);
