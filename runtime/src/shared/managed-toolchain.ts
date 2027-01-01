/**
The one Node.js/pnpm toolchain every AutoDev-managed process resolves.

Node is the Runtime's own pinned binary (the LaunchAgent's `AUTODEV_NODE_BIN`,
verified against `engines.node` at install), never a version-manager shim or
whatever a login shell would find. pnpm is the operator's pnpm installation
(`$PNPM_HOME`, else the platform default), whose shim follows symbolic links to
its real location; pnpm itself selects the version a project's `packageManager`
field declares.

Commands MCP resolves both through this module for its confined scope, and
every agent executor (ACP providers, XACPX workers, provider CLIs, playtest
analysts) receives the same two tools on PATH through one curated directory.
That directory holds only `node`, `pnpm` and `pnpx`: putting the whole pnpm
home on PATH would also hand agents every globally installed CLI there --
including unmanaged copies of agent CLIs the Runtime pins itself.
*/

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { valid, validRange } from "semver";

import { autodevRunDirectory } from "./autodev-home.ts";
import { isExecutable } from "./executable-path.ts";

/**
The tools the curated directory exposes besides Node, by the pnpm home
`bin` entry each links to.
*/
export const MANAGED_PACKAGE_MANAGER_TOOLS = ["pnpm", "pnpx"] as const;

/**
Where pnpm keeps its global installation: `$PNPM_HOME`, else the platform
default, independent of any shell profile.
*/
export function pnpmHome(environment: NodeJS.ProcessEnv = process.env, home: string = environment.HOME?.trim() || homedir()): string {
    const configured = environment.PNPM_HOME?.trim();
    if (configured) return configured;
    if (process.platform === "win32") {
        const localAppData = environment.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local");
        return path.join(localAppData, "pnpm");
    }
    if (process.platform === "darwin") {
        return path.join(home, "Library", "pnpm");
    }
    const xdgDataHome = environment.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
    return path.join(xdgDataHome, "pnpm");
}

/**
Find a CLI installed globally by pnpm, even under launchd's minimal PATH.
*/
export function findPnpmGlobalBinary(name: string, home = homedir(), environment: NodeJS.ProcessEnv = process.env): string | null {
    const root = pnpmHome(environment, home);
    const candidates = [path.join(root, "bin", name)];
    if ((MANAGED_PACKAGE_MANAGER_TOOLS as readonly string[]).includes(name)) {
        candidates.push(path.join(root, name));
    }
    for (const candidate of candidates) {
        if (isExecutable(candidate)) return candidate;
    }
    return null;
}

/**
The exact pnpm version a manifest's `packageManager` value names, if any.
*/
export function pinnedPnpmVersion(packageManager: unknown): string | null {
    if (typeof packageManager !== "string" || !packageManager.startsWith("pnpm@")) return null;
    // A hash may follow the version.
    const [version = ""] = packageManager.slice("pnpm@".length).split("+", 1);
    return valid(version) === version ? version : null;
}

/**
The pnpm versions a manifest requires: an exact version, a range, or null when
it leaves the choice open.

As pnpm does, `devEngines.packageManager` decides alone when it is present, and
an entry that only warns about another version, or ignores it, requires none.
*/
export function requiredPnpmRange(manifest: unknown): string | null {
    const { packageManager, devEngines } = (manifest ?? {}) as { packageManager?: unknown; devEngines?: { packageManager?: unknown } | null };
    const engines = devEngines?.packageManager;
    if (engines === undefined || engines === null) return pinnedPnpmVersion(packageManager);
    const entries = (Array.isArray(engines) ? engines : [engines]) as readonly ({ name?: unknown; version?: unknown; onFail?: unknown } | null)[];
    const pnpm = entries.find((entry) => entry?.name === "pnpm");
    if (typeof pnpm?.version !== "string" || pnpm.onFail === "warn" || pnpm.onFail === "ignore") return null;
    return validRange(pnpm.version) === null ? null : pnpm.version;
}

/**
The Runtime's own Node binary, as a physical path.
*/
export function managedNode(): string {
    return realpathSync(process.execPath);
}

export type ManagedToolchainMode = "observe" | "prepare";

interface CuratedDirectory {
    readonly root: string;
    readonly published: string;
    readonly bin: string;
}

function curatedDirectory(runDirectory: string, targets: Readonly<Record<string, string>>): CuratedDirectory {
    const key = createHash("sha256")
        .update(JSON.stringify(Object.entries(targets)))
        .digest("hex")
        .slice(0, 16);
    const root = path.join(runDirectory, "toolchain");
    const published = path.join(root, key);
    return { root, published, bin: path.join(published, "bin") };
}

function haveMatchingLinks(directory: CuratedDirectory, targets: Readonly<Record<string, string>>): boolean {
    try {
        if ([directory.root, directory.published, directory.bin].some((candidate) => !lstatSync(candidate).isDirectory())) return false;
        const entries = readdirSync(directory.bin);
        return (
            entries.length === Object.keys(targets).length &&
            Object.entries(targets).every(([name, target]) => readlinkSync(path.join(directory.bin, name)) === target)
        );
    } catch {
        return false;
    }
}

/**
Publish a missing content-addressed directory by one rename. Never
replace an existing malformed generation or remove unexpected entries.
Observe mode never calls this owner; both modes use the same exact
filesystem verification, with no stale positive in-memory cache.
*/
function prepareCuratedDirectory(directory: CuratedDirectory, targets: Readonly<Record<string, string>>): string | null {
    const { root, published } = directory;
    try {
        if (lstatSync(published, { throwIfNoEntry: false })) return haveMatchingLinks(directory, targets) ? directory.bin : null;
        const rootEntry = lstatSync(root, { throwIfNoEntry: false });
        if (rootEntry && !rootEntry.isDirectory()) return null;
        mkdirSync(root, { recursive: true, mode: 0o700 });
        if (!lstatSync(root).isDirectory()) return null;
        const staging = mkdtempSync(path.join(root, ".staging-"));
        try {
            mkdirSync(path.join(staging, "bin"), { mode: 0o755 });
            for (const [name, target] of Object.entries(targets)) symlinkSync(target, path.join(staging, "bin", name));
            // An independent process may have published the identical generation.
            if (!lstatSync(published, { throwIfNoEntry: false })) renameSync(staging, published);
        } finally {
            rmSync(staging, { recursive: true, force: true });
        }
    } catch {
        // Concurrent publication of the same verified directory is sufficient.
    }
    return haveMatchingLinks(directory, targets) ? directory.bin : null;
}

export interface ManagedToolchain {
    readonly node: string;
    /**
  The pnpm shim, or null when pnpm is not installed where it is expected.
  */
    readonly pnpm: string | null;
    /**
  The curated directory holding `node`, `pnpm` and `pnpx`; null when pnpm is
  missing or the directory is absent, invalid, or could not be prepared.
  */
    readonly binDirectory: string | null;
}

/**
Resolve the managed toolchain for an environment. Observe verifies the
existing directory without changing it; prepare may publish a new one.
*/
export function resolveManagedToolchain(environment: NodeJS.ProcessEnv, mode: ManagedToolchainMode): ManagedToolchain {
    const home = environment.HOME?.trim() || homedir();
    const node = managedNode();
    const pnpm = findPnpmGlobalBinary("pnpm", home, environment);
    if (!pnpm) return { node, pnpm: null, binDirectory: null };
    const targets: Record<string, string> = { node };
    for (const tool of MANAGED_PACKAGE_MANAGER_TOOLS) {
        const binary = findPnpmGlobalBinary(tool, home, environment);
        if (binary) targets[tool] = binary;
    }
    const directory = curatedDirectory(autodevRunDirectory(environment, home), targets);
    const binDirectory = haveMatchingLinks(directory, targets)
        ? directory.bin
        : mode === "prepare"
          ? prepareCuratedDirectory(directory, targets)
          : null;
    return { node, pnpm, binDirectory };
}

/**
The PATH every agent executor and Runtime-spawned Node tool runs with: the
managed toolchain first, then the caller's search path.

Without a usable curated directory only the Runtime's Node leads, so a
missing pnpm surfaces as a clear preflight problem rather than as a
provider-specific workaround.
*/
export function managedToolchainPath(environment: NodeJS.ProcessEnv): string {
    const { node, binDirectory } = resolveManagedToolchain(environment, "prepare");
    const lead = binDirectory ?? path.dirname(node);
    return [...new Set([lead, ...(environment.PATH ?? "").split(path.delimiter).filter(Boolean)])].join(path.delimiter);
}
