import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
    chmodSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    truncateSync,
    writeFileSync
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, CancelTaskResultSchema, CreateTaskResultSchema, ListTasksResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { z } from "zod";

import { chatgptGoalSetInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import { runWithDependencyState } from "../src/mcp/command-dependency-state.ts";
import { observeCommandWorkspaceRevision } from "../src/mcp/command-input-revision.ts";
import { type CommandSelection, resolveCommandInvocation } from "../src/mcp/command-invocation.ts";
import { CommandScheduler, type ScheduledCommand } from "../src/mcp/command-scheduler.ts";
import { DurableCommandTaskStore } from "../src/mcp/command-task-store.ts";
import {
    COMMAND_NO_PROCESS_LAUNCH_META,
    CommandCatalogueError,
    type CommandDefinition,
    commandInputSchema,
    type CommandResult,
    isSafeWorkspaceRelativePath,
    parseCommandCatalogue,
    parseCommandCatalogueText,
    parseCommandInput,
    requiresGoalInputObservation,
    resolveProfileCommands
} from "../src/mcp/commands-catalogue.ts";
import {
    type CommandExecutionScope,
    commandSandboxProfile,
    commandWorkspaceKey,
    prepareCommand,
    resolveTrustedExecutables,
    runConfinedCommand
} from "../src/mcp/commands-execution.ts";
import { catalogueDigest, resolveCommandsScope, type ResolvedCommandsScope, startCommandsServer } from "../src/mcp/commands-main.ts";
import { classifyRegistryPath, rewriteRegistryUrls } from "../src/mcp/commands-registry-paths.ts";
import { REGISTRY_IDENTITY_ORIGIN, REGISTRY_PROXY_MAX_ACTIVE_REQUESTS, startRegistryProxy } from "../src/mcp/commands-registry-proxy.ts";
import { type CommandWorkspaceLease, createCommandsMcpServer, effectiveCommands } from "../src/mcp/commands-server.ts";
import {
    configureCommandExecutionTelemetry,
    recordCommandExecutionSpan,
    setTestExporter,
    shutdownTelemetryForTest
} from "../src/mcp/mcp-telemetry.ts";
import { findExecutable } from "../src/shared/executable-path.ts";
import { roleContract } from "../src/shared/execution-contract.ts";
import { pnpmHome } from "../src/shared/managed-toolchain.ts";
import { createShortTemporaryDirectory } from "../src/shared/short-temporary-directory.ts";
import { requestThroughRegistryProxy } from "./support/registry-proxy-request.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

/**
A lease that records no command and does nothing when it is released.

Most tests only need the server to believe it holds the workspace.
*/
function inertLease(onRelease: () => void = () => {}): CommandWorkspaceLease {
    return {
        noteCommand: () => {},
        release: onRelease
    };
}

/**
A command prepared for its identity and launchability, as advertising and
coalescing prepare it: against the scope's scratch root rather than a
per-execution directory.
*/
function prepareIdentity(scope: CommandExecutionScope, definition: CommandDefinition) {
    return prepareCommand(scope, definition, literalArguments(definition), scope.scratch);
}

function noInputArguments(definition: CommandDefinition): readonly string[] | null {
    try {
        return resolveCommandInvocation(definition, {}, process.cwd()).argv;
    } catch (error) {
        if (error instanceof CommandCatalogueError && ["INVALID_PARAMETER", "INVALID_SELECTION", "MISSING_PARAMETER"].includes(error.code)) {
            return null;
        }
        throw error;
    }
}

/**
The argument vector this fixture resolves from empty input.
*/
function literalArguments(definition: CommandDefinition): readonly string[] {
    const argv = noInputArguments(definition);
    assert.ok(argv, "the fixture has a no-argument invocation");
    return argv;
}

const PRINTF = process.platform === "win32" ? process.execPath : realpathSync("/usr/bin/printf");
const SHELL = process.platform === "win32" ? process.execPath : realpathSync("/bin/sh");

const fixture = {
    description: "Harmless fixture",
    executable: "printf",
    args: ["%s", "literal; $HOME"],
    parameters: {},
    timeoutMs: 3000,
    executionClass: "validation",
    concurrency: "exclusive"
} satisfies CommandDefinition;

const catalogue = { version: 1, commands: { fixture } };

/**
A private workspace, scratch and cache, with the system binaries trusted.
*/
function scopeFixture(root: string): CommandExecutionScope {
    const base = mkdtempSync(path.join(root, "scope-"));
    const workspace = path.join(base, "workspace");
    const scratch = path.join(base, "scratch");
    const cache = path.join(base, "cache");
    for (const directory of [workspace, scratch, cache]) {
        mkdirSync(directory, { mode: 0o700 });
    }
    return {
        workspace,
        scratch,
        cache,
        toolchainRoots: [path.dirname(PRINTF), path.dirname(SHELL)],
        executables: { printf: PRINTF, sh: SHELL }
    };
}

test("command execution spans reuse the MCP tracer without double-counting or leaking command content", async () => {
    const exporter = new InMemorySpanExporter();
    configureCommandExecutionTelemetry("worker", "owner/repository");
    setTestExporter(exporter);
    try {
        const outcome: CommandResult = {
            commandId: "test",
            status: "failed",
            exitCode: 3,
            durationMs: 42,
            stdout: "private-command-output",
            stderr: "private-error-output",
            outputTruncated: false
        };
        let calls = 0;
        const result = await recordCommandExecutionSpan(
            "test",
            "validation",
            async () => {
                calls += 1;
                return outcome;
            },
            { metadata: { sessionId: "private-session-id" } }
        );
        assert.equal(result, outcome);
        const failure = new Error("private-exception-message");
        await assert.rejects(
            recordCommandExecutionSpan("typecheck", "validation", async () => {
                calls += 1;
                throw failure;
            }),
            (error: unknown) => error === failure
        );
        assert.equal(calls, 2);
        const spans = exporter.getFinishedSpans();
        assert.equal(spans.length, 2);
        for (const span of spans) {
            assert.equal(span.name, "command.execute");
            assert.equal(span.attributes["mcp.method.name"], undefined);
            assert.equal(span.attributes["gen_ai.operation.name"], undefined);
            assert.equal(span.resource.attributes["service.name"], "autodev-commands-mcp");
            assert.equal(span.resource.attributes["autodev.agent.role"], "worker");
            assert.equal(span.resource.attributes["autodev.workspace"], "owner/repository");
            assert.doesNotMatch(JSON.stringify(span.attributes), /private-/u);
            assert.equal(span.events.length, 0);
        }
        assert.equal(spans[0]?.attributes["autodev.command.outcome"], "failed");
        assert.equal(spans[0]?.attributes["autodev.command.exit_code"], 3);
        assert.equal(spans[0]?.attributes["autodev.command.duration_ms"], 42);
        assert.equal(spans[1]?.attributes["autodev.command.outcome"], "infrastructure_error");
        assert.equal(spans[1]?.attributes["autodev.command.exit_code"], undefined);
    } finally {
        await shutdownTelemetryForTest();
        setTestExporter(null);
    }
});

test("catalogue text enforces the installed reader's UTF-8 byte limit, not character count", () => {
    const text = JSON.stringify({ version: 1, commands: { fixture: { ...fixture, description: "é" } } });
    const limit = 1024 * 1024;
    const exact = text + " ".repeat(limit - Buffer.byteLength(text));
    assert.equal(Buffer.byteLength(exact), limit);
    assert.equal(parseCommandCatalogueText(exact).commands.fixture?.description, "é");
    const oversized = exact + " ";
    assert.equal(oversized.length, limit);
    assert.throws(() => parseCommandCatalogueText(oversized), /size limit/u);
});

test("a catalogue that declares one key twice is rejected, not silently resolved", () => {
    const text = JSON.stringify(catalogue, null, 2);
    assert.deepEqual(parseCommandCatalogueText(text), parseCommandCatalogue(catalogue));
    // JSON.parse alone keeps the last of two equal keys: the reviewed first
    // definition would not be the effective one.
    const duplicateCommand = text.replace('"commands": {', () => `"commands": {\n    "fixture": ${JSON.stringify({ ...fixture, args: ["first"] })},`);
    assert.equal(JSON.parse(duplicateCommand).commands.fixture.args[0], "%s");
    const duplicateField = text.replace('"executable": "printf",', '"executable": "sh", "executable": "printf",');
    // An escaped spelling of the same key is the same key.
    const escapedDuplicate = text.replace('"version": 1,', String.raw`"version": 1, "vers\u0069on": 1,`);
    for (const [duplicated, key] of [
        [duplicateCommand, "fixture"],
        [duplicateField, "executable"],
        [escapedDuplicate, "version"]
    ] as const) {
        assert.throws(
            () => parseCommandCatalogueText(duplicated),
            (error: unknown) =>
                error instanceof CommandCatalogueError && error.code === "DUPLICATE_CATALOGUE_KEY" && error.message.includes(`"${key}"`)
        );
    }
    // Equal keys in different objects, or equal strings that are values, are
    // not duplicates.
    assert.doesNotThrow(() =>
        parseCommandCatalogueText(
            JSON.stringify({
                version: 1,
                commands: {
                    fixture: { ...fixture, description: "fixture" },
                    other: {
                        ...fixture,
                        description: "fixture",
                        args: ["description", "{fixture}"],
                        parameters: {
                            fixture: { description: "x", minLength: 1, maxLength: 2 }
                        }
                    }
                }
            })
        )
    );
    assert.throws(
        () => parseCommandCatalogueText("{"),
        (error: unknown) => error instanceof CommandCatalogueError && error.code === "INVALID_CATALOGUE"
    );
});

test("the catalogue is strict, and a parameter is only ever a whole argument", () => {
    assert.deepEqual(parseCommandCatalogue(catalogue).commands.fixture, fixture);
    assert.throws(() =>
        parseCommandCatalogue({
            version: 1,
            commands: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`command_${index}`, fixture]))
        })
    );
    for (const definition of [
        { ...fixture, executable: "../shell" },
        { ...fixture, executable: "." },
        { ...fixture, executable: ".." },
        { ...fixture, args: ["a\0b"] },
        { ...fixture, cwd: "/tmp" },
        { ...fixture, env: { SECRET: "value" } },
        { ...fixture, timeoutMs: 0 },
        { ...fixture, concurrency: "unbounded" },
        {
            ...fixture,
            executionClass: "workspace_mutation",
            coalescing: "verified_inputs"
        },
        {
            ...fixture,
            executionClass: "dependency_install",
            coalescing: "verified_inputs"
        },
        { ...fixture, executable: "git", coalescing: "verified_inputs" },
        { ...fixture, executionClass: "workspace_mutation", cacheScope: "execution" },
        { ...fixture, executionClass: "dependency_install", cacheScope: "execution" },
        { ...fixture, cacheScope: "unknown" },
        { ...fixture, coalescing: "verified_inputs", generatedOutputs: [{ path: "../outside", kind: "directory" }] },
        { ...fixture, generatedOutputs: [{ path: "console/.next", kind: "directory" }] },
        {
            ...fixture,
            coalescing: "verified_inputs",
            generatedOutputs: [
                { path: "console/generated", kind: "directory" },
                { path: "console/generated/types.d.ts", kind: "file" }
            ]
        }
    ]) {
        assert.throws(() => parseCommandCatalogue({ version: 1, commands: { fixture: definition } }));
    }
    assert.throws(() => parseCommandCatalogue({ version: 1, commands: { "invalid name": fixture } }));
    // A placeholder that names no parameter, and a parameter nothing uses, are
    // both configuration errors rather than silently ignored.
    assert.throws(() =>
        parseCommandCatalogue({
            version: 1,
            commands: {
                broken: { ...fixture, args: ["--message", "{missing}"] }
            }
        })
    );
    assert.throws(() =>
        parseCommandCatalogue({
            version: 1,
            commands: {
                broken: {
                    ...fixture,
                    parameters: {
                        unused: { description: "unused", minLength: 1, maxLength: 10 }
                    }
                }
            }
        })
    );
    assert.throws(() =>
        parseCommandCatalogue({
            version: 1,
            commands: {
                broken: {
                    ...fixture,
                    parameters: {
                        message: { description: "bad", minLength: 10, maxLength: 1 }
                    },
                    args: ["--message", "{message}"]
                }
            }
        })
    );
});

test("parameters are validated, substituted literally, and never interpolated", () => {
    const definition = {
        ...fixture,
        executable: "sh",
        args: ["-c", 'printf "%s" "$1"', "sh", "{message}"],
        parameters: {
            message: { type: "string", description: "the message", minLength: 1, maxLength: 32 }
        }
    } satisfies CommandDefinition;
    // A value that would be catastrophic in a shell is one literal argument.
    const schema = commandInputSchema(definition);
    assert.equal(schema.safeParse({ message: "a\0b" }).success, false);
    assert.equal(schema.safeParse({ message: "ok", extra: "no" }).success, false);
    const workspace = mkdtempSync(path.join(tmpdir(), "autodev-parameter-"));
    try {
        const { argv, selection } = resolveCommandInvocation(definition, { message: "; rm -rf / #$(whoami)`id`" }, workspace);
        assert.equal(argv.length, 4);
        assert.equal(argv[3], "; rm -rf / #$(whoami)`id`");
        assert.deepEqual(selection, { options: { message: "; rm -rf / #$(whoami)`id`" } });
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
    for (const [input, code] of [
        [{ message: "" }, "INVALID_PARAMETER"],
        [{ message: "x".repeat(33) }, "INVALID_PARAMETER"],
        [{ message: "a\0b" }, "INVALID_PARAMETER"],
        [{}, "MISSING_PARAMETER"],
        [{ message: "ok", extra: "no" }, "UNKNOWN_PARAMETER"]
    ] as const) {
        assert.throws(
            () => parseCommandInput(definition, input),
            (error: unknown) => error instanceof CommandCatalogueError && error.code === code
        );
    }
    // A command with a required option has no implicit no-argument default.
    assert.equal(noInputArguments(definition), null);
});

test("a role's grant decides the effective command set, and a read-only role gets none", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "grant-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const worker = effectiveCommands({
        role: "worker",
        workspaceId: null,
        catalogue: parseCommandCatalogue({
            version: 1,
            commands: {
                typecheck: {
                    ...fixture,
                    description: "typecheck",
                    executable: "pnpm"
                }
            }
        })
    });
    assert.deepEqual(worker.keys().toArray(), ["typecheck"]);
    const installedCatalogue = parseCommandCatalogueText(readFileSync(path.join(import.meta.dirname, "..", "..", "config", "commands.json"), "utf8"));
    for (const role of ["orchestrator", "worker", "validator", "explorer"] as const) {
        const commands = roleContract(role).mcpTools?.commands ?? [];
        // Only the root publishes, and only it moves the checkout every agent shares.
        for (const command of ["git_push", "git_fetch", "git_start_branch", "git_switch", "git_fast_forward"]) {
            assert.equal(commands.includes(command), role === "orchestrator", `${role} ${command}`);
        }
    }
    assert.equal(effectiveCommands({ role: "orchestrator", workspaceId: null, catalogue: installedCatalogue }).has("git_push"), true);
    assert.equal(effectiveCommands({ role: "worker", workspaceId: null, catalogue: installedCatalogue }).has("git_push"), false);
    // A read-only role is refused outright, not merely given a smaller set.
    assert.throws(
        () =>
            createCommandsMcpServer({
                role: "explorer",
                workspaceId: null,
                catalogue: parseCommandCatalogue(catalogue),
                scope: scopeFixture(root),
                taskDirectory: taskDirectoryFixture(t),
                isAuthorized: () => true,
                tryAcquireWorkspace: () => null
            }),
        /not authorized/u
    );
    // A revoked grant is refused before anything is served.
    assert.throws(
        () =>
            createCommandsMcpServer({
                role: "orchestrator",
                workspaceId: null,
                catalogue: parseCommandCatalogue(catalogue),
                scope: scopeFixture(root),
                taskDirectory: taskDirectoryFixture(t),
                isAuthorized: () => false,
                tryAcquireWorkspace: () => null
            }),
        /revoked/u
    );
});

test("git_push is not advertised without its broker identity and runtime secret", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "push-authorization-"));
    const taskDirectory = taskDirectoryFixture(t);
    const secretTaskDirectory = taskDirectoryFixture(t);
    const cataloguePath = path.join(import.meta.dirname, "..", "..", "config", "commands.json");
    const installed = parseCommandCatalogueText(readFileSync(cataloguePath, "utf8"));
    const pushCatalogue = parseCommandCatalogue({ version: 1, commands: { git_push: installed.commands.git_push! } });
    let secretReads = 0;
    const missingIdentity = createCommandsMcpServer({
        role: "orchestrator",
        workspaceId: null,
        catalogue: pushCatalogue,
        scope: scopeFixture(root),
        taskDirectory,
        isAuthorized: () => true,
        tryAcquireWorkspace: () => null,
        gitHubAuthorization: {
            repository: { owner: "owner", repository: "repository" },
            delivery: "local",
            readToken: () => {
                secretReads += 1;
                return "token";
            }
        }
    });
    const missingSecret = createCommandsMcpServer({
        role: "orchestrator",
        workspaceId: "owner/repository",
        catalogue: pushCatalogue,
        scope: scopeFixture(root),
        taskDirectory: secretTaskDirectory,
        isAuthorized: () => true,
        tryAcquireWorkspace: () => null,
        gitHubAuthorization: { repository: { owner: "owner", repository: "repository" }, delivery: "local", readToken: () => null }
    });
    t.after(async () => {
        await missingIdentity.close();
        await missingSecret.close();
        rmSync(root, { recursive: true, force: true });
        rmSync(taskDirectory, { recursive: true, force: true });
        rmSync(secretTaskDirectory, { recursive: true, force: true });
    });
    assert.deepEqual(missingIdentity.commandIds, []);
    assert.deepEqual(missingSecret.commandIds, []);
    assert.equal(secretReads, 0);
});

test(
    "[host] git_push refuses the base branch where work is delivered through pull requests",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "push-delivery-"));
        const taskDirectory = taskDirectoryFixture(t);
        const installed = parseCommandCatalogueText(readFileSync(path.join(import.meta.dirname, "../../config/commands.json"), "utf8"));
        const base = scopeFixture(root);
        const created = createCommandsMcpServer({
            role: "orchestrator",
            workspaceId: "owner/repository",
            catalogue: parseCommandCatalogue({ version: 1, commands: { git_push: installed.commands.git_push! } }),
            scope: { ...base, executables: { ...base.executables, git: "/usr/bin/git" } },
            taskDirectory,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => inertLease(),
            gitHubAuthorization: {
                repository: { owner: "owner", repository: "repository" },
                delivery: "github-pr",
                readToken: () => "fixture-token"
            }
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "push-delivery-test", version: "1" });
        t.after(async () => {
            await created.close();
            await client.close();
            rmSync(root, { recursive: true, force: true });
            rmSync(taskDirectory, { recursive: true, force: true });
        });
        await created.server.connect(serverTransport);
        await client.connect(clientTransport);
        const push = async (branch: string) => JSON.stringify(await client.callTool({ name: "git_push", arguments: { branch } }));
        assert.match(await push("main"), /only an autodev\/<name> branch can be pushed/u);
        // The fixture workspace has no GitHub origin, which is the next check.
        assert.match(await push("autodev/fix-login"), /canonical authorized repository/u);
    }
);

test(
    "a supported role cannot advertise or create a command task without qualified confinement",
    { skip: process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "unqualified-confinement-"));
        const taskDirectory = taskDirectoryFixture(t);
        const scheduler = new CommandScheduler();
        const submit = t.mock.method(scheduler, "submit", () => {
            throw new Error("Unqualified confinement must not reach the scheduler.");
        });
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({ version: 1, commands: { test: fixture } }),
            scope: scopeFixture(root),
            taskDirectory,
            scheduler,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => inertLease()
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "unqualified-confinement-test", version: "1" });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            assert.deepEqual(created.commandIds, []);
            assert.deepEqual((await client.listTools()).tools, []);
            await assert.rejects(client.request({ method: "tools/call", params: { name: "test", arguments: {}, task: {} } }, CreateTaskResultSchema));
            assert.deepEqual((await client.request({ method: "tasks/list", params: {} }, ListTasksResultSchema)).tasks, []);
            assert.equal(submit.mock.callCount(), 0);
        } finally {
            await created.close();
            await client.close();
            await scheduler.close();
            rmSync(root, { recursive: true, force: true });
            rmSync(taskDirectory, { recursive: true, force: true });
        }
    }
);

test("a grant with no launchable command still serves an empty tools/list", async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "empty-grant-"));
    const taskDirectory = taskDirectoryFixture(t);
    // `test` is not launchable (unapproved executable), and the catalogue
    // has nothing else the worker role is granted.
    const created = createCommandsMcpServer({
        role: "worker",
        workspaceId: null,
        catalogue: parseCommandCatalogue({ version: 1, commands: { test: { ...fixture, executable: "unapproved" } } }),
        scope: scopeFixture(root),
        taskDirectory,
        isAuthorized: () => true,
        tryAcquireWorkspace: () => null
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "empty-grant-test", version: "1.0.0" });
    t.after(async () => {
        await created.close();
        await client.close();
        rmSync(root, { recursive: true, force: true });
        rmSync(taskDirectory, { recursive: true, force: true });
    });
    await created.server.connect(serverTransport);
    await client.connect(clientTransport);
    assert.deepEqual(created.commandIds, []);
    assert.deepEqual((await client.listTools()).tools, []);
});

// These server-level fixtures exercise real executable/confinement admission,
// even though the physical scheduler execution is mocked. Portable policy and
// task-store/scheduler tests remain in the ordinary cross-platform lane.
test(
    "[host] active goal observation cannot turn literal deletion into a validation probe at command admission",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-deletion-admission-"));
        const taskDirectory = taskDirectoryFixture(t);
        const base = scopeFixture(root);
        const scheduler = new CommandScheduler();
        mkdirSync(path.join(base.workspace, "tmp"));
        writeFileSync(path.join(base.workspace, "tmp", "diagnostic.txt"), "scratch");
        const deletion = installedCommands().delete_file!;
        let submissions = 0;
        t.mock.method(scheduler, "submit", async (request: ScheduledCommand) => {
            submissions++;
            assert.equal(request.commandId, "delete_file");
            assert.equal(request.inputObservation, undefined);
            assert.ok(request.beginWorkspaceCommand);
            return {
                cleanupVerified: true,
                result: {
                    commandId: request.commandId,
                    status: "succeeded",
                    exitCode: 0,
                    durationMs: 1,
                    stdout: "",
                    stderr: "",
                    outputTruncated: false
                }
            };
        });
        const created = createCommandsMcpServer({
            role: "orchestrator",
            workspaceId: null,
            catalogue: parseCommandCatalogue({ version: 1, commands: { delete_file: deletion } }),
            // The runner is mocked; provide an admitted executable identity so the
            // server advertises the literal operation without launching a process.
            scope: { ...base, executables: { ...base.executables, rm: PRINTF } },
            taskDirectory,
            scheduler,
            isAuthorized: () => true,
            allowGoalObservation: () => true,
            beginWorkspaceCommand: () => () => {},
            tryAcquireWorkspace: () => inertLease()
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "deletion-admission-test", version: "1" });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            assert.deepEqual(created.commandIds, ["delete_file"]);
            const response = await client.callTool({ name: "delete_file", arguments: { paths: ["tmp/diagnostic.txt"] } });
            assert.equal(response.isError, false, JSON.stringify(response));
            assert.partialDeepStrictEqual(response.structuredContent, {
                status: "succeeded",
                workspaceMayHaveChanged: true,
                cleanupVerified: true
            });
            assert.equal(submissions, 1);
        } finally {
            await created.close();
            await client.close();
            await scheduler.close();
            rmSync(root, { recursive: true, force: true });
            rmSync(taskDirectory, { recursive: true, force: true });
        }
    }
);

test(
    "[host] an abandoned native creation RPC leaves its admitted task running until explicit cancellation",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"), timeout: 10_000 },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "ad-detached-task-"));
        const taskDirectory = taskDirectoryFixture(t);
        const scheduler = new CommandScheduler();
        const entered = Promise.withResolvers<AbortSignal>();
        let launches = 0;
        t.mock.method(scheduler, "submit", async (request: ScheduledCommand) => {
            launches++;
            entered.resolve(request.signal);
            if (!request.signal.aborted) await once(request.signal, "abort");
            return {
                cleanupVerified: true,
                result: {
                    commandId: request.commandId,
                    status: "cancelled",
                    exitCode: null,
                    durationMs: 1,
                    stdout: "",
                    stderr: "",
                    outputTruncated: false
                }
            };
        });
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({ version: 1, commands: { test: fixture } }),
            scope: scopeFixture(root),
            taskDirectory,
            scheduler,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => inertLease()
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "detached-task-test", version: "1" });
        try {
            const send = serverTransport.send.bind(serverTransport);
            t.mock.method(serverTransport, "send", async (...arguments_: Parameters<typeof send>) => {
                const message = arguments_[0];
                // Fault injection: the admission was durable but its response never
                // reached the client. Leave every other protocol message intact.
                if ("result" in message && CreateTaskResultSchema.safeParse(message.result).success) return;
                await send(...arguments_);
            });
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            assert.deepEqual(created.commandIds, ["test"]);
            const cancellation = new AbortController();
            const submission = client.request({ method: "tools/call", params: { name: "test", arguments: {}, task: {} } }, CreateTaskResultSchema, {
                signal: cancellation.signal
            });
            const rejected = assert.rejects(submission);
            const acknowledgementFailure = (async () => {
                await submission;
                throw new Error("The injected creation acknowledgement was unexpectedly delivered.");
            })();
            const executionSignal = await Promise.race([entered.promise, acknowledgementFailure]);
            cancellation.abort();
            await rejected;
            const { tasks } = await client.request({ method: "tasks/list", params: {} }, ListTasksResultSchema);
            assert.equal(tasks.length, 1);
            assert.equal(tasks[0]!.status, "working");
            assert.equal(executionSignal.aborted, false);
            const taskId = tasks[0]!.taskId;
            const cancelled = await client.request({ method: "tasks/cancel", params: { taskId } }, CancelTaskResultSchema);
            assert.equal(cancelled.status, "cancelled");
            assert.equal(executionSignal.aborted, true);
            const result = await client.request({ method: "tasks/result", params: { taskId } }, CallToolResultSchema);
            assert.partialDeepStrictEqual(result.structuredContent, { status: "cancelled", cleanupVerified: true });
            assert.equal(launches, 1);
        } finally {
            await created.close();
            await client.close();
            await scheduler.close();
            rmSync(root, { recursive: true, force: true });
            rmSync(taskDirectory, { recursive: true, force: true });
        }
    }
);

test(
    "[host] Incur command help, OpenAPI, MCP task schema, validation and handler stay aligned",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-incur-parity-"));
        const scope = scopeFixture(root);
        const taskDirectory = taskDirectoryFixture(t);
        const operation: CommandDefinition = {
            ...fixture,
            description: "Print an approved message.",
            args: ["%s", "{message}"],
            parameters: {
                message: {
                    type: "string",
                    description: "Message to print.",
                    minLength: 1,
                    maxLength: 80
                }
            }
        };
        const cancellableOperation: CommandDefinition = {
            ...fixture,
            description: "Wait for request cancellation.",
            executable: "sh",
            args: ["-c", "printf started > started; sleep 10; printf late > late"],
            timeoutMs: 15_000,
            parameters: {}
        };
        let heldLeases = 0;
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({
                version: 1,
                commands: { typecheck: operation, test: cancellableOperation }
            }),
            scope,
            taskDirectory,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => {
                heldLeases += 1;
                return inertLease(() => {
                    heldLeases -= 1;
                });
            }
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "incur-command-parity-test", version: "1.0.0" });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);

            let help = "";
            await created.cli.serve(["--help"], {
                stdout: (chunk) => {
                    help += chunk;
                },
                exit: () => {}
            });
            assert.match(help, /typecheck/u);
            assert.match(help, /Print an approved message/u);

            const openApiResponse = await created.cli.fetch(new Request("http://commands/openapi.json"));
            assert.equal(openApiResponse.status, 200);
            const openApi = (await openApiResponse.json()) as {
                paths: Record<
                    string,
                    {
                        post?: {
                            summary?: string;
                            requestBody?: {
                                content?: Record<string, { schema?: { properties?: Record<string, unknown>; required?: string[] } }>;
                            };
                        };
                    }
                >;
            };
            const httpOperation = openApi.paths["/typecheck"]?.post;
            assert.ok(httpOperation);
            const apiInputSchema = httpOperation.requestBody?.content?.["application/json"]?.schema;
            assert.ok(apiInputSchema);

            const { tools } = await client.listTools();
            for (const { name, outputSchema } of tools) {
                // Clients put this schema in front of the model, once per tool.
                assert.ok(outputSchema && JSON.stringify(outputSchema).length < 2048, `${name} advertises the short result schema`);
                assert.notEqual(outputSchema.additionalProperties, false, "a client that validates results accepts the full one");
            }
            const taskTool = tools.find((tool) => tool.name === "typecheck");
            assert.ok(taskTool);
            assert.equal(taskTool.description, httpOperation.summary);
            assert.deepEqual(taskTool.inputSchema.properties, apiInputSchema.properties);
            assert.deepEqual(taskTool.inputSchema.required, apiInputSchema.required);

            const cliOutput: string[] = [];
            await created.cli.serve(["typecheck", "--message", "cli-path", "--json"], {
                stdout: (chunk) => {
                    cliOutput.push(chunk);
                },
                exit: () => {}
            });
            const cliResult = JSON.parse(cliOutput.join("")) as CommandResult;
            assert.equal(cliResult.status, "succeeded");
            assert.equal(cliResult.stdout, "cli-path");

            const apiResponse = await created.cli.fetch(
                new Request("http://commands/typecheck", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ message: "api-path" })
                })
            );
            assert.equal(apiResponse.status, 200);
            const apiEnvelope = (await apiResponse.json()) as { ok: boolean; data?: CommandResult };
            assert.equal(apiEnvelope.ok, true);
            assert.equal(apiEnvelope.data?.status, "succeeded");
            assert.equal(apiEnvelope.data?.stdout, "api-path");

            const taskResult = await client.callTool({ name: "typecheck", arguments: { message: "task-path" } });
            assert.notEqual(taskResult.isError, true, JSON.stringify(taskResult));
            const taskOutput = taskResult.structuredContent as unknown as CommandResult;
            assert.equal(taskOutput.status, "succeeded");
            assert.equal(taskOutput.stdout, "task-path");

            const invalidApi = await created.cli.fetch(
                new Request("http://commands/typecheck", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ message: "" })
                })
            );
            assert.equal(invalidApi.status, 400);
            const invalidCliOutput: string[] = [];
            let invalidCliExitCode: number | undefined;
            await created.cli.serve(["typecheck", "--message", "", "--json"], {
                stdout: (chunk) => {
                    invalidCliOutput.push(chunk);
                },
                exit: (code) => {
                    invalidCliExitCode = code;
                }
            });
            assert.equal(invalidCliExitCode, 1);
            assert.match(invalidCliOutput.join(""), /VALIDATION_ERROR/u);
            const invalidTask = await client.callTool({ name: "typecheck", arguments: { message: "" } });
            assert.equal(invalidTask.isError, true);

            const started = path.join(scope.workspace, "started");
            const late = path.join(scope.workspace, "late");
            const requestController = new AbortController();
            const cancelledRequest = created.cli.fetch(
                new Request("http://commands/test", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: "{}",
                    signal: requestController.signal
                })
            );
            assert.equal(await isFilePresent(started), true);
            requestController.abort();
            const cancelledResponse = await cancelledRequest;
            assert.equal(cancelledResponse.status, 200);
            const cancelledEnvelope = (await cancelledResponse.json()) as { data: CommandResult };
            assert.equal(cancelledEnvelope.data.status, "cancelled");
            for (let attempt = 0; attempt < 200; attempt += 1) {
                if (heldLeases === 0) break;
                await delay(25);
            }
            assert.equal(heldLeases, 0);
            assert.equal(existsSync(late), false);
        } finally {
            await created.close();
            await client.close();
            rmSync(root, { recursive: true, force: true });
            rmSync(taskDirectory, { recursive: true, force: true });
        }
    }
);

/**
A private directory for one scope's durable task records.
*/
function taskDirectoryFixture(t: TestContext): string {
    return temporaryDirectory(t, "autodev-command-tasks-");
}

/**
The augmented call's answer: the task it created.
*/
const createdTask = z.object({ task: z.object({ taskId: z.string() }).passthrough() }).passthrough();

test(
    "[host] a long-running command sends progress notifications and a terminal result with content",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"),
        timeout: 20_000
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-progress-"));
        const scope = scopeFixture(root);
        const taskDirectory = taskDirectoryFixture(t);
        const progressValues: number[] = [];
        const firstOutcome = Promise.withResolvers<{ readonly kind: "progress"; readonly message: string } | { readonly kind: "terminal" }>();
        const terminalStatus = Promise.withResolvers<void>();
        const taskStore = new DurableCommandTaskStore({
            directory: taskDirectory,
            authorize: () => {},
            onStatusChange: (task) => {
                if (!["completed", "failed", "cancelled"].includes(task.status)) return;
                terminalStatus.resolve();
                firstOutcome.resolve({ kind: "terminal" });
            }
        });
        const operation: CommandDefinition = {
            ...fixture,
            executable: "sh",
            args: ["-c", "printf installing; sleep 4"],
            timeoutMs: 12_000,
            parameters: {}
        };
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({ version: 1, commands: { typecheck: operation } }),
            scope,
            taskDirectory,
            taskStore,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => inertLease()
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "command-progress-test", version: "1.0.0" });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            const augmented = await client.request(
                {
                    method: "tools/call",
                    params: { name: "typecheck", arguments: {}, task: { ttl: 30_000 } }
                },
                createdTask,
                {
                    maxTotalTimeout: 15_000,
                    onprogress: ({ message, progress }) => {
                        progressValues.push(progress);
                        if (message?.includes("installing")) firstOutcome.resolve({ kind: "progress", message });
                    }
                }
            );
            const taskId = augmented.task.taskId;
            const observedOutcome = await firstOutcome.promise;
            assert.ok(observedOutcome.kind === "progress", JSON.stringify(observedOutcome));
            assert.match(observedOutcome.message, /Latest output:/u);
            assert.match(observedOutcome.message, /installing/u);
            await terminalStatus.promise;
            assert.ok(progressValues.length > 1, JSON.stringify(progressValues));
            assert.ok(
                progressValues.every((value, index) => index === 0 || value > (progressValues[index - 1] ?? -1)),
                JSON.stringify(progressValues)
            );

            const task = await client.experimental.tasks.getTask(taskId);
            assert.ok(task);
            const result = await client.experimental.tasks.getTaskResult(taskId, CallToolResultSchema);
            const commandResult = result.structuredContent as CommandResult;
            assert.equal(task.status, "completed");
            assert.equal(commandResult.status, "succeeded");
            assert.match(commandResult.stdout, /installing/u);
            assert.equal(result.isError, false);
            assert.equal(result.content.length, 1);
            const [content] = result.content;
            assert.ok(content?.type === "text");
            const contentResult = JSON.parse(content.text) as CommandResult;
            assert.equal(contentResult.status, commandResult.status);
            assert.equal(contentResult.exitCode, commandResult.exitCode);
        } finally {
            await created.close();
            await client.close();
            rmSync(root, { recursive: true, force: true });
            rmSync(taskDirectory, { recursive: true, force: true });
        }
    }
);

/**
Wait for a file the confined command creates, so a test can act on a command
that has actually started rather than on a guess.
*/
async function isFilePresent(file: string): Promise<boolean> {
    for (let attempt = 0; attempt < 200 && !existsSync(file); attempt += 1) {
        await delay(25);
    }
    return existsSync(file);
}

test(
    "an approved executable that disappeared is a startup failure, not a command that ran",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async () => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-startup-"));
        try {
            const scope = scopeFixture(root);
            const tools = mkdtempSync(path.join(root, "tools-"));
            const tool = path.join(tools, "fixture-tool");
            writeFileSync(tool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
            const toolScope: CommandExecutionScope = {
                ...scope,
                toolchainRoots: [...scope.toolchainRoots, tools],
                executables: { ...scope.executables, "fixture-tool": tool }
            };
            const definition = { ...fixture, executable: "fixture-tool", args: [] };
            // The scope admitted the executable; it is gone by the time it runs.
            prepareIdentity(toolScope, definition);
            rmSync(tool);
            const result = await runConfinedCommand("fixture", definition, [], toolScope, new AbortController().signal);
            assert.equal(result.status, "startup_failure");
            // No process ran, so no exit status is claimed.
            assert.equal(result.exitCode, null);
            assert.doesNotMatch(result.stderr, new RegExp(tools, "u"));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "[host] a command that is still running when the backend closes is failed, never completed",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-interrupted-"));
        const scope = scopeFixture(root);
        const taskDirectory = taskDirectoryFixture(t);
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({
                version: 1,
                commands: {
                    typecheck: {
                        ...fixture,
                        executable: "sh",
                        args: ["-c", "printf started > started; sleep 30; printf late > late"],
                        timeoutMs: 40_000
                    }
                }
            }),
            scope,
            taskDirectory,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => inertLease()
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({
            name: "interrupted-task-test",
            version: "1.0.0"
        });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            const augmented = await client.request(
                {
                    method: "tools/call",
                    params: { name: "typecheck", arguments: {}, task: { ttl: 60_000 } }
                },
                createdTask
            );
            const taskId = augmented.task.taskId;
            const started = path.join(scope.workspace, "started");
            assert.ok(await isFilePresent(started), "the command actually started");
            // The backend goes away with the command still running.
            await created.close();
            assert.equal(existsSync(path.join(scope.workspace, "late")), false);
            // A later backend reads the record the interrupted command left behind.
            const store = new DurableCommandTaskStore({
                directory: taskDirectory,
                authorize: () => {}
            });
            const interrupted = await store.getTask(taskId);
            assert.equal(interrupted?.status, "failed");
            assert.match(interrupted?.statusMessage ?? "", /interrupted/u);
            const result = await store.getTaskResult(taskId);
            assert.equal(result.isError, true);
            assert.match(JSON.stringify(result.content), /unknown/u);
        } finally {
            await client.close();
            rmSync(root, { recursive: true, force: true });
            rmSync(taskDirectory, { recursive: true, force: true });
        }
    }
);

test(
    "[host] a command whose grant ends mid-flight is failed, not left running",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-revoked-task-"));
        const scope = scopeFixture(root);
        const taskDirectory = taskDirectoryFixture(t);
        let isAuthorized = true;
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({
                version: 1,
                commands: {
                    typecheck: {
                        ...fixture,
                        executable: "sh",
                        args: ["-c", "printf started > started; sleep 30; printf late > late"],
                        timeoutMs: 40_000
                    }
                }
            }),
            scope,
            taskDirectory,
            isAuthorized: () => isAuthorized,
            tryAcquireWorkspace: () => inertLease()
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "revoked-task-test", version: "1.0.0" });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            const augmented = await client.request(
                {
                    method: "tools/call",
                    params: { name: "typecheck", arguments: {}, task: { ttl: 60_000 } }
                },
                createdTask
            );
            const taskId = augmented.task.taskId;
            const started = path.join(scope.workspace, "started");
            assert.ok(await isFilePresent(started), "the command actually started");
            isAuthorized = false;
            for (let attempt = 0; attempt < 200; attempt += 1) {
                const store = new DurableCommandTaskStore({
                    directory: taskDirectory,
                    authorize: () => {}
                });
                const observed = await store.getTask(taskId);
                if (observed?.status === "failed") break;
                await delay(25);
            }
            assert.equal(existsSync(path.join(scope.workspace, "late")), false);
            const store = new DurableCommandTaskStore({
                directory: taskDirectory,
                authorize: () => {}
            });
            const observed = await store.getTask(taskId);
            assert.equal(observed?.status, "failed");
            assert.match(observed?.statusMessage ?? "", /grant ended/u);
            const result = await store.getTaskResult(taskId);
            assert.equal(result.isError, true);
        } finally {
            await created.close();
            await client.close();
            rmSync(root, { recursive: true, force: true });
            rmSync(taskDirectory, { recursive: true, force: true });
        }
    }
);

test(
    "[host] registered commands match discovery, and request cancellation and revocation stop execution",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-revoke-active-"));
        const scope = scopeFixture(root);
        let isAuthorized = true;
        let isHeld = false;
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({
                version: 1,
                commands: {
                    typecheck: {
                        ...fixture,
                        executable: "sh",
                        args: ["-c", "printf ready > ready; sleep 10; printf late > late"],
                        timeoutMs: 15_000
                    },
                    test: { ...fixture, executable: "unapproved" }
                }
            }),
            scope,
            taskDirectory: taskDirectoryFixture(t),
            isAuthorized: () => isAuthorized,
            tryAcquireWorkspace: () => {
                if (isHeld) return null;
                isHeld = true;
                return inertLease(() => {
                    isHeld = false;
                });
            }
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "revocation-test", version: "1.0.0" });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            assert.deepEqual(created.commandIds, ["typecheck"]);
            const { tools } = await client.listTools();
            assert.deepEqual(
                tools.map((tool) => tool.name),
                created.commandIds
            );
            assert.equal(tools[0]?.annotations?.readOnlyHint, false);
            const ready = path.join(scope.workspace, "ready");
            const late = path.join(scope.workspace, "late");
            async function waitUntil(isSatisfied: () => boolean, message: string): Promise<void> {
                for (let index = 0; index < 200 && !isSatisfied(); index += 1) {
                    await delay(25);
                }
                assert.ok(isSatisfied(), message);
            }

            const controller = new AbortController();
            const ordinary = client.callTool({ name: "typecheck", arguments: {} }, undefined, { signal: controller.signal });
            const cancelled = assert.rejects(ordinary);
            await waitUntil(() => existsSync(ready), "ordinary command actually started");
            controller.abort();
            await cancelled;
            await waitUntil(() => !isHeld, "ordinary request cancellation stops execution");
            assert.equal(existsSync(late), false);
            rmSync(ready);

            await client.request(
                {
                    method: "tools/call",
                    params: { name: "typecheck", arguments: {}, task: { ttl: 30_000 } }
                },
                createdTask
            );
            await waitUntil(() => existsSync(ready), "native command actually started");
            assert.equal(isHeld, true);
            isAuthorized = false;
            await waitUntil(() => !isHeld, "revocation cancels active execution before its normal completion");
            assert.equal(existsSync(late), false);
            isAuthorized = true;
            const rejected = await client.callTool({
                name: "typecheck",
                arguments: {}
            });
            assert.equal(rejected.isError, true);
            assert.match(JSON.stringify(rejected.content), /revoked/u);
        } finally {
            await created.close();
            await client.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "[host] a command that fails is a failed task, and never a completed one",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"),
        timeout: 20_000
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-failed-task-"));
        const scope = scopeFixture(root);
        const binding = {
            conversationKey: "1234567890abcdef12345678",
            role: "orchestrator",
            session: "commands-goal-verification",
            workspace: scope.workspace
        };
        const goalStoreRoot = path.join(root, "goals");
        const goals = createChatgptGoalStore(goalStoreRoot, { listBindings: () => [binding] });
        goals.set(
            binding,
            chatgptGoalSetInputSchema.parse({
                title: "Verify workspace after build",
                expectedRevision: 0,
                idempotencyKey: "native-command-assigned-goal"
            })
        );
        assert.equal(
            goals.recordObservedCheck(binding, {
                source: "gateway_command",
                name: "test",
                outcome: "passed"
            }),
            true
        );
        const released = Promise.withResolvers<void>();
        let isObservedBeforeRelease = false;
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({
                version: 1,
                commands: {
                    typecheck: {
                        ...fixture,
                        executable: "sh",
                        args: ["-c", "printf modified > marker.txt; exit 3"],
                        timeoutMs: 15_000
                    }
                }
            }),
            scope,
            taskDirectory: taskDirectoryFixture(t),
            isAuthorized: () => true,
            beginWorkspaceCommand: goals.beginWorkspaceCommand,
            tryAcquireWorkspace: () =>
                inertLease(() => {
                    isObservedBeforeRelease = createChatgptGoalStore(goalStoreRoot).get(binding).goal?.observedChecks[0]?.stale === true;
                    released.resolve();
                })
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "failed-task-test", version: "1.0.0" });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            const augmented = await client.request(
                {
                    method: "tools/call",
                    params: { name: "typecheck", arguments: {}, task: { ttl: 30_000 } }
                },
                createdTask
            );
            const taskId = augmented.task.taskId;
            await released.promise;
            assert.equal(isObservedBeforeRelease, true);
            const result = await client.experimental.tasks.getTaskResult(taskId, CallToolResultSchema);
            const payload = result.structuredContent as CommandResult;
            const terminal = await client.experimental.tasks.getTask(taskId);
            assert.equal(terminal.status, "failed");
            assert.equal(payload.commandId, "typecheck");
            assert.equal(payload.status, "failed");
            assert.equal(payload.exitCode, 3);
            assert.equal(readFileSync(path.join(scope.workspace, "marker.txt"), "utf8"), "modified");
            assert.equal(payload.workspaceMayHaveChanged, true);
            assert.equal(payload.cleanupVerified, true);
            assert.ok(Number.isFinite(Date.parse(payload.settledAt ?? "")));
            // The result agrees with the failed task: a tool-level error carrying
            // the observed exit status, not a protocol error.
            assert.equal(result.isError, true);
        } finally {
            await created.close();
            await client.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "[host] native command guard refusal publishes a verified no-process terminal receipt",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"),
        timeout: 10_000
    },
    async (t) => {
        const directory = path.join(tmpdir(), "autodev-no-launch-receipt-");
        const root = realpathSync(mkdtempSync(directory));
        const scheduler = new CommandScheduler();
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({ version: 1, commands: { test: fixture } }),
            scope: scopeFixture(root),
            taskDirectory: taskDirectoryFixture(t),
            scheduler,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => null
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "no-launch-receipt-test", version: "1" });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            const response = await client.callTool({ name: "test", arguments: {} });
            assert.equal(response.isError, true);
            assert.equal(response._meta?.[COMMAND_NO_PROCESS_LAUNCH_META], true);
            assert.partialDeepStrictEqual(response.structuredContent, {
                status: "infrastructure_error",
                cleanupVerified: true,
                workspaceMayHaveChanged: false,
                exitCode: null
            });
        } finally {
            await created.close();
            await client.close();
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "[host] goal-scoped builds observe freshness without sharing execution",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"),
        timeout: 20_000
    },
    async (t) => {
        const directory = path.join(tmpdir(), "autodev-command-goal-build-");
        const root = realpathSync(mkdtempSync(directory));
        const base = scopeFixture(root);
        const node = realpathSync(process.execPath);
        const scope = { ...base, toolchainRoots: [...base.toolchainRoots, path.dirname(node)] };
        const scheduler = new CommandScheduler();
        let hasGoal = false;
        const created = createCommandsMcpServer({
            role: "worker",
            workspaceId: null,
            catalogue: parseCommandCatalogue({
                version: 1,
                commands: {
                    build: {
                        ...fixture,
                        executable: "sh",
                        args: ["-c", "sleep 0.5; if [ -f mutate ]; then printf compiled > artifact; fi"],
                        executionClass: "workspace_mutation",
                        timeoutMs: 10_000
                    }
                }
            }),
            scope,
            taskDirectory: taskDirectoryFixture(t),
            scheduler,
            allowGoalObservation: (commandId) => hasGoal && commandId === "build",
            isAuthorized: () => true,
            tryAcquireWorkspace: () => inertLease()
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "goal-build-observation-test", version: "1.0.0" });
        try {
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            const build = async () => {
                const response = await client.callTool({ name: "build", arguments: {} });
                assert.notEqual(response.isError, true, JSON.stringify(response));
                return response.structuredContent as CommandResult;
            };
            const outsideGoal = await build();
            assert.equal(outsideGoal.inputFreshness, undefined);

            hasGoal = true;
            const observations = await Promise.all([build(), build()]);
            const { revision } = await observeCommandWorkspaceRevision(scope.workspace);
            assert.ok(revision);
            for (const result of observations) {
                assert.partialDeepStrictEqual(result, {
                    status: "succeeded",
                    inputFreshness: "unchanged",
                    cleanupVerified: true,
                    workspaceMayHaveChanged: true
                });
                // Without a comparable coverage, settlement cannot exempt
                // any goal check from conservative mutation invalidation.
                // The build reads the persistent cache, so its coverage is
                // not workspace-relative. It projects no goal evidence at all:
                // a goal completion path cannot re-observe the cache.
                assert.equal(result.inputRevision, undefined);
                assert.equal(result.inputCoverage, undefined);
            }
            assert.equal(scheduler.snapshot().executionStarts, 3);
            assert.equal(scheduler.snapshot().joinedRequests, 0);

            writeFileSync(path.join(scope.workspace, "mutate"), "");
            const changed = await build();
            assert.partialDeepStrictEqual(changed, {
                status: "succeeded",
                inputFreshness: "changed",
                workspaceMayHaveChanged: true
            });
            assert.equal(changed.inputRevision, undefined);
            assert.equal(changed.inputCoverage, undefined);
        } finally {
            await Promise.allSettled([created.close(), client.close()]);
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "[host] two independently admitted MCP clients join one real confined execution",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"),
        timeout: 40_000
    },
    async () => {
        const sharedFixturePrefix = path.join(tmpdir(), "autodev-command-shared-");
        const root = realpathSync(mkdtempSync(sharedFixturePrefix));
        const base = scopeFixture(root);
        const payload = path.join(base.workspace, "large-input");
        writeFileSync(payload, "");
        truncateSync(payload, 1024 ** 3 + 1);
        const scope = {
            ...base,
            toolchainRoots: [...new Set([...base.toolchainRoots, path.dirname(realpathSync(process.execPath))])]
        };
        const scheduler = new CommandScheduler();
        const running = Promise.withResolvers<void>();
        let launches = 0;
        let acquisitions = 0;
        const sharedCatalogue = parseCommandCatalogue({
            version: 1,
            commands: {
                typecheck: {
                    ...fixture,
                    executable: "sh",
                    args: ["-c", "sleep 5; printf shared"],
                    timeoutMs: 20_000,
                    coalescing: "verified_inputs",
                    // An execution-private cache keeps the persistent cache
                    // outside the command's inputs, so the observation can
                    // project its workspace revision.
                    cacheScope: "execution"
                }
            }
        });
        const frontends = ["first", "second"].map((name) => {
            const taskDirectory = path.join(root, name);
            mkdirSync(taskDirectory, { mode: 0o700 });
            const created = createCommandsMcpServer({
                role: "worker",
                workspaceId: null,
                catalogue: sharedCatalogue,
                scope,
                taskDirectory,
                scheduler,
                allowGoalObservation: (commandId) => commandId === "typecheck",
                isAuthorized: () => true,
                tryAcquireWorkspace: () => {
                    acquisitions++;
                    return {
                        noteCommand() {
                            launches++;
                            running.resolve();
                        },
                        release() {}
                    };
                }
            });
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
            const client = new Client({ name, version: "1.0.0" });
            return { created, client, clientTransport, serverTransport };
        });
        try {
            for (const frontend of frontends) {
                await frontend.created.server.connect(frontend.serverTransport);
                await frontend.client.connect(frontend.clientTransport);
            }
            const first = frontends[0]!.client;
            const second = frontends[1]!.client;
            const submit = (client: Client) =>
                client.request(
                    {
                        method: "tools/call",
                        params: { name: "typecheck", arguments: {}, task: { ttl: 60_000 } }
                    },
                    createdTask
                );
            const one = await submit(first);
            await running.promise;
            const two = await submit(second);
            assert.notEqual(one.task.taskId, two.task.taskId);
            // The second independent store cannot retrieve the first task.
            await assert.rejects(second.experimental.tasks.getTask(one.task.taskId));
            const results = await Promise.all([
                first.experimental.tasks.getTaskResult(one.task.taskId, CallToolResultSchema),
                second.experimental.tasks.getTaskResult(two.task.taskId, CallToolResultSchema)
            ]);
            // The goal completion path re-observes the coverage the run was
            // measured under, so the comparison uses that run's own coverage.
            const observedCoverage = (results[0].structuredContent as CommandResult).inputCoverage;
            assert.ok(observedCoverage, JSON.stringify(results[0].structuredContent));
            const observedRevision = (await observeCommandWorkspaceRevision(scope.workspace, undefined, true, observedCoverage)).revision;
            assert.ok(observedRevision);
            for (const response of results) {
                const result = response.structuredContent as CommandResult;
                assert.equal(result.status, "succeeded", JSON.stringify({ ...result, stdout: undefined, stderr: undefined }));
                assert.equal(result.stdout, "shared");
                assert.equal(result.inputFreshness, "unchanged");
                assert.equal(result.inputRevision, observedRevision);
                assert.deepEqual(result.inputCoverage, observedCoverage);
                assert.equal(result.cleanupVerified, true);
                assert.equal(result.workspaceMayHaveChanged, false);
            }
            assert.equal(launches, 1);
            assert.equal(acquisitions, 1);
        } finally {
            await Promise.allSettled(
                frontends.map(async ({ created, client }) => {
                    await created.close();
                    await client.close();
                })
            );
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("a command may be restricted to the workspaces it names", () => {
    const catalogueFor = (definition: CommandDefinition) => parseCommandCatalogue({ version: 1, commands: { typecheck: definition } });
    const scopedDefinition = {
        ...fixture,
        workspaces: ["SimulatorLife/AutoDev"]
    } satisfies CommandDefinition;
    const commandsFor = (workspaceId: string | null, definition: CommandDefinition) =>
        effectiveCommands({
            role: "worker",
            workspaceId,
            catalogue: catalogueFor(definition)
        });

    assert.equal(commandsFor("SimulatorLife/AutoDev", scopedDefinition).has("typecheck"), true);
    assert.equal(commandsFor("SimulatorLife/Other", scopedDefinition).has("typecheck"), false);
    assert.equal(commandsFor(null, scopedDefinition).has("typecheck"), false);
    assert.equal(commandsFor(null, fixture).has("typecheck"), true);
});

function resolveFixtureScope(moduleDirectory: string, workspace: string, autodevHome: string, role = "worker"): ResolvedCommandsScope {
    return resolveCommandsScope({
        moduleDirectory,
        env: { AUTODEV_HOME: autodevHome },
        home: path.dirname(autodevHome),
        args: ["--role", role, "--workspace", workspace]
    });
}

test("[host] the installed catalogue may not live inside the workspace it authorizes", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-policy-"));
    let scratchToClean: string | undefined;
    try {
        const workspace = path.join(root, "workspace");
        const autodevHome = path.join(root, ".autodev");
        mkdirSync(workspace, { mode: 0o700 });
        // The Runtime's own configuration root, outside every workspace.
        const outside = path.join(root, "runtime-root");
        mkdirSync(path.join(outside, "config"), { recursive: true });
        const moduleDirectory = path.join(outside, "src", "mcp");
        mkdirSync(moduleDirectory, { recursive: true });
        const cataloguePath = path.join(outside, "config", "commands.json");
        writeFileSync(cataloguePath, JSON.stringify(catalogue));
        const resolved = resolveFixtureScope(moduleDirectory, workspace, autodevHome);
        scratchToClean = resolved.scope.scratch;
        assert.equal(resolved.digest, catalogueDigest(readFileSync(cataloguePath, "utf8")));
        const editable = path.join(workspace, "commands.json");
        writeFileSync(editable, JSON.stringify(catalogue));
        rmSync(cataloguePath);
        symlinkSync(editable, cataloguePath);
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome), /inside the authorized workspace/u);
        rmSync(cataloguePath);
        rmSync(path.join(outside, "config"), { recursive: true });
        mkdirSync(path.join(workspace, "config"));
        writeFileSync(path.join(workspace, "config", "commands.json"), JSON.stringify(catalogue));
        symlinkSync(path.join(workspace, "config"), path.join(outside, "config"));
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome), /symbolic link/u);
        // A catalogue inside the workspace is refused: an agent that can edit it
        // would be editing its own authority.
        const insideRoot = path.join(root, "inside-root");
        mkdirSync(path.join(insideRoot, "config"), { recursive: true });
        const insideModule = path.join(insideRoot, "src", "mcp");
        mkdirSync(insideModule, { recursive: true });
        writeFileSync(path.join(insideRoot, "config", "commands.json"), JSON.stringify(catalogue));
        assert.throws(() => resolveFixtureScope(insideModule, insideRoot, autodevHome), /inside the authorized workspace/u);
    } finally {
        if (scratchToClean) rmSync(scratchToClean, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] replacing the installed catalogue revokes the grant", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-revoke-"));
    let scratchToClean: string | undefined;
    try {
        const workspace = path.join(root, "workspace");
        const autodevHome = path.join(root, ".autodev");
        const outside = path.join(root, "runtime-root");
        const moduleDirectory = path.join(outside, "src", "mcp");
        mkdirSync(workspace, { mode: 0o700 });
        mkdirSync(path.join(outside, "config"), { recursive: true });
        mkdirSync(moduleDirectory, { recursive: true });
        const cataloguePath = path.join(outside, "config", "commands.json");
        writeFileSync(cataloguePath, JSON.stringify(catalogue));
        const grant = resolveFixtureScope(moduleDirectory, workspace, autodevHome);
        scratchToClean = grant.scope.scratch;
        assert.equal(grant.isAuthorized(), true);
        assert.equal(grant.digest, catalogueDigest(readFileSync(cataloguePath, "utf8")));
        writeFileSync(
            cataloguePath,
            JSON.stringify({
                version: 1,
                commands: {
                    fixture: { ...fixture, executable: "sh" }
                }
            })
        );
        assert.equal(grant.isAuthorized(), false);
        // A revoked revision cannot regain authority even if restored.
        writeFileSync(cataloguePath, JSON.stringify(catalogue));
        assert.equal(grant.isAuthorized(), false);
        rmSync(cataloguePath);
        assert.equal(grant.isAuthorized(), false);
    } finally {
        if (scratchToClean) rmSync(scratchToClean, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
    }
});

test("an installed catalogue that declares a key twice grants nothing", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-duplicate-"));
    try {
        const workspace = path.join(root, "workspace");
        const autodevHome = path.join(root, ".autodev");
        const outside = path.join(root, "runtime-root");
        const moduleDirectory = path.join(outside, "src", "mcp");
        mkdirSync(workspace, { mode: 0o700 });
        mkdirSync(path.join(outside, "config"), { recursive: true });
        mkdirSync(moduleDirectory, { recursive: true });
        const cataloguePath = path.join(outside, "config", "commands.json");
        writeFileSync(
            cataloguePath,
            JSON.stringify(catalogue).replace('"commands":{', () => `"commands":{"fixture":${JSON.stringify({ ...fixture, executable: "sh" })},`),
            { mode: 0o600 }
        );
        assert.throws(
            () => resolveFixtureScope(moduleDirectory, workspace, autodevHome),
            (error: unknown) => error instanceof CommandCatalogueError && error.code === "DUPLICATE_CATALOGUE_KEY"
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] installed catalogue reads reject symlinks, shared hard links and writable modes", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-file-"));
    let scratchToClean: string | undefined;
    try {
        const workspace = path.join(root, "workspace");
        const autodevHome = path.join(root, ".autodev");
        const outside = path.join(root, "runtime-root");
        const moduleDirectory = path.join(outside, "src", "mcp");
        mkdirSync(workspace, { mode: 0o700 });
        mkdirSync(path.join(outside, "config"), { recursive: true });
        mkdirSync(moduleDirectory, { recursive: true });
        const original = path.join(outside, "config", "original.json");
        const approved = path.join(outside, "config", "commands.json");
        writeFileSync(original, JSON.stringify(catalogue), { mode: 0o600 });
        symlinkSync(original, approved);
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome));
        rmSync(approved);
        linkSync(original, approved);
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome), /protected regular file/u);
        rmSync(original);
        const grant = resolveFixtureScope(moduleDirectory, workspace, autodevHome);
        scratchToClean = grant.scope.scratch;
        if (process.platform !== "win32") {
            chmodSync(approved, 0o666);
            assert.equal(grant.isAuthorized(), false);
        }
        // Content revocation must still work on every platform.
        writeFileSync(approved, JSON.stringify(catalogue) + "\n");
        assert.equal(grant.isAuthorized(), false);
    } finally {
        if (scratchToClean) rmSync(scratchToClean, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] an installed catalogue grant stays revoked after its parent becomes writable", { skip: process.platform === "win32" }, () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-parent-"));
    let scratchToClean: string | undefined;
    try {
        const workspace = path.join(root, "workspace");
        const autodevHome = path.join(root, ".autodev");
        const outside = path.join(root, "runtime-root");
        const moduleDirectory = path.join(outside, "src", "mcp");
        const configDirectory = path.join(outside, "config");
        mkdirSync(workspace, { mode: 0o700 });
        mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
        mkdirSync(moduleDirectory, { recursive: true });
        writeFileSync(path.join(configDirectory, "commands.json"), JSON.stringify(catalogue), { mode: 0o600 });
        const grant = resolveFixtureScope(moduleDirectory, workspace, autodevHome);
        scratchToClean = grant.scope.scratch;
        assert.equal(grant.isAuthorized(), true);
        chmodSync(configDirectory, 0o777);
        assert.equal(grant.isAuthorized(), false);
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome), /protected directory/u);
        chmodSync(configDirectory, 0o700);
        assert.equal(grant.isAuthorized(), false);
    } finally {
        if (scratchToClean) rmSync(scratchToClean, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] installed catalogue reads are bounded and private state directories cannot redirect", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-state-"));
    try {
        const workspace = path.join(root, "workspace");
        const autodevHome = path.join(root, ".autodev");
        const outsideRoot = path.join(root, "runtime-root");
        const moduleDirectory = path.join(outsideRoot, "src", "mcp");
        mkdirSync(workspace, { mode: 0o700 });
        mkdirSync(path.join(outsideRoot, "config"), { recursive: true });
        mkdirSync(moduleDirectory, { recursive: true });
        const approved = path.join(outsideRoot, "config", "commands.json");
        writeFileSync(approved, Buffer.alloc(1024 * 1024 + 1), { mode: 0o600 });
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome), /size limit/u);

        writeFileSync(approved, JSON.stringify(catalogue), { mode: 0o600 });
        const workspaceKey = commandWorkspaceKey(workspace);
        const run = path.join(autodevHome, "run");
        const resolved = resolveFixtureScope(moduleDirectory, workspace, autodevHome);
        const scratch = resolved.scope.scratch;
        // A short private root under the host's temporary directory, outside
        // the operator's home, distinct per run directory.
        assert.match(scratch, new RegExp(`^${realpathSync("/tmp")}/ad-[a-f0-9]{12}$`, "u"));
        assert.equal(statSync(scratch).mode & 0o077, 0);
        assert.equal(resolveFixtureScope(moduleDirectory, workspace, autodevHome).scope.scratch, scratch);
        t.after(() => rmSync(scratch, { recursive: true, force: true }));
        const redirectedHome = path.join(root, "redirected-home");
        mkdirSync(redirectedHome, { mode: 0o700 });
        symlinkSync(run, path.join(redirectedHome, "run"));
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, redirectedHome), /must not redirect/u);
        chmodSync(run, 0o777);
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome), /must not redirect/u);
        chmodSync(run, 0o700);
        const outside = path.join(root, "outside");
        mkdirSync(outside, { mode: 0o700 });
        rmSync(path.join(run, "command-cache"), { recursive: true, force: true });
        symlinkSync(outside, path.join(run, "command-cache"));
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome), /must not redirect/u);
        rmSync(path.join(run, "command-cache"));
        rmSync(scratch, { recursive: true });
        symlinkSync(outside, scratch);
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome), /must not redirect/u);
        rmSync(scratch);

        // The durable task records live in their own private scope, named by the
        // role and the workspace, so one role's records are never another's.
        const tasks = resolved.taskDirectory;
        assert.equal(tasks, path.join(realpathSync(run), "command-tasks", `worker-${workspaceKey}`));
        assert.equal(statSync(tasks).mode & 0o077, 0);
        assert.notEqual(resolveFixtureScope(moduleDirectory, workspace, autodevHome, "validator").taskDirectory, tasks);
        assert.throws(() => resolveFixtureScope(moduleDirectory, workspace, autodevHome, "../escape"), /role/u);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] a scratch root whose run directory is gone is reclaimed", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-state-"));
    const scratchRoots: string[] = [];
    t.after(() => {
        for (const scratch of scratchRoots) rmSync(scratch, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
    });

    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "runtime-root");
    const moduleDirectory = path.join(outside, "src", "mcp");
    mkdirSync(workspace, { mode: 0o700 });
    mkdirSync(path.join(outside, "config"), { recursive: true });
    mkdirSync(moduleDirectory, { recursive: true });
    writeFileSync(path.join(outside, "config", "commands.json"), JSON.stringify(catalogue), { mode: 0o600 });

    // The root of a run directory that is gone is garbage: nothing can still
    // be using it, because a command keeps its leases in that run directory.
    const abandonedHome = path.join(root, "abandoned-home");
    const abandoned = resolveFixtureScope(moduleDirectory, workspace, abandonedHome).scope.scratch;
    scratchRoots.push(abandoned);
    rmSync(path.join(abandonedHome, "run"), { recursive: true, force: true });

    // The root of a run directory that is still there is kept.
    const liveHome = path.join(root, "live-home");
    const live = resolveFixtureScope(moduleDirectory, workspace, liveHome).scope.scratch;
    scratchRoots.push(live);

    // A root that still holds an execution's own files is kept even when its
    // owner is gone: the command that owns them may still be running.
    const busyHome = path.join(root, "busy-home");
    const busy = resolveFixtureScope(moduleDirectory, workspace, busyHome).scope.scratch;
    scratchRoots.push(busy);
    mkdirSync(path.join(busy, "execution"), { mode: 0o700 });
    rmSync(path.join(busyHome, "run"), { recursive: true, force: true });

    // Provisioning a root is what reclaims the abandoned ones.
    const keeperHome = path.join(root, "keeper-home");
    const keeper = resolveFixtureScope(moduleDirectory, workspace, keeperHome).scope.scratch;
    scratchRoots.push(keeper);

    assert.equal(existsSync(abandoned), false);
    assert.equal(existsSync(live), true);
    assert.equal(existsSync(busy), true);
});

const NOTIFYUTIL = "/usr/bin/notifyutil";
test(
    "[host] a confined command cannot reach a host IPC service",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") || !existsSync(NOTIFYUTIL)
    },
    async () => {
        // Positive control: the host's notification service answers outside the
        // sandbox, so a refusal inside it is the profile's doing.
        const host = spawnSync(NOTIFYUTIL, ["-g", "com.apple.system.timezone"], {
            encoding: "utf8"
        });
        assert.match(host.stdout, /^com\.apple\.system\.timezone \d+$/mu);
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-ipc-"));
        try {
            const scope = scopeFixture(root);
            const ipcScope: CommandExecutionScope = {
                ...scope,
                executables: {
                    ...scope.executables,
                    notifyutil: realpathSync(NOTIFYUTIL)
                }
            };
            const definition = {
                ...fixture,
                executable: "notifyutil",
                args: ["-g", "com.apple.system.timezone"]
            };
            const result = await runConfinedCommand("fixture", definition, definition.args, ipcScope, new AbortController().signal);
            // notifyutil exits 0 either way; the Mach lookup's failure is what
            // it reports.
            assert.doesNotMatch(result.stdout, /^com\.apple\.system\.timezone \d+$/mu);
            assert.match(result.stdout + result.stderr, /Failed/u);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "[host] a command that serves local IPC listens on loopback and in its own scratch, and nowhere else",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"), timeout: 30_000 },
    async () => {
        // The fixture scope nests the execution's scratch three levels down,
        // and the socket must still fit `sun_path`.
        const root = realpathSync(createShortTemporaryDirectory("adl-", Buffer.byteLength("/scope-XXXXXX/scratch/XXXXXX/s.sock")));
        try {
            const scope = scopeFixture(root);
            const node = realpathSync(process.execPath);
            const nodeScope: CommandExecutionScope = {
                ...scope,
                toolchainRoots: [...scope.toolchainRoots, path.dirname(node)],
                executables: { ...scope.executables, node }
            };
            // Each probe binds, connects and reports what happened, never throws.
            const script = [
                'const net = require("node:net"), path = require("node:path");',
                "const probe = (address) => new Promise((resolve) => {",
                '  const server = net.createServer((socket) => socket.end("pong"));',
                '  server.once("error", (error) => resolve(error.code));',
                "  server.listen(address, () => {",
                '    const client = net.connect(typeof address === "string" ? address : server.address().port, "127.0.0.1");',
                '    client.once("error", (error) => { server.close(); resolve("connect:" + error.code); });',
                '    client.on("data", (data) => { server.close(); resolve(String(data)); });',
                "  });",
                "});",
                "(async () => {",
                '  const loopback = await probe({ host: "127.0.0.1", port: 0 });',
                '  const scratch = await probe(path.join(process.env.TMPDIR, "s.sock"));',
                '  const workspace = await probe(path.join(process.cwd(), "w.sock"));',
                "  process.stdout.write(JSON.stringify({ loopback, scratch, workspace }));",
                "})();"
            ].join("\n");
            const listening = { ...fixture, executable: "node", args: ["-e", script], timeoutMs: 10_000, allowsLocalListening: true };
            const allowed = await runConfinedCommand("fixture", listening, listening.args, nodeScope, new AbortController().signal);
            assert.equal(allowed.status, "succeeded", allowed.stderr);
            assert.deepEqual(JSON.parse(allowed.stdout), { loopback: "pong", scratch: "pong", workspace: "EPERM" });

            const { allowsLocalListening: _, ...confined } = listening;
            const denied = await runConfinedCommand("fixture", confined, confined.args, nodeScope, new AbortController().signal);
            assert.equal(denied.status, "succeeded", denied.stderr);
            assert.deepEqual(JSON.parse(denied.stdout), { loopback: "EPERM", scratch: "EPERM", workspace: "EPERM" });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("local IPC is an explicit non-Git validation or workspace mutation capability, not an install capability", () => {
    const definition = { ...fixture, executable: "pnpm", executionClass: "workspace_mutation", concurrency: "exclusive", allowsLocalListening: true };
    const approved = parseCommandCatalogue({ version: 1, commands: { definition } });
    assert.equal(approved.commands?.definition?.allowsLocalListening, true);
    assert.equal(approved.commands?.definition?.executionClass, "workspace_mutation");
    for (const denied of [
        { ...definition, executable: "git" },
        { ...definition, executionClass: "dependency_install" },
        { ...definition, executionClass: "host_install", hostWriteRoots: [".autodev"] }
    ]) {
        assert.throws(() => parseCommandCatalogue({ version: 1, commands: { definition: denied } }), /explicitly declared local IPC/u);
    }
});

test("the command profile denies the network, the host and the credentials", () => {
    const profile = commandSandboxProfile("/workspace", "/scratch", "/cache", ["/toolchain"]);
    assert.match(profile, /\(deny default\)/u);
    assert.match(profile, /\(subpath "\/workspace"\)/u);
    assert.match(profile, /\(subpath "\/scratch"\)/u);
    assert.match(profile, /\(subpath "\/cache"\)/u);
    assert.doesNotMatch(profile, /\(allow (?:network|mach-lookup|ipc)/u);
    assert.doesNotMatch(profile, /\(allow file-read\*\)/u);
    assert.match(profile, /\\\.env/u);
    assert.match(profile, /\\\.ssh/u);
    assert.match(profile, /\\\.codex/u);
    assert.match(profile, /\\\.autodev/u);
    // The only writable roots are the workspace and the Runtime's own roots.
    const writeRule = profile.split("\n").find((line) => line.startsWith("(allow file-write*"))!;
    assert.match(writeRule, /\(subpath "\/workspace"\)/u);
    assert.match(writeRule, /\(subpath "\/scratch"\)/u);
    assert.match(writeRule, /\(subpath "\/cache"\)/u);
});

test("pnpm installs may handle package configuration fixtures only in their generated virtual store", () => {
    const install = commandSandboxProfile("/workspace", "/scratch", "/cache", ["/toolchain"], { pnpmDependencyInstall: true });
    const validation = commandSandboxProfile("/workspace", "/scratch", "/cache", ["/toolchain"]);
    const rule = (profile: string, name: string): string => profile.split("\n").find((line) => line.includes(name)) ?? "";
    assert.match(rule(install, String.raw`\.npmrc`), /\(subpath "\/workspace\/node_modules\/\.pnpm"\)/u);
    assert.doesNotMatch(rule(validation, String.raw`\.npmrc`), /node_modules/u);
    for (const name of [String.raw`\.netrc`, String.raw`\.ssh`, String.raw`\.codex`, String.raw`\.autodev`]) {
        assert.doesNotMatch(rule(install, name), /node_modules/u);
    }
});

test(
    "[host] pnpm artifact permissions do not expose project secrets through a symlink",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    (t) => {
        const prefix = path.join(tmpdir(), "autodev-pnpm-artifacts-");
        const root = realpathSync(mkdtempSync(prefix));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const artifacts = path.join(scope.workspace, "node_modules", ".pnpm", "package");
        mkdirSync(artifacts, { recursive: true });
        const secret = path.join(scope.workspace, ".env");
        const environmentFixture = path.join(artifacts, ".env");
        const npmrcFixture = path.join(artifacts, ".npmrc");
        const deniedCredential = path.join(artifacts, ".netrc");
        writeFileSync(secret, "project secret");
        for (const file of [environmentFixture, npmrcFixture, deniedCredential]) writeFileSync(file, "fixture");
        const redirect = path.join(artifacts, "redirect");
        symlinkSync(scope.workspace, redirect);
        const run = (isInstall: boolean, executable: string, arguments_: string[]) => {
            const profile = commandSandboxProfile(scope.workspace, scope.scratch, scope.cache, scope.toolchainRoots, {
                pnpmDependencyInstall: isInstall
            });
            return spawnSync("/usr/bin/sandbox-exec", ["-p", profile, executable, ...arguments_], { encoding: "utf8" });
        };
        assert.notEqual(run(false, "/bin/rm", [environmentFixture, npmrcFixture]).status, 0);
        assert.equal(run(true, "/bin/rm", [environmentFixture, npmrcFixture]).status, 0);
        assert.notEqual(run(true, "/bin/cat", [path.join(redirect, ".env")]).status, 0);
        assert.notEqual(run(true, "/bin/rm", [deniedCredential]).status, 0);
        assert.equal(readFileSync(secret, "utf8"), "project secret");
    }
);

test(
    "a pnpm dependency installation refuses a redirected virtual store",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    () => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-pnpm-redirect-"));
        try {
            const scope = scopeFixture(root);
            const approvedScope = { ...scope, executables: { ...scope.executables, pnpm: PRINTF }, registryEndpoint: "http://127.0.0.1:5555" };
            const definition = { ...fixture, executable: "pnpm", executionClass: "dependency_install" } satisfies CommandDefinition;
            const outside = path.join(root, "outside");
            mkdirSync(outside);
            symlinkSync(outside, path.join(scope.workspace, "node_modules"));
            assert.throws(() => prepareIdentity(approvedScope, definition), /virtual store must not redirect/u);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("only a dependency install may reach the network, and only the registry proxy", () => {
    const profile = commandSandboxProfile("/workspace", "/scratch", "/cache", ["/toolchain"], { registryPort: 4321 });
    // Seatbelt accepts only `*` or `localhost` as a remote host ("host must be
    // * or localhost in network address"), so loopback is spelled `localhost`.
    assert.match(profile, /\(allow network-outbound \(remote ip "localhost:4321"\)\)/u);
    assert.doesNotMatch(profile, /\(allow network-outbound \(remote ip "\*"/u);
    assert.doesNotMatch(profile, /\(allow network\*/u);
});

test(
    "[host] each execution gets a fresh private scratch that is removed once its processes are gone",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"), timeout: 30_000 },
    async () => {
        const prefix = path.join(tmpdir(), "autodev-command-scratch-");
        const root = realpathSync(mkdtempSync(prefix));
        try {
            const scope = scopeFixture(root);
            // A leftover in the shared root is invisible to the command.
            writeFileSync(path.join(scope.scratch, "leftover"), "from an earlier run");
            const definition = {
                ...fixture,
                executable: "sh",
                args: [
                    "-c",
                    'printf "%s|" "$HOME" "$TMPDIR"; ls -A "$TMPDIR"; : > "$TMPDIR/written"; cat "$HOME/../leftover" 2>/dev/null || printf denied'
                ]
            } satisfies CommandDefinition;
            const runs = [];
            for (let index = 0; index < 2; index += 1) {
                runs.push(await runConfinedCommand("fixture", definition, definition.args, scope, new AbortController().signal));
            }
            const homes = runs.map((result) => {
                assert.equal(result.status, "succeeded", result.stderr);
                const [home, temporary, rest] = result.stdout.split("|", 3);
                assert.equal(home, temporary);
                assert.equal(path.dirname(home!), realpathSync(scope.scratch));
                // Empty at start, and the shared root's contents are unreadable.
                assert.equal(rest, "denied");
                return home;
            });
            assert.notEqual(homes[0], homes[1]);
            // Nothing a settled run wrote remains.
            assert.deepEqual(readdirSync(scope.scratch), ["leftover"]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "a command's environment carries no operator credentials and no host paths",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    () => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-env-"));
        try {
            const scope = scopeFixture(root);
            const prepared = prepareIdentity(scope, fixture);
            assert.equal(prepared.cwd, realpathSync(scope.workspace));
            const scratch = realpathSync(scope.scratch);
            const cache = realpathSync(scope.cache);
            assert.equal(prepared.env.HOME, scratch);
            assert.equal(prepared.env.TMPDIR, scratch);
            assert.equal(prepared.env.XDG_CACHE_HOME, path.join(cache, "xdg"));
            assert.equal(prepared.env.XDG_DATA_HOME, path.join(cache, "xdg-data"));
            const isolated = prepareIdentity(scope, { ...fixture, cacheScope: "execution" });
            assert.equal(isolated.env.XDG_CACHE_HOME, path.join(scratch, "xdg"));
            assert.equal(isolated.env.XDG_DATA_HOME, path.join(scratch, "xdg-data"));
            assert.equal(isolated.env.XDG_RUNTIME_DIR, scratch);
            assert.ok(isolated.args[1]?.includes(`(deny file-read-data file-write* (subpath ${JSON.stringify(cache)}))`));
            assert.equal(isolated.env.pnpm_config_verify_deps_before_run, "error");
            assert.equal(prepared.env.pnpm_config_verify_deps_before_run, "error");
            assert.equal(prepared.env.pnpm_config_store_dir, undefined);
            assert.equal(prepared.env.npm_config_store_dir, undefined);
            assert.equal(prepared.env.CI, "1");
            // No operator secret, tunnel token or provider credential is inherited.
            for (const forbidden of [
                "OPENAI_API_KEY",
                "ANTHROPIC_API_KEY",
                "CODEX_ROUTER_OPENCLI_API_KEY",
                "SSH_AUTH_SOCK",
                "AWS_ACCESS_KEY_ID",
                "NPM_TOKEN"
            ]) {
                assert.equal(prepared.env[forbidden], undefined);
            }
            assert.equal(prepared.env.npm_config_update_notifier, "false");
            assert.equal(prepared.env.npm_config_audit, "false");
            // Git is configured to read no host configuration at all: the operator's
            // global file names credential helpers and commit templates outside every
            // workspace, and the system file is host configuration.
            assert.equal(prepared.env.GIT_CONFIG_NOSYSTEM, "1");
            assert.equal(prepared.env.GIT_CONFIG_GLOBAL, "/dev/null");
            const gitSettings = Array.from({ length: Number(prepared.env.GIT_CONFIG_COUNT) }, (_, index) => [
                prepared.env[`GIT_CONFIG_KEY_${index}`],
                prepared.env[`GIT_CONFIG_VALUE_${index}`]
            ]);
            assert.deepEqual(gitSettings, [
                ["core.fsmonitor", "false"],
                ["maintenance.autoDetach", "false"],
                ["gc.autoDetach", "false"]
            ]);
            assert.equal(prepared.env.GIT_TERMINAL_PROMPT, "0");
            // Without an identity of its own, a confined command cannot commit.
            assert.equal(prepared.env.GIT_AUTHOR_NAME, undefined);
            assert.equal(prepared.env.GIT_COMMITTER_EMAIL, undefined);
            // The workspace root is not on the PATH of the confined process; only
            // the project's own tool directory is, so a project script can resolve
            // the tools it declares.
            const pathEntries = new Set(prepared.env.PATH!.split(path.delimiter));
            const physicalWorkspace = realpathSync(scope.workspace);
            assert.ok(!pathEntries.has(physicalWorkspace));
            assert.ok(pathEntries.has(path.join(physicalWorkspace, "node_modules", ".bin")));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "only a Git workspace mutation receives the Runtime commit identity",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    () => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-identity-"));
        try {
            const scope = scopeFixture(root);
            const identity = {
                GIT_AUTHOR_NAME: "AutoDev Agent (worker)",
                GIT_AUTHOR_EMAIL: "autodev-worker-other@agents.autodev.local",
                GIT_COMMITTER_NAME: "AutoDev Agent (worker)",
                GIT_COMMITTER_EMAIL: "autodev-worker-other@agents.autodev.local"
            };
            const git = resolveTrustedExecutables(["git"]);
            const commitScope = {
                ...scope,
                commitIdentityEnv: identity,
                executables: { ...scope.executables, ...git.executables },
                toolchainRoots: [...new Set([...scope.toolchainRoots, ...git.toolchainRoots])]
            };
            const mutation = prepareIdentity(commitScope, {
                ...fixture,
                executable: "git",
                args: ["commit", "-m", "Fixture commit"],
                executionClass: "workspace_mutation"
            });
            const inspection = prepareIdentity(commitScope, {
                ...fixture,
                executable: "git",
                args: ["status", "--short"],
                concurrency: "read_only"
            });
            const validation = prepareIdentity(commitScope, fixture);
            for (const [name, value] of Object.entries(identity)) {
                assert.equal(mutation.env[name], value);
                assert.equal(inspection.env[name], undefined);
                assert.equal(validation.env[name], undefined);
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "[host] a confined command cannot read the operator's Git configuration",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async () => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-gitconfig-"));
        try {
            const scope = scopeFixture(root);
            const home = process.env.HOME ?? "";
            const globalConfig = path.join(home, ".gitconfig");
            assert.ok(existsSync(globalConfig), "the operator's Git configuration is the subject of this test");
            const definition: CommandDefinition = {
                ...fixture,
                executable: "sh",
                args: ["-c", `cat ${JSON.stringify(globalConfig)}`]
            };
            const result = await runConfinedCommand("probe", definition, literalArguments(definition), scope, new AbortController().signal);
            // The file is outside every admitted root, so the read is refused and
            // the configuration never reaches the command.
            assert.equal(result.status, "failed");
            assert.equal(result.stdout, "");
            assert.doesNotMatch(result.stderr, /helper\s*=/u);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "a scope that overlaps a protected root, or an unapproved executable, is refused",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    () => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-scope-"));
        try {
            const scope = scopeFixture(root);
            assert.throws(() => prepareIdentity(scope, { ...fixture, executable: "unknown" }), /not in the trusted toolchain/u);
            // The scratch may not be the workspace, and the workspace may not be the
            // filesystem root.
            assert.throws(() => prepareIdentity({ ...scope, scratch: scope.workspace }, fixture), /overlaps/u);
            assert.throws(() => prepareIdentity({ ...scope, workspace: "/" }, fixture), /overlaps|not a directory/u);
            // Dependency installation needs an approved egress, and without one it
            // is refused rather than silently allowed.
            assert.throws(
                () =>
                    prepareIdentity(scope, {
                        ...fixture,
                        executionClass: "dependency_install"
                    }),
                /egress|package-registry/u
            );
            const withRegistry = {
                ...scope,
                registryEndpoint: "http://127.0.0.1:5555"
            };
            const prepared = prepareIdentity(withRegistry, {
                ...fixture,
                executionClass: "dependency_install"
            });
            // The registry identity never names the proxy's per-start port: the
            // package manager reaches it through the proxy, so its metadata
            // cache key stays the same across proxy restarts.
            assert.equal(prepared.env.npm_config_registry, `${REGISTRY_IDENTITY_ORIGIN}/`);
            assert.equal(prepared.env.npm_config_proxy, "http://127.0.0.1:5555");
            assert.equal(prepared.env.npm_config_noproxy, "");
            // The package manager never asks for more than the proxy relays at once.
            assert.equal(prepared.env.npm_config_network_concurrency, String(REGISTRY_PROXY_MAX_ACTIVE_REQUESTS));
            assert.equal(prepared.env.npm_config_maxsockets, String(REGISTRY_PROXY_MAX_ACTIVE_REQUESTS));
            for (const registryEndpoint of [
                "http://example.invalid:5555",
                "https://127.0.0.1:5555",
                "http://user@127.0.0.1:5555",
                "http://127.0.0.1:5555/path",
                "http://127.0.0.1:5555/?token=fixture"
            ]) {
                assert.throws(
                    () => prepareIdentity({ ...scope, registryEndpoint }, { ...fixture, executionClass: "dependency_install" }),
                    /loopback registry endpoint/u
                );
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("trusted executables never resolve out of the workspace", () => {
    // The managed Node binary is available even on hosts without qualified
    // native Commands execution or a trusted system Git location.
    const resolved = resolveTrustedExecutables(["node"]);
    assert.ok(path.isAbsolute(resolved.executables.node!));
    assert.ok(resolved.toolchainRoots.length > 0);
    const filesystemRoot = path.parse(path.resolve("/")).root;
    assert.ok(!resolved.toolchainRoots.includes(filesystemRoot));
    const partial = resolveTrustedExecutables(["node", "definitely-not-installed-xyz", ".", ".."]);
    assert.equal(partial.executables.node, resolved.executables.node);
    assert.deepEqual(Object.keys(partial.executables), ["node"]);
    assert.deepEqual(partial.toolchainRoots, resolved.toolchainRoots);
});

test(
    "the confined PATH prefers an admitted Runtime Node over workspace shims",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    () => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-node-path-"));
        try {
            const scope = scopeFixture(root);
            const nodeDirectory = path.dirname(realpathSync(process.execPath));
            const prepared = prepareIdentity({ ...scope, toolchainRoots: [...scope.toolchainRoots, nodeDirectory] }, fixture);
            const entries = prepared.env.PATH!.split(path.delimiter);
            const workspaceBin = path.join(realpathSync(scope.workspace), "node_modules", ".bin");
            assert.equal(entries[0], nodeDirectory);
            assert.ok(entries.indexOf(workspaceBin) > entries.indexOf("/usr/bin"));
            assert.ok(entries.indexOf(workspaceBin) > entries.indexOf(nodeDirectory));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("workspace keys are physical, stable and shared across symlink aliases", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-key-"));
    try {
        const one = path.join(root, "one");
        const two = path.join(root, "two");
        const alias = path.join(root, "alias");
        mkdirSync(one);
        mkdirSync(two);
        symlinkSync(one, alias);
        assert.equal(commandWorkspaceKey(one), commandWorkspaceKey(alias));
        assert.notEqual(commandWorkspaceKey(one), commandWorkspaceKey(two));
        assert.throws(() => commandWorkspaceKey(path.join(root, "missing")));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] the admitted command workspace cannot be redirected after scope resolution", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-workspace-identity-"));
    try {
        const workspace = path.join(root, "workspace");
        const other = path.join(root, "other");
        const runtimeRoot = path.join(root, "runtime");
        const moduleDirectory = path.join(runtimeRoot, "src", "mcp");
        mkdirSync(workspace);
        mkdirSync(other);
        mkdirSync(moduleDirectory, { recursive: true });
        mkdirSync(path.join(runtimeRoot, "config"));
        writeFileSync(
            path.join(runtimeRoot, "config", "commands.json"),
            JSON.stringify({
                version: 1,
                commands: {
                    git_status: { ...fixture, executable: "git", args: ["status"] },
                    test: { ...fixture, executable: "definitely-not-installed-xyz" }
                }
            })
        );
        const alias = path.join(root, "alias");
        symlinkSync(workspace, alias);
        const options = {
            moduleDirectory,
            env: { HOME: root, AUTODEV_HOME: runtimeRoot },
            args: ["--role", "worker", "--workspace", alias]
        };
        assert.throws(
            () =>
                resolveCommandsScope({
                    ...options,
                    env: { HOME: root, AUTODEV_HOME: workspace }
                }),
            /overlaps the authorized workspace/u
        );
        assert.throws(
            () =>
                resolveCommandsScope({
                    ...options,
                    env: { HOME: root, AUTODEV_HOME: alias }
                }),
            /overlaps the authorized workspace/u
        );
        assert.equal(existsSync(path.join(workspace, "run")), false);
        const resolved = resolveCommandsScope(options);
        assert.equal(resolved.workspace, realpathSync(workspace));
        assert.equal(resolved.runDirectory, realpathSync(path.join(runtimeRoot, "run")));
        assert.ok(resolved.scope.executables.git);
        assert.equal(Object.hasOwn(resolved.scope.executables, "definitely-not-installed-xyz"), false);
        assert.equal(resolved.isAuthorized(), true);
        // Replacing the caller's alias does not change the pinned workspace.
        rmSync(alias);
        symlinkSync(other, alias);
        assert.equal(resolved.isAuthorized(), true);
        // Replacing private command state also invalidates admission.
        const retiredScratch = resolved.scope.scratch + "-retired";
        renameSync(resolved.scope.scratch, retiredScratch);
        mkdirSync(resolved.scope.scratch, { mode: 0o700 });
        assert.equal(resolved.isAuthorized(), false);
        rmSync(resolved.scope.scratch, { recursive: true });
        renameSync(retiredScratch, resolved.scope.scratch);
        // Replacing the physical root itself revokes admission.
        rmSync(workspace, { recursive: true });
        symlinkSync(other, workspace);
        assert.equal(resolved.isAuthorized(), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("the registry proxy serves package metadata and tarballs, and nothing else", () => {
    assert.equal(classifyRegistryPath("/pnpm"), "metadata");
    assert.equal(classifyRegistryPath("/@scope%2fname"), "metadata");
    assert.equal(classifyRegistryPath("/@scope%2Fname"), "metadata");
    assert.equal(classifyRegistryPath("/@scope/name"), "metadata");
    assert.equal(classifyRegistryPath("/@scope/name/-/name-1.0.0.tgz"), "tarball");
    for (const registryPath of [
        "https://evil.example/pnpm",
        "/pnpm/../secret",
        "/pnpm/%2e%2e",
        "/pnpm?secret=value",
        "/pnpm/#fragment",
        "/@scope%2f..",
        "/@scope%2fname%2fother",
        "/pnpm/-/foo%2fbar.tgz"
    ]) {
        assert.equal(classifyRegistryPath(registryPath), null, registryPath);
    }
    assert.equal(classifyRegistryPath("/pnpm/-/pnpm-1.0.0.tgz"), "tarball");
    assert.equal(classifyRegistryPath("/-/ping"), null);
    assert.equal(classifyRegistryPath("/-/npm/v1/security/audits"), null);
    assert.equal(classifyRegistryPath("//evil.example/"), null);
    const rewritten = rewriteRegistryUrls(
        '{"dist":{"tarball":"https://registry.npmjs.org/pnpm/-/pnpm-1.0.0.tgz"}}',
        "https://registry.npmjs.org",
        REGISTRY_IDENTITY_ORIGIN
    );
    assert.ok(rewritten.includes(`${REGISTRY_IDENTITY_ORIGIN}/pnpm/-/pnpm-1.0.0.tgz`), rewritten);
    assert.doesNotMatch(rewritten, /registry\.npmjs\.org/u);
    const registry = "https://registry.npmjs.org";
    const metadata = {
        description: registry,
        versions: {
            "1.0.0": { dist: { tarball: registry + "/pnpm/-/pnpm-1.0.0.tgz" } },
            "2.0.0": {
                dist: { tarball: registry + ".example.invalid/pnpm/-/pnpm-2.0.0.tgz" }
            },
            "3.0.0": {
                dist: { tarball: registry + "/pnpm/-/pnpm-3.0.0.tgz?token=fixture" }
            }
        }
    };
    const serializedMetadata = JSON.stringify(metadata);
    assert.deepEqual(JSON.parse(rewriteRegistryUrls(serializedMetadata, registry, REGISTRY_IDENTITY_ORIGIN)), {
        ...metadata,
        versions: {
            ...metadata.versions,
            "1.0.0": { dist: { tarball: REGISTRY_IDENTITY_ORIGIN + "/pnpm/-/pnpm-1.0.0.tgz" } }
        }
    });
});

test("registry proxy relays scoped packages and refuses unapproved request forms", async () => {
    const requests: string[] = [];
    const accepts: (string | undefined)[] = [];
    let origin = "";
    const upstream = createServer((request, response) => {
        requests.push(request.url ?? "");
        accepts.push(request.headers.accept);
        if (request.url === "/invalid") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end("not json");
            return;
        }
        if (request.url === "/redirect") {
            response.writeHead(302, { location: "https://example.invalid/" });
            response.end();
            return;
        }
        if (request.url?.endsWith(".tgz")) {
            response.writeHead(200, { "content-type": "application/octet-stream" });
            response.end(Buffer.from([1, 2, 3]));
            return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
            JSON.stringify({
                dist: { tarball: origin + "/@scope/name/-/name-1.tgz" }
            })
        );
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    try {
        const proxy = await startRegistryProxy({ registry: origin });
        try {
            const metadata = await requestThroughRegistryProxy(proxy.endpoint, "/@scope%2fname", { accept: "private-caller-header" });
            assert.equal(metadata.status, 200);
            const body = metadata.json<{ dist: { tarball: string } }>();
            assert.equal(body.dist.tarball, REGISTRY_IDENTITY_ORIGIN + "/@scope/name/-/name-1.tgz");
            const tarball = await requestThroughRegistryProxy(proxy.endpoint, body.dist.tarball);
            assert.equal(tarball.status, 200);
            assert.deepEqual(new Uint8Array(tarball.body), new Uint8Array([1, 2, 3]));
            const redirect = await requestThroughRegistryProxy(proxy.endpoint, "/redirect");
            assert.equal(redirect.status, 502);
            const forbidden = await requestThroughRegistryProxy(proxy.endpoint, "/pnpm?secret=fixture");
            assert.equal(forbidden.status, 404);
            const invalid = await requestThroughRegistryProxy(proxy.endpoint, "/invalid");
            assert.equal(invalid.status, 502);
            // Only the registry identity is served: an origin-form path on the
            // proxy itself, or another absolute origin, is refused unforwarded.
            assert.equal((await fetch(proxy.endpoint + "/@scope%2fname")).status, 404);
            assert.equal((await requestThroughRegistryProxy(proxy.endpoint, "https://registry.npmjs.org/@scope%2fname")).status, 404);
            assert.deepEqual(requests, ["/@scope%2fname", "/@scope/name/-/name-1.tgz", "/redirect", "/invalid"]);
            assert.equal(accepts[0], "application/vnd.npm.install-v1+json, application/json");
            assert.equal(accepts[1], "application/octet-stream");
            assert.ok(!accepts.includes("private-caller-header"));
        } finally {
            await proxy.close();
        }
    } finally {
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test(
    "[host] a confined command keeps literal arguments, cannot write outside the workspace and cannot read secrets",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-fixture-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const result = await runConfinedCommand("fixture", fixture, fixture.args, scope, AbortSignal.timeout(10_000));
        assert.equal(result.status, "succeeded", result.stderr);
        assert.equal(result.stdout, "literal; $HOME");
        assert.equal(result.exitCode, 0);
        assert.equal(result.outputTruncated, false);

        // A write outside the workspace is denied.
        const protectedPath = path.join(root, "protected.txt");
        writeFileSync(protectedPath, "original");
        const mutation = {
            ...fixture,
            executable: "sh",
            args: ["-c", 'printf changed > "$1"', "sh", protectedPath],
            executionClass: "workspace_mutation"
        } satisfies CommandDefinition;
        const denied = await runConfinedCommand("denied", mutation, mutation.args, scope, AbortSignal.timeout(10_000));
        assert.notEqual(denied.status, "succeeded");
        assert.equal(readFileSync(protectedPath, "utf8"), "original");

        // A workspace secret file is not readable through the command either.
        const secretPath = path.join(scope.workspace, ".env");
        writeFileSync(secretPath, "fixture-secret");
        const secret = await runConfinedCommand(
            "secret",
            { ...mutation, args: ["-c", 'cat "$1"', "sh", secretPath] },
            ["-c", 'cat "$1"', "sh", secretPath],
            scope,
            AbortSignal.timeout(10_000)
        );
        assert.notEqual(secret.status, "succeeded");
        assert.doesNotMatch(secret.stdout, /fixture-secret/u);
    }
);

test(
    "[host] confined commands can use private Runtime roots without reading sibling Runtime state",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-runtime-state-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const state = path.join(root, ".autodev");
        const run = path.join(state, "run");
        const resolved = resolveFixtureScope(path.resolve(import.meta.dirname, "..", "src", "mcp"), scope.workspace, state);
        const { scratch, cache } = resolved.scope;
        t.after(() => rmSync(scratch, { recursive: true, force: true }));
        const sibling = path.join(run, "private-token");
        writeFileSync(sibling, "outside-private-state");
        const approvedScope = { ...scope, scratch, cache };
        const command = {
            ...fixture,
            executable: "sh",
            args: ["-c", 'printf ok > "$HOME/probe"; printf ok > "$1/probe"; cat "$HOME/probe" "$1/probe"', "sh", cache]
        } satisfies CommandDefinition;
        const allowed = await runConfinedCommand("fixture", command, command.args, approvedScope, AbortSignal.timeout(10_000));
        assert.equal(allowed.status, "succeeded", allowed.stderr);
        assert.equal(allowed.stdout, "okok");
        const denied = await runConfinedCommand("fixture", command, ["-c", 'cat "$1"', "sh", sibling], approvedScope, AbortSignal.timeout(10_000));
        assert.notEqual(denied.status, "succeeded");
        assert.doesNotMatch(denied.stdout, /outside-private-state/u);
    }
);

test(
    "[host] a command in AutoDev's own checkout cannot change the effective policy",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-self-policy-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        // The checkout is the workspace, and it holds the catalogue source the
        // agent is allowed to edit.
        const workspace = path.join(root, "AutoDev");
        mkdirSync(path.join(workspace, "config"), { recursive: true });
        const proposal = path.join(workspace, "config", "commands.json");
        writeFileSync(proposal, JSON.stringify(catalogue));
        // The Runtime home holds the installed revision and the installed
        // Runtime that enforces it. Both are outside the workspace.
        const home = path.join(root, ".autodev");
        const installed = path.join(home, "config", "commands.json");
        mkdirSync(path.dirname(installed), { recursive: true });
        writeFileSync(installed, JSON.stringify(catalogue));
        const policy = path.join(home, "src", "mcp", "commands-main.ts");
        mkdirSync(path.dirname(policy), { recursive: true });
        writeFileSync(policy, "installed policy\n");
        const installedDigest = catalogueDigest(readFileSync(installed, "utf8"));

        const scope = scopeFixture(root);
        const resolved = resolveFixtureScope(path.join(home, "src", "mcp"), workspace, home);
        const { scratch, cache } = resolved.scope;
        t.after(() => rmSync(scratch, { recursive: true, force: true }));
        const approvedScope = { ...scope, workspace, scratch, cache };
        const command = {
            ...fixture,
            executable: "sh",
            timeoutMs: 20_000,
            args: [
                "-c",
                '{ : > "$1"; } 2>/dev/null || echo denied-write-installed; ' +
                    '{ : > "$2"; } 2>/dev/null || echo denied-write-policy; ' +
                    'cat "$1" 2>/dev/null || echo denied-read-installed; ' +
                    'printf proposal > "$3"',
                "sh",
                installed,
                policy,
                proposal
            ]
        } satisfies CommandDefinition;
        const result = await runConfinedCommand("fixture", command, command.args, approvedScope, AbortSignal.timeout(20_000));
        assert.equal(result.status, "succeeded", result.stderr);
        assert.match(result.stdout, /denied-write-installed/u);
        assert.match(result.stdout, /denied-write-policy/u);
        assert.match(result.stdout, /denied-read-installed/u);
        // The effective policy is unchanged until an install: the installed
        // copy and the Runtime that enforces it are outside the workspace and
        // unwritable.
        assert.equal(catalogueDigest(readFileSync(installed, "utf8")), installedDigest);
        assert.equal(readFileSync(policy, "utf8"), "installed policy\n");
        // The workspace's own catalogue is the agent's to edit; it takes effect
        // through the next install.
        assert.equal(readFileSync(proposal, "utf8"), "proposal");
    }
);

test(
    "a symlink in the workspace cannot be used to reach outside it",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-symlink-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const outside = path.join(root, "outside.txt");
        writeFileSync(outside, "outside-secret");
        const link = path.join(scope.workspace, "link.txt");
        symlinkSync(outside, link);
        const definition = {
            ...fixture,
            executable: "sh",
            args: ["-c", 'cat "$1"', "sh", link],
            executionClass: "validation"
        } satisfies CommandDefinition;
        const result = await runConfinedCommand("symlink", definition, definition.args, scope, AbortSignal.timeout(10_000));
        // Reading through the symlink resolves outside the workspace, so the
        // profile's read grant does not cover it.
        assert.doesNotMatch(result.stdout, /outside-secret/u);
    }
);

test(
    "[host] a command that outlives its deadline is stopped and reported as timed out",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-timeout-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const definition = {
            ...fixture,
            executable: "sh",
            args: ["-c", "sleep 30"],
            timeoutMs: 1500
        } satisfies CommandDefinition;
        const result = await runConfinedCommand("slow", definition, definition.args, scope, AbortSignal.timeout(20_000));
        assert.equal(result.status, "timed_out");
    }
);

test(
    "[host] a cancelled command is stopped and reported as cancelled",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-cancel-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const definition = {
            ...fixture,
            executable: "sh",
            args: ["-c", "sleep 30"],
            timeoutMs: 30_000
        } satisfies CommandDefinition;
        const controller = new AbortController();
        const pending = runConfinedCommand("cancelled", definition, definition.args, scope, controller.signal);
        setTimeout(() => controller.abort(), 500);
        const result = await pending;
        assert.equal(result.status, "cancelled");
    }
);

test(
    "[host] output beyond the bound is reported as truncated rather than buffered without limit",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-output-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const definition = {
            ...fixture,
            executable: "sh",
            args: ["-c", "yes abcdefghijklmnopqrstuvwxyz"],
            timeoutMs: 20_000
        } satisfies CommandDefinition;
        const result = await runConfinedCommand("noisy", definition, definition.args, scope, AbortSignal.timeout(20_000));
        assert.equal(result.outputTruncated, true);
        assert.equal(result.status, "output_limit");
        assert.ok(result.stdout.length <= 256 * 1024);
    }
);

test(
    "[host] multi-hundred-KB validation output completes with its real exit status and preserves head and tail",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-command-head-tail-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const scope = scopeFixture(root);
        const definition = {
            ...fixture,
            executable: "sh",
            args: [
                "-c",
                "echo HEAD_MARKER; i=0; while [ $i -lt 12000 ]; do echo '0123456789abcdefghijklmnopqrstuvwxyz'; i=$((i+1)); done; echo TAIL_SUMMARY_PASS"
            ],
            timeoutMs: 20_000
        } satisfies CommandDefinition;
        const result = await runConfinedCommand("noisy_bounded", definition, definition.args, scope, AbortSignal.timeout(20_000));
        assert.equal(result.status, "succeeded");
        assert.equal(result.exitCode, 0);
        assert.equal(result.outputTruncated, true);
        assert.ok(result.stdout.length <= 256 * 1024);
        assert.match(result.stdout, /HEAD_MARKER/u);
        assert.match(result.stdout, /TAIL_SUMMARY_PASS/u);
    }
);

/**
Order names the way the default string sort does, by code unit.
*/
function byCodeUnit(left: string, right: string): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

test("the installed catalogue separates universal git commands from reusable toolchain profiles", () => {
    const cataloguePath = path.join(import.meta.dirname, "..", "..", "config", "commands.json");
    const parsed = parseCommandCatalogueText(readFileSync(cataloguePath, "utf8"));
    // Top-level commands carry universal Git and workspace-deletion tools.
    assert.deepEqual(Object.keys(parsed.commands), [
        "git_status",
        "git_diff",
        "git_log",
        "git_show",
        "git_blame",
        "git_ls_files",
        "git_branches",
        "git_head",
        "git_merge_base",
        "git_add",
        "git_unstage",
        "git_commit",
        "git_push",
        "git_fetch",
        "git_start_branch",
        "git_switch",
        "git_fast_forward",
        "delete_file",
        "delete_directory"
    ]);
    for (const [id, expectedArguments] of [
        ["delete_file", ["--", { each: "paths" }]],
        ["delete_directory", ["-r", "--", { each: "paths" }]]
    ] as const) {
        const definition = parsed.commands[id]!;
        assert.equal(definition.executable, "rm");
        assert.deepEqual(definition.args, expectedArguments);
        assert.deepEqual(definition.parameters, {});
        assert.equal(definition.executionClass, "workspace_mutation");
        assert.equal(definition.concurrency, "exclusive");
        assert.deepEqual(definition.selectors?.paths?.kinds, [id === "delete_file" ? "file" : "directory"]);
        assert.equal(definition.selectors?.paths?.mustExist, true);
        assert.equal(definition.selectors?.paths?.minItems, 1);
        assert.equal(definition.selectors?.paths?.maxItems, 1);
        assert.equal(requiresGoalInputObservation(id, definition), false);
    }
    assert.ok(parsed.profiles);
    assert.deepEqual(Object.keys(parsed.profiles).sort(byCodeUnit), ["autodev", "go", "none", "npm-node", "pnpm-node", "python-uv", "rust-cargo"]);

    const autodevProfile = parsed.profiles.autodev!;
    assert.equal(requiresGoalInputObservation("test", autodevProfile.test!), true);
    assert.equal(requiresGoalInputObservation("build", autodevProfile.build!), true);
    assert.equal(requiresGoalInputObservation("install_dependencies", autodevProfile.install_dependencies!), false);
    assert.equal(requiresGoalInputObservation("git_status", parsed.commands.git_status!), false);
    assert.deepEqual(autodevProfile.typecheck?.generatedOutputs, [
        { path: "tmp", kind: "directory" },
        { path: "console/.next", kind: "directory" },
        { path: "console/.next-dev", kind: "directory" },
        { path: "console/next-env.d.ts", kind: "file" },
        { path: "runtime/dist/browser-types", kind: "directory" },
        { path: "tsconfig.tsbuildinfo", kind: "file" },
        { path: "core/tsconfig.tsbuildinfo", kind: "file" },
        { path: "data/tsconfig.tsbuildinfo", kind: "file" },
        { path: "runtime/tsconfig.tsbuildinfo", kind: "file" },
        { path: "console/tsconfig.tsbuildinfo", kind: "file" },
        { path: "node_modules/.pnpm-task-run-state-v1", kind: "directory" }
    ]);
    // Every verified-input command in autodev profile runs through pnpm, which records each run
    // in its task ledger: an output of the command, never one of its inputs.
    for (const definition of Object.values(autodevProfile)) {
        if (definition.coalescing !== "verified_inputs") continue;
        assert.ok(
            definition.generatedOutputs?.some((output) => output.path === "node_modules/.pnpm-task-run-state-v1"),
            definition.description
        );
    }
    assert.deepEqual(
        Object.entries(autodevProfile)
            .filter(([, definition]) => definition.allowsLocalListening)
            .map(([id]) => id),
        ["test", "build"]
    );
    const effectiveAutodev = resolveProfileCommands(parsed, "autodev");
    assert.deepEqual(Object.keys(effectiveAutodev), [
        "git_status",
        "git_diff",
        "git_log",
        "git_show",
        "git_blame",
        "git_ls_files",
        "git_branches",
        "git_head",
        "git_merge_base",
        "git_add",
        "git_unstage",
        "git_commit",
        "git_push",
        "git_fetch",
        "git_start_branch",
        "git_switch",
        "git_fast_forward",
        "delete_file",
        "delete_directory",
        "run_script",
        "install_dependencies",
        "typecheck",
        "test",
        "lint",
        "lint_fix",
        "format_check",
        "format_fix",
        "build",
        "knip",
        "duplicates"
    ]);
    // A profile's run_script is only the toolchain's script runner: which
    // scripts it may run is each workspace's own declaration.
    // pnpm forwards everything after the script name; npm needs "--" so a
    // script's own flags never reach npm as its configuration.
    assert.deepEqual(effectiveAutodev.run_script?.args, ["run", "{script}"]);
    assert.deepEqual(resolveProfileCommands(parsed, "npm-node").run_script?.args, ["run", "{script}", "--"]);
    assert.deepEqual(resolveProfileCommands(parsed, "python-uv").run_script?.args, ["run", "{script}"]);
    for (const withoutRunner of ["rust-cargo", "go", "none"] as const) {
        assert.equal(Object.hasOwn(resolveProfileCommands(parsed, withoutRunner), "run_script"), false, withoutRunner);
    }
    // Consumer profiles must not carry AutoDev-specific scripts or monorepo paths.
    for (const consumerProfile of ["pnpm-node", "npm-node", "python-uv", "rust-cargo", "go", "none"] as const) {
        const commands = resolveProfileCommands(parsed, consumerProfile);
        assert.equal(Object.hasOwn(commands, "knip"), false, consumerProfile);
        assert.equal(Object.hasOwn(commands, "duplicates"), false, consumerProfile);
        const serialized = JSON.stringify(commands);
        assert.doesNotMatch(serialized, /check:scoped|console\/\.next|runtime\/dist\/browser-types/u, consumerProfile);
    }
    // Git inspection must use the no-write profile; mutations must never
    // bypass the durable workspace recovery guard.
    for (const definition of Object.values(effectiveAutodev)) {
        if (definition.executable !== "git") continue;
        assert.equal(definition.concurrency, definition.executionClass === "validation" ? "read_only" : "exclusive");
        assert.equal(definition.coalescing, undefined);
    }
    const push = effectiveAutodev.git_push!;
    assert.equal(push.gitHubTransport, "push");
    assert.deepEqual(push.args, ["push", "--", "{branch}"]);
    assert.equal(push.executionClass, "workspace_mutation");
    assert.equal(push.concurrency, "exclusive");
    assert.equal(push.coalescing, undefined);
    const gitArguments = new Set(
        Object.entries(effectiveAutodev)
            .filter(([id, definition]) => definition.executable === "git" && id !== "git_push")
            .flatMap(([, definition]) => definition.args)
    );
    for (const forbidden of ["push", "reset", "config", "rebase", "clean"]) {
        assert.ok(!gitArguments.has(forbidden), `git ${forbidden} is not granted`);
    }
    // The commit message is a validated parameter, not free-form argv.
    assert.deepEqual(effectiveAutodev.git_commit!.parameters.message, {
        type: "string",
        description: "The commit message for the staged changes.",
        minLength: 1,
        maxLength: 500
    });
    assert.deepEqual(effectiveAutodev.git_commit!.args, ["commit", "-m", "{message}"]);
    for (const id of ["typecheck", "test", "lint", "format_check", "knip", "duplicates"]) {
        assert.equal(effectiveAutodev[id]!.executionClass, "validation", id);
        assert.equal(effectiveAutodev[id]!.coalescing, "verified_inputs", id);
        assert.equal(effectiveAutodev[id]!.cacheScope, "execution", id);
    }
    for (const id of [
        "lint_fix",
        "format_fix",
        "build",
        "git_add",
        "git_unstage",
        "git_commit",
        "git_push",
        "git_fetch",
        "git_start_branch",
        "git_switch",
        "git_fast_forward"
    ]) {
        assert.equal(effectiveAutodev[id]!.executionClass, "workspace_mutation", id);
        assert.equal(effectiveAutodev[id]!.coalescing, undefined, id);
    }
    assert.equal(effectiveAutodev.build!.concurrency, "exclusive");
    const defaults = Object.fromEntries(Object.entries(effectiveAutodev).map(([id, definition]) => [id, noInputArguments(definition)]));
    assert.deepEqual(defaults.typecheck, ["run", "typecheck"]);
    assert.deepEqual(defaults.test, ["test"]);
    assert.deepEqual(defaults.lint, ["run", "lint"]);
    assert.deepEqual(defaults.lint_fix, ["run", "lint:fix"]);
    assert.deepEqual(defaults.format_check, ["run", "format:check"]);
    assert.deepEqual(defaults.format_fix, ["run", "format"]);
    assert.deepEqual(defaults.build, ["run", "build"]);
    assert.deepEqual(defaults.knip, ["run", "knip"]);
    assert.deepEqual(defaults.duplicates, ["run", "duplicates"]);
    assert.deepEqual(defaults.git_diff, ["--no-pager", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--"]);
    for (const id of ["git_show", "git_blame", "git_merge_base", "git_add", "git_unstage", "git_commit"]) {
        assert.equal(defaults[id], null, `${id} has no implicit default`);
    }
});

/**
A pnpm workspace with a root package and three packages, where `app`
depends on `lib` and `tools` depends on nothing.
*/
function selectorWorkspace(): string {
    const workspace = mkdtempSync(path.join(tmpdir(), "autodev-selectors-"));
    writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages:\n  - lib\n  - app\n  - tools\n");
    writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "root", private: true }));
    for (const [directory, manifest] of [
        ["lib", { name: "@fixture/lib" }],
        ["app", { name: "@fixture/app", dependencies: { "@fixture/lib": "workspace:*" } }],
        ["tools", { name: "@fixture/tools" }]
    ] as const) {
        mkdirSync(path.join(workspace, directory, "tests"), { recursive: true });
        writeFileSync(path.join(workspace, directory, "package.json"), JSON.stringify(manifest));
        writeFileSync(path.join(workspace, directory, "tests", "unit.test.ts"), "export {};");
    }
    return workspace;
}

function installedCommands(profile = "autodev") {
    const cataloguePath = path.join(import.meta.dirname, "..", "..", "config", "commands.json");
    return resolveProfileCommands(parseCommandCatalogueText(readFileSync(cataloguePath, "utf8")), profile);
}

function assertRejected(run: () => unknown, code: string): void {
    assert.throws(run, (error: unknown) => error instanceof CommandCatalogueError && error.code === code && !error.message.includes(".."));
}

test("an explicit false switch is the same call as omitting it", () => {
    const commands = installedCommands();
    const workspace = selectorWorkspace();
    try {
        for (const [id, option] of [
            ["knip", "production"],
            ["duplicates", "similarity"],
            ["git_diff", "staged"]
        ] as const) {
            const omitted = resolveCommandInvocation(commands[id]!, {}, workspace);
            const switchedOff = resolveCommandInvocation(commands[id]!, { [option]: false }, workspace);
            // Same argv (one execution) and the same recorded selection (one goal check).
            assert.deepEqual(switchedOff, omitted, id);
        }
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
});

async function exercisePnpmStoreMigration(t: TestContext, isHostSandbox: boolean): Promise<void> {
    const prefix = path.join(tmpdir(), "autodev-pnpm-store-migration-");
    const root = realpathSync(mkdtempSync(prefix));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const fixtureScope = scopeFixture(root);
    const pnpmPath = findExecutable("pnpm", process.env.PATH ?? "");
    assert.ok(pnpmPath, "pnpm is required for the native installation fixture");
    const pnpm = realpathSync(pnpmPath);
    const directScope = {
        toolchainRoots: [path.dirname(pnpm), path.dirname(realpathSync(process.execPath))],
        executables: { pnpm, node: realpathSync(process.execPath) }
    };
    const scope = {
        ...fixtureScope,
        ...(isHostSandbox ? resolveTrustedExecutables(["pnpm", "node"], process.env, process.env.HOME ?? "") : directScope),
        registryEndpoint: "http://127.0.0.1:5555"
    };
    const workspace = scope.workspace;
    const manifest = path.join(workspace, "package.json");
    const fixtureScript = "node -e \"require('fixture-package'); console.log('script-ran')\"";
    const rootPackage = {
        name: "install-fixture",
        private: true,
        dependencies: { "fixture-package": "file:./dependency" },
        scripts: { verify: fixtureScript, build: fixtureScript }
    };
    writeFileSync(manifest, JSON.stringify(rootPackage));
    writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages:\n  - child\nstoreDir: .pnpm-store\n");
    mkdirSync(path.join(workspace, "dependency"));
    writeFileSync(path.join(workspace, "dependency", "package.json"), JSON.stringify({ name: "fixture-package", version: "1.0.0" }));
    writeFileSync(path.join(workspace, "dependency", "index.js"), "module.exports = 7;\n");
    mkdirSync(path.join(workspace, "child"));
    writeFileSync(path.join(workspace, "child", "package.json"), JSON.stringify({ name: "fixture-child", private: true }));
    const hostStore = path.join(root, "host-store");
    const install = installedCommands().install_dependencies!;
    const native = (definition: CommandDefinition, argv: readonly string[], isDependencyRepair = false) => {
        const prepared = prepareCommand({ ...scope, isDependencyRepair }, definition, argv, scope.scratch);
        return spawnSync(prepared.args[2]!, prepared.args.slice(3), {
            cwd: prepared.cwd,
            env: prepared.env,
            encoding: "utf8",
            timeout: 30_000
        });
    };
    const hostInstall = (arguments_: string[]) => native(install, [...literalArguments(install), ...arguments_]);

    const seeded = hostInstall(["--store-dir=" + hostStore]);
    assert.equal(seeded.status, 0, seeded.stderr);
    const modules = path.join(workspace, "node_modules", ".modules.yaml");
    assert.ok(readFileSync(modules, "utf8").includes(hostStore));

    // Published packages can contain both of these names. The original
    // recursive credential deny made pnpm's native migration fail here.
    const oldArtifact = path.join(workspace, "node_modules", ".pnpm", "fixture-old", "node_modules", "fixture-old");
    mkdirSync(oldArtifact, { recursive: true });
    writeFileSync(path.join(oldArtifact, ".env"), "packaged fixture");
    writeFileSync(path.join(oldArtifact, ".npmrc"), "packaged fixture");
    const projectSecret = path.join(workspace, ".env");
    writeFileSync(projectSecret, "project secret");

    const dependencyStateRoot = path.join(root, "dependency-state");
    mkdirSync(dependencyStateRoot, { mode: 0o700 });
    const incomplete = path.join(dependencyStateRoot, "incomplete");
    const run = (definition: CommandDefinition, argv: readonly string[], selection: CommandSelection | null = null) =>
        runWithDependencyState(dependencyStateRoot, definition, selection, async (isDependencyRepair) => {
            if (isHostSandbox) return runConfinedCommand("fixture", definition, argv, { ...scope, isDependencyRepair }, AbortSignal.timeout(45_000));
            const result = native(definition, argv, isDependencyRepair);
            return {
                commandId: "fixture",
                status: result.status === 0 ? "succeeded" : "failed",
                exitCode: result.status,
                durationMs: 0,
                stdout: result.stdout ?? "",
                stderr: result.stderr ?? "",
                outputTruncated: false
            };
        });
    const migrated = await run(install, literalArguments(install));
    assert.equal(migrated.status, "succeeded", migrated.stdout + migrated.stderr);
    assert.ok(readFileSync(modules, "utf8").includes(path.join(workspace, ".pnpm-store")));
    assert.equal(existsSync(oldArtifact), false);
    assert.equal(readFileSync(projectSecret, "utf8"), "project secret");

    const filtered = resolveCommandInvocation(install, { workspaces: ["child"] }, workspace);
    const scoped = await run(install, filtered.argv, filtered.selection);
    assert.equal(scoped.status, "succeeded", scoped.stdout + scoped.stderr);
    const repeated = await run(install, literalArguments(install));
    assert.equal(repeated.status, "succeeded", repeated.stdout + repeated.stderr);
    const host = hostInstall([]);
    assert.equal(host.status, 0, host.stdout + host.stderr);
    assert.ok(readFileSync(modules, "utf8").includes(path.join(workspace, ".pnpm-store")));

    const validation = {
        ...install,
        executionClass: "validation",
        cacheScope: "execution",
        args: ["run", "verify"]
    } satisfies CommandDefinition;
    const checked = await run(validation, validation.args);
    assert.equal(checked.status, "succeeded", checked.stdout + checked.stderr);
    assert.match(checked.stdout, /script-ran/u);

    // An interrupted install leaves recovery state even if the dependencies
    // a build needs are intact. Neither a real build nor a filtered install
    // may be blocked by that state.
    await assert.rejects(
        runWithDependencyState(dependencyStateRoot, install, null, () => Promise.reject(new Error("interrupted install"))),
        /interrupted install/u
    );
    const build = installedCommands().build!;
    const buildArguments = literalArguments(build);
    const built = await run(build, buildArguments);
    assert.equal(built.status, "succeeded", built.stdout + built.stderr);
    assert.match(built.stdout, /script-ran/u);
    const filteredRetry = await run(install, filtered.argv, filtered.selection);
    assert.equal(filteredRetry.status, "succeeded", filteredRetry.stdout + filteredRetry.stderr);
    assert.ok(existsSync(incomplete));

    // If the interrupted install did lose a package file, the command must
    // report its actual failure. Explicit native repair restores the tree.
    const installedFile = realpathSync(path.join(workspace, "node_modules", "fixture-package", "index.js"));
    assert.ok(installedFile.startsWith(path.join(workspace, "node_modules", ".pnpm") + path.sep));
    rmSync(installedFile);
    const brokenBuild = await run(build, buildArguments);
    assert.equal(brokenBuild.status, "failed");
    assert.doesNotMatch(brokenBuild.stdout, /script-ran/u);
    assert.ok(existsSync(incomplete));
    const repaired = await run(install, literalArguments(install));
    assert.equal(repaired.status, "succeeded", repaired.stdout + repaired.stderr);
    assert.equal(readFileSync(installedFile, "utf8"), "module.exports = 7;\n");
    assert.equal(existsSync(incomplete), false);
    const rebuilt = await run(build, buildArguments);
    assert.equal(rebuilt.status, "succeeded", rebuilt.stdout + rebuilt.stderr);

    const lockfile = path.join(workspace, "pnpm-lock.yaml");
    const before = readFileSync(lockfile, "utf8");
    writeFileSync(manifest, JSON.stringify({ ...rootPackage, dependencies: { ...rootPackage.dependencies, missing: "file:./missing" } }));
    const rejected = await run(validation, validation.args);
    assert.notEqual(rejected.status, "succeeded");
    assert.doesNotMatch(rejected.stdout, /script-ran/u);
    assert.equal(readFileSync(lockfile, "utf8"), before);
}

test("native pnpm honors the project store and fails closed on stale dependencies", { skip: process.platform !== "darwin", timeout: 120_000 }, (t) =>
    exercisePnpmStoreMigration(t, false)
);

test(
    "[host] pnpm migrates a host-installed dependency tree to the project's store under Seatbelt",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"), timeout: 120_000 },
    (t) => exercisePnpmStoreMigration(t, true)
);

test("pnpm dependency installs can be scoped to selected workspaces and their dependencies", () => {
    for (const profile of ["autodev", "pnpm-node"] as const) {
        const commands = installedCommands(profile);
        const workspace = selectorWorkspace();
        try {
            assert.deepEqual(resolveCommandInvocation(commands.install_dependencies!, {}, workspace), {
                argv: ["install", "--no-frozen-lockfile"],
                selection: null
            });
            assert.deepEqual(resolveCommandInvocation(commands.install_dependencies!, { workspaces: ["@fixture/app"] }, workspace), {
                argv: ["install", "--no-frozen-lockfile", "--filter=./app..."],
                selection: { workspaces: ["app"] }
            });
        } finally {
            rmSync(workspace, { recursive: true, force: true });
        }
    }
});

test("scoped test runs normalize workspaces, paths and name patterns into one canonical selection", () => {
    const commands = installedCommands();
    const workspace = selectorWorkspace();
    try {
        assert.deepEqual(resolveCommandInvocation(commands.test!, {}, workspace), { argv: ["test"], selection: null });
        const scoped = resolveCommandInvocation(
            commands.test!,
            {
                workspaces: ["@fixture/app", "lib", "lib"],
                paths: ["./app/tests//", "app/tests/unit.test.ts", "tools/tests/unit.test.ts"],
                testNamePattern: "digest"
            },
            workspace
        );
        // Duplicates and paths inside another selected directory collapse;
        // package names resolve to their directories.
        assert.deepEqual(scoped.selection, {
            workspaces: ["app", "lib"],
            paths: ["app/tests", "tools/tests/unit.test.ts"],
            options: { testNamePattern: "digest" }
        });
        assert.deepEqual(scoped.argv, [
            "run",
            "check:scoped",
            "--",
            "test",
            "--workspace=app",
            "--workspace=lib",
            "--path=app/tests",
            "--path=tools/tests/unit.test.ts",
            "--name=digest"
        ]);
        // Equivalent selections share one argument vector and so one execution identity.
        assert.deepEqual(
            resolveCommandInvocation(
                commands.test!,
                { workspaces: ["lib", "app"], paths: ["tools/tests/unit.test.ts", "app/tests"], testNamePattern: "digest" },
                workspace
            ).argv,
            scoped.argv
        );
        assert.deepEqual(resolveCommandInvocation(commands.test!, { workspaces: ["."] }, workspace).argv, [
            "run",
            "check:scoped",
            "--",
            "test",
            "--workspace=."
        ]);
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
});

test("invalid selectors are rejected without broadening scope or echoing the value", () => {
    const commands = installedCommands();
    const workspace = selectorWorkspace();
    const outside = mkdtempSync(path.join(tmpdir(), "autodev-selectors-outside-"));
    try {
        writeFileSync(path.join(outside, "escaped.test.ts"), "export {};");
        symlinkSync(path.join(outside, "escaped.test.ts"), path.join(workspace, "app", "tests", "escaped.test.ts"));
        symlinkSync(outside, path.join(workspace, "linked"));
        writeFileSync(path.join(outside, "inner.test.ts"), "export {};");
        for (const [input, code] of [
            [{ paths: ["../app/tests"] }, "INVALID_PATH"],
            [{ paths: ["/etc/passwd"] }, "INVALID_PATH"],
            // An option-like name is only ever a literal path; it must still exist.
            [{ paths: ["-e"] }, "PATH_NOT_FOUND"],
            [{ paths: ["app/tests/missing.test.ts"] }, "PATH_NOT_FOUND"],
            [{ paths: ["app/tests/escaped.test.ts"] }, "UNSAFE_PATH"],
            [{ paths: ["linked/inner.test.ts"] }, "UNSAFE_PATH"],
            [{ workspaces: ["missing"] }, "UNKNOWN_WORKSPACE"],
            [{ workspaces: ["../lib"] }, "UNKNOWN_WORKSPACE"],
            [{ testNamePattern: "--test-only" }, "INVALID_PARAMETER"],
            [{ paths: [] }, "INVALID_PARAMETER"],
            [{ workspaces: [] }, "INVALID_PARAMETER"],
            [{ path: "app/tests" }, "UNKNOWN_PARAMETER"]
        ] as const) {
            assertRejected(() => resolveCommandInvocation(commands.test!, input, workspace), code);
        }
        // A selector a command does not declare is never accepted.
        assertRejected(() => resolveCommandInvocation(commands.build!, { paths: ["lib"] }, workspace), "UNKNOWN_PARAMETER");
        // git_blame takes exactly one existing file, never a directory.
        assertRejected(() => resolveCommandInvocation(commands.git_blame!, { paths: ["lib"] }, workspace), "INVALID_PATH_KIND");
        assertRejected(() => resolveCommandInvocation(commands.git_blame!, {}, workspace), "INVALID_PARAMETER");
    } finally {
        rmSync(workspace, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
    }
});

test("typecheck resolves changed paths to their packages plus dependents and the root aggregate", () => {
    const commands = installedCommands();
    const workspace = selectorWorkspace();
    try {
        const byPath = resolveCommandInvocation(commands.typecheck!, { paths: ["lib/tests/unit.test.ts"] }, workspace);
        assert.deepEqual(byPath.selection, { workspaces: [".", "app", "lib"], paths: ["lib/tests/unit.test.ts"] });
        assert.deepEqual(byPath.argv, ["run", "check:scoped", "--", "typecheck", "--workspace=.", "--workspace=app", "--workspace=lib"]);
        const byName = resolveCommandInvocation(commands.typecheck!, { workspaces: ["tools"] }, workspace);
        assert.deepEqual(byName.selection, { workspaces: [".", "tools"] });
        // Build stays on exactly the packages named.
        assert.deepEqual(resolveCommandInvocation(commands.build!, { workspaces: ["lib"] }, workspace).argv, [
            "run",
            "check:scoped",
            "--",
            "build",
            "--workspace=lib"
        ]);
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
});

test("Knip invocations use the matching package script or scoped runner for each analysis mode", () => {
    const commands = installedCommands();
    const workspace = selectorWorkspace();
    try {
        for (const [input, expected] of [
            [{}, ["run", "knip"]],
            [{ production: true }, ["run", "knip:production"]],
            [{ workspaces: ["lib"] }, ["run", "check:scoped", "--", "knip", "--workspace=lib"]],
            [{ workspaces: ["lib"], production: true }, ["run", "check:scoped", "--", "knip", "--production", "--workspace=lib"]],
            [{ workspaces: ["."] }, ["run", "check:scoped", "--", "knip", "--workspace=."]]
        ] as const) {
            assert.deepEqual(resolveCommandInvocation(commands.knip!, input, workspace).argv, expected);
        }
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
});

test("consolidated git commands take literal pathspecs and typed options after the end of options", () => {
    const commands = installedCommands();
    const workspace = selectorWorkspace();
    try {
        // A pathspec that would glob is passed literally, after `--`.
        for (const id of ["git_status", "git_diff", "git_log", "git_ls_files"]) {
            const { argv } = resolveCommandInvocation(commands[id]!, { paths: [":(glob)*"] }, workspace);
            assert.ok(argv.includes("--literal-pathspecs"), id);
            assert.deepEqual(argv.slice(-2), ["--", ":(glob)*"], id);
        }
        assert.deepEqual(resolveCommandInvocation(commands.git_diff!, { staged: true, format: "stat", paths: ["lib"] }, workspace).argv, [
            "--no-pager",
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--cached",
            "--stat",
            "--",
            "lib"
        ]);
        assertRejected(() => resolveCommandInvocation(commands.git_diff!, { format: "raw" }, workspace), "INVALID_PARAMETER");
        assert.deepEqual(resolveCommandInvocation(commands.git_show!, { revision: "--format=%B" }, workspace).argv.slice(-3), [
            "--end-of-options",
            "--format=%B",
            "--"
        ]);
        assert.deepEqual(resolveCommandInvocation(commands.git_merge_base!, { left: "--all", right: "HEAD" }, workspace).argv, [
            "merge-base",
            "--",
            "--all",
            "HEAD"
        ]);
        // Staging and unstaging need an explicit choice: paths or everything.
        for (const id of ["git_add", "git_unstage"]) {
            assertRejected(() => resolveCommandInvocation(commands[id]!, {}, workspace), "INVALID_SELECTION");
            assertRejected(() => resolveCommandInvocation(commands[id]!, { all: true, paths: ["lib"] }, workspace), "INVALID_SELECTION");
            assertRejected(() => resolveCommandInvocation(commands[id]!, { all: false }, workspace), "INVALID_SELECTION");
        }
        assert.deepEqual(resolveCommandInvocation(commands.git_add!, { paths: ["lib", "app/gone.ts"] }, workspace).argv, [
            "--literal-pathspecs",
            "add",
            "--",
            "app/gone.ts",
            "lib"
        ]);
        assert.deepEqual(resolveCommandInvocation(commands.git_add!, { all: true }, workspace).argv, ["--literal-pathspecs", "add", "--all", "--"]);
        assert.deepEqual(resolveCommandInvocation(commands.git_unstage!, { paths: ["lib", "app"] }, workspace).argv, [
            "--literal-pathspecs",
            "restore",
            "--staged",
            "--",
            "app",
            "lib"
        ]);
        assert.deepEqual(resolveCommandInvocation(commands.git_unstage!, { all: true }, workspace).argv, [
            "--literal-pathspecs",
            "restore",
            "--staged",
            "--",
            "."
        ]);
        assert.deepEqual(resolveCommandInvocation(commands.duplicates!, { similarity: true }, workspace).argv, [
            "run",
            "check:scoped",
            "--",
            "duplicates",
            "--similarity"
        ]);
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }
});

test("[host] the host's sandbox tooling really confines, so the negative tests mean something", () => {
    // A profile that denies everything must actually stop the process; if it
    // did not, every negative confinement test above would be vacuous.
    const denied = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(deny default)", "/usr/bin/true"], { stdio: "ignore" });
    assert.notEqual(denied.status, 0);
    const allowed = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" });
    assert.equal(allowed.status, 0);
});

test("the command scratch and cache are private", { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") }, () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-private-"));
    try {
        const scope = scopeFixture(root);
        for (const directory of [scope.scratch, scope.cache]) {
            assert.equal((statSync(directory).mode & 0o777).toString(8), "700");
        }
        chmodSync(scope.scratch, 0o755);
        assert.throws(() => prepareIdentity(scope, fixture), /private/u);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("[host] two workspaces never share a writable cache", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-command-cache-isolation-"));
    let scratchToClean: string | undefined;
    try {
        const one = path.join(root, "one");
        const two = path.join(root, "two");
        const alias = path.join(root, "alias");
        for (const directory of [one, two]) mkdirSync(directory, { mode: 0o700 });
        symlinkSync(one, alias);
        const autodevHome = path.join(root, ".autodev");
        const moduleDirectory = path.resolve(import.meta.dirname, "..", "src", "mcp");
        const firstResolved = resolveFixtureScope(moduleDirectory, one, autodevHome);
        scratchToClean = firstResolved.scope.scratch;
        const first = firstResolved.scope.cache;
        const second = resolveFixtureScope(moduleDirectory, two, autodevHome).scope.cache;
        const aliased = resolveFixtureScope(moduleDirectory, alias, autodevHome).scope.cache;
        // The same workspace under another spelling is the same workspace and
        // shares its cache; a different workspace never does, so a dependency
        // store in one cannot poison the other.
        assert.equal(aliased, first);
        assert.equal(path.dirname(first), path.dirname(second));
        assert.notEqual(first, second);
    } finally {
        if (scratchToClean) rmSync(scratchToClean, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
    }
});

test(
    "[host] read-only Git inspection succeeds while the mutation guard is held",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async (t) => {
        const root = mkdtempSync(path.join(tmpdir(), "autodev-read-only-git-"));
        const scope = scopeFixture(root);
        const taskDirectory = taskDirectoryFixture(t);
        const git = resolveTrustedExecutables(["git"]);
        const gitPath = git.executables.git!;
        const preparedScope = {
            ...scope,
            executables: { ...scope.executables, ...git.executables },
            toolchainRoots: [...new Set([...scope.toolchainRoots, ...git.toolchainRoots])]
        };
        let tryAcquireGuard: (() => CommandWorkspaceLease | null) | undefined;
        const probeScheduler = new CommandScheduler();
        probeScheduler.submit = async (request: ScheduledCommand) => {
            tryAcquireGuard = request.acquire;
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
        const [probeClientTransport, probeServerTransport] = InMemoryTransport.createLinkedPair();
        const probeServer = await startCommandsServer(
            {
                role: "worker",
                workspace: scope.workspace,
                workspaceId: null,
                isGithubWorkspace: false,
                delivery: "local",
                observedProjectId: null,
                commandProfile: null,
                scope,
                catalogue: parseCommandCatalogue({ version: 1, commands: { test: fixture } }),
                digest: "sha256:" + "0".repeat(64),
                isAuthorized: () => true,
                workspaceKey: "fixture",
                runDirectory: path.join(root, "run"),
                taskDirectory: path.join(root, "probe-tasks"),
                currentScripts: () => new Map(),
                scopedCommands: new Map(),
                currentScopedCommands: () => new Map(),
                refusePostSettle: () => Promise.resolve(null),
                startPostSettle: () => "failed"
            },
            probeServerTransport,
            { scheduler: probeScheduler }
        );
        const probeClient = new Client({ name: "read-only-git-lease-probe", version: "1.0.0" });
        await probeClient.connect(probeClientTransport);
        try {
            await probeClient.callTool({ name: "test", arguments: {} });
        } finally {
            await probeClient.close();
            await probeServer.close();
        }
        assert.ok(tryAcquireGuard);
        const guard = { tryAcquire: tryAcquireGuard };
        const held = guard.tryAcquire();
        assert.ok(held);
        let acquisitions = 0;
        const gitCatalogue = parseCommandCatalogue({
            version: 1,
            commands: {
                git_status: {
                    ...fixture,
                    executable: "git",
                    args: ["--no-optional-locks", "status", "--short"],
                    concurrency: "read_only"
                },
                typecheck: {
                    ...fixture,
                    executable: "sh",
                    args: [
                        "-c",
                        'for target in "$PWD/forbidden" "$HOME/forbidden" "$XDG_RUNTIME_DIR/forbidden"; do if (printf write > "$target") 2>/dev/null; then exit 9; fi; done'
                    ],
                    concurrency: "read_only"
                }
            }
        });
        const created = createCommandsMcpServer({
            role: "orchestrator",
            workspaceId: null,
            catalogue: gitCatalogue,
            scope: preparedScope,
            taskDirectory,
            isAuthorized: () => true,
            tryAcquireWorkspace: () => {
                acquisitions++;
                return guard.tryAcquire();
            }
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({
            name: "read-only-inspection-test",
            version: "1.0.0"
        });
        try {
            assert.ok(gitPath, "approved Git executable is available");
            assert.equal(
                spawnSync(gitPath, ["init", "-q"], {
                    cwd: scope.workspace,
                    encoding: "utf8"
                }).status,
                0
            );
            writeFileSync(path.join(scope.workspace, "changed.txt"), "changed");
            writeFileSync(path.join(scope.workspace, ".gitignore"), readFileSync(new URL("../../.gitignore", import.meta.url)));
            const codexDirectory = path.join(scope.workspace, ".codex");
            mkdirSync(codexDirectory);
            const projectConfig = path.join(codexDirectory, "config.toml");
            writeFileSync(projectConfig, "original");
            assert.equal(
                spawnSync(gitPath, ["add", "-f", ".codex/config.toml"], {
                    cwd: scope.workspace,
                    encoding: "utf8"
                }).status,
                0
            );
            writeFileSync(projectConfig, "modified project configuration");
            writeFileSync(path.join(codexDirectory, "hooks.json"), "generated");
            await created.server.connect(serverTransport);
            await client.connect(clientTransport);
            const { tools } = await client.listTools();
            assert.equal(tools.find((tool) => tool.name === "git_status")?.annotations?.readOnlyHint, true);
            const [status, confinement] = await Promise.all([
                client.callTool({ name: "git_status", arguments: {} }),
                client.callTool({ name: "typecheck", arguments: {} })
            ]);
            assert.notEqual(status.isError, true, JSON.stringify(status));
            const result = status.structuredContent as unknown as CommandResult;
            assert.equal(result.status, "succeeded", result.stderr);
            assert.equal(result.stderr, "");
            assert.match(result.stdout, /changed\.txt/u);
            assert.match(result.stdout, /AM \.codex\/config\.toml/u);
            assert.doesNotMatch(result.stdout, /hooks\.json/u);
            assert.notEqual(confinement.isError, true, JSON.stringify(confinement));
            assert.equal(acquisitions, 0);
            for (const directory of [scope.workspace, scope.scratch, scope.cache]) assert.equal(existsSync(path.join(directory, "forbidden")), false);
            assert.equal(guard.tryAcquire(), null, "inspection released the writer's guard");
        } finally {
            await created.close();
            await client.close();
            held.release();
            rmSync(root, { recursive: true, force: true });
            rmSync(taskDirectory, { recursive: true, force: true });
        }
    }
);

test("resolveTrustedExecutables admits platform and custom PNPM_HOME subtrees without exposing home or credentials", () => {
    const rawRoot = mkdtempSync(path.join(tmpdir(), "autodev-pnpm-roots-"));
    const root = realpathSync(rawRoot);
    try {
        const home = path.join(root, "home");
        // 1. Default platform pnpm home (e.g. ~/Library/pnpm on macOS, ~/.local/share/pnpm on Linux)
        const defaultPnpmHome = pnpmHome({ HOME: home }, home);
        mkdirSync(path.join(defaultPnpmHome, "bin"), { recursive: true });
        const globalTargetDirectory = path.join(
            defaultPnpmHome,
            "global",
            "v11",
            "149fd-fixture",
            "node_modules",
            ".pnpm",
            "pnpm@12.21.0",
            "node_modules",
            "pnpm"
        );
        mkdirSync(globalTargetDirectory, { recursive: true });
        const realPnpm = path.join(globalTargetDirectory, "pnpm");
        writeFileSync(realPnpm, "#!/bin/sh\necho shim-target\n", { mode: 0o755 });
        const commandShim = path.join(defaultPnpmHome, "bin", "pnpm");
        writeFileSync(
            commandShim,
            '#!/bin/sh\nexec "$(dirname "$0")"/../global/v11/149fd-fixture/node_modules/.pnpm/pnpm@12.21.0/node_modules/pnpm/pnpm "$@"\n',
            {
                mode: 0o755
            }
        );

        const resolvedDefault = resolveTrustedExecutables(["pnpm"], { HOME: home }, home);
        assert.equal(resolvedDefault.executables.pnpm, commandShim);
        assert.ok(
            resolvedDefault.toolchainRoots.includes(defaultPnpmHome),
            `expected ${defaultPnpmHome} in ${resolvedDefault.toolchainRoots.join(", ")}`
        );
        assert.ok(!resolvedDefault.toolchainRoots.includes(home));

        // 2. Custom PNPM_HOME with symlink into .pnpm virtual store
        const customPnpmHome = path.join(home, "custom-pnpm");
        mkdirSync(path.join(customPnpmHome, "bin"), { recursive: true });
        const customTargetDirectory = path.join(customPnpmHome, "global", "v11", "node_modules", ".pnpm", "pnpm@12.26.0", "node_modules", "pnpm");
        mkdirSync(customTargetDirectory, { recursive: true });
        const customTarget = path.join(customTargetDirectory, "pnpm");
        writeFileSync(customTarget, "#!/bin/sh\necho symlink-target\n", { mode: 0o755 });
        const symlinkShim = path.join(customPnpmHome, "bin", "pnpm");
        symlinkSync(customTarget, symlinkShim);

        const resolvedCustom = resolveTrustedExecutables(["pnpm"], { HOME: home, PNPM_HOME: customPnpmHome }, home);
        assert.equal(resolvedCustom.executables.pnpm, customTarget);
        assert.ok(
            resolvedCustom.toolchainRoots.includes(customPnpmHome),
            `expected ${customPnpmHome} in ${resolvedCustom.toolchainRoots.join(", ")}`
        );
        assert.ok(!resolvedCustom.toolchainRoots.includes(home));

        // 3. Standalone $PNPM_HOME/pnpm directly in PNPM_HOME must not admit $HOME
        const standaloneHome = path.join(home, "standalone-pnpm");
        mkdirSync(standaloneHome, { recursive: true });
        const standalonePnpm = path.join(standaloneHome, "pnpm");
        writeFileSync(standalonePnpm, "#!/bin/sh\necho standalone\n", { mode: 0o755 });
        const resolvedStandalone = resolveTrustedExecutables(["pnpm"], { HOME: home, PNPM_HOME: standaloneHome }, home);
        assert.equal(resolvedStandalone.executables.pnpm, standalonePnpm);
        assert.ok(resolvedStandalone.toolchainRoots.includes(standaloneHome));
        assert.ok(!resolvedStandalone.toolchainRoots.includes(home));

        // 4. Never admit raw $HOME or credential directories even if PNPM_HOME points there
        const sshDirectory = path.join(home, ".ssh");
        mkdirSync(path.join(sshDirectory, "bin"), { recursive: true });
        writeFileSync(path.join(sshDirectory, "bin", "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const resolvedUnsafe = resolveTrustedExecutables(["pnpm"], { HOME: home, PNPM_HOME: sshDirectory }, home);
        assert.ok(!resolvedUnsafe.toolchainRoots.includes(sshDirectory));
        assert.ok(!resolvedUnsafe.toolchainRoots.includes(home));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test(
    "[host] pnpm cmd-shim indirection runs inside the command sandbox while keeping credentials blocked",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async () => {
        const rawRoot = mkdtempSync(path.join(tmpdir(), "autodev-pnpm-cmdshim-"));
        const root = realpathSync(rawRoot);
        try {
            const home = path.join(root, "home");
            const pnpmHomeDirectory = path.join(home, "Library", "pnpm");
            const binDirectory = path.join(pnpmHomeDirectory, "bin");
            const realStoreDirectory = path.join(
                pnpmHomeDirectory,
                "global",
                "v11",
                "149fd-fixture",
                "node_modules",
                ".pnpm",
                "pnpm@12.21.0",
                "node_modules",
                "pnpm"
            );
            const globalLinkDirectory = path.join(pnpmHomeDirectory, "global", "v11", "149fd-fixture", "node_modules");
            mkdirSync(binDirectory, { recursive: true });
            mkdirSync(realStoreDirectory, { recursive: true });
            const npmrcPath = path.join(home, ".npmrc");
            const realPnpm = path.join(realStoreDirectory, "pnpm");
            writeFileSync(
                realPnpm,
                ["#!/bin/sh", `if [ -r ${JSON.stringify(npmrcPath)} ]; then echo "LEAKED_NPMRC"; exit 2; fi`, 'echo "pnpm-shim-ok:$1"'].join("\n") +
                    "\n",
                { mode: 0o755 }
            );
            symlinkSync(".pnpm/pnpm@12.21.0/node_modules/pnpm", path.join(globalLinkDirectory, "pnpm"));
            const shim = path.join(binDirectory, "pnpm");
            writeFileSync(shim, '#!/bin/sh\nexec "$(dirname "$0")"/../global/v11/149fd-fixture/node_modules/pnpm/pnpm "$@"\n', { mode: 0o755 });

            const sshDirectory = path.join(home, ".ssh");
            mkdirSync(sshDirectory, { recursive: true });
            writeFileSync(npmrcPath, "//registry.npmjs.org/:_authToken=secret\n", { mode: 0o600 });

            const trusted = resolveTrustedExecutables(["pnpm"], { HOME: home }, home);
            const scope: CommandExecutionScope = {
                ...scopeFixture(root),
                ...trusted
            };
            const definition = { ...fixture, executable: "pnpm", args: ["test"] } satisfies CommandDefinition;
            const result = await runConfinedCommand("pnpm_shim", definition, definition.args, scope, AbortSignal.timeout(15_000));
            assert.equal(result.status, "succeeded", result.stderr);
            assert.equal(result.exitCode, 0);
            assert.match(result.stdout, /pnpm-shim-ok:test/u);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "[host] sandbox or launcher permission failure is classified as startup_failure rather than a failed command",
    {
        skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
    },
    async () => {
        const rawRoot = mkdtempSync(path.join(tmpdir(), "autodev-pnpm-startup-fail-"));
        const root = realpathSync(rawRoot);
        try {
            const scope = scopeFixture(root);
            const shimDirectory = path.join(root, "shim-bin");
            const ungrantedTargetDirectory = path.join(root, "ungranted-target");
            mkdirSync(shimDirectory, { recursive: true });
            mkdirSync(ungrantedTargetDirectory, { recursive: true });
            const target = path.join(ungrantedTargetDirectory, "real-tool");
            writeFileSync(target, "#!/bin/sh\necho should-not-run\n", { mode: 0o755 });
            const shim = path.join(shimDirectory, "pnpm");
            writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(target)} "$@"\n`, { mode: 0o755 });

            const brokenScope: CommandExecutionScope = {
                ...scope,
                toolchainRoots: [...scope.toolchainRoots, shimDirectory],
                executables: { ...scope.executables, pnpm: shim }
            };
            const definition = { ...fixture, executable: "pnpm", args: ["test"] } satisfies CommandDefinition;
            const result = await runConfinedCommand("pnpm_broken", definition, definition.args, brokenScope, AbortSignal.timeout(15_000));
            assert.equal(result.status, "startup_failure", JSON.stringify(result));
            assert.equal(result.exitCode, null);
            assert.match(result.stderr, /Operation not permitted/u);
            assert.match(result.stderr, /Command executable or sandbox failed to start/u);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

test("a workspace path that carries a control character is refused", () => {
    assert.equal(isSafeWorkspaceRelativePath("docs/guide.md"), true);
    for (const code of [0, 0x09, 0x0a, 0x1f, 0x7f]) {
        assert.equal(isSafeWorkspaceRelativePath(`docs/a${String.fromCharCode(code)}b.md`), false);
    }
});
