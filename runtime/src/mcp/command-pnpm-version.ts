/**
The pnpm a workspace's commands run: the exact version its `packageManager`
field names.

A terminal's pnpm switches to that version by itself. A confined command may
not: the workspace would then choose what is downloaded and run. So the
version is taken only from the copies pnpm already holds in the operator's own
pnpm home, which no workspace can write. An install with any other version
leaves dependency state that the named version refuses, and every later
`pnpm run` fails; without the named version an install is therefore refused
before it changes anything.
*/
import { accessSync, constants, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { compareStrings } from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";
import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { pinnedPnpmVersion } from "../shared/managed-toolchain.ts";
import { observeWorkspacePath, resolveWorkspaceRoot } from "../shared/workspace-observation.ts";
import type { CommandDefinition, CommandResult } from "./commands-catalogue.ts";
import type { CommandExecutionScope } from "./commands-execution.ts";

const STORE_LAYOUT = /^v\d+$/u;
const VERSION_TIMEOUT_MS = 10_000;

type PnpmScope = Pick<CommandExecutionScope, "workspace" | "executables" | "pnpmVersionStore" | "admittedPnpm">;

/**
The version the workspace names, null when it names no exact one, or
"unreadable" when its manifest is not a plain file inside the workspace.
*/
function workspacePnpmVersion(workspace: string): string | null {
    const root = resolveWorkspaceRoot(workspace);
    // The scope names the physical directory it was granted. A link there now
    // leads to another workspace.
    const manifest = root?.path === workspace ? observeWorkspacePath(root, "package.json") : null;
    if (manifest?.kind === "missing") return null;
    if (manifest?.kind !== "file" || manifest.content === null) return "unreadable";
    try {
        const value = JSON.parse(manifest.content.toString("utf8")) as { packageManager?: unknown } | null;
        return pinnedPnpmVersion(value?.packageManager);
    } catch {
        // pnpm itself reports a manifest it cannot parse.
        return null;
    }
}

function directoryNames(directory: string): string[] {
    try {
        return readdirSync(directory).toSorted(compareStrings);
    } catch {
        return [];
    }
}

function storedExecutable(store: string, entry: string, version: string): string | null {
    try {
        const manifest = JSON.parse(readFileSync(path.join(entry, "node_modules", "pnpm", "package.json"), "utf8")) as Record<string, unknown>;
        if (manifest.name !== "pnpm" || manifest.version !== version) return null;
        const executable = realpathSync(path.join(entry, "bin", "pnpm"));
        if (!isPathWithin(store, executable) || !statSync(executable).isFile()) return null;
        accessSync(executable, constants.X_OK);
        return executable;
    } catch {
        return null;
    }
}

/**
The copy of `version` pnpm keeps for version switching, if it has one.
*/
function storedPnpm(store: string, version: string): string | null {
    for (const layout of directoryNames(store)) {
        if (!STORE_LAYOUT.test(layout)) continue;
        const copies = path.join(store, layout, "links", "@", "pnpm", version);
        for (const name of directoryNames(copies)) {
            const executable = storedExecutable(store, path.join(copies, name), version);
            if (executable) return executable;
        }
    }
    return null;
}

/**
The executables a command in this workspace resolves, directly or through PATH:
the scope's own, with pnpm in the version the workspace names. Without a held
copy of that version it is the operator's own pnpm. An admitted install keeps
the one it was admitted with, whatever the manifest says by the time it starts.
*/
export function workspaceExecutables(scope: PnpmScope): Readonly<Record<string, string>> {
    const configured = scope.executables.pnpm;
    if (!configured) return scope.executables;
    if (scope.admittedPnpm) return { ...scope.executables, pnpm: scope.admittedPnpm };
    const version = scope.pnpmVersionStore ? workspacePnpmVersion(scope.workspace) : null;
    const held = version === null ? null : storedPnpm(scope.pnpmVersionStore!, version);
    return held ? { ...scope.executables, pnpm: held } : scope.executables;
}

/**
The version an executable reports, asked in a fresh private directory, away
from the workspace, with version switching off.
*/
function reportedPnpmVersion(executable: string, scratch: string): string | null {
    const directory = mkdtempSync(path.join(realpathSync(scratch), "pnpm-version-"));
    try {
        const result = runCommandSync(executable, ["--version"], {
            cwd: directory,
            stdio: ["ignore", "pipe", "ignore"],
            timeoutMs: VERSION_TIMEOUT_MS,
            env: {
                HOME: directory,
                TMPDIR: directory,
                PATH: [path.dirname(realpathSync(process.execPath)), "/usr/bin", "/bin"].join(path.delimiter),
                pnpm_config_manage_package_manager_versions: "false"
            }
        });
        return result.status === 0 ? result.stdout.trim() : null;
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

export type PnpmAdmission = { readonly scope: CommandExecutionScope } | { readonly refusal: CommandResult };

/**
Settle which pnpm an install runs, or refuse it. Called under the workspace's
exclusive lease, before any install state is recorded. What a copy is called is
not proof of what it is, so the one chosen has to report the named version.
*/
export function admitPnpm(commandId: string, definition: CommandDefinition, scope: CommandExecutionScope): PnpmAdmission {
    const configured = scope.executables.pnpm;
    if (!configured || definition.executable !== "pnpm" || definition.executionClass !== "dependency_install") return { scope };
    const version = workspacePnpmVersion(scope.workspace);
    if (version === null) return { scope: { ...scope, admittedPnpm: configured } };
    let message = "package.json is not a plain file inside this workspace, so the pnpm version it needs is unknown.";
    if (version !== "unreadable") {
        const held = scope.pnpmVersionStore ? storedPnpm(scope.pnpmVersionStore, version) : null;
        if (held && reportedPnpmVersion(held, scope.scratch) === version) return { scope: { ...scope, admittedPnpm: held } };
        const actual = reportedPnpmVersion(configured, scope.scratch);
        if (actual === version) return { scope: { ...scope, admittedPnpm: configured } };
        message = `This workspace needs pnpm ${version}, and this computer has ${actual === null ? "no usable pnpm" : `only pnpm ${actual}`}. Run \`pnpm --version\` in this workspace from a terminal, which makes pnpm fetch that version, then install again.`;
    }
    return {
        refusal: {
            commandId,
            status: "startup_failure",
            exitCode: null,
            durationMs: 0,
            stdout: "",
            stderr: `${message} Nothing was installed or changed.`,
            outputTruncated: false
        }
    };
}
