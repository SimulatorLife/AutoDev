import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { WORKSPACE_CONFIG_SCHEMA } from "@simulatorlife/autodev-core";

import { workspaceValidationCommand } from "../src/mcp/command-scripts.ts";
import { type CommandDefinition } from "../src/mcp/commands-catalogue.ts";
import { prepareCommand } from "../src/mcp/commands-execution.ts";

test(
    "[host] workspace-owned formatter globs prune isolated worktrees before traversal without dropping allowed source",
    { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") },
    (t) => {
        const temporaryRoot = tmpdir();
        const root = realpathSync(mkdtempSync(path.join(temporaryRoot, "autodev-format-isolation-")));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const [workspace, scratch, cache, executionScratch] = ["workspace", "scratch", "cache", "scratch/execution"].map((name) =>
            path.join(root, name)
        ) as [string, string, string, string];
        for (const directory of [workspace, scratch, cache, executionScratch]) mkdirSync(directory, { mode: 0o700 });
        const isolated = ".claude/worktrees";
        const nested = path.join(workspace, isolated);
        mkdirSync(nested, { recursive: true });
        const hidden = path.join(nested, "ignored.js");
        const sibling = path.join(workspace, ".claude", "ordinary.js");
        const untracked = path.join(workspace, "untracked.js");
        const malformed = "const example=  true;\n";
        const formatted = "const example = true;\n";
        writeFileSync(hidden, malformed);
        writeFileSync(sibling, formatted);
        writeFileSync(untracked, formatted);
        writeFileSync(path.join(workspace, ".prettierignore"), `${isolated}/\n`);
        writeFileSync(
            path.join(workspace, "autodev.jsonc"),
            `{\n  "schema": "${WORKSPACE_CONFIG_SCHEMA}",\n  "commands": { "isolatedValidationPaths": ["${isolated}"] },\n}\n`
        );

        const node = realpathSync(process.execPath);
        const prettier = path.dirname(fileURLToPath(import.meta.resolve("prettier/package.json")));
        const definition = workspaceValidationCommand(
            {
                description: "Check the workspace's formatting",
                executable: "node",
                args: [],
                parameters: {},
                timeoutMs: 30_000,
                executionClass: "validation",
                concurrency: "exclusive"
            } satisfies CommandDefinition,
            workspace
        );
        assert.deepEqual(definition.isolatedPaths, [isolated]);
        const run = (mode: "--check" | "--write", globs: string[]) => {
            const command = prepareCommand(
                {
                    workspace,
                    scratch,
                    cache,
                    toolchainRoots: [path.dirname(node), prettier],
                    executables: { node },
                    hostHome: root
                },
                definition,
                [path.join(prettier, "bin", "prettier.cjs"), mode, ".", ...globs],
                executionScratch
            );
            return spawnSync(command.executable, command.args, { cwd: command.cwd, env: command.env, encoding: "utf8", timeout: 30_000 });
        };

        // Prettier's ignore file is consulted after directory expansion; it
        // cannot prevent a read-denied directory from causing a traversal error.
        const before = run("--check", []);
        assert.equal(before.status, 2, before.stdout + before.stderr);
        assert.match(before.stderr, /EPERM.*scandir.*\.claude\/worktrees/u);

        const glob = `!${isolated}`;
        const clean = run("--check", [glob]);
        assert.equal(clean.status, 0, clean.stdout + clean.stderr);
        writeFileSync(sibling, malformed);
        writeFileSync(untracked, malformed);
        const dirty = run("--check", [glob]);
        assert.equal(dirty.status, 1, dirty.stdout + dirty.stderr);
        assert.match(dirty.stderr, /\.claude\/ordinary\.js/u);
        assert.match(dirty.stderr, /untracked\.js/u);
        assert.doesNotMatch(dirty.stderr, /EPERM|\.claude\/worktrees/u);

        const fix = run("--write", [glob]);
        assert.equal(fix.status, 0, fix.stdout + fix.stderr);
        assert.equal(readFileSync(sibling, "utf8"), formatted);
        assert.equal(readFileSync(untracked, "utf8"), formatted);
        assert.equal(readFileSync(hidden, "utf8"), malformed);
    }
);
