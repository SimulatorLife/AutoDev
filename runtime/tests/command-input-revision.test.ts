import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
    COMMAND_INPUT_PROBE,
    commandInputObservation,
    observeCommandWorkspaceRevision,
    workspaceDigestFromCommandInputs,
    workspaceDigestFromRevision
} from "../src/mcp/command-input-revision.ts";
import type { CommandDefinition } from "../src/mcp/commands-catalogue.ts";
import { type ApprovedCommandScope, commandSandboxProfile, runApprovedCommand } from "../src/mcp/commands-execution.ts";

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
    generatedOutputs: readonly { readonly path: string; readonly kind: "file" | "directory" }[] = []
): { readonly output: string; readonly revision: string; readonly diagnostics: Record<string, unknown> } {
    const cacheFile = path.join(path.dirname(roots[0]!), "revision-cache.json.gz");
    const arguments_ = [
        "--input-type=module",
        "--eval",
        COMMAND_INPUT_PROBE,
        String(maxEntries),
        String(maxBytes),
        cacheFile,
        "[]",
        JSON.stringify(generatedOutputs),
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

test("workspace digest extraction preserves the workspace part of a combined revision", () => {
    const workspaceDigest = "a".repeat(64);
    const combinedRevision = `${"b".repeat(64)} ${workspaceDigest}`;
    assert.equal(workspaceDigestFromRevision(combinedRevision), workspaceDigest);
    assert.equal(workspaceDigestFromCommandInputs(JSON.stringify({ revision: combinedRevision })), workspaceDigest);
    assert.equal(workspaceDigestFromRevision(workspaceDigest), undefined);
});

function revision(
    roots: readonly string[],
    maxEntries = 1000,
    maxBytes = 100_000,
    generatedOutputs: readonly { readonly path: string; readonly kind: "file" | "directory" }[] = []
): string {
    return runProbe(roots, maxEntries, maxBytes, generatedOutputs).revision;
}

test(
    "command observations stay verified when the approved command creates its generated outputs",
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
        const scope: ApprovedCommandScope = {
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
            const observation = commandInputObservation("catalogue-revision", "typecheck", definition, definition.args, scope);
            assert.ok(observation);
            const before = await observation.revision(AbortSignal.timeout(10_000));
            assert.ok(before, JSON.stringify({ failure: observation.failure?.(), diagnostics: observation.diagnostics?.() }));

            const result = await runApprovedCommand("typecheck", definition, definition.args, scope, AbortSignal.timeout(10_000));
            assert.equal(result.status, "succeeded", result.stderr);
            const after = await observation.revision(AbortSignal.timeout(10_000));
            assert.equal(after, before);
            assert.equal(observation.failure?.(), undefined);
        } finally {
            dispose();
        }
    }
);

test("input observation hashes content and includes dirty and untracked files", () => {
    const { workspace, dispose } = fixture();
    try {
        const file = path.join(workspace, "source.ts");
        writeFileSync(file, "const value = 1;");
        const before = revision([workspace]);
        assert.match(before, /^[a-f0-9]{64} [a-f0-9]{64}$/u);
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
        assert.match(before, /^[a-f0-9]{64} [a-f0-9]{64}$/u);
        writeFileSync(file, "v2");
        assert.notEqual(revision([workspace, cache]), before);
    } finally {
        dispose();
    }
});

test(
    "confined workspace observation matches the workspace part of the command probe",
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
            assert.equal(observed, workspaceDigestFromCommandInputs(runProbe([workspace, scratch]).output));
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
    "a confined revision includes the socket entry while Commands cannot talk to its server",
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
    "a denied external file symlink contributes metadata without granting data access",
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
            assert.deepEqual({ ...repeated.diagnostics, elapsedMs: undefined }, { ...observed.diagnostics, elapsedMs: undefined });
            // Outside metadata remains significant even when these bytes cannot be read.
            writeFileSync(target, "external contents changed");
            assert.notEqual((await observeCommandWorkspaceRevision(workspace)).revision, observed.revision);

            for (const uncovered of [root, realpathSync("/usr/bin/true")]) {
                rmSync(link);
                symlinkSync(uncovered, link);
                const observation = await observeCommandWorkspaceRevision(workspace);
                assert.equal(observation.revision, null);
                assert.equal(observation.failure, "uncovered_link");
            }
        } finally {
            dispose();
        }
    }
);

test(
    "goal observations can verify a larger workspace with bounded host concurrency",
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
            const results = await Promise.all([
                observeCommandWorkspaceRevision(workspace, undefined, true),
                observeCommandWorkspaceRevision(workspace, undefined, true),
                observeCommandWorkspaceRevision(workspace, undefined, true)
            ]);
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
