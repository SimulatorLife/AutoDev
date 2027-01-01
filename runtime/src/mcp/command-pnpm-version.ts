/**
The pnpm a workspace's commands run: the exact version its package.json names,
in `packageManager` or `devEngines.packageManager`.

A terminal's pnpm switches to that version by itself. A confined command may
not: the workspace would then choose what is downloaded and run. So the
version is taken only from the copies pnpm already holds in the operator's own
pnpm home, which no workspace can write. An install with any other version
leaves dependency state that the named version refuses, and every later
`pnpm run` fails; without the named version an install is therefore refused
before it changes anything. A version range names no copy to run: the
operator's own pnpm is used, and has to satisfy the range for an install.
*/
import { createHash } from "node:crypto";
import { accessSync, constants, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { compareStrings } from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";
import { satisfies, valid } from "semver";

import { requiredPnpmRange } from "../shared/managed-toolchain.ts";
import { observeWorkspacePath, resolveWorkspaceRoot, type WorkspaceRoot } from "../shared/workspace-observation.ts";
import type { CommandDefinition, CommandResult } from "./commands-catalogue.ts";
import type { CommandExecutionScope } from "./commands-execution.ts";

const STORE_LAYOUT = /^v\d+$/u;

type PnpmScope = Pick<CommandExecutionScope, "workspace" | "executables" | "pnpmVersionStore" | "admittedPnpm">;

/**
The exact physical manifest observed before a dependency install may mutate the workspace.
*/
export interface PnpmManifestObservation {
    readonly root: WorkspaceRoot;
    readonly digest: string | null;
    readonly range: string | null;
}

export interface PnpmExecutableObservation {
    readonly path: string;
    readonly identity: string;
}

function observePnpmExecutable(executable: string): PnpmExecutableObservation | null {
    try {
        const physical = realpathSync(executable);
        const stats = statSync(physical, { bigint: true });
        if (!stats.isFile()) return null;
        return { path: physical, identity: [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":") };
    } catch {
        return null;
    }
}

function observePnpmManifest(workspace: string): PnpmManifestObservation | null {
    const root = resolveWorkspaceRoot(workspace);
    if (root?.path !== workspace) return null;
    const manifest = observeWorkspacePath(root, "package.json");
    if (manifest?.kind === "missing") return { root, digest: null, range: null };
    if (manifest?.kind !== "file" || manifest.content === null) return null;
    const digest = createHash("sha256").update(manifest.content).digest("hex");
    let range: string | null = null;
    try {
        range = requiredPnpmRange(JSON.parse(manifest.content.toString("utf8")));
    } catch {
        // pnpm itself reports a manifest it cannot parse.
    }
    return { root, digest, range };
}

function workspacePnpmVersion(workspace: string): string | null {
    return valid(observePnpmManifest(workspace)?.range);
}

/**
The admitted executable must still belong to the same observed manifest.
*/
export function isPnpmAdmissionCurrent(scope: Pick<CommandExecutionScope, "workspace" | "admittedPnpmInput" | "admittedPnpmExecutable">): boolean {
    const admitted = scope.admittedPnpmInput;
    if (!admitted) return true;
    const executable = scope.admittedPnpmExecutable;
    if (executable && observePnpmExecutable(executable.path)?.identity !== executable.identity) return false;
    const current = observePnpmManifest(scope.workspace);
    return (
        current !== null &&
        current.root.path === admitted.root.path &&
        current.root.identity === admitted.root.identity &&
        current.digest === admitted.digest
    );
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
        const manifestPath = realpathSync(path.join(entry, "node_modules", "pnpm", "package.json"));
        if (!isPathWithin(store, manifestPath) || !statSync(manifestPath).isFile()) return null;
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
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
    try {
        if (realpathSync(store) !== store) return null;
    } catch {
        return null;
    }
    for (const layout of directoryNames(store)) {
        if (!STORE_LAYOUT.test(layout)) continue;
        const copies = path.join(store, layout, "links", "@", "pnpm", version);
        try {
            if (!isPathWithin(store, realpathSync(copies))) continue;
        } catch {
            continue;
        }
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

export type PnpmAdmission = { readonly scope: CommandExecutionScope } | { readonly refusal: CommandResult };
export type PnpmVersionProbe = (executable: string, scope: CommandExecutionScope, signal: AbortSignal) => Promise<string | null>;

/**
Settle which pnpm an install runs, or refuse it. Called under the workspace's
exclusive lease, before any install state is recorded. What a copy is called is
not proof of what it is, so the one chosen has to report the named version.
*/
export async function admitPnpm(
    commandId: string,
    definition: CommandDefinition,
    scope: CommandExecutionScope,
    signal: AbortSignal,
    probe: PnpmVersionProbe
): Promise<PnpmAdmission> {
    const configured = scope.executables.pnpm;
    if (!configured || definition.executable !== "pnpm" || definition.executionClass !== "dependency_install") return { scope };
    const refused = (message: string, status: "startup_failure" | "cancelled" = "startup_failure"): PnpmAdmission => ({
        refusal: {
            commandId,
            status,
            exitCode: null,
            durationMs: 0,
            stdout: "",
            stderr: `${message} Nothing was installed or changed.`,
            outputTruncated: false
        }
    });
    const input = observePnpmManifest(scope.workspace);
    if (input === null) return refused("package.json is not a plain file inside this workspace, so the pnpm version it needs is unknown.");
    const settle = (executable: PnpmExecutableObservation): PnpmAdmission => {
        if (signal.aborted) return refused("Dependency installation was cancelled.", "cancelled");
        const admitted = { ...scope, admittedPnpm: executable.path, admittedPnpmInput: input, admittedPnpmExecutable: executable };
        return isPnpmAdmissionCurrent(admitted)
            ? { scope: admitted }
            : refused("The workspace or its package.json changed during pnpm admission, or the checked executable changed; retry the install.");
    };
    const { range } = input;
    const configuredInput = observePnpmExecutable(configured);
    if (range === null) return configuredInput ? settle(configuredInput) : refused("The trusted pnpm executable is unavailable.");
    const version = valid(range);
    const held = version !== null && scope.pnpmVersionStore ? storedPnpm(scope.pnpmVersionStore, version) : null;
    const heldInput = held ? observePnpmExecutable(held) : null;
    if (heldInput && (await probe(heldInput.path, scope, signal)) === version) return settle(heldInput);
    if (signal.aborted) return refused("Dependency installation was cancelled.", "cancelled");
    const actual = configuredInput ? await probe(configuredInput.path, scope, signal) : null;
    if (signal.aborted) return refused("Dependency installation was cancelled.", "cancelled");
    if (configuredInput && actual !== null && satisfies(actual, range)) return settle(configuredInput);
    const remedy =
        version === null
            ? "Update this computer's pnpm to a version in that range, or name one exact version in package.json, then install again."
            : "Run `pnpm --version` in this workspace from a terminal, which makes pnpm fetch that version, then install again.";
    return refused(
        `This workspace needs pnpm ${range}, and this computer has ${actual === null ? "no usable pnpm" : `only pnpm ${actual}`}. ${remedy}`
    );
}
