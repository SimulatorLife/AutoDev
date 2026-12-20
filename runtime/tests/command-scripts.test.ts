import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseWorkspaceConfig, WORKSPACE_CONFIG_SCHEMA, type WorkspaceScriptEntry } from "@simulatorlife/autodev-core";

import { resolveCommandInvocation } from "../src/mcp/command-invocation.ts";
import {
    RUN_SCRIPT_COMMAND_ID,
    runScriptAdvertisedDefinition,
    scopedCommandDefinition,
    workspaceScopedCommands,
    workspaceScriptCommands,
    workspaceScriptDefinition
} from "../src/mcp/command-scripts.ts";
import { type CommandDefinition, parseCommandCatalogue } from "../src/mcp/commands-catalogue.ts";
import { type ApprovedCommandScope, commandSandboxProfile, prepareCommand } from "../src/mcp/commands-execution.ts";
import { createCommandsMcpServer, effectiveCommands, effectiveScriptRunner, profileScriptRunner } from "../src/mcp/commands-server.ts";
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

const shippedCatalogueFile = new URL("../../config/commands.json", import.meta.url);
const shippedCatalogue = parseCommandCatalogue(JSON.parse(readFileSync(shippedCatalogueFile, "utf8")));

function scopedSources(scripts: Record<string, unknown>, approved: Record<string, unknown> = scripts) {
    return {
        readConfig: () => ({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts: entries(scripts) }, playtest: null }),
        readApproval: () => ({
            schema: "autodev-workspace-command-scripts-approval-v1" as const,
            workspaceId: "owner/repo",
            scripts: entries(approved),
            approvedAt: "2026-12-19T00:00:00.000Z"
        })
    };
}

const vitestScript = {
    "test:unit": {
        description: "Vitest unit tests",
        executionClass: "validation",
        scope: { command: "test", testNamePatternOption: "--test-name-pattern=" }
    }
};

test("an approved scoped script gives a generic profile's command paths and a name filter, and leaves unscoped calls unchanged", (t) => {
    const created = mkdtempSync(path.join(tmpdir(), "autodev-scoped-script-"));
    const workspace = realpathSync(created);
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    mkdirSync(path.join(workspace, "tests"));
    writeFileSync(path.join(workspace, "tests", "-leading.test.ts"), "");
    const grant = { role: "worker", workspaceId: "owner/repo", commandProfile: "pnpm-node", catalogue: shippedCatalogue };
    // The worker holds test but not run_script: the scoped form runs as the
    // canonical command it already holds.
    assert.equal(effectiveScriptRunner(grant), undefined);
    const scoped = workspaceScopedCommands(
        effectiveCommands(grant),
        profileScriptRunner(grant),
        workspace,
        "owner/repo",
        scopedSources(vitestScript)
    );
    const test_ = effectiveCommands({ ...grant, scopedCommands: scoped }).get("test");
    assert.ok(test_?.selectors?.paths);
    assert.equal(test_.executionClass, "validation");
    assert.equal(test_.timeoutMs, effectiveCommands(grant).get("test")?.timeoutMs);
    // A path is passed ./-relative, so even one that begins with "-" is never
    // read as an option, and no "--" reaches a tool that would ignore it.
    assert.deepEqual(resolveCommandInvocation(test_, { paths: ["tests/-leading.test.ts"], testNamePattern: "parity" }, workspace).argv, [
        "run",
        "test:unit",
        "./tests/-leading.test.ts",
        "--test-name-pattern=parity"
    ]);
    assert.deepEqual(resolveCommandInvocation(test_, {}, workspace).argv, ["test"]);
    assert.throws(() => resolveCommandInvocation(test_, { paths: ["tests/missing.test.ts"] }, workspace));
});

test("a scoped script widens a command only where it is approved, matches the command's class and the profile has no selectors", () => {
    const grant = { role: "worker", workspaceId: "owner/repo", commandProfile: "pnpm-node", catalogue: shippedCatalogue };
    const commands = effectiveCommands(grant);
    const runner = profileScriptRunner(grant);
    const widened = (scripts: Record<string, unknown>, approved?: Record<string, unknown>) =>
        workspaceScopedCommands(commands, runner, "/w", "owner/repo", scopedSources(scripts, approved)).keys().toArray();
    assert.deepEqual(widened(vitestScript), ["test"]);
    assert.deepEqual(widened(vitestScript, { "test:unit": { ...vitestScript["test:unit"], scope: { command: "test" } } }), []);
    assert.deepEqual(
        widened({ "lint:js": { description: "ESLint", scope: { command: "lint" } } }),
        [],
        "a workspace_mutation script cannot scope lint"
    );
    assert.deepEqual(widened({ "lint:fix": { description: "ESLint fix", scope: { command: "lint_fix" } } }), ["lint_fix"]);
    // AutoDev's own profile scopes its commands itself.
    const autodev = { ...grant, commandProfile: "autodev" };
    const own = effectiveCommands(autodev).get("test")!;
    assert.equal(
        scopedCommandDefinition(own, profileScriptRunner(autodev)!, "test:unit", {
            ...entries(vitestScript)["test:unit"]!,
            scope: { command: "test", testNamePatternOption: null }
        }),
        null
    );
});

test("a script scope names one scopable command, a name filter only for test, and one script per command", () => {
    assert.throws(() => entries({ x: { description: "X", scope: { command: "typecheck" } } }), /scope.command must be one of/u);
    assert.throws(
        () => entries({ x: { description: "X", scope: { command: "lint", testNamePatternOption: "--grep=" } } }),
        /only for the test command/u
    );
    assert.throws(() => entries({ x: { description: "X", scope: { command: "test", testNamePatternOption: "-t" } } }), /"--name=" option prefix/u);
    assert.throws(
        () =>
            entries({
                a: { description: "A", executionClass: "validation", scope: { command: "test" } },
                b: { description: "B", executionClass: "validation", scope: { command: "test" } }
            }),
        /at most one script scoping test/u
    );
    assert.throws(
        () => entries({ x: { description: "X", executionClass: "host_install", hostWriteRoots: [".x"], scope: { command: "test" } } }),
        /scope is not valid for the host_install class/u
    );
});

test("only selected paths may be passed ./-relative ahead of an end-of-options marker", () => {
    const base = { description: "T", executable: "sh", timeoutMs: 1000, executionClass: "validation", concurrency: "exclusive" } as const;
    assert.doesNotThrow(() =>
        parseCommandCatalogue({
            version: 1,
            commands: {
                t: { ...base, args: [{ each: "paths", prefix: "./" }], selectors: { paths: { description: "P", kinds: ["file"], mustExist: true } } }
            }
        })
    );
    assert.throws(
        () =>
            parseCommandCatalogue({
                version: 1,
                commands: {
                    t: {
                        ...base,
                        args: [{ each: "name", prefix: "./" }],
                        parameters: {
                            name: { type: "string", description: "N", minLength: 1, maxLength: 8, optional: true, forbidLeadingDash: true }
                        }
                    }
                }
            }),
        /Only selected paths take the/u
    );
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

test(
    "[host] a role without run_script scopes its test through the approved script, and a changed approval refuses only scoped calls",
    { skip: !isHost },
    async (t) => {
        const scope = scopeFixture(t);
        writeFileSync(path.join(scope.workspace, "a.test.txt"), "");
        const createdTasks = mkdtempSync(path.join(tmpdir(), "autodev-scoped-script-tasks-"));
        const taskDirectory = realpathSync(createdTasks);
        t.after(() => rmSync(taskDirectory, { recursive: true, force: true }));
        const catalogue = parseCommandCatalogue({
            version: 1,
            commands: {},
            profiles: {
                p: {
                    [RUN_SCRIPT_COMMAND_ID]: shellRunner,
                    test: { ...shellRunner, args: ["-c", "printf unscoped > ran"], parameters: {}, executionClass: "validation" }
                }
            }
        });
        const grant = { role: "worker", workspaceId: "owner/repo", commandProfile: "p", catalogue };
        const scopedCommands = workspaceScopedCommands(
            effectiveCommands(grant),
            profileScriptRunner(grant),
            scope.workspace,
            "owner/repo",
            scopedSources({ "test:unit": { description: "Unit tests", executionClass: "validation", scope: { command: "test" } } })
        );
        let current = scopedCommands;
        const created = createCommandsMcpServer({
            ...grant,
            scope,
            taskDirectory,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => ({ noteCommand: () => {}, release: () => {} }),
            scopedCommands,
            currentScopedCommands: () => current
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "scoped-script-test", version: "1.0.0" });
        t.after(async () => {
            await client.close();
            await created.close();
        });
        await created.server.connect(serverTransport);
        await client.connect(clientTransport);
        assert.equal(created.commandIds.includes(RUN_SCRIPT_COMMAND_ID), false);
        const listed = (await client.listTools()).tools.find((tool) => tool.name === "test");
        assert.ok(listed?.inputSchema.properties && "paths" in listed.inputSchema.properties);
        const ran = () => readFileSync(path.join(scope.workspace, "ran"), "utf8");

        const scoped = await client.callTool({ name: "test", arguments: { paths: ["a.test.txt"] } });
        assert.equal(scoped.isError, false, JSON.stringify(scoped));
        assert.equal(ran(), "test:unit ./a.test.txt");
        const unscoped = await client.callTool({ name: "test", arguments: {} });
        assert.equal(unscoped.isError, false, JSON.stringify(unscoped));
        assert.equal(ran(), "unscoped");

        current = new Map();
        const refused = await client.callTool({ name: "test", arguments: { paths: ["a.test.txt"] } });
        assert.equal(refused.isError, true);
        assert.match(JSON.stringify(refused.content), /pending approval/u);
        rmSync(path.join(scope.workspace, "ran"));
        const stillUnscoped = await client.callTool({ name: "test", arguments: {} });
        assert.equal(stillUnscoped.isError, false, JSON.stringify(stillUnscoped));
        assert.equal(ran(), "unscoped");
    }
);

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
