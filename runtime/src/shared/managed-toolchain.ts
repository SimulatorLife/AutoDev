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
import { mkdirSync, mkdtempSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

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
The Runtime's own Node binary, as a physical path.
*/
export function managedNode(): string {
    return realpathSync(process.execPath);
}

const materialized = new Map<string, string>();

function haveMatchingLinks(directory: string, targets: Readonly<Record<string, string>>): boolean {
    try {
        return Object.entries(targets).every(([name, target]) => readlinkSync(path.join(directory, name)) === target);
    } catch {
        return false;
    }
}

/**
Materialize the curated directory for exactly these targets.

The directory is content-addressed by its targets and published by one
rename, so concurrent services agree on it without a lock and a reader never
sees a partial directory. A different Node or pnpm yields a different
directory rather than rewriting one another process may be using.
*/
function curatedDirectory(runDirectory: string, targets: Readonly<Record<string, string>>): string | null {
    const key = createHash("sha256")
        .update(JSON.stringify(Object.entries(targets)))
        .digest("hex")
        .slice(0, 16);
    const cacheKey = `${runDirectory}\0${key}`;
    const known = materialized.get(cacheKey);
    if (known) return known;
    const root = path.join(runDirectory, "toolchain");
    const published = path.join(root, key);
    const bin = path.join(published, "bin");
    try {
        if (!haveMatchingLinks(bin, targets)) {
            mkdirSync(root, { recursive: true, mode: 0o700 });
            const staging = mkdtempSync(path.join(root, ".staging-"));
            try {
                mkdirSync(path.join(staging, "bin"), { mode: 0o755 });
                for (const [name, target] of Object.entries(targets)) symlinkSync(target, path.join(staging, "bin", name));
                renameSync(staging, published);
            } catch (error) {
                rmSync(staging, { recursive: true, force: true });
                // Another process published the same content first.
                if (!haveMatchingLinks(bin, targets)) throw error;
            }
        }
        materialized.set(cacheKey, bin);
        return bin;
    } catch {
        return null;
    }
}

export interface ManagedToolchain {
    readonly node: string;
    /**
  The pnpm shim, or null when pnpm is not installed where it is expected.
  */
    readonly pnpm: string | null;
    /**
  The curated directory holding `node`, `pnpm` and `pnpx`; null when pnpm is
  missing or the directory could not be published.
  */
    readonly binDirectory: string | null;
}

/**
Resolve the managed toolchain for an environment.
*/
export function resolveManagedToolchain(environment: NodeJS.ProcessEnv = process.env): ManagedToolchain {
    const home = environment.HOME?.trim() || homedir();
    const node = managedNode();
    const pnpm = findPnpmGlobalBinary("pnpm", home, environment);
    if (!pnpm) return { node, pnpm: null, binDirectory: null };
    const targets: Record<string, string> = { node };
    for (const tool of MANAGED_PACKAGE_MANAGER_TOOLS) {
        const binary = findPnpmGlobalBinary(tool, home, environment);
        if (binary) targets[tool] = binary;
    }
    return { node, pnpm, binDirectory: curatedDirectory(autodevRunDirectory(environment, home), targets) };
}

/**
The PATH every agent executor and Runtime-spawned Node tool runs with: the
managed toolchain first, then the caller's search path.

Without a usable curated directory only the Runtime's Node leads, so a
missing pnpm surfaces as a clear preflight problem rather than as a
provider-specific workaround.
*/
export function managedToolchainPath(environment: NodeJS.ProcessEnv): string {
    const { node, binDirectory } = resolveManagedToolchain(environment);
    const lead = binDirectory ?? path.dirname(node);
    return [...new Set([lead, ...(environment.PATH ?? "").split(path.delimiter).filter(Boolean)])].join(path.delimiter);
}
