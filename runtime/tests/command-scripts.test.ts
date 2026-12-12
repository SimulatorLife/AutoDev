import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseWorkspaceConfig, WORKSPACE_CONFIG_SCHEMA, type WorkspaceScriptEntry } from "@simulatorlife/autodev-core";
import { WorkspaceCommandScriptsApprovalRepository } from "@simulatorlife/autodev-data/workspaces";

import { dispatchWorkspaceScriptsCommand } from "../src/cli/workspace-scripts.ts";
import {
    RUN_SCRIPT_COMMAND_ID,
    runScriptAdvertisedDefinition,
    workspaceScriptCommands,
    workspaceScriptDefinition
} from "../src/mcp/command-scripts.ts";
import { type CommandDefinition, parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { type ApprovedCommandScope, commandSandboxProfile, prepareCommand } from "../src/mcp/commands-execution.ts";
import { createCommandsMcpServer, effectiveCommands, effectiveScriptRunner } from "../src/mcp/commands-server.ts";
import { parseInstallActivationArguments } from "../src/platform/install-activation.ts";

const SHELL = realpathSync("/bin/sh");
const PRINTF = realpathSync("/usr/bin/printf");
const isHost = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

/**
A runner that records the script name and its fixed arguments in `ran`.
*/
const shellRunner = {
    description: "Run an approved script.",
    executable: "sh",
    args: ["-c", 'printf "%s" "$0 $*" > ran', "{script}"],
    parameters: {
        script: { type: "string", description: "The approved script.", minLength: 1, maxLength: 128, forbidLeadingDash: true }
    },
    timeoutMs: 10_000,
    executionClass: "workspace_mutation",
    concurrency: "exclusive"
} satisfies CommandDefinition;

function entries(scripts: Record<string, unknown>): Readonly<Record<string, WorkspaceScriptEntry>> {
    return parseWorkspaceConfig({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts } }).commands!.scripts;
}

function scopeFixture(t: test.TestContext): ApprovedCommandScope {
    const created = mkdtempSync(path.join(tmpdir(), "autodev-run-script-"));
    const base = realpathSync(created);
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const [workspace, scratch, cache, home] = ["workspace", "scratch", "cache", "home"].map((name) => path.join(base, name)) as [
        string,
        string,
        string,
        string
    ];
    for (const directory of [workspace, scratch, cache, home]) mkdirSync(directory, { mode: 0o700 });
    return {
        workspace,
        scratch,
        cache,
        toolchainRoots: [path.dirname(SHELL), path.dirname(PRINTF)],
        executables: { sh: SHELL, printf: PRINTF },
        hostHome: home,
        protectedHostPaths: [path.join(home, "allowed", "protected")]
    };
}

test("an approved script runs as the runner's argv plus its own fixed arguments and class", () => {
    const definition = workspaceScriptDefinition(
        shellRunner,
        "install:x",
        entries({ "install:x": { description: "Install", args: ["--fast"] } })["install:x"]!
    );
    assert.deepEqual(definition.args, [...shellRunner.args, "--fast"]);
    assert.deepEqual(definition.parameters.script?.type === "string" && definition.parameters.script.enum, ["install:x"]);
    assert.equal(definition.executionClass, "workspace_mutation");

    const host = workspaceScriptDefinition(
        shellRunner,
        "install",
        entries({ install: { description: "Install", executionClass: "host_install", hostWriteRoots: [".x"], postSettle: "service_restart" } })
            .install!
    );
    assert.deepEqual(host.hostWriteRoots, [".x"]);
    assert.equal(host.postSettle, "service_restart");
    assert.equal(host.requiresPackageRegistry, true);
});

test("a fixed argument cannot reference an option the runner does not declare, and the catalogue keeps host fields to host_install", () => {
    assert.throws(
        () => workspaceScriptDefinition(shellRunner, "build", entries({ build: { description: "Build", args: ["{command}"] } }).build!),
        /must name a required string parameter/u
    );
    assert.throws(
        () => parseCommandCatalogue({ version: 1, commands: { build: { ...shellRunner, hostWriteRoots: [".x"] } } }),
        /Exactly the host_install commands declare host write roots/u
    );
    assert.throws(
        () => parseCommandCatalogue({ version: 1, commands: { build: { ...shellRunner, postSettle: "service_restart" } } }),
        /Only host_install commands may run a post-settle action/u
    );
});

test("only scripts the workspace declares and the operator approved exactly become commands", () => {
    const declared = entries({ build: { description: "Build" }, lint: { description: "Lint" } });
    const sources = {
        readConfig: () => ({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts: declared }, playtest: null }),
        readApproval: () => ({
            schema: "autodev-workspace-command-scripts-approval-v1" as const,
            workspaceId: "owner/repo",
            scripts: { build: declared.build!, lint: { ...declared.lint!, args: ["--other"] } },
            approvedAt: "2026-12-11T00:00:00.000Z"
        })
    };
    assert.deepEqual(workspaceScriptCommands(shellRunner, "/w", "owner/repo", sources).keys().toArray(), ["build"]);
    assert.equal(workspaceScriptCommands(shellRunner, "/w", null, sources).size, 0);
    assert.equal(workspaceScriptCommands(undefined, "/w", "owner/repo", sources).size, 0);
    const advertised = runScriptAdvertisedDefinition(shellRunner, workspaceScriptCommands(shellRunner, "/w", "owner/repo", sources));
    assert.match(advertised.description, /build \(workspace_mutation\): Build/u);
});

test("run_script's catalogue entry is a runner, never a tool of its own, and only the orchestrator holds it", () => {
    const catalogue = parseCommandCatalogue({ version: 1, commands: {}, profiles: { p: { [RUN_SCRIPT_COMMAND_ID]: shellRunner } } });
    assert.equal(effectiveCommands({ role: "orchestrator", workspaceId: null, commandProfile: "p", catalogue }).has(RUN_SCRIPT_COMMAND_ID), false);
    assert.ok(effectiveScriptRunner({ role: "orchestrator", workspaceId: null, commandProfile: "p", catalogue }));
    assert.equal(effectiveScriptRunner({ role: "worker", workspaceId: null, commandProfile: "p", catalogue }), undefined);
});

test("a host install profile grants its roots, keeps host secrets denied and protects the approval files", () => {
    const profile = commandSandboxProfile("/workspace", "/scratch", "/cache", ["/toolchain"], {
        hostRoots: ["/home/.autodev"],
        protectedHostPaths: ["/home/.autodev/config/commands.json"]
    });
    const writeRule = profile.split("\n").find((line) => line.startsWith("(allow file-write*"))!;
    assert.match(writeRule, /\(subpath "\/home\/\.autodev"\)/u);
    assert.match(profile, /\(deny file-write\* \(subpath "\/home\/\.autodev\/config\/commands\.json"\)\)/u);
    assert.match(profile, /\\\.ssh\|\\\.aws/u);
    // An install builds from the host toolchain: host-wide reads and exec.
    assert.match(profile, /^\(allow file-read\*\)$/mu);
    assert.match(profile, /^\(allow process-exec\)$/mu);
    const ordinary = commandSandboxProfile("/workspace", "/scratch", "/cache", ["/toolchain"]);
    assert.doesNotMatch(ordinary, /\/home/u);
    assert.doesNotMatch(ordinary, /^\(allow (?:file-read\*|process-exec)\)$/mu);
});

test("[host] a host install writes only inside its approved roots, never a protected path", { skip: !isHost }, (t) => {
    const scope = { ...scopeFixture(t), registryEndpoint: "http://127.0.0.1:9/" };
    const home = scope.hostHome!;
    mkdirSync(path.join(home, "allowed", "protected"), { recursive: true });
    mkdirSync(path.join(home, "denied"));
    mkdirSync(path.join(home, ".ssh"));
    writeFileSync(path.join(home, ".ssh", "id"), "secret");
    const install = workspaceScriptDefinition(
        {
            ...shellRunner,
            args: [
                "-c",
                'echo in > "$HOME/allowed/x"; echo no > "$HOME/denied/y"; echo no > "$HOME/allowed/protected/z"; cat "$HOME/.ssh/id" > "$HOME/allowed/leak"; true',
                "{script}"
            ]
        },
        "install",
        entries({ install: { description: "Install", executionClass: "host_install", hostWriteRoots: ["allowed"] } }).install!
    );
    const prepared = prepareCommand(
        { ...scope, hostSearchPath: "/opt/host/bin:relative" },
        install,
        ["-c", install.args[1] as string, "install"],
        scope.scratch
    );
    // The install acts on the operator's home, Git configuration and tools.
    assert.equal(prepared.env.HOME, home);
    assert.equal(prepared.env.GIT_CONFIG_GLOBAL, undefined);
    assert.ok(prepared.env.PATH?.split(":").includes("/opt/host/bin"));
    assert.ok(!prepared.env.PATH?.split(":").includes("relative"));
    const ordinary = prepareCommand(
        scope,
        { ...install, executionClass: "workspace_mutation", hostWriteRoots: undefined, requiresPackageRegistry: undefined },
        [],
        scope.scratch
    );
    assert.equal(ordinary.env.HOME, scope.scratch);
    assert.equal(ordinary.env.GIT_CONFIG_GLOBAL, "/dev/null");
    const { spawnSync } = process.getBuiltinModule("node:child_process");
    const run = spawnSync(prepared.executable, prepared.args, { cwd: prepared.cwd, env: prepared.env });
    assert.equal(run.status, 0, String(run.stderr));
    assert.equal(readFileSync(path.join(home, "allowed", "x"), "utf8"), "in\n");
    assert.equal(existsSync(path.join(home, "denied", "y")), false);
    assert.equal(existsSync(path.join(home, "allowed", "protected", "z")), false);
    // Host-wide reads still never reach the host's secrets.
    assert.equal(readFileSync(path.join(home, "allowed", "leak"), "utf8"), "");
});

test("[host] run_script runs an approved script, refuses a changed one and reports its post-settle action", { skip: !isHost }, async (t) => {
    const scope = { ...scopeFixture(t), registryEndpoint: "http://127.0.0.1:9/" };
    const createdTasks = mkdtempSync(path.join(tmpdir(), "autodev-run-script-tasks-"));
    const taskDirectory = realpathSync(createdTasks);
    t.after(() => rmSync(taskDirectory, { recursive: true, force: true }));
    const declared = entries({
        build: { description: "Build", args: ["--fast"] },
        install: { description: "Install", executionClass: "host_install", hostWriteRoots: ["allowed"], postSettle: "service_restart" }
    });
    const scripts = new Map(Object.entries(declared).map(([name, entry]) => [name, workspaceScriptDefinition(shellRunner, name, entry)]));
    let current: ReadonlyMap<string, CommandDefinition> = scripts;
    const started: string[] = [];
    const created = createCommandsMcpServer({
        role: "orchestrator",
        workspaceId: "owner/repo",
        commandProfile: "p",
        catalogue: parseCommandCatalogue({ version: 1, commands: {}, profiles: { p: { [RUN_SCRIPT_COMMAND_ID]: shellRunner } } }),
        scope,
        taskDirectory,
        isAuthorized: () => true,
        tryAcquireWorkspace: () => ({ noteCommand: () => {}, release: () => {} }),
        scripts,
        currentScripts: () => current,
        startPostSettle: (action) => {
            started.push(action);
            return "scheduled";
        }
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "run-script-test", version: "1.0.0" });
    t.after(async () => {
        await client.close();
        await created.close();
    });
    await created.server.connect(serverTransport);
    await client.connect(clientTransport);
    assert.ok(created.commandIds.includes(RUN_SCRIPT_COMMAND_ID));

    const build = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "build" } });
    assert.equal(build.isError, false, JSON.stringify(build));
    assert.equal(readFileSync(path.join(scope.workspace, "ran"), "utf8"), "build --fast");
    assert.equal((build.structuredContent as { postSettle?: unknown }).postSettle, undefined);

    const install = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "install" } });
    assert.equal(install.isError, false, JSON.stringify(install));
    assert.deepEqual((install.structuredContent as { postSettle?: unknown }).postSettle, { action: "service_restart", status: "scheduled" });
    assert.deepEqual(started, ["service_restart"]);

    const unknown = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "deploy" } });
    assert.equal(unknown.isError, true);

    current = new Map([
        ["build", workspaceScriptDefinition(shellRunner, "build", entries({ build: { description: "Build", args: ["--slow"] } }).build!)]
    ]);
    const changed = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "build" } });
    assert.equal(changed.isError, true);
    assert.match(JSON.stringify(changed.content), /pending approval/u);
});

test("the operator approves exactly what the checkout declares, only for scripts its manifest defines, and can revoke it", (t) => {
    const scope = scopeFixture(t);
    const checkout = scope.workspace;
    const approvals = new WorkspaceCommandScriptsApprovalRepository(path.join(scope.hostHome!, "approvals"));
    const dependencies = { approvals, catalogLocalPath: () => checkout, cwd: () => checkout, now: () => new Date("2026-12-11T00:00:00.000Z") };
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
    writeFileSync(
        path.join(checkout, "autodev.jsonc"),
        `{\n  // Scripts AutoDev may run.\n  "schema": "${WORKSPACE_CONFIG_SCHEMA}",\n  "commands": { "scripts": { "build": { "description": "Build", "args": ["--fast"] } } }\n}\n`
    );
    assert.equal(dispatchWorkspaceScriptsCommand(["owner/repo", "approve"], dependencies), 0);
    assert.deepEqual(approvals.read("owner/repo")?.scripts.build?.args, ["--fast"]);

    writeFileSync(
        path.join(checkout, "autodev.jsonc"),
        JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts: { deploy: { description: "Deploy" } } } })
    );
    assert.throws(() => dispatchWorkspaceScriptsCommand(["owner/repo", "approve"], dependencies), /package\.json defines no script named deploy/u);
    // A refused approval leaves the previous one exactly as it was.
    assert.deepEqual(Object.keys(approvals.read("owner/repo")?.scripts ?? {}), ["build"]);

    assert.equal(dispatchWorkspaceScriptsCommand(["owner/repo", "revoke"], dependencies), 0);
    assert.equal(approvals.read("owner/repo"), null);
});

test("install activation takes exactly its paths and a bounded delay", () => {
    assert.deepEqual(parseInstallActivationArguments(["/repo", "/home", "/home/.codex", "5000"]), {
        repositoryRoot: "/repo",
        home: "/home",
        codexHome: "/home/.codex",
        delayMs: 5000
    });
    for (const invalid of [
        [],
        ["/repo", "/home", "/home/.codex"],
        ["/repo", "/home", "/home/.codex", "-1"],
        ["/repo", "/home", "/home/.codex", "60001"],
        ["/repo", "/home", "/home/.codex", "1", "extra"]
    ]) {
        assert.throws(() => parseInstallActivationArguments(invalid), /usage: install-activation\.ts/u);
    }
});
