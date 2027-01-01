import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, CreateTaskResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { parseWorkspaceConfig, WORKSPACE_CONFIG_SCHEMA, type WorkspaceScriptEntry } from "@simulatorlife/autodev-core";

import { resolveCommandInvocation } from "../src/mcp/command-invocation.ts";
import {
    RUN_SCRIPT_COMMAND_ID,
    runScriptAdvertisedDefinition,
    workspaceScopedCommands,
    workspaceScriptCommands,
    workspaceValidationCommand
} from "../src/mcp/command-scripts.ts";
import { type CommandDefinition, commandInputCoverage, parseCommandCatalogue, resolveProfileCommands } from "../src/mcp/commands-catalogue.ts";
import { type CommandExecutionScope, commandSandboxProfile, commandWorkspaceKey, prepareCommand } from "../src/mcp/commands-execution.ts";
import { startCommandsServer } from "../src/mcp/commands-main.ts";
import { createCommandsMcpServer, effectiveCommands, effectiveScriptRunner, profileScriptRunner } from "../src/mcp/commands-server.ts";
import { parseInstallActivationArguments } from "../src/platform/install-activation.ts";

const SHELL = realpathSync("/bin/sh");
const PRINTF = realpathSync("/usr/bin/printf");
const isHost = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

/**
A runner that records the script name and its fixed arguments in `ran`.
*/
const shellRunner = {
    description: "Run a script.",
    executable: "sh",
    args: ["-c", 'printf "%s" "$0 $*" > ran', "{script}"],
    parameters: {
        script: { type: "string", description: "The script.", minLength: 1, maxLength: 128, forbidLeadingDash: true }
    },
    timeoutMs: 10_000,
    executionClass: "workspace_mutation",
    concurrency: "exclusive"
} satisfies CommandDefinition;

function entries(scripts: Record<string, unknown>): Readonly<Record<string, WorkspaceScriptEntry>> {
    return parseWorkspaceConfig({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts } }).commands!.scripts;
}

function scopeFixture(t: test.TestContext): CommandExecutionScope {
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

test("the stable script listing refers to the assigned manifest, never a snapshot of literal names", () => {
    const definition = runScriptAdvertisedDefinition(shellRunner);
    assert.ok(definition);
    assert.match(definition.description, /assigned workspace.*autodev\.jsonc/u);
    assert.deepEqual(definition.parameters.script, {
        ...shellRunner.parameters.script,
        description: "A script declared in the selected workspace's autodev.jsonc."
    });
    assert.equal(runScriptAdvertisedDefinition({ ...shellRunner, parameters: {} }), null);
});

test("a declared script runs as the runner's argv plus its own fixed arguments and class", () => {
    const definition = scriptDefinition(shellRunner, "install:x", { description: "Install", args: ["--fast"] })!;
    assert.deepEqual(definition.args, [...shellRunner.args, "--fast"]);
    assert.deepEqual(definition.parameters.script?.type === "string" && definition.parameters.script.enum, ["install:x"]);
    assert.equal(definition.executionClass, "workspace_mutation");

    const host = scriptDefinition(shellRunner, "install", {
        description: "Install",
        executionClass: "host_install",
        hostWriteRoots: [".x"],
        postSettle: "service_restart"
    })!;
    assert.deepEqual(host.hostWriteRoots, [".x"]);
    assert.equal(host.postSettle, "service_restart");
    assert.equal(host.requiresPackageRegistry, true);
});

test("a fixed argument cannot reference an option the runner does not declare, and the catalogue keeps host fields to host_install", () => {
    // A script whose fixed argument names no declared parameter is never
    // offered: the catalogue's own rules refuse the definition it would run.
    assert.equal(scriptDefinition(shellRunner, "build", { description: "Build", args: ["{command}"] }), undefined);
    assert.throws(
        () => parseCommandCatalogue({ version: 1, commands: { build: { ...shellRunner, args: [...shellRunner.args, "{command}"] } } }),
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

test("every script the workspace declares becomes a command, with no further step", () => {
    const readConfig = configReader({ build: { description: "Build" }, lint: { description: "Lint" } });
    const scripts = workspaceScriptCommands(shellRunner, "/w", readConfig);
    assert.deepEqual(scripts.keys().toArray(), ["build", "lint"]);
    assert.equal(workspaceScriptCommands(undefined, "/w", readConfig).size, 0);
    assert.equal(workspaceScriptCommands(shellRunner, "/w", () => null).size, 0);
});

test("run_script's catalogue entry is a runner, never a tool of its own, and only the orchestrator holds it", () => {
    const catalogue = parseCommandCatalogue({ version: 1, commands: {}, profiles: { p: { [RUN_SCRIPT_COMMAND_ID]: shellRunner } } });
    assert.equal(effectiveCommands({ role: "orchestrator", workspaceId: null, commandProfile: "p", catalogue }).has(RUN_SCRIPT_COMMAND_ID), false);
    assert.ok(effectiveScriptRunner({ role: "orchestrator", workspaceId: null, commandProfile: "p", catalogue }));
    assert.equal(effectiveScriptRunner({ role: "worker", workspaceId: null, commandProfile: "p", catalogue }), undefined);
});

const shippedCatalogueFile = new URL("../../config/commands.json", import.meta.url);
const shippedCatalogue = parseCommandCatalogue(JSON.parse(readFileSync(shippedCatalogueFile, "utf8")));

function configReader(scripts: Record<string, unknown>) {
    return () => parseWorkspaceConfig({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts } });
}

/**
The definition one declared script runs as, as the workspace's own scripts
resolve it.
*/
function scriptDefinition(runner: CommandDefinition, name: string, entry: Record<string, unknown>): CommandDefinition | undefined {
    return workspaceScriptCommands(runner, "/w", configReader({ [name]: entry })).get(name);
}

const vitestScript = {
    "test:unit": {
        description: "Vitest unit tests",
        executionClass: "validation",
        scope: { command: "test", testNamePatternOption: "--test-name-pattern=" }
    }
};

test("a scoped script gives a generic profile's command paths and a name filter, and leaves unscoped calls unchanged", (t) => {
    const created = mkdtempSync(path.join(tmpdir(), "autodev-scoped-script-"));
    const workspace = realpathSync(created);
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    mkdirSync(path.join(workspace, "tests"));
    writeFileSync(path.join(workspace, "tests", "-leading.test.ts"), "");
    const grant = { role: "worker", workspaceId: "owner/repo", commandProfile: "pnpm-node", catalogue: shippedCatalogue };
    // The worker holds test but not run_script: the scoped form runs as the
    // canonical command it already holds.
    assert.equal(effectiveScriptRunner(grant), undefined);
    const scoped = workspaceScopedCommands(effectiveCommands(grant), profileScriptRunner(grant), workspace, configReader(vitestScript));
    const test_ = effectiveCommands({ ...grant, scopedCommands: scoped }).get("test");
    assert.ok(test_?.selectors?.paths);
    assert.equal(test_.executionClass, "validation");
    assert.equal(test_.timeoutMs, effectiveCommands(grant).get("test")?.timeoutMs);
    // A path is passed ./-relative, so even one that begins with "-" is never
    // read as an option, and no "--" reaches a tool that would ignore it.
    assert.deepEqual(resolveCommandInvocation(test_, { paths: ["tests/-leading.test.ts"], testNamePattern: "parity" }, workspace).argv, [
        "run",
        "test:unit",
        "--test-name-pattern=parity",
        "./tests/-leading.test.ts"
    ]);
    // Prove the generated argument order against Node itself, not just the
    // vector: an option appended after the first file is treated as a test path
    // or ignored, causing both named tests to run.
    writeFileSync(
        path.join(workspace, "tests", "-leading.test.ts"),
        'import { test } from "node:test"; test("parity", () => {}); test("unselected", () => { throw new Error("unexpected test"); });'
    );
    const scopedArgv = resolveCommandInvocation(test_, { paths: ["tests/-leading.test.ts"], testNamePattern: "parity" }, workspace).argv;
    const { NODE_TEST_CONTEXT: _testContext, ...environment } = process.env;
    const selected = spawnSync(process.execPath, ["--test", ...scopedArgv.slice(2)], {
        cwd: workspace,
        env: environment,
        encoding: "utf8",
        timeout: 10_000
    });
    assert.equal(selected.status, 0, selected.stdout + selected.stderr);
    assert.match(selected.stdout, /parity/u);
    assert.doesNotMatch(selected.stdout, /unexpected test/u);
    assert.deepEqual(resolveCommandInvocation(test_, {}, workspace).argv, ["test"]);
    assert.throws(() => resolveCommandInvocation(test_, { paths: ["tests/missing.test.ts"] }, workspace));
});

test("a declared worker budget bounds whole and scoped test runs, and a call may override it without changing what the run covers", (t) => {
    const created = mkdtempSync(path.join(tmpdir(), "autodev-worker-budget-"));
    const workspace = realpathSync(created);
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    writeFileSync(path.join(workspace, "a.test.ts"), "");
    const declared = {
        description: "Tests",
        executionClass: "validation",
        args: ["--reporter=dot"],
        scope: { command: "test", testNamePatternOption: "--name=", workers: { option: "--workers=", default: 4 } }
    };
    for (const [commandProfile, runner] of [
        ["pnpm-node", ["run", "test"]],
        ["npm-node", ["run", "test", "--"]]
    ] as const) {
        const grant = { role: "worker", workspaceId: "owner/repo", commandProfile, catalogue: shippedCatalogue };
        const scoped = workspaceScopedCommands(effectiveCommands(grant), profileScriptRunner(grant), workspace, configReader({ test: declared }));
        const run = (input: Record<string, unknown>) => resolveCommandInvocation(scoped.get("test")!, input, workspace);

        assert.deepEqual(run({}), { argv: [...runner, "--workers=4"], selection: null });
        assert.deepEqual(run({ workers: "2" }), { argv: [...runner, "--workers=2"], selection: null }, "a budget never narrows the run");
        assert.deepEqual(run({ workers: "2", testNamePattern: "x", paths: ["a.test.ts"] }), {
            argv: [...runner, "--reporter=dot", "--workers=2", "--name=x", "./a.test.ts"],
            selection: { paths: ["a.test.ts"], options: { testNamePattern: "x" } }
        });
        for (const workers of ["0", "65", "4 --watch", 4]) assert.throws(() => run({ workers }), /violates its declared bounds/u);
    }
    assert.deepEqual(scriptDefinition(shellRunner, "test", declared)!.args, [...shellRunner.args, "--reporter=dot", "--workers=4"]);
});

test("workspace validation isolation narrows the command and its freshness boundary without enabling coalescing", (t) => {
    const scope = scopeFixture(t);
    const manifest = path.join(scope.workspace, "autodev.jsonc");
    const profile = resolveProfileCommands(shippedCatalogue, "pnpm-node");
    const testCommand = profile.test!;
    const build = profile.build!;
    assert.equal(workspaceValidationCommand(testCommand, scope.workspace), testCommand);
    writeFileSync(manifest, JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { isolatedValidationPaths: [".claude/worktrees"] } }));
    const selected = workspaceValidationCommand(testCommand, scope.workspace);
    assert.equal(selected.coalescing, undefined);
    assert.deepEqual(selected.isolatedPaths, [".claude/worktrees"]);
    assert.deepEqual(commandInputCoverage(selected), { version: 1, roots: ["."], excluded: [{ path: ".claude/worktrees", kind: "isolated" }] });
    assert.equal(workspaceValidationCommand(build, scope.workspace), build);
    const runner = profileScriptRunner({ commandProfile: "pnpm-node", catalogue: shippedCatalogue })!;
    const scoped = workspaceScopedCommands(
        new Map([["test", testCommand]]),
        runner,
        scope.workspace,
        configReader({ "test:unit": { description: "Vitest unit tests", executionClass: "validation", scope: { command: "test" } } })
    ).get("test")!;
    const nested = path.join(scope.workspace, ".claude", "worktrees");
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(nested, "hidden.test.ts"), "");
    assert.throws(
        () =>
            resolveCommandInvocation(
                workspaceValidationCommand(scoped, scope.workspace),
                { paths: [".claude/worktrees/hidden.test.ts"] },
                scope.workspace
            ),
        /outside this command's readable validation inputs/u
    );
    assert.throws(
        () =>
            workspaceValidationCommand(
                { ...testCommand, generatedOutputs: [{ path: ".claude/worktrees/out", kind: "directory" }], coalescing: "verified_inputs" },
                scope.workspace
            ),
        /non-overlapping/u
    );
    writeFileSync(manifest, "invalid JSON");
    assert.throws(() => workspaceValidationCommand(testCommand, scope.workspace), /configuration is invalid/u);
});

test(
    "[host] a live declared validation boundary is enforced through the Commands MCP call and recorded in its freshness proof",
    { skip: !isHost },
    async (t) => {
        const fixture = scopeFixture(t);
        const node = realpathSync(process.execPath);
        const scope = { ...fixture, toolchainRoots: [...fixture.toolchainRoots, path.dirname(node)], executables: { ...fixture.executables, node } };
        const nested = path.join(scope.workspace, ".claude", "worktrees");
        mkdirSync(nested, { recursive: true });
        writeFileSync(path.join(nested, "private.txt"), "nested checkout");
        writeFileSync(path.join(scope.workspace, "source.txt"), "source");
        const manifest = path.join(scope.workspace, "autodev.jsonc");
        const createdTasks = mkdtempSync(path.join(tmpdir(), "autodev-validation-isolation-tasks-"));
        const taskDirectory = realpathSync(createdTasks);
        t.after(() => rmSync(taskDirectory, { recursive: true, force: true }));
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: "owner/repo",
            commandProfile: "p",
            catalogue: parseCommandCatalogue({
                version: 1,
                commands: {},
                profiles: {
                    p: {
                        test: {
                            description: "Probe workspace validation",
                            executable: "sh",
                            args: [
                                "-c",
                                "if cat .claude/worktrees/private.txt >/dev/null 2>&1; then exit 2; fi; if (printf changed > .claude/worktrees/private.txt) 2>/dev/null; then exit 3; fi; cat source.txt"
                            ],
                            executionClass: "validation",
                            concurrency: "exclusive",
                            // Covers observing the inputs too, which a loaded host slows.
                            timeoutMs: 15_000
                        }
                    }
                }
            }),
            scope,
            taskDirectory,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => ({ noteCommand: () => {}, release: () => {} }),
            allowGoalObservation: () => true
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "validation-isolation-test", version: "1.0.0" });
        t.after(async () => {
            await client.close();
            await created.close();
        });
        await created.server.connect(serverTransport);
        await client.connect(clientTransport);
        // The manifest can be added after the server is warm; the invocation uses the current boundary.
        writeFileSync(manifest, JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { isolatedValidationPaths: [".claude/worktrees"] } }));
        const call = async () => {
            const result = await client.callTool({ name: "test", arguments: {} });
            assert.equal(result.isError, false, JSON.stringify(result));
            const content = result.structuredContent as { inputFreshness?: string; inputRevision?: string; inputCoverage?: { excluded: unknown } };
            assert.equal(content.inputFreshness, "unchanged", JSON.stringify(result));
            assert.deepEqual(content.inputCoverage?.excluded, [{ path: ".claude/worktrees", kind: "isolated" }]);
            assert.ok(content.inputRevision);
            return content.inputRevision;
        };
        const before = await call();
        assert.equal(readFileSync(path.join(nested, "private.txt"), "utf8"), "nested checkout");
        writeFileSync(path.join(nested, "new-entry.txt"), "another worktree write");
        assert.equal(await call(), before);
        writeFileSync(path.join(scope.workspace, "source.txt"), "new source");
        assert.notEqual(await call(), before);
        rmSync(nested, { recursive: true, force: true });
        symlinkSync(scope.workspace, nested);
        const redirected = await client.callTool({ name: "test", arguments: {} });
        assert.equal(redirected.isError, true, JSON.stringify(redirected));
        const content = redirected.structuredContent as { status?: string; exitCode?: number | null };
        assert.equal(content.status, "infrastructure_error");
        assert.equal(content.exitCode, null);
    }
);

test("a scoped script widens a command only where it matches the command's class and the profile has no selectors", () => {
    const grant = { role: "worker", workspaceId: "owner/repo", commandProfile: "pnpm-node", catalogue: shippedCatalogue };
    const commands = effectiveCommands(grant);
    const runner = profileScriptRunner(grant);
    const widened = (scripts: Record<string, unknown>) => workspaceScopedCommands(commands, runner, "/w", configReader(scripts)).keys().toArray();
    assert.deepEqual(widened(vitestScript), ["test"]);
    assert.deepEqual(
        widened({ "lint:js": { description: "ESLint", scope: { command: "lint" } } }),
        [],
        "a workspace_mutation script cannot scope lint"
    );
    assert.deepEqual(widened({ "lint:fix": { description: "ESLint fix", scope: { command: "lint_fix" } } }), ["lint_fix"]);
    // AutoDev's own profile scopes its commands itself.
    const autodev = { ...grant, commandProfile: "autodev" };
    assert.equal(
        workspaceScopedCommands(
            effectiveCommands(autodev),
            profileScriptRunner(autodev)!,
            "/w",
            configReader({ "test:unit": { description: "Vitest unit tests", executionClass: "validation", scope: { command: "test" } } })
        ).has("test"),
        false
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

test("a host install profile grants its roots, keeps host secrets denied and protects the Workspaces records", () => {
    const profile = commandSandboxProfile("/workspace", "/scratch", "/cache", ["/toolchain"], {
        hostRoots: ["/home/.codex"],
        protectedHostPaths: ["/home/.codex/workspaces"]
    });
    const writeRule = profile.split("\n").find((line) => line.startsWith("(allow file-write*"))!;
    assert.match(writeRule, /\(subpath "\/home\/\.codex"\)/u);
    assert.match(profile, /\(deny file-write\* \(subpath "\/home\/\.codex\/workspaces"\)\)/u);
    assert.match(profile, /\\\.ssh\|\\\.aws/u);
    // An install builds from the host toolchain: host-wide reads and exec.
    assert.match(profile, /^\(allow file-read\*\)$/mu);
    assert.match(profile, /^\(allow process-exec\)$/mu);
    const ordinary = commandSandboxProfile("/workspace", "/scratch", "/cache", ["/toolchain"]);
    assert.doesNotMatch(ordinary, /\/home/u);
    assert.doesNotMatch(ordinary, /^\(allow (?:file-read\*|process-exec)\)$/mu);
});

test("[host] a host install writes only inside its declared roots, never a protected path", { skip: !isHost }, (t) => {
    const scope = { ...scopeFixture(t), registryEndpoint: "http://127.0.0.1:9/" };
    const home = scope.hostHome!;
    mkdirSync(path.join(home, "allowed", "protected"), { recursive: true });
    mkdirSync(path.join(home, "denied"));
    mkdirSync(path.join(home, ".ssh"));
    writeFileSync(path.join(home, ".ssh", "id"), "secret");
    const install = scriptDefinition(
        {
            ...shellRunner,
            args: [
                "-c",
                'echo in > "$HOME/allowed/x"; echo no > "$HOME/denied/y"; echo no > "$HOME/allowed/protected/z"; cat "$HOME/.ssh/id" > "$HOME/allowed/leak"; true',
                "{script}"
            ]
        },
        "install",
        { description: "Install", executionClass: "host_install", hostWriteRoots: ["allowed"] }
    )!;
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
    const run = spawnSync(prepared.executable, prepared.args, { cwd: prepared.cwd, env: prepared.env });
    assert.equal(run.status, 0, String(run.stderr));
    assert.equal(readFileSync(path.join(home, "allowed", "x"), "utf8"), "in\n");
    assert.equal(existsSync(path.join(home, "denied", "y")), false);
    assert.equal(existsSync(path.join(home, "allowed", "protected", "z")), false);
    // Host-wide reads still never reach the host's secrets.
    assert.equal(readFileSync(path.join(home, "allowed", "leak"), "utf8"), "");
});

test("[host] run_script runs a declared script, follows its current declaration and reports its post-settle action", { skip: !isHost }, async (t) => {
    const scope = { ...scopeFixture(t), registryEndpoint: "http://127.0.0.1:9/" };
    const createdTasks = mkdtempSync(path.join(tmpdir(), "autodev-run-script-tasks-"));
    const taskDirectory = realpathSync(createdTasks);
    t.after(() => rmSync(taskDirectory, { recursive: true, force: true }));
    const scripts = workspaceScriptCommands(
        shellRunner,
        "/w",
        configReader({
            build: { description: "Build", args: ["--fast"] },
            install: { description: "Install", executionClass: "host_install", hostWriteRoots: ["allowed"], postSettle: "service_restart" }
        })
    );
    let current: ReadonlyMap<string, CommandDefinition> = scripts;
    const started: string[] = [];
    let refusal: string | null = null;
    const created = createCommandsMcpServer({
        role: "orchestrator",
        workspaceId: "owner/repo",
        commandProfile: "p",
        catalogue: parseCommandCatalogue({ version: 1, commands: {}, profiles: { p: { [RUN_SCRIPT_COMMAND_ID]: shellRunner } } }),
        scope,
        taskDirectory,
        isAuthorized: () => true,
        tryAcquireWorkspace: () => ({ noteCommand: () => {}, release: () => {} }),
        currentScripts: () => current,
        refusePostSettle: () => Promise.resolve(refusal),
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

    // A post-settle action that could not work stops the command itself, and
    // leaves a script without one alone.
    rmSync(path.join(scope.workspace, "ran"));
    refusal = "The Router cannot be replaced.";
    const refused = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "install" } });
    assert.equal(refused.isError, true);
    const refusedResult = refused.structuredContent as { status: string; stderr: string; workspaceMayHaveChanged: boolean; postSettle?: unknown };
    assert.equal(refusedResult.status, "failed");
    assert.match(refusedResult.stderr, /The Router cannot be replaced/u);
    assert.equal(refusedResult.workspaceMayHaveChanged, false);
    assert.equal(refusedResult.postSettle, undefined);
    assert.equal(existsSync(path.join(scope.workspace, "ran")), false, "a refused install never runs");
    assert.deepEqual(started, ["service_restart"]);
    const unaffected = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "build" } });
    assert.equal(unaffected.isError, false, JSON.stringify(unaffected));
    refusal = null;

    const unknown = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "deploy" } });
    assert.equal(unknown.isError, true);
    assert.match(JSON.stringify(unknown.content), /declares no such script\. Declared scripts: build, install\./u);

    current = workspaceScriptCommands(shellRunner, "/w", configReader({ build: { description: "Build", args: ["--slow"] } }));
    const changed = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "build" } });
    assert.equal(changed.isError, false, JSON.stringify(changed));
    assert.equal(readFileSync(path.join(scope.workspace, "ran"), "utf8"), "build --slow");
    const withdrawn = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "install" } });
    assert.equal(withdrawn.isError, true);
    assert.match(JSON.stringify(withdrawn.content), /declares no such script/u);
});

test("[host] a warm run_script resolves actual manifest updates inside one MCP session", { skip: !isHost }, async (t) => {
    const scope = scopeFixture(t);
    const taskPrefix = path.join(tmpdir(), "autodev-warm-manifest-tasks-");
    const taskDirectory = realpathSync(mkdtempSync(taskPrefix));
    t.after(() => rmSync(taskDirectory, { recursive: true, force: true }));
    const manifest = path.join(scope.workspace, "autodev.jsonc");
    const declare = (scripts: Record<string, unknown>) =>
        writeFileSync(manifest, JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts } }));
    declare({});
    const currentScripts = () => workspaceScriptCommands(shellRunner, scope.workspace);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const created = createCommandsMcpServer({
        role: "orchestrator",
        workspaceId: "owner/repo",
        commandProfile: "p",
        catalogue: parseCommandCatalogue({
            version: 1,
            commands: {},
            profiles: { p: { [RUN_SCRIPT_COMMAND_ID]: shellRunner } }
        }),
        scope,
        taskDirectory,
        isAuthorized: () => true,
        tryAcquireWorkspace: () => ({ noteCommand: () => {}, release: () => {} }),
        currentScripts
    });
    const client = new Client({ name: "warm-manifest-script-test", version: "1.0.0" });
    t.after(async () => {
        await client.close();
        await created.close();
    });
    await created.server.connect(serverTransport);
    await client.connect(clientTransport);
    const before = (await client.listTools()).tools.find((tool) => tool.name === RUN_SCRIPT_COMMAND_ID);
    assert.ok(before);
    const callBuild = () => client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "build" } });
    assert.equal((await callBuild()).isError, true);
    assert.equal(existsSync(path.join(scope.workspace, "ran")), false);

    declare({ build: { description: "Build", args: ["--fast"] } });
    const added = await callBuild();
    assert.equal(added.isError, false, JSON.stringify(added));
    assert.equal(readFileSync(path.join(scope.workspace, "ran"), "utf8"), "build --fast");
    const native = await client.request(
        {
            method: "tools/call",
            params: { name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "build" }, task: { ttl: 60_000 } }
        },
        CreateTaskResultSchema
    );
    declare({});
    const withdrawn = await callBuild();
    assert.equal(withdrawn.isError, true);
    assert.match(JSON.stringify(withdrawn.content), /declares no such script/u);
    const retrieved = await client.experimental.tasks.getTaskResult(native.task.taskId, CallToolResultSchema);
    assert.equal(retrieved.isError, false, JSON.stringify(retrieved));
    const injected = await client.callTool({
        name: RUN_SCRIPT_COMMAND_ID,
        arguments: { script: "build", args: ["--host"] }
    });
    assert.equal(injected.isError, true);
    assert.deepEqual(
        (await client.listTools()).tools.find((tool) => tool.name === RUN_SCRIPT_COMMAND_ID),
        before
    );
    writeFileSync(manifest, "{ invalid");
    assert.equal((await callBuild()).isError, true);
});

test("[host] a warm script tool admits current manifest additions and withdrawal without another tool listing", { skip: !isHost }, async (t) => {
    const scope = scopeFixture(t);
    const runPrefix = path.join(tmpdir(), "autodev-warm-script-run-");
    const runDirectory = realpathSync(mkdtempSync(runPrefix));
    t.after(() => rmSync(runDirectory, { recursive: true, force: true }));
    const taskDirectory = path.join(runDirectory, "tasks");
    const manifest = path.join(scope.workspace, "autodev.jsonc");
    const declare = (scripts: Record<string, unknown>) =>
        writeFileSync(manifest, JSON.stringify({ schema: WORKSPACE_CONFIG_SCHEMA, commands: { scripts } }));
    declare({});
    const currentScripts = () => workspaceScriptCommands(shellRunner, scope.workspace);
    const started: string[] = [];
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    // The real scope startup must also provision a registry proxy before the
    // first host_install declaration exists, not only the MCP input schema.
    const created = await startCommandsServer(
        {
            role: "orchestrator",
            workspaceId: "owner/repo",
            isGithubWorkspace: true,
            delivery: "local",
            observedProjectId: "project-identity",
            commandProfile: "p",
            catalogue: parseCommandCatalogue({ version: 1, commands: {}, profiles: { p: { [RUN_SCRIPT_COMMAND_ID]: shellRunner } } }),
            scope,
            workspace: scope.workspace,
            workspaceKey: commandWorkspaceKey(scope.workspace),
            runDirectory,
            taskDirectory,
            digest: "a".repeat(64),
            isAuthorized: () => true,
            currentScripts,
            scopedCommands: new Map(),
            currentScopedCommands: () => new Map(),
            refusePostSettle: () => Promise.resolve(null),
            startPostSettle: (action) => {
                started.push(action);
                return "scheduled";
            }
        },
        serverTransport
    );
    const client = new Client({ name: "warm-script-test", version: "1.0.0" });
    t.after(async () => {
        await client.close();
        await created.close();
    });
    await client.connect(clientTransport);
    const before = (await client.listTools()).tools.find((tool) => tool.name === RUN_SCRIPT_COMMAND_ID);
    assert.ok(before, "a granted runner remains discoverable before the first script is declared");
    assert.match(before.description ?? "", /autodev\.jsonc/u);
    const call = (script: string) => client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script } });
    const denied = await call("not-declared");
    assert.equal(denied.isError, true);
    assert.equal(existsSync(path.join(scope.workspace, "ran")), false);
    declare({ build: { description: "Build", args: ["--fast"] } });
    const added = await call("build");
    assert.equal(added.isError, false, JSON.stringify(added));
    assert.equal(readFileSync(path.join(scope.workspace, "ran"), "utf8"), "build --fast");
    // A command task retains its own admitted invocation/result even when the
    // manifest changes later. Withdrawal denies new work, not retrieval.
    const native = await client.request(
        { method: "tools/call", params: { name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "build" }, task: { ttl: 60_000 } } },
        CreateTaskResultSchema
    );
    declare({ install: { description: "Install", executionClass: "host_install", hostWriteRoots: ["allowed"], postSettle: "service_restart" } });
    const withdrawn = await call("build");
    assert.equal(withdrawn.isError, true);
    assert.match(JSON.stringify(withdrawn.content), /declares no such script/u);
    const retrieved = await client.experimental.tasks.getTaskResult(native.task.taskId, CallToolResultSchema);
    assert.equal(retrieved.isError, false, JSON.stringify(retrieved));
    const injected = await client.callTool({ name: RUN_SCRIPT_COMMAND_ID, arguments: { script: "install", args: ["--host"] } });
    assert.equal(injected.isError, true);
    assert.deepEqual(started, []);
    const installed = await call("install");
    assert.equal(installed.isError, false, JSON.stringify(installed));
    assert.deepEqual(started, ["service_restart"]);
    assert.deepEqual(
        (await client.listTools()).tools.find((tool) => tool.name === RUN_SCRIPT_COMMAND_ID),
        before
    );
    writeFileSync(manifest, "{ invalid");
    assert.equal((await call("install")).isError, true);
    assert.deepEqual(started, ["service_restart"]);
});

test(
    "[host] a role without run_script scopes its test through the declared script, and withdrawing it refuses only scoped calls",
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
            configReader({ "test:unit": { description: "Unit tests", executionClass: "validation", scope: { command: "test" } } })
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
        assert.match(JSON.stringify(refused.content), /no longer declares the script/u);
        rmSync(path.join(scope.workspace, "ran"));
        const stillUnscoped = await client.callTool({ name: "test", arguments: {} });
        assert.equal(stillUnscoped.isError, false, JSON.stringify(stillUnscoped));
        assert.equal(ran(), "unscoped");
    }
);

test("install activation takes one known step, exactly its paths and a bounded delay", () => {
    const paths = { repositoryRoot: "/repo", home: "/home", codexHome: "/home/.codex" };
    assert.deepEqual(parseInstallActivationArguments(["check", "/repo", "/home", "/home/.codex"]), { action: "check", ...paths });
    assert.deepEqual(parseInstallActivationArguments(["activate", "/repo", "/home", "/home/.codex", "5000"]), {
        action: "activate",
        ...paths,
        delayMs: 5000
    });
    for (const invalid of [
        [],
        ["/repo", "/home", "/home/.codex", "5000"],
        ["check", "/repo", "/home"],
        ["check", "/repo", "/home", "/home/.codex", "5000"],
        ["activate", "/repo", "/home", "/home/.codex"],
        ["activate", "/repo", "/home", "/home/.codex", "-1"],
        ["activate", "/repo", "/home", "/home/.codex", "60001"],
        ["activate", "/repo", "/home", "/home/.codex", "1", "extra"]
    ]) {
        assert.throws(() => parseInstallActivationArguments(invalid), /usage: install-activation\.ts/u);
    }
});
