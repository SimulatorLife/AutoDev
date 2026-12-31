import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    truncateSync,
    utimesSync,
    writeFileSync
} from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { COMMAND_INPUT_PROBE } from "../src/mcp/command-input-probe.ts";
import { commandInputObservation, observeCommandWorkspaceRevision, type WorkspaceRevisionObservation } from "../src/mcp/command-input-revision.ts";
import { resolveCommandInvocation } from "../src/mcp/command-invocation.ts";
import {
    type CommandDefinition,
    commandInputCoverage,
    commandInputObservationDiagnosticsSchema,
    excludedInputsOf,
    OBSERVATION_MAX_REPORTED_BYTES,
    parseCommandCatalogueText,
    resolveProfileCommands
} from "../src/mcp/commands-catalogue.ts";
import { type CommandExecutionScope, commandInputRoots, commandSandboxProfile, runConfinedCommand } from "../src/mcp/commands-execution.ts";
import {
    coverageDigestFromCommandInputs,
    createRevisionObservationAdmission,
    createRevisionObservationBatcher,
    observeWithRaceRecovery
} from "../src/mcp/revision-observation-coordination.ts";

function defaultArguments(definition: CommandDefinition): readonly string[] {
    return resolveCommandInvocation(definition, {}, process.cwd()).argv;
}

function fixture(parent = os.tmpdir()): { root: string; workspace: string; dispose(): void } {
    const root = realpathSync(mkdtempSync(path.join(parent, "autodev-input-revision-")));
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    return {
        root,
        workspace,
        dispose: () => rmSync(root, { recursive: true, force: true })
    };
}

function runProbe(
    roots: readonly string[],
    maxEntries = 1000,
    maxBytes = 100_000,
    generatedOutputs: readonly { readonly path: string; readonly kind: "file" | "directory" | "isolated" }[] = [],
    probe = COMMAND_INPUT_PROBE,
    readRoots: readonly string[] = [],
    policy = "fixture",
    workspaceRoot = roots[0]!,
    reportedBytes = OBSERVATION_MAX_REPORTED_BYTES
): { readonly output: string; readonly revision: string; readonly diagnostics: Record<string, unknown> } {
    const cacheFile = path.join(path.dirname(roots[0]!), "revision-cache.json.gz");
    const arguments_ = [
        "--input-type=module",
        "--eval",
        probe,
        String(maxEntries),
        String(maxBytes),
        "60000",
        String(reportedBytes),
        cacheFile,
        JSON.stringify({ roots: readRoots, policy }),
        JSON.stringify(generatedOutputs),
        workspaceRoot,
        ...roots
    ];
    try {
        const output = execFileSync(process.execPath, arguments_, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"]
        });
        const result = JSON.parse(output) as {
            revision: string;
            diagnostics: Record<string, unknown>;
        };
        return { output, ...result };
    } catch (error) {
        const failed = error as { stdout?: string; stderr?: string };
        const result = JSON.parse(failed.stdout ?? "null") as { failure?: string } | null;
        if (result?.failure) {
            failed.stderr = result.failure;
            throw error;
        }
        throw error;
    }
}

test("equivalent observations share only a pre-launch batch and cancel independently", async () => {
    const batch = createRevisionObservationBatcher();
    const first = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const result = Promise.withResolvers<WorkspaceRevisionObservation>();
    const observe = (signal: AbortSignal) => {
        started.resolve(signal);
        return result.promise;
    };
    const cancelled = batch("same", "goal_validation", first.signal, observe);
    const surviving = batch("same", "goal_validation", undefined, () => {
        assert.fail("an equivalent pre-launch observation must share the original probe");
    });
    const sharedSignal = await started.promise;
    first.abort();
    assert.equal((await cancelled).failure, "observation_cancelled");
    assert.equal(sharedSignal.aborted, false);

    const late = await batch("same", "goal_validation", undefined, () => Promise.resolve({ revision: "b" }));
    assert.equal(late.revision, "b", "a request arriving after launch must get its own observation");
    result.resolve({ revision: "a" });
    assert.equal((await surviving).revision, "a");
    assert.equal(
        (await batch("same", "goal_validation", undefined, () => Promise.resolve({ revision: "c" }))).revision,
        "c",
        "completed observations are never cached"
    );
});

test("the last observation subscriber waits for cancellation cleanup, and abandoned batches never launch", async () => {
    const batch = createRevisionObservationBatcher();
    const abandoned = new AbortController();
    let abandonedLaunches = 0;
    const beforeLaunch = batch("abandoned", "goal_validation", abandoned.signal, () => {
        abandonedLaunches++;
        return Promise.resolve({ revision: "unexpected" });
    });
    abandoned.abort();
    assert.equal((await beforeLaunch).failure, "observation_cancelled");
    assert.equal(abandonedLaunches, 0);

    const owner = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const cleaned = Promise.withResolvers<WorkspaceRevisionObservation>();
    const running = batch("running", "goal_validation", owner.signal, (signal) => {
        started.resolve(signal);
        return cleaned.promise;
    });
    const sharedSignal = await started.promise;
    owner.abort();
    assert.equal(sharedSignal.aborted, true);
    let isSettled = false;
    void running.then((value) => {
        isSettled = true;
        return value;
    });
    await Promise.resolve();
    assert.equal(isSettled, false, "the last subscriber must retain its guard until probe cleanup");
    cleaned.resolve({ revision: null, failure: "observation_cancelled" });
    assert.equal((await running).failure, "observation_cancelled");
});

test("revision admission bounds both process lanes, declines overflow and releases failed slots", async () => {
    const admit = createRevisionObservationAdmission();
    const gate = Promise.withResolvers<WorkspaceRevisionObservation>();
    const budgets: number[] = [];
    const observe = (limits: { maxEntries: number }) => {
        budgets.push(limits.maxEntries);
        return gate.promise;
    };
    const first = admit(true, "goal_validation", observe);
    const second = admit(true, "goal_validation", observe);
    const third = admit(false, "command_coalescing", observe);
    const fourth = admit(true, "goal_validation", observe);
    const rejectProbe = () => {
        assert.fail("capacity must not launch another probe");
    };
    const overflow = await Promise.all([admit(false, "command_coalescing", rejectProbe), admit(true, "goal_validation", rejectProbe)]);
    for (const result of overflow) {
        assert.equal(result.failure, "observation_capacity");
        assert.equal(result.diagnostics?.stage, "capacity");
    }
    assert.deepEqual(budgets, [225_000, 225_000, 150_000, 150_000]);
    gate.resolve({ revision: "verified" });
    await Promise.all([first, second, third, fourth]);
    await assert.rejects(
        admit(false, "command_coalescing", () => Promise.reject(new Error("fixture failed"))),
        /fixture failed/u
    );
    assert.equal((await admit(false, "command_coalescing", () => Promise.resolve({ revision: "recovered" }))).revision, "recovered");
    assert.equal((await admit(true, "goal_validation", () => Promise.resolve({ revision: "recovered" }))).revision, "recovered");
});

test("a coverage revision is the digest of the covered inputs", () => {
    const digest = "a".repeat(64);
    assert.equal(coverageDigestFromCommandInputs(JSON.stringify({ revision: digest })), digest);
    assert.equal(coverageDigestFromCommandInputs(JSON.stringify({ revision: "not a digest" })), undefined);
});

test("selectors alone never narrow the command's readable coverage", () => {
    const definition = {
        cacheScope: "execution" as const,
        generatedOutputs: [{ path: "tmp", kind: "directory" as const }],
        isolatedPaths: [".pnpm-store"]
    };
    assert.deepEqual(commandInputCoverage(definition, ["src/input.ts"]), {
        version: 1,
        roots: ["."],
        excluded: [
            { path: ".pnpm-store", kind: "isolated" },
            { path: "tmp", kind: "directory" }
        ]
    });
    assert.deepEqual(commandInputCoverage(definition, ["tmp/input.ts"]), {
        version: 1,
        roots: ["."],
        excluded: [{ path: ".pnpm-store", kind: "isolated" }]
    });
    assert.equal(commandInputCoverage({ ...definition, cacheScope: undefined }), undefined);
});

test("typecheck coverage excludes Git and Next development outputs but tracks source", () => {
    const repository = path.resolve(import.meta.dirname, "../..");
    const catalogue = parseCommandCatalogueText(readFileSync(path.join(repository, "config/commands.json"), "utf8"));
    const typecheck = resolveProfileCommands(catalogue, "autodev").typecheck!;
    const coverage = commandInputCoverage(typecheck);
    assert.ok(coverage);
    assert.ok(coverage.excluded.some(({ path: excludedPath, kind }) => excludedPath === ".git" && kind === "isolated"));
    assert.ok(coverage.excluded.some(({ path: excludedPath, kind }) => excludedPath === "console/.next-dev" && kind === "directory"));

    const { workspace, dispose } = fixture();
    try {
        const gitHead = path.join(workspace, ".git", "HEAD");
        const generatedOutput = path.join(workspace, "console", ".next-dev", "server.js");
        const source = path.join(workspace, "source.ts");
        mkdirSync(path.dirname(gitHead), { recursive: true });
        mkdirSync(path.dirname(generatedOutput), { recursive: true });
        writeFileSync(gitHead, "main");
        writeFileSync(generatedOutput, "generated v1");
        writeFileSync(source, "v1");

        const before = revision([workspace], 100, 100_000, coverage.excluded);
        writeFileSync(gitHead, "other");
        writeFileSync(generatedOutput, "generated v2");
        assert.equal(revision([workspace], 100, 100_000, coverage.excluded), before);

        writeFileSync(source, "v2");
        assert.notEqual(revision([workspace], 100, 100_000, coverage.excluded), before);
    } finally {
        dispose();
    }
});

test("a file symlink is only covered when its complete target is observed", () => {
    const { workspace, dispose } = fixture();
    const target = path.join(workspace, "target.ts");
    const alternate = path.join(workspace, "alternate.ts");
    const link = path.join(workspace, "selected.ts");
    try {
        writeFileSync(target, "export const input = 1;\n");
        writeFileSync(alternate, "export const input = 1;\n");
        symlinkSync("target.ts", link);
        const roots = [link, target];
        const first = runProbe(roots, 100, 100_000, [], COMMAND_INPUT_PROBE, [], "symlink-scope", workspace);
        writeFileSync(alternate, "export const input = 2;\n");
        assert.equal(runProbe(roots, 100, 100_000, [], COMMAND_INPUT_PROBE, [], "symlink-scope", workspace).revision, first.revision);
        rmSync(link);
        symlinkSync("alternate.ts", link);
        assert.throws(() => runProbe(roots, 100, 100_000, [], COMMAND_INPUT_PROBE, [], "symlink-scope", workspace), { stderr: "uncovered_link" });
        assert.notEqual(runProbe([link, alternate], 100, 100_000, [], COMMAND_INPUT_PROBE, [], "symlink-scope", workspace).revision, first.revision);
    } finally {
        dispose();
    }
});

test("a directory alias cannot be certified by observing just one descendant", () => {
    const { workspace, dispose } = fixture();
    try {
        const directory = path.join(workspace, "target");
        const alias = path.join(workspace, "alias");
        mkdirSync(directory);
        const selected = path.join(directory, "selected.ts");
        writeFileSync(selected, "export {};");
        writeFileSync(path.join(directory, "other.ts"), "export const other = 1;");
        symlinkSync("target", alias);
        assert.throws(() => runProbe([alias, selected], 100, 100_000, [], COMMAND_INPUT_PROBE, [], "symlink-scope", workspace), {
            stderr: "uncovered_link"
        });
        assert.match(runProbe([alias, directory], 100, 100_000, [], COMMAND_INPUT_PROBE, [], "symlink-scope", workspace).revision, /^[a-f0-9]{64}$/u);
    } finally {
        dispose();
    }
});

test("covered roots stay proportional and reusable while unrelated dependencies stay unobserved", (t) => {
    const { workspace, dispose } = fixture();
    const selected = path.join(workspace, "runtime", "tests", "input.test.ts");
    const tool = path.join(workspace, "node_modules", "prettier");
    const unrelated = path.join(workspace, "node_modules", "unrelated");
    const git = path.join(workspace, ".git");
    const roots = [selected, tool, git, path.join(workspace, ".prettierrc")];
    try {
        mkdirSync(path.dirname(selected), { recursive: true });
        mkdirSync(tool, { recursive: true });
        mkdirSync(unrelated);
        mkdirSync(git);
        writeFileSync(selected, "export const input = 1;\n");
        writeFileSync(path.join(tool, "index.cjs"), "module.exports = 1;\n");
        writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/main\n");
        for (let group = 0; group < 24; group++) {
            const directory = path.join(unrelated, `package-${group}`);
            mkdirSync(directory);
            for (let file = 0; file < 20; file++) writeFileSync(path.join(directory, `file-${file}.js`), `export default ${file};\n`);
        }

        const cold = runProbe(roots, 100, 100_000, [], COMMAND_INPUT_PROBE, [], "fixture", workspace);
        assert.equal(cold.diagnostics.entriesInspected, 7);
        assert.equal(cold.diagnostics.bytesProcessed, Buffer.byteLength("export const input = 1;\nref: refs/heads/main\n"));
        assert.equal((cold.diagnostics.bytesByInputClass as Record<string, number>).dependencies, 0);
        const warm = runProbe(roots, 100, 100_000, [], COMMAND_INPUT_PROBE, [], "fixture", workspace);
        assert.equal(warm.revision, cold.revision);
        assert.equal(warm.diagnostics.entriesInspected, 7);
        assert.equal(warm.diagnostics.bytesProcessed, 0);
        assert.equal(warm.diagnostics.cacheHits, 2);
        assert.equal(warm.diagnostics.directoryListingsReused, 3);
        t.diagnostic(
            JSON.stringify({
                cold: {
                    entriesInspected: cold.diagnostics.entriesInspected,
                    bytesProcessed: cold.diagnostics.bytesProcessed,
                    cacheMisses: cold.diagnostics.cacheMisses,
                    elapsedMs: cold.diagnostics.elapsedMs
                },
                warm: {
                    entriesInspected: warm.diagnostics.entriesInspected,
                    bytesProcessed: warm.diagnostics.bytesProcessed,
                    cacheHits: warm.diagnostics.cacheHits,
                    directoryListingsReused: warm.diagnostics.directoryListingsReused,
                    elapsedMs: warm.diagnostics.elapsedMs
                }
            })
        );

        writeFileSync(path.join(unrelated, "package-0", "new-dependency.js"), "export default 1;\n");
        assert.equal(runProbe(roots, 100, 100_000, [], COMMAND_INPUT_PROBE, [], "fixture", workspace).revision, warm.revision);
        writeFileSync(path.join(tool, "index.cjs"), "module.exports = 2;\n");
        const changedTool = runProbe(roots, 100, 100_000, [], COMMAND_INPUT_PROBE, [], "fixture", workspace);
        assert.notEqual(changedTool.revision, warm.revision);
        writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/other\n");
        const changedGit = runProbe(roots, 100, 100_000, [], COMMAND_INPUT_PROBE, [], "fixture", workspace);
        assert.notEqual(changedGit.revision, changedTool.revision);
        writeFileSync(selected, "export const input = 2;\n");
        assert.notEqual(runProbe(roots, 100, 100_000, [], COMMAND_INPUT_PROBE, [], "fixture", workspace).revision, changedGit.revision);
    } finally {
        dispose();
    }
});

test("a missing covered config path is independently rechecked for appearance", () => {
    const { workspace, dispose } = fixture();
    const selected = path.join(workspace, "source.ts");
    const roots = [selected, path.join(workspace, ".prettierrc")];
    try {
        writeFileSync(selected, "export {};\n");
        const inject = COMMAND_INPUT_PROBE.replace(
            '  stage = "recheck";',
            () => `  writeFileSync(path.join(workspaceRoot, ".prettierrc"), "{}");\n  stage = "recheck";`
        );
        assert.notEqual(inject, COMMAND_INPUT_PROBE);
        assert.throws(() => runProbe(roots, 100, 100_000, [], inject, [], "fixture", workspace), { stderr: "input_changed" });
    } finally {
        dispose();
    }
});

function revision(
    roots: readonly string[],
    maxEntries = 1000,
    maxBytes = 100_000,
    generatedOutputs: readonly { readonly path: string; readonly kind: "file" | "directory" | "isolated" }[] = []
): string {
    return runProbe(roots, maxEntries, maxBytes, generatedOutputs).revision;
}

test(
    "[host] command observations stay verified when the approved command creates its generated outputs",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async () => {
        const { root, workspace, dispose } = fixture();
        const scratch = path.join(root, "scratch");
        const cache = path.join(root, "cache");
        mkdirSync(scratch, { mode: 0o700 });
        mkdirSync(cache, { mode: 0o700 });
        const executable = realpathSync("/usr/bin/printf");
        const shell = realpathSync("/bin/sh");
        const node = realpathSync(process.execPath);
        const scope: CommandExecutionScope = {
            workspace,
            scratch,
            cache,
            toolchainRoots: [path.dirname(executable), path.dirname(shell), path.dirname(node)],
            executables: { printf: executable, sh: shell, node }
        };
        const definition: CommandDefinition = {
            description: "Create typecheck generated declarations",
            executable: "sh",
            args: [
                "-c",
                "mkdir -p console/.next && printf '%s' generated > console/.next/types.d.ts && printf '%s' generated > console/next-env.d.ts"
            ],
            parameters: {},
            timeoutMs: 3000,
            executionClass: "validation",
            concurrency: "exclusive",
            coalescing: "verified_inputs",
            generatedOutputs: [
                { path: "console/.next", kind: "directory" },
                { path: "console/next-env.d.ts", kind: "file" }
            ]
        };
        try {
            const consoleDirectory = path.join(workspace, "console");
            mkdirSync(consoleDirectory);
            writeFileSync(path.join(consoleDirectory, "page.tsx"), "export const value = 1;");
            const observation = commandInputObservation("catalogue-revision", "typecheck", definition, defaultArguments(definition), scope);
            assert.ok(observation);
            const before = await observation.revision(AbortSignal.timeout(10_000));
            assert.ok(before, JSON.stringify({ failure: observation.failure?.(), diagnostics: observation.diagnostics?.() }));

            const result = await runConfinedCommand("typecheck", definition, defaultArguments(definition), scope, AbortSignal.timeout(10_000));
            assert.equal(result.status, "succeeded", result.stderr);
            const after = await observation.revision(AbortSignal.timeout(10_000));
            assert.equal(after, before);
            assert.equal(observation.failure?.(), undefined);
        } finally {
            dispose();
        }
    }
);

test(
    "[host] execution-private cache excludes oversized persistent inputs without granting access",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"), timeout: 30_000 },
    async () => {
        const { root, workspace, dispose } = fixture();
        const scratch = path.join(root, "scratch");
        const cache = path.join(root, "cache");
        mkdirSync(scratch, { mode: 0o700 });
        mkdirSync(cache, { mode: 0o700 });
        const cachedFile = path.join(cache, "oversized");
        const node = realpathSync(process.execPath);
        const scope: CommandExecutionScope = {
            workspace,
            scratch,
            cache,
            toolchainRoots: [path.dirname(node)],
            executables: { node }
        };
        const definition: CommandDefinition = {
            description: "Validate with a private cache",
            executable: "node",
            args: [
                "--eval",
                [
                    'const fs = require("node:fs");',
                    'const path = require("node:path");',
                    "const persistent = process.argv[1];",
                    'for (const mode of ["r", "r+"]) {',
                    '  try { fs.closeSync(fs.openSync(persistent, mode)); process.exit(9); } catch (error) { if (!["EPERM", "EACCES"].includes(error.code)) throw error; }',
                    "}",
                    "if (process.env.XDG_RUNTIME_DIR !== process.env.HOME) process.exit(8);",
                    "fs.mkdirSync(process.env.XDG_CACHE_HOME, { recursive: true });",
                    'fs.writeFileSync(path.join(process.env.XDG_CACHE_HOME, "new"), "private");'
                ].join("\n"),
                cachedFile
            ],
            parameters: {},
            timeoutMs: 3000,
            executionClass: "validation",
            concurrency: "exclusive",
            coalescing: "verified_inputs",
            cacheScope: "execution"
        };
        try {
            const source = path.join(workspace, "source.ts");
            writeFileSync(source, "export const value = 1;");
            writeFileSync(cachedFile, "");
            truncateSync(cachedFile, 1024 ** 3 + 1);
            const observe = (command: CommandDefinition) =>
                commandInputObservation("catalogue", "validate", command, defaultArguments(command), scope);
            const shared = observe({ ...definition, cacheScope: undefined });
            assert.ok(shared);
            assert.equal(shared.coverage, undefined);
            assert.equal(await shared.revision(AbortSignal.timeout(10_000)), null);
            assert.equal(shared.failure?.(), "byte_limit");

            const privateCache = observe(definition);
            assert.ok(privateCache);
            const before = await privateCache.revision(AbortSignal.timeout(10_000));
            assert.ok(before, JSON.stringify(privateCache.diagnostics?.()));
            assert.equal(privateCache.diagnostics?.()?.entriesInspected, 2);
            const result = await runConfinedCommand("validate", definition, defaultArguments(definition), scope, AbortSignal.timeout(10_000));
            assert.equal(result.status, "succeeded", result.stderr);
            assert.equal(readFileSync(source, "utf8"), "export const value = 1;");
            truncateSync(cachedFile, 1024 ** 3 + 2);
            assert.equal(await privateCache.revision(AbortSignal.timeout(10_000)), before);
            assert.equal((await observeCommandWorkspaceRevision(workspace, undefined, false, privateCache.coverage)).revision, before);
            assert.equal(coverageDigestFromCommandInputs(JSON.stringify({ revision: before ?? "" })), before);
            writeFileSync(source, "export const value = 2;");
            assert.notEqual(await privateCache.revision(AbortSignal.timeout(10_000)), before);
        } finally {
            dispose();
        }
    }
);

test("execution-private coverage does not spend the entry budget on a large persistent cache", () => {
    const { root, workspace, dispose } = fixture();
    const cache = path.join(root, "cache");
    try {
        mkdirSync(cache);
        mkdirSync(path.join(workspace, "node_modules"));
        const dependency = path.join(workspace, "node_modules", "dependency.js");
        writeFileSync(dependency, "module.exports = 1;");
        writeFileSync(path.join(workspace, "source.ts"), "export {};");
        for (let index = 0; index < 32; index++) {
            writeFileSync(path.join(cache, `file-${index}`), "irrelevant cache entry");
        }
        const scope = { workspace, cache };
        const sharedRoots = commandInputRoots(scope, {});
        const privateRoots = commandInputRoots(scope, { cacheScope: "execution" });
        const entryBudget = 8;
        assert.throws(
            () => revision(sharedRoots, entryBudget),
            (error: unknown) => {
                const failed = error as { stderr: string; stdout: string };
                assert.equal(failed.stderr, "entry_limit");
                const result = JSON.parse(failed.stdout) as { diagnostics: { entriesByInputClass: unknown } };
                assert.deepEqual(result.diagnostics.entriesByInputClass, { source: 2, dependencies: 2, vcs: 0, cache: 4 });
                return true;
            }
        );
        const before = runProbe(privateRoots, entryBudget);
        assert.equal(before.diagnostics.entriesInspected, 4);
        assert.deepEqual(before.diagnostics.entriesByInputClass, { source: 2, dependencies: 2, vcs: 0, cache: 0 });
        writeFileSync(path.join(cache, "new"), "another cache entry");
        const warm = runProbe(privateRoots, entryBudget);
        assert.equal(warm.revision, before.revision);
        assert.equal(warm.diagnostics.bytesProcessed, 0);
        writeFileSync(dependency, "module.exports = 2;");
        assert.notEqual(revision(privateRoots, entryBudget), before.revision);
    } finally {
        dispose();
    }
});

test("a probe run whose contract is malformed publishes a typed failure", () => {
    const { workspace, dispose } = fixture();
    try {
        writeFileSync(path.join(workspace, "source.ts"), "export {};\n");
        // The reported-byte bound is one the caller owes the probe. A caller
        // that omits it shifts the arguments, and the probe must publish the
        // failure it cannot avoid instead of crashing with nothing to read.
        let stdout = "";
        try {
            stdout = execFileSync(
                process.execPath,
                [
                    "--input-type=module",
                    "--eval",
                    COMMAND_INPUT_PROBE,
                    "1000",
                    "100000",
                    "5000",
                    "",
                    JSON.stringify({ roots: [], policy: "fixture" }),
                    "[]",
                    workspace
                ],
                { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
            );
        } catch (error) {
            stdout = (error as { stdout?: string }).stdout ?? "";
        }
        const reported = JSON.parse(stdout) as { failure: string; diagnostics: { stage: string; classification: string } };
        assert.equal(reported.failure, "unsupported_input");
        assert.equal(reported.diagnostics.stage, "coverage");
        assert.equal(reported.diagnostics.classification, "filesystem_access");
    } finally {
        dispose();
    }
});

test("an observation reports its byte counts within the bound it was given", () => {
    const { root, workspace, dispose } = fixture();
    const cache = path.join(root, "cache");
    try {
        mkdirSync(cache);
        writeFileSync(path.join(workspace, "source.ts"), "export {};\n");
        const reportedBytes = 4;
        const probe = runProbe(
            commandInputRoots({ workspace, cache }, { cacheScope: "execution" }),
            1000,
            100_000,
            [],
            COMMAND_INPUT_PROBE,
            [],
            "fixture",
            workspace,
            reportedBytes
        );
        const byClass = probe.diagnostics.bytesByInputClass as Record<string, number>;
        // The pass read more than it may report, so every count is capped at
        // the bound it was given -- and the capped counts still describe the
        // pass, so the diagnostics a reader parses are the real ones.
        assert.deepEqual(byClass, { source: reportedBytes, dependencies: 0, vcs: 0, cache: 0 });
        assert.equal(probe.diagnostics.bytesProcessed, reportedBytes);
        const parsed = commandInputObservationDiagnosticsSchema.safeParse({
            ...probe.diagnostics,
            purpose: "command_coalescing"
        });
        assert.equal(parsed.success, true, "a capped observation still publishes diagnostics a reader can parse");
        // A caller that names a bound above the ceiling a reader accepts must
        // not make the pass publish a count nothing can read: the probe's own
        // ceiling is that bound, so the pass still reports the bytes it read.
        const changed = "export { const value = 1; };\n";
        writeFileSync(path.join(workspace, "source.ts"), changed);
        const aboveCeiling = runProbe(
            commandInputRoots({ workspace, cache }, { cacheScope: "execution" }),
            1000,
            100_000,
            [],
            COMMAND_INPUT_PROBE,
            [],
            "fixture",
            workspace,
            OBSERVATION_MAX_REPORTED_BYTES * 2
        );
        const aboveByClass = aboveCeiling.diagnostics.bytesByInputClass as Record<string, number>;
        assert.equal(aboveByClass.source, Buffer.byteLength(changed));
        assert.equal(
            commandInputObservationDiagnosticsSchema.safeParse({
                ...aboveCeiling.diagnostics,
                purpose: "command_coalescing"
            }).success,
            true,
            "a bound above the ceiling still publishes diagnostics a reader can parse"
        );
        assert.ok(COMMAND_INPUT_PROBE.includes(String(OBSERVATION_MAX_REPORTED_BYTES)), "the probe clamps to the bound a reader accepts");
    } finally {
        dispose();
    }
});

test("an observation attributes the bytes it read to the input class that cost them", () => {
    const { root, workspace, dispose } = fixture();
    const cache = path.join(root, "cache");
    try {
        mkdirSync(cache);
        mkdirSync(path.join(workspace, "node_modules"));
        const source = "export {};\n";
        const dependency = "module.exports = 1;\n";
        const cached = "cached bytes\n";
        writeFileSync(path.join(workspace, "source.ts"), source);
        writeFileSync(path.join(workspace, "node_modules", "dependency.js"), dependency);
        writeFileSync(path.join(cache, "entry"), cached);
        const sharedRoots = commandInputRoots({ workspace, cache }, {});
        const probe = runProbe(sharedRoots);
        const byClass = probe.diagnostics.bytesByInputClass as Record<string, number>;
        assert.equal(byClass.source, Buffer.byteLength(source));
        assert.equal(byClass.dependencies, 0);
        assert.equal(byClass.cache, Buffer.byteLength(cached));
        assert.equal(byClass.vcs, 0);
        // Every byte the pass read belongs to exactly one class, so the
        // classes account for the pass's own total.
        assert.equal(byClass.source + byClass.dependencies + byClass.vcs + byClass.cache, probe.diagnostics.bytesProcessed);
    } finally {
        dispose();
    }
});

test("unchanged directory membership avoids redundant listing without missing concurrent new inputs", () => {
    const { workspace, dispose } = fixture();
    try {
        mkdirSync(path.join(workspace, "source"));
        writeFileSync(path.join(workspace, "source", "index.ts"), "export {};");
        const baseline = runProbe([workspace]);
        assert.equal(baseline.diagnostics.directoryRechecksAvoided, 2);
        assert.equal(baseline.diagnostics.directoryListingsReused, 0);
        const warm = runProbe([workspace]);
        assert.equal(warm.revision, baseline.revision);
        assert.equal(warm.diagnostics.directoryListingsReused, 2);
        const inject = (relativePath: string) => {
            // Insert a deterministic mutation after coverage and before recheck.
            const marker = '  stage = "recheck";';
            const instrumented = COMMAND_INPUT_PROBE.replace(
                marker,
                () => `  writeFileSync(path.join(workspaceRoot, ${JSON.stringify(relativePath)}), "new input");\n${marker}`
            );
            assert.notEqual(instrumented, COMMAND_INPUT_PROBE);
            return instrumented;
        };
        assert.throws(() => runProbe([workspace], 1000, 100_000, [], inject("source/new.ts")), { stderr: "input_changed" });
        rmSync(path.join(workspace, "source", "new.ts"));
        const generated = [{ path: "source/generated.txt", kind: "file" as const }];
        const withExclusion = runProbe([workspace], 1000, 100_000, generated);
        const changedOutput = runProbe([workspace], 1000, 100_000, generated, inject("source/generated.txt"));
        assert.equal(changedOutput.revision, withExclusion.revision);
        assert.equal(changedOutput.diagnostics.directoryRechecksAvoided, 1);
    } finally {
        dispose();
    }
});

test("wide nested directory coverage is bounded and warm snapshots detect additions and removals", () => {
    const { workspace, dispose } = fixture();
    try {
        const dependencies = path.join(workspace, "node_modules");
        mkdirSync(dependencies);
        for (let group = 0; group < 8; group++) {
            const directory = path.join(dependencies, `package-${group}`);
            mkdirSync(directory);
            for (let index = 0; index < 20; index++) {
                writeFileSync(path.join(directory, `file-${index}.js`), `export default ${index};`);
            }
        }
        assert.throws(() => runProbe([workspace], 100), { stderr: "entry_limit" });
        const cold = runProbe([workspace]);
        assert.equal(cold.diagnostics.entriesInspected, 170);
        assert.equal(cold.diagnostics.directoryListingsReused, 0);
        const warm = runProbe([workspace]);
        assert.equal(warm.revision, cold.revision);
        assert.equal(warm.diagnostics.directoryListingsReused, 10);
        assert.equal(warm.diagnostics.bytesProcessed, 0);
        const directory = path.join(dependencies, "package-4");
        rmSync(path.join(directory, "file-1.js"));
        writeFileSync(path.join(directory, "replacement.js"), "export default 99;");
        const changed = runProbe([workspace]);
        assert.notEqual(changed.revision, warm.revision);
        assert.equal(changed.diagnostics.directoryListingsReused, 9);
        assert.equal(changed.diagnostics.bytesProcessed, 0);
        assert.equal(changed.diagnostics.cacheHits, 0);
        assert.equal(changed.diagnostics.cacheMisses, 0);
        assert.equal(runProbe([workspace]).revision, changed.revision);
    } finally {
        dispose();
    }
});

test("hard-linked dependency aliases share a content read without sharing path authorization", () => {
    const { workspace, dispose } = fixture();
    try {
        const source = path.join(workspace, "source.js");
        const alias = path.join(workspace, "alias.js");
        const bytes = "export const count = 1;";
        writeFileSync(source, bytes);
        linkSync(source, alias);
        const cold = runProbe([workspace], 1000, Buffer.byteLength(bytes));
        assert.equal(cold.diagnostics.entriesInspected, 3);
        assert.equal(cold.diagnostics.cacheMisses, 1);
        assert.equal(cold.diagnostics.contentIdentityHits, 1);
        assert.equal(cold.diagnostics.bytesProcessed, Buffer.byteLength(bytes));
        const warm = runProbe([workspace]);
        assert.equal(warm.revision, cold.revision);
        assert.equal(warm.diagnostics.bytesProcessed, 0);
        const deniedProbe = COMMAND_INPUT_PROBE.replace(
            'import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";',
            () => `import { lstat, open as actualOpen, readdir, readlink, realpath } from "node:fs/promises";
const open = (file, ...args) => file === ${JSON.stringify(alias)}
    ? Promise.reject(Object.assign(new Error("fixture denied"), { code: "EACCES" }))
    : actualOpen(file, ...args);`
        );
        const denied = runProbe([workspace], 1000, 100_000, [], deniedProbe, [], "denied-alias");
        assert.notEqual(denied.revision, warm.revision);
        assert.equal(denied.diagnostics.cacheHits, 1);
        assert.equal(denied.diagnostics.contentIdentityHits, 0);
        writeFileSync(alias, "export const count = 2;");
        const changed = runProbe([workspace]);
        assert.notEqual(changed.revision, warm.revision);
        assert.equal(changed.diagnostics.cacheMisses, 1);
        assert.equal(changed.diagnostics.contentIdentityHits, 1);
        assert.equal(changed.diagnostics.bytesProcessed, Buffer.byteLength(bytes));
        rmSync(alias);
        writeFileSync(alias, bytes);
        const replaced = runProbe([workspace]);
        assert.notEqual(replaced.revision, changed.revision);
        assert.equal(replaced.diagnostics.contentIdentityHits, 0);
        assert.equal(replaced.diagnostics.cacheMisses, 2);
    } finally {
        dispose();
    }
});

test("a denied file never supplies a reusable content digest across read boundaries", () => {
    const { workspace, dispose } = fixture();
    try {
        const file = path.join(workspace, "protected.txt");
        writeFileSync(file, "denied-file");
        // Simulate a sandbox denial without changing the file's stat identity.
        const marker = 'import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";';
        const deniedProbe = COMMAND_INPUT_PROBE.replace(
            marker,
            () => `import { lstat, open as actualOpen, readdir, readlink, realpath } from "node:fs/promises";
const open = (file, ...args) => file === ${JSON.stringify(file)}
    ? Promise.reject(Object.assign(new Error("fixture denied"), { code: "EACCES" }))
    : actualOpen(file, ...args);`
        );
        assert.notEqual(deniedProbe, COMMAND_INPUT_PROBE);
        const denied = runProbe([workspace], 1000, 100_000, [], deniedProbe, [], "denied-policy");
        assert.equal(denied.diagnostics.bytesProcessed, 0);
        const readable = runProbe([workspace]);
        assert.notEqual(readable.revision, denied.revision);
        assert.equal(readable.diagnostics.cacheHits, 0);
        assert.equal(readable.diagnostics.bytesProcessed, Buffer.byteLength("denied-file"));
        const warm = runProbe([workspace]);
        assert.equal(warm.revision, readable.revision);
        assert.equal(warm.diagnostics.cacheHits, 1);
        assert.equal(warm.diagnostics.bytesProcessed, 0);
        // A readable hash cannot bypass a later boundary denying that file.
        const deniedAgain = runProbe([workspace], 1000, 100_000, [], deniedProbe, [], "another-denied-policy");
        assert.equal(deniedAgain.revision, denied.revision);
        assert.equal(deniedAgain.diagnostics.cacheHits, 0);
        assert.equal(deniedAgain.diagnostics.directoryListingsReused, 0);
        const secondReadable = runProbe([workspace], 1000, 100_000, [], COMMAND_INPUT_PROBE, [], "second-readable-policy");
        assert.equal(secondReadable.revision, readable.revision);
        assert.equal(secondReadable.diagnostics.cacheHits, 1);
        assert.equal(secondReadable.diagnostics.directoryListingsReused, 0);
        const firstAgain = runProbe([workspace]);
        assert.equal(firstAgain.revision, readable.revision);
        assert.equal(firstAgain.diagnostics.directoryListingsReused, 1);
        const secondAgain = runProbe([workspace], 1000, 100_000, [], COMMAND_INPUT_PROBE, [], "second-readable-policy");
        assert.equal(secondAgain.revision, readable.revision);
        assert.equal(secondAgain.diagnostics.directoryListingsReused, 1);
        assert.equal(secondAgain.diagnostics.bytesProcessed, 0);
    } finally {
        dispose();
    }
});

test("input observation hashes content and includes dirty and untracked files", () => {
    const { workspace, dispose } = fixture();
    try {
        const file = path.join(workspace, "source.ts");
        writeFileSync(file, "const value = 1;");
        const before = revision([workspace]);
        assert.match(before, /^[a-f0-9]{64}$/u);
        assert.equal(revision([workspace]), before);
        writeFileSync(file, "const value = 2;");
        const edited = revision([workspace]);
        assert.notEqual(edited, before);
        writeFileSync(path.join(workspace, "untracked.ts"), "export {};");
        assert.notEqual(revision([workspace]), edited);
    } finally {
        dispose();
    }
});

test("duplication reports are generated outputs, not isolated scratch or validation inputs", () => {
    const repository = path.resolve(import.meta.dirname, "../..");
    const scannerConfig = readFileSync(path.join(repository, ".jscpd.json"), "utf8");
    const config = JSON.parse(scannerConfig) as { output: string; ignore: string[]; reporters: string[] };
    const reportDirectory = path.posix.normalize(config.output).replace(/\/$/u, "");
    const catalogueText = readFileSync(path.join(repository, "config/commands.json"), "utf8");
    const commands = resolveProfileCommands(parseCommandCatalogueText(catalogueText), "autodev");
    const duplicates = commands.duplicates!;
    assert.ok(config.reporters.includes("json"));
    assert.ok(config.ignore.includes(`**/${reportDirectory}/**`));
    assert.equal(reportDirectory, "tmp");
    assert.ok(readFileSync(path.join(repository, ".gitignore"), "utf8").split(/\r?\n/u).includes("tmp/"));
    const validations = Object.values(commands).filter((definition) => definition.coalescing === "verified_inputs");
    for (const definition of validations) {
        assert.ok(!definition.isolatedPaths?.includes(reportDirectory), definition.description);
        assert.ok(
            definition.generatedOutputs?.some(({ path: output, kind }) => output === reportDirectory && kind === "directory"),
            definition.description
        );
    }
    const sourceExclusions = excludedInputsOf(duplicates, ["src"]);
    const scratchExclusions = excludedInputsOf(duplicates, [`${reportDirectory}/fixture.ts`]);
    assert.ok(sourceExclusions.some((output) => output.path === reportDirectory));
    assert.ok(scratchExclusions.every((output) => output.path !== reportDirectory));

    const { workspace, dispose } = fixture();
    try {
        writeFileSync(path.join(workspace, ".jscpd.json"), scannerConfig);
        mkdirSync(path.join(workspace, "src"));
        writeFileSync(
            path.join(workspace, "src", "source.ts"),
            [
                "export function summarize(values: readonly number[]) {",
                "    let total = 0;",
                "    let minimum = Infinity;",
                "    let maximum = -Infinity;",
                "    let count = 0;",
                "    for (const value of values) {",
                "        if (!Number.isFinite(value)) continue;",
                "        total += value;",
                "        minimum = Math.min(minimum, value);",
                "        maximum = Math.max(maximum, value);",
                "        count += 1;",
                "    }",
                "    const average = count === 0 ? null : total / count;",
                "    return { total, minimum, maximum, count, average };",
                "}",
                ""
            ].join("\n")
        );
        const exclusions = validations.map((definition) => excludedInputsOf(definition));
        const before = exclusions.map((excluded) => revision([workspace], 1000, 100_000, excluded));
        execFileSync(process.execPath, [path.join(repository, "node_modules/jscpd/run-jscpd.js"), "--", "src"], {
            cwd: workspace,
            stdio: "pipe"
        });
        const reportText = readFileSync(path.join(workspace, reportDirectory, "jscpd-report.json"), "utf8");
        const report = JSON.parse(reportText) as { duplicates: unknown[] };
        assert.ok(Array.isArray(report.duplicates));
        const after = exclusions.map((excluded) => revision([workspace], 1000, 100_000, excluded));
        assert.deepEqual(after, before);
        const selected = excludedInputsOf(commands.test!, [`${reportDirectory}/fixture.test.ts`]);
        const selectedFile = path.join(workspace, reportDirectory, "fixture.test.ts");
        writeFileSync(selectedFile, "export const value = 1;");
        const selectedBefore = revision([workspace], 1000, 100_000, selected);
        writeFileSync(selectedFile, "export const value = 2;");
        assert.notEqual(revision([workspace], 1000, 100_000, selected), selectedBefore);
        const afterScratchEdit = exclusions.map((excluded) => revision([workspace], 1000, 100_000, excluded));
        assert.deepEqual(afterScratchEdit, before);
    } finally {
        dispose();
    }
});

test("declared generated outputs are excluded only from their command workspace inputs", () => {
    const { root, workspace, dispose } = fixture();
    const outputs = [
        { path: "console/.next", kind: "directory" as const },
        { path: "console/next-env.d.ts", kind: "file" as const }
    ];
    try {
        const consoleDirectory = path.join(workspace, "console");
        const generatedDirectory = path.join(consoleDirectory, ".next");
        const source = path.join(consoleDirectory, "page.tsx");
        mkdirSync(consoleDirectory, { recursive: true });
        writeFileSync(source, "export const value = 1;");
        writeFileSync(path.join(consoleDirectory, "next-env.d.ts"), "next-env v1");
        const cache = path.join(root, "cache");
        mkdirSync(path.join(cache, "console", ".next"), { recursive: true });
        const cachedInput = path.join(cache, "console", ".next", "dependency.d.ts");
        writeFileSync(cachedInput, "type Dependency = 1;");
        const before = revision([workspace, cache], 1000, 100_000, outputs);

        mkdirSync(generatedDirectory);
        writeFileSync(path.join(generatedDirectory, "types.d.ts"), "type Generated = 1;");
        assert.equal(revision([workspace, cache], 1000, 100_000, outputs), before);
        writeFileSync(path.join(generatedDirectory, "types.d.ts"), "type Generated = 2;");
        writeFileSync(path.join(generatedDirectory, "new-types.d.ts"), "type NewGenerated = 1;");
        writeFileSync(path.join(consoleDirectory, "next-env.d.ts"), "next-env v2");
        assert.equal(revision([workspace, cache], 1000, 100_000, outputs), before);

        writeFileSync(source, "export const value = 2;");
        assert.notEqual(revision([workspace, cache], 1000, 100_000, outputs), before);
        writeFileSync(source, "export const value = 1;");
        const restoredSource = revision([workspace, cache], 1000, 100_000, outputs);
        writeFileSync(cachedInput, "type Dependency = 2;");
        assert.notEqual(revision([workspace, cache], 1000, 100_000, outputs), restoredSource);
    } finally {
        dispose();
    }
});

test("a readable alias into excluded generated outputs prevents a false unchanged revision", () => {
    const { workspace, dispose } = fixture();
    try {
        mkdirSync(path.join(workspace, "tmp"));
        writeFileSync(path.join(workspace, "tmp", "input.ts"), "export const value = 1;");
        symlinkSync("tmp/input.ts", path.join(workspace, "alias.ts"));
        assert.throws(() => revision([workspace], 1000, 100_000, [{ path: "tmp", kind: "directory" }]), { stderr: "uncovered_link" });
    } finally {
        dispose();
    }
});

test("historical partial coverage cannot be independently re-certified without confinement", async () => {
    const { workspace, dispose } = fixture();
    try {
        writeFileSync(path.join(workspace, "input.ts"), "export {};");
        const observed = await observeCommandWorkspaceRevision(workspace, undefined, true, {
            version: 1,
            roots: ["input.ts"],
            excluded: []
        });
        assert.equal(observed.revision, null);
        assert.equal(observed.failure, "unsupported_input");
        assert.equal(observed.diagnostics?.entriesInspected, 0);
    } finally {
        dispose();
    }
});

test("declared generated output paths must remain regular files or directories", () => {
    const { workspace, dispose } = fixture();
    const generatedDirectory = path.join(workspace, "console", ".next");
    const outputs = [
        { path: "console/.next", kind: "directory" as const },
        { path: "console/next-env.d.ts", kind: "file" as const }
    ];
    try {
        mkdirSync(path.dirname(generatedDirectory), { recursive: true });
        writeFileSync(generatedDirectory, "not a directory");
        assert.throws(() => revision([workspace], 1000, 100_000, outputs), { stderr: "unsupported_input" });
        rmSync(generatedDirectory);
        symlinkSync(path.dirname(generatedDirectory), generatedDirectory);
        assert.throws(() => revision([workspace], 1000, 100_000, outputs), { stderr: "unsupported_input" });
        rmSync(generatedDirectory);
        mkdirSync(generatedDirectory);
        mkdirSync(path.join(workspace, "console", "next-env.d.ts"));
        assert.throws(() => revision([workspace], 1000, 100_000, outputs), { stderr: "unsupported_input" });
    } finally {
        dispose();
    }
});

test("unchanged input identities reuse content digests while changed files are rehashed", () => {
    const { workspace, dispose } = fixture();
    try {
        const file = path.join(workspace, "source.ts");
        writeFileSync(file, "stable contents");
        const first = runProbe([workspace]);
        const second = runProbe([workspace]);
        assert.equal(second.revision, first.revision);
        assert.equal(first.diagnostics.bytesProcessed, Buffer.byteLength("stable contents"));
        assert.equal(second.diagnostics.bytesProcessed, 0);
        assert.equal(second.diagnostics.cacheHits, 1);

        writeFileSync(file, "changed contents");
        const changed = runProbe([workspace]);
        assert.notEqual(changed.revision, first.revision);
        assert.equal(changed.diagnostics.cacheHits, 0);
        assert.equal(changed.diagnostics.cacheMisses, 1);
        assert.equal(changed.diagnostics.bytesProcessed, Buffer.byteLength("changed contents"));
    } finally {
        dispose();
    }
});

test("a transient mutation restored before observation cannot reuse the earlier file digest", () => {
    const { workspace, dispose } = fixture();
    try {
        const file = path.join(workspace, "source.ts");
        const originalMtime = new Date("2001-01-01T00:00:00.000Z");
        writeFileSync(file, "stable contents");
        utimesSync(file, originalMtime, originalMtime);
        const first = runProbe([workspace]);

        writeFileSync(file, "transient contents");
        writeFileSync(file, "stable contents");
        utimesSync(file, originalMtime, originalMtime);
        const restored = runProbe([workspace]);

        assert.notEqual(restored.revision, first.revision);
        assert.equal(restored.diagnostics.cacheHits, 0);
        assert.equal(restored.diagnostics.cacheMisses, 1);
        assert.equal(restored.diagnostics.bytesProcessed, Buffer.byteLength("stable contents"));
    } finally {
        dispose();
    }
});

test("uncovered symlink targets and exceeded observation bounds cannot yield a proof", () => {
    const { root, workspace, dispose } = fixture();
    try {
        writeFileSync(path.join(workspace, "source.ts"), "abc");
        const reports =
            (reason: string) =>
            (error: unknown): boolean => {
                const stderr = (error as { stderr?: string }).stderr;
                return stderr === reason;
            };
        assert.throws(() => revision([workspace], 1), reports("entry_limit"));
        assert.throws(() => revision([workspace], 1000, 2), reports("byte_limit"));
        const external = path.join(root, "outside.txt");
        writeFileSync(external, "not covered");
        symlinkSync(external, path.join(workspace, "z-outside-link"));
        assert.throws(() => revision([workspace]), reports("uncovered_link"));
        assert.throws(() => revision([workspace], 1000, 2), reports("uncovered_link"));
    } finally {
        dispose();
    }
});

test("private inputs and in-tree symbolic links participate in revision checks", () => {
    const { root, workspace, dispose } = fixture();
    try {
        const cache = path.join(root, "cache");
        mkdirSync(cache);
        const file = path.join(cache, "dependency");
        writeFileSync(file, "v1");
        symlinkSync(file, path.join(workspace, "linked-dependency"));
        const before = revision([workspace, cache]);
        assert.match(before, /^[a-f0-9]{64}$/u);
        writeFileSync(file, "v2");
        assert.notEqual(revision([workspace, cache]), before);
    } finally {
        dispose();
    }
});

test(
    "[host] a confined workspace observation matches the probe over the same coverage",
    {
        skip: process.platform !== "darwin"
    },
    async () => {
        const { root, workspace, dispose } = fixture();
        try {
            const scratch = path.join(root, "scratch");
            mkdirSync(scratch);
            const main = path.join(workspace, "source.ts");
            writeFileSync(main, "const count = 1;");
            const observed = (await observeCommandWorkspaceRevision(workspace)).revision;
            assert.equal(observed, coverageDigestFromCommandInputs(runProbe([workspace]).output));
            assert.match(observed ?? "", /^[a-f0-9]{64}$/u);
            writeFileSync(path.join(scratch, "temporary.txt"), "cache contents");
            assert.equal((await observeCommandWorkspaceRevision(workspace)).revision, observed);
            writeFileSync(main, "const count = 2;");
            assert.notEqual((await observeCommandWorkspaceRevision(workspace)).revision, observed);
        } finally {
            dispose();
        }
    }
);

test(
    "[host] a confined revision includes the socket entry while Commands cannot talk to its server",
    {
        skip: process.platform !== "darwin"
    },
    async () => {
        const { workspace, dispose } = fixture("/tmp");
        const endpoint = path.join(workspace, "fsmonitor.ipc");
        const server = createServer();
        try {
            server.listen(endpoint);
            await once(server, "listening");
            const observed = (await observeCommandWorkspaceRevision(workspace)).revision;
            assert.match(observed ?? "", /^[a-f0-9]{64}$/u);
            assert.equal((await observeCommandWorkspaceRevision(workspace)).revision, observed);

            const node = realpathSync(process.execPath);
            const connect = `
      const client = require("node:net").createConnection(process.argv[1]);
      client.once("error", (error) => process.stdout.write(error.code));
      client.once("connect", () => client.end("unexpected connection"));
    `;
            for (const options of [{ readOnly: true }, { registryPort: 32_001 }]) {
                const profile = commandSandboxProfile(workspace, "/dev/null", "/dev/null", [path.dirname(node)], options);
                const response = execFileSync("/usr/bin/sandbox-exec", ["-p", profile, node, "--eval", connect, endpoint], {
                    timeout: 3000,
                    encoding: "utf8",
                    env: {}
                });
                assert.match(response, /^(?:EACCES|EPERM)$/u);
            }
            await new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()));
            });
            writeFileSync(endpoint, "now a regular input");
            assert.notEqual((await observeCommandWorkspaceRevision(workspace)).revision, observed);
        } finally {
            if (server.listening) server.close();
            dispose();
        }
    }
);

test("a pipe remains an unsupported command input", { skip: process.platform === "win32" }, () => {
    const { workspace, dispose } = fixture();
    try {
        execFileSync("mkfifo", [path.join(workspace, "input")]);
        assert.throws(() => revision([workspace]), { stderr: "unsupported_input" });
    } finally {
        dispose();
    }
});

test(
    "[host] a denied external file symlink contributes metadata without granting data access",
    {
        skip: process.platform !== "darwin"
    },
    async () => {
        const { root, workspace, dispose } = fixture();
        const target = path.join(root, "outside.txt");
        const link = path.join(workspace, "link");
        try {
            writeFileSync(target, "outside the sandbox");
            symlinkSync(target, link);
            const observed = await observeCommandWorkspaceRevision(workspace);
            assert.match(observed.revision ?? "", /^[a-f0-9]{64}$/u);
            const repeated = await observeCommandWorkspaceRevision(workspace);
            assert.equal(repeated.revision, observed.revision);
            assert.equal(repeated.failure, observed.failure);
            assert.equal(observed.diagnostics?.stage, "complete");
            assert.equal(repeated.diagnostics?.stage, "complete");
            assert.equal(observed.diagnostics?.entriesInspected, 2);
            assert.equal(repeated.diagnostics?.entriesInspected, 2);
            assert.equal(observed.diagnostics?.directoryListingsReused, 0);
            assert.equal(repeated.diagnostics?.directoryListingsReused, 1);
            assert.equal(repeated.diagnostics?.bytesProcessed, 0);
            // Outside metadata remains significant even when these bytes cannot be read.
            writeFileSync(target, "external contents changed");
            assert.notEqual((await observeCommandWorkspaceRevision(workspace)).revision, observed.revision);

            for (const uncovered of [root, realpathSync("/usr/bin/true")]) {
                rmSync(link);
                symlinkSync(uncovered, link);
                const observation = await observeCommandWorkspaceRevision(workspace);
                assert.equal(observation.revision, null);
                assert.equal(observation.failure, "uncovered_link");
                assert.equal(observation.stoppedAt, path.relative(workspace, link));
                assert.ok(!JSON.stringify(observation.diagnostics).includes(path.basename(link)), "diagnostics leave the host without a path");
            }
        } finally {
            dispose();
        }
    }
);

test(
    "[host] goal observations can verify a larger workspace with bounded host concurrency",
    {
        skip: process.platform !== "darwin",
        timeout: 25_000
    },
    async () => {
        const { workspace, dispose } = fixture();
        const payload = path.join(workspace, "large-input");
        try {
            writeFileSync(payload, "");
            truncateSync(payload, 1024 ** 3 + 1);
            const commandObservation = await observeCommandWorkspaceRevision(workspace);
            assert.equal(commandObservation.revision, null);
            assert.equal(commandObservation.failure, "byte_limit");
            assert.equal(commandObservation.diagnostics?.classification, "capacity_limit");
            // Distinct coverage sets cannot share a pre-launch observation.
            // The absent excluded paths do not change the actual digest.
            const observeDistinct = (name: string) =>
                observeCommandWorkspaceRevision(workspace, undefined, true, {
                    version: 1,
                    roots: ["."],
                    excluded: [{ path: name, kind: "file" }]
                });
            const results = await Promise.all([observeDistinct("a"), observeDistinct("b"), observeDistinct("c")]);
            assert.match(results[0].revision ?? "", /^[a-f0-9]{64}$/u);
            assert.equal(results[1].revision, results[0].revision);
            assert.equal(results[2].revision, null);
            assert.equal(results[2].failure, "observation_capacity");

            const cancellation = new AbortController();
            const cancelled = observeCommandWorkspaceRevision(workspace, cancellation.signal, true);
            const continuing = observeCommandWorkspaceRevision(workspace, undefined, true);
            cancellation.abort();
            const [cancelledResult, continuingResult] = await Promise.all([cancelled, continuing]);
            assert.equal(cancelledResult.revision, null);
            assert.equal(cancelledResult.failure, "observation_cancelled");
            assert.equal(continuingResult.revision, results[0].revision);
            const replacements = await Promise.all([
                observeCommandWorkspaceRevision(workspace, undefined, true),
                observeCommandWorkspaceRevision(workspace, undefined, true)
            ]);
            assert.deepEqual(
                replacements.map((entry) => entry.revision),
                [results[0].revision, results[0].revision]
            );
        } finally {
            dispose();
        }
    }
);

test("a dangling link is a stable input, and its target appearing is a change", () => {
    const { workspace, dispose } = fixture();
    try {
        mkdirSync(path.join(workspace, "node_modules"));
        // A hoisted dependency link left pointing into a removed worktree.
        symlinkSync("../../removed-worktree/node_modules/dependency", path.join(workspace, "node_modules", "dependency"));
        writeFileSync(path.join(workspace, "source.ts"), "export {};");
        const before = revision([workspace]);
        assert.equal(revision([workspace]), before);

        mkdirSync(path.join(path.dirname(workspace), "removed-worktree", "node_modules", "dependency"), { recursive: true });
        assert.throws(() => revision([workspace]), { stderr: "uncovered_link" });
    } finally {
        dispose();
    }
});

test("an isolated path is outside the inputs, but its own path stays checked", () => {
    const { workspace, dispose } = fixture();
    const isolated = [{ path: "tmp", kind: "isolated" as const }];
    try {
        writeFileSync(path.join(workspace, "source.ts"), "export {};");
        mkdirSync(path.join(workspace, "tmp"));
        writeFileSync(path.join(workspace, "tmp", "report.json"), "{}");
        symlinkSync("../tmp/report.json", path.join(workspace, "report-link.json"));
        const before = revision([workspace], 1000, 100_000, isolated);

        // Concurrent scratch activity there is not an input.
        writeFileSync(path.join(workspace, "tmp", "report.json"), '{"changed":true}');
        mkdirSync(path.join(workspace, "tmp", "agent-validation"));
        writeFileSync(path.join(workspace, "tmp", "agent-validation", "copy.ts"), "export {};");
        assert.equal(revision([workspace], 1000, 100_000, isolated), before);

        // Without the declaration every one of those entries is an input.
        assert.notEqual(revision([workspace]), revision([workspace], 1000, 100_000, isolated));

        writeFileSync(path.join(workspace, "source.ts"), "export const changed = true;");
        assert.notEqual(revision([workspace], 1000, 100_000, isolated), before);

        rmSync(path.join(workspace, "tmp"), { recursive: true });
        symlinkSync("source.ts", path.join(workspace, "tmp"));
        assert.throws(() => revision([workspace], 1000, 100_000, isolated), { stderr: "unsupported_input" });
    } finally {
        dispose();
    }
});

test(
    "[host] an approved command cannot read or write its isolated paths",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async () => {
        const { root, workspace, dispose } = fixture();
        const scratch = path.join(root, "scratch");
        const cache = path.join(root, "cache");
        mkdirSync(scratch, { mode: 0o700 });
        mkdirSync(cache, { mode: 0o700 });
        const shell = realpathSync("/bin/sh");
        const scope: CommandExecutionScope = {
            workspace,
            scratch,
            cache,
            toolchainRoots: [path.dirname(shell), path.dirname(realpathSync(process.execPath))],
            executables: { sh: shell }
        };
        const catalogueText = readFileSync(path.resolve(import.meta.dirname, "../../config/commands.json"), "utf8");
        const duplicates = resolveProfileCommands(parseCommandCatalogueText(catalogueText), "autodev").duplicates!;
        const run = (script: string) => {
            const definition: CommandDefinition = {
                ...duplicates,
                description: "Probe isolation",
                executable: "sh",
                args: ["-c", script],
                parameters: {},
                timeoutMs: 3000,
                executionClass: "validation",
                concurrency: "exclusive",
                coalescing: "verified_inputs"
            };
            return runConfinedCommand("isolation", definition, defaultArguments(definition), scope, AbortSignal.timeout(10_000));
        };
        try {
            mkdirSync(path.join(workspace, "tmp"));
            mkdirSync(path.join(workspace, ".cocoindex_code"));
            writeFileSync(path.join(workspace, "tmp", "scratch.txt"), "scratch");
            writeFileSync(path.join(workspace, ".cocoindex_code", "index.txt"), "index");
            writeFileSync(path.join(workspace, "source.ts"), "export {};");
            assert.equal((await run("cat source.ts")).status, "succeeded");
            const scratchRead = await run("cat tmp/scratch.txt");
            assert.equal(scratchRead.status, "succeeded", scratchRead.stderr);
            assert.equal(scratchRead.stdout, "scratch");
            assert.equal((await run("echo x > tmp/new.txt")).status, "succeeded");
            assert.equal(readFileSync(path.join(workspace, "tmp", "new.txt"), "utf8"), "x\n");
            const read = await run("cat .cocoindex_code/index.txt");
            assert.equal(read.status, "failed");
            assert.match(read.stderr, /not permitted/u);
            assert.equal((await run("ls .cocoindex_code")).status, "failed");
            assert.equal((await run("echo x > .cocoindex_code/new.txt")).status, "failed");
            assert.equal(existsSync(path.join(workspace, ".cocoindex_code", "new.txt")), false);
        } finally {
            dispose();
        }
    }
);

test(
    "[host] package-manager churn in a toolchain root does not change the execution identity",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async () => {
        const { root, workspace, dispose } = fixture();
        const scratch = path.join(root, "scratch");
        const cache = path.join(root, "cache");
        const toolchain = path.join(root, "pnpm-home");
        mkdirSync(scratch, { mode: 0o700 });
        mkdirSync(cache, { mode: 0o700 });
        mkdirSync(path.join(toolchain, "bin"), { recursive: true });
        const node = realpathSync(process.execPath);
        const scope: CommandExecutionScope = {
            workspace,
            scratch,
            cache,
            toolchainRoots: [toolchain, path.join(toolchain, "bin"), path.dirname(node)],
            executables: { node }
        };
        const definition: CommandDefinition = {
            description: "Validate",
            executable: "node",
            args: ["--version"],
            parameters: {},
            timeoutMs: 3000,
            executionClass: "validation",
            concurrency: "exclusive",
            coalescing: "verified_inputs"
        };
        try {
            writeFileSync(path.join(workspace, "source.ts"), "export {};");
            const observation = commandInputObservation("catalogue-revision", "validate", definition, defaultArguments(definition), scope);
            assert.ok(observation);
            const before = await observation.revision(AbortSignal.timeout(10_000));
            assert.ok(before, JSON.stringify(observation.diagnostics?.()));
            // pnpm creates and removes `_tmp_*` entries in its home on every run.
            mkdirSync(path.join(toolchain, "_tmp_1234_abcdef"));
            rmSync(path.join(toolchain, "_tmp_1234_abcdef"), { recursive: true });
            writeFileSync(path.join(toolchain, ".DS_Store"), "x");
            assert.equal(await observation.revision(AbortSignal.timeout(10_000)), before);
            assert.equal(observation.failure?.(), undefined);
        } finally {
            dispose();
        }
    }
);

test("a raced observation pass is repeated within the original deadline only", async () => {
    const raced: WorkspaceRevisionObservation = {
        revision: null,
        failure: "input_changed",
        diagnostics: {
            purpose: "command_coalescing",
            stage: "coverage",
            classification: "filesystem_race",
            elapsedMs: 1,
            entriesInspected: 1,
            bytesProcessed: 0,
            cacheHits: 0,
            cacheMisses: 0,
            inputClass: "vcs"
        }
    };
    const settled: WorkspaceRevisionObservation = { revision: "a".repeat(64), diagnostics: { ...raced.diagnostics!, stage: "complete" } };
    const budgets: number[] = [];
    let passes = 0;
    const recovered = await observeWithRaceRecovery(1000, undefined, (remainingMs) => {
        budgets.push(remainingMs);
        return Promise.resolve(++passes < 2 ? raced : settled);
    });
    assert.equal(recovered.revision, "a".repeat(64));
    assert.equal(recovered.diagnostics?.attempts, 2);
    assert.ok(budgets[1]! <= 1000);

    passes = 0;
    const unsettled = await observeWithRaceRecovery(1000, undefined, () => {
        passes++;
        return Promise.resolve(raced);
    });
    assert.equal(unsettled.failure, "input_changed");
    assert.equal(unsettled.diagnostics?.attempts, 3);
    assert.equal(passes, 3);

    passes = 0;
    const other = await observeWithRaceRecovery(1000, undefined, () => {
        passes++;
        return Promise.resolve({ revision: null, failure: "entry_limit" } as const);
    });
    assert.equal(other.failure, "entry_limit");
    assert.equal(passes, 1);
});

test("a failed pass names the entry it stopped at beside the diagnostics, which carry only its kind", { skip: process.platform === "win32" }, () => {
    const { workspace, dispose } = fixture();
    try {
        mkdirSync(path.join(workspace, "node_modules", "package"), { recursive: true });
        execFileSync("mkfifo", [path.join(workspace, "node_modules", "package", "pipe")]);
        let output = "";
        try {
            revision([workspace]);
        } catch (error) {
            output = (error as { stdout?: string }).stdout ?? "";
        }
        const reported = JSON.parse(output) as { failure: string; stoppedAt: string; diagnostics: { inputClass?: string } };
        assert.equal(reported.failure, "unsupported_input");
        assert.equal(reported.stoppedAt, path.join("node_modules", "package", "pipe"));
        assert.equal(reported.diagnostics.inputClass, "dependencies");
        assert.doesNotMatch(JSON.stringify(reported.diagnostics), /node_modules|package|pipe/u);
    } finally {
        dispose();
    }
});

test("the probe stops at its own deadline and reports where, before its supervisor would", () => {
    const { workspace, dispose } = fixture();
    try {
        writeFileSync(path.join(workspace, "source.ts"), "export {};");
        let output = "";
        try {
            execFileSync(
                process.execPath,
                [
                    "--input-type=module",
                    "--eval",
                    COMMAND_INPUT_PROBE,
                    "1000",
                    "100000",
                    "-1",
                    String(OBSERVATION_MAX_REPORTED_BYTES),
                    "",
                    JSON.stringify({ roots: [], policy: "fixture" }),
                    "[]",
                    workspace,
                    workspace
                ],
                {
                    encoding: "utf8",
                    stdio: ["ignore", "pipe", "pipe"]
                }
            );
        } catch (error) {
            output = (error as { stdout?: string }).stdout ?? "";
        }
        const reported = JSON.parse(output) as { failure: string; diagnostics: { stage: string; classification: string } };
        assert.equal(reported.failure, "observation_timeout");
        assert.equal(reported.diagnostics.stage, "coverage");
        assert.equal(reported.diagnostics.classification, "capacity_limit");
    } finally {
        dispose();
    }
});

test("observeWithRaceRecovery preserves input_changed and inputClass when a retry times out", async () => {
    const raced: WorkspaceRevisionObservation = {
        revision: null,
        failure: "input_changed",
        diagnostics: {
            purpose: "goal_validation",
            stage: "recheck",
            classification: "filesystem_race",
            elapsedMs: 120,
            entriesInspected: 50,
            bytesProcessed: 4096,
            cacheHits: 10,
            cacheMisses: 40,
            inputClass: "source"
        }
    };
    const timedOut: WorkspaceRevisionObservation = {
        revision: null,
        failure: "observation_timeout",
        diagnostics: {
            purpose: "goal_validation",
            stage: "coverage",
            classification: "capacity_limit",
            elapsedMs: 500,
            entriesInspected: 5,
            bytesProcessed: 0,
            cacheHits: 0,
            cacheMisses: 0
        }
    };
    let attempt = 0;
    const outcome = await observeWithRaceRecovery(10_000, undefined, () => Promise.resolve(++attempt === 1 ? raced : timedOut));
    assert.equal(outcome.revision, null);
    assert.equal(outcome.failure, "input_changed");
    assert.equal(outcome.diagnostics?.inputClass, "source");
    assert.equal(outcome.diagnostics?.attempts, 2);
});

test("workspace observation cache merges entries across differing exclusion sets without dropping cached digests", () => {
    const { root, workspace, dispose } = fixture();
    const cacheFile = path.join(root, "revision-cache.json");
    try {
        writeFileSync(path.join(workspace, "a.ts"), "export const a = 1;");
        writeFileSync(path.join(workspace, "b.ts"), "export const b = 2;");
        const runWithCache = (excluded: readonly { path: string; kind: "file" | "directory" | "isolated" }[]) => {
            const output = execFileSync(
                process.execPath,
                [
                    "--input-type=module",
                    "--eval",
                    COMMAND_INPUT_PROBE,
                    "1000",
                    "100000",
                    "5000",
                    String(OBSERVATION_MAX_REPORTED_BYTES),
                    cacheFile,
                    JSON.stringify({ roots: [], policy: "fixture" }),
                    JSON.stringify(excluded),
                    workspace,
                    workspace
                ],
                { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
            );
            return JSON.parse(output) as { revision: string; diagnostics: { cacheHits: number; cacheMisses: number } };
        };
        const first = runWithCache([]);
        assert.equal(first.diagnostics.cacheHits, 0);
        assert.equal(first.diagnostics.cacheMisses, 2);

        // Command with narrower scope (excluding b.ts) writes cache but must preserve a.ts AND b.ts!
        const second = runWithCache([{ path: "b.ts", kind: "file" }]);
        assert.equal(second.diagnostics.cacheHits, 1);
        assert.equal(second.diagnostics.cacheMisses, 0);

        // Full observation sees BOTH a.ts and b.ts as cache hits.
        const third = runWithCache([]);
        assert.equal(third.revision, first.revision);
        assert.equal(third.diagnostics.cacheHits, 2);
        assert.equal(third.diagnostics.cacheMisses, 0);
    } finally {
        dispose();
    }
});

test(
    "[host] a replaced toolchain changes the revision and a vanished one fails the observation",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async () => {
        const { root, workspace, dispose } = fixture();
        const scratch = path.join(root, "scratch");
        const cache = path.join(root, "cache");
        const toolchain = path.join(root, "toolchain");
        mkdirSync(scratch, { mode: 0o700 });
        mkdirSync(cache, { mode: 0o700 });
        mkdirSync(path.join(toolchain, "bin"), { recursive: true });
        const executable = path.join(toolchain, "bin", "tool");
        writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const node = realpathSync(process.execPath);
        const scope: CommandExecutionScope = {
            workspace,
            scratch,
            cache,
            toolchainRoots: [toolchain, path.dirname(node)],
            executables: { tool: executable, node }
        };
        const definition: CommandDefinition = {
            description: "Validate",
            executable: "tool",
            args: [],
            parameters: {},
            timeoutMs: 3000,
            executionClass: "validation",
            concurrency: "exclusive",
            coalescing: "verified_inputs",
            cacheScope: "execution"
        };
        try {
            writeFileSync(path.join(workspace, "source.ts"), "export {};");
            const observation = commandInputObservation("catalogue-revision", "validate", definition, defaultArguments(definition), scope);
            assert.ok(observation);
            // The coverage names the toolchain the run used.
            assert.deepEqual(
                observation.coverage?.toolchain?.sort(compareStrings),
                [toolchain, path.dirname(node), executable, node].sort(compareStrings)
            );
            const before = await observation.revision(AbortSignal.timeout(10_000));
            assert.ok(before, JSON.stringify(observation.diagnostics?.()));

            // The same workspace under the same toolchain observes the same revision.
            assert.equal(await observation.revision(AbortSignal.timeout(10_000)), before);

            // A replaced toolchain is a changed input.
            writeFileSync(executable, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
            const replaced = await observation.revision(AbortSignal.timeout(10_000));
            assert.notEqual(replaced, before, "a replaced toolchain must change the revision");

            // A toolchain that vanished cannot be re-observed: the observation
            // fails rather than reporting ordinary churn.
            rmSync(executable);
            const vanished = await observation.revision(AbortSignal.timeout(10_000));
            assert.equal(vanished, null);
            assert.equal(observation.failure?.(), "execution_identity_changed");
        } finally {
            dispose();
        }
    }
);

test(
    "[host] a goal re-observation of a coverage with a replaced toolchain reports a changed revision",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async () => {
        const { root, workspace, dispose } = fixture();
        const toolchain = path.join(root, "toolchain");
        mkdirSync(path.join(toolchain, "bin"), { recursive: true });
        const executable = path.join(toolchain, "bin", "tool");
        writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const coverage = { version: 1 as const, roots: ["."], excluded: [], toolchain: [toolchain, executable] };
        try {
            writeFileSync(path.join(workspace, "source.ts"), "export {};");
            const before = await observeCommandWorkspaceRevision(workspace, undefined, true, coverage);
            assert.ok(before.revision, JSON.stringify(before));
            const repeated = await observeCommandWorkspaceRevision(workspace, undefined, true, coverage);
            assert.equal(repeated.revision, before.revision);

            // The toolchain the check was measured under is gone: the
            // observation fails instead of reporting a different digest.
            rmSync(executable);
            const vanished = await observeCommandWorkspaceRevision(workspace, undefined, true, coverage);
            assert.equal(vanished.revision, null);
            assert.equal(vanished.failure, "execution_identity_changed");

            // A coverage without a toolchain is still observable.
            const plain = await observeCommandWorkspaceRevision(workspace, undefined, true, {
                version: 1,
                roots: ["."],
                excluded: []
            });
            assert.ok(plain.revision, JSON.stringify(plain));
        } finally {
            dispose();
        }
    }
);

test(
    "[host] a toolchain named twice is one entry of the generation",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    async () => {
        const { root, workspace, dispose } = fixture();
        const scratch = path.join(root, "scratch");
        const cache = path.join(root, "cache");
        const toolchain = path.join(root, "toolchain");
        mkdirSync(scratch, { mode: 0o700 });
        mkdirSync(cache, { mode: 0o700 });
        mkdirSync(toolchain, { recursive: true });
        const executable = path.join(toolchain, "tool");
        writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const node = realpathSync(process.execPath);
        const scope: CommandExecutionScope = {
            workspace,
            scratch,
            cache,
            toolchainRoots: [toolchain, path.dirname(node)],
            // The same executable is approved under two names.
            executables: { tool: executable, alias: executable }
        };
        const definition: CommandDefinition = {
            description: "Validate",
            executable: "tool",
            args: [],
            parameters: {},
            timeoutMs: 3000,
            executionClass: "validation",
            concurrency: "exclusive",
            coalescing: "verified_inputs",
            cacheScope: "execution"
        };
        try {
            writeFileSync(path.join(workspace, "source.ts"), "export {};");
            const observation = commandInputObservation("catalogue-revision", "validate", definition, defaultArguments(definition), scope);
            assert.ok(observation);
            const observedRevision = await observation.revision(AbortSignal.timeout(10_000));
            assert.ok(observedRevision, JSON.stringify(observation.diagnostics?.()));
            // The goal re-observes the canonical coverage, which names the
            // same path once. The two revisions must agree.
            const coverage = observation.coverage!;
            const reobserved = await observeCommandWorkspaceRevision(workspace, undefined, true, coverage);
            assert.equal(reobserved.revision, observedRevision, JSON.stringify(reobserved));
        } finally {
            dispose();
        }
    }
);
