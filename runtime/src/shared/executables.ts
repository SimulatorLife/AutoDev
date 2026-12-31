/**
Executable lookup shared by the MCP launcher and platform lifecycle code.
This entry point exposes filesystem path checks and provider binary discovery.

Agent CLIs follow the Runtime's pinned dependency closure unless an
operator explicitly overrides the binary.
*/

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { autodevHome } from "@simulatorlife/autodev-data";
import type * as PlaywrightCoreModule from "playwright-core";

import { BUNDLED_MARKETPLACE } from "./bundled-plugins.ts";
import { findExecutable, isExecutable, resolveCommandOnPath } from "./executable-path.ts";

export { findExecutable, isExecutable, resolveCommandOnPath } from "./executable-path.ts";

const NUMERIC_COLLATOR = new Intl.Collator(undefined, { numeric: true });
const OPENCLI_PACKAGE = "@jackwener/opencli";

/**
An agent CLI is resolved from this Runtime generation's production
dependency closure, never from a checkout, login-shell PATH or global
installation. Only an explicit operator override may select another copy.

Use the installed package's executable entry point, not a package-manager
shim that could select a different Node via the caller's PATH.
*/
function managedAgentBinary(packageName: string, binName: string, configured: string | undefined, environment: NodeJS.ProcessEnv): string | null {
    if (configured?.trim()) {
        const resolved = resolveCommandOnPath(configured.trim(), environment);
        if (resolved) return path.resolve(resolved);
        throw new Error(`${binName} CLI is not executable: ${configured}`);
    }
    const entry = findRuntimePackageBin(packageName, binName);
    return entry ? resolveCommandOnPath(entry, environment) : null;
}

export function findCodexBinary(environment: NodeJS.ProcessEnv = process.env): string | null {
    return managedAgentBinary("@openai/codex", "codex", environment.CODEX_BIN, environment);
}

export function resolveCodexBinary(environment: NodeJS.ProcessEnv = process.env): string {
    const binary = findCodexBinary(environment);
    if (binary) return binary;
    throw new Error("Codex CLI not found in the Runtime dependency closure; reinstall AutoDev.");
}

export function findCopilotBinary(environment: NodeJS.ProcessEnv = process.env): string | null {
    try {
        return managedAgentBinary("@github/copilot", "copilot", environment.COPILOT_BIN, environment);
    } catch {
        return null;
    }
}

/**
How to run opencli: `OPENCLI_BIN` as given, else the `@jackwener/opencli`
entry point this Runtime depends on, run with the current Node.

opencli is a package dependency of the Runtime rather than a global install,
so the bridge and the installer resolve the exact version the lockfile pins.
Its daemon is shared machine-wide on one port, and a second opencli version
started beside it reports the daemon as stale; pinning one version keeps the
bridge's CLI and the daemon it talks to in step. The launchd PATH names no
version manager's bin directory, so resolving through the module graph is
also what keeps the supervised bridge from depending on the login shell.

The package is found by walking the `node_modules` directories above this
module on every call, not through `import.meta.resolve`: Node's ESM resolver
caches what it resolved, so a long-lived bridge would keep launching the
pre-install version after `pnpm install` swaps the package symlink.
*/
export interface OpencliCommand {
    readonly command: string;
    readonly args: readonly string[];
}

export function resolveOpencliCommand(environment: NodeJS.ProcessEnv = process.env): OpencliCommand {
    const configured = environment.OPENCLI_BIN?.trim();
    if (configured) {
        const resolved = configured.includes(path.sep) ? configured : findExecutable(configured, environment.PATH ?? "");
        if (resolved && isExecutable(resolved)) return { command: resolved, args: [] };
        throw new Error(`opencli is not executable: ${configured}`);
    }
    const entry = findOpencliPackageEntry();
    if (!entry) throw new Error("opencli is not installed; run pnpm install --frozen-lockfile in the AutoDev checkout.");
    if (!existsSync(entry)) throw new Error(`opencli entry point is missing: ${entry}`);
    return { command: process.execPath, args: [entry] };
}

/**
The package's `opencli` bin, read from the installed manifest as it is now.
*/
function findOpencliPackageEntry(): string | null {
    return findRuntimePackageBin(OPENCLI_PACKAGE, "opencli");
}

/**
The directory of a package this Runtime depends on, as the `node_modules`
walk-up from this module reaches it (`<node_modules>/<packageName>`, not its
realpath).

Resolution starts at the Runtime's own module and never at a configured
repository root. An installed Runtime therefore resolves the protected
dependency closure its source generation links to, and no environment value
-- `AUTODEV_REPO_ROOT` included -- can redirect a Runtime-launched tool into
an editable checkout.
*/
export function findRuntimePackageDirectory(
    packageName: string,
    moduleDirectory: string = path.dirname(fileURLToPath(import.meta.url))
): string | null {
    let directory = moduleDirectory;
    for (;;) {
        const packageDirectory = path.join(directory, "node_modules", packageName);
        if (existsSync(path.join(packageDirectory, "package.json"))) return packageDirectory;
        const parent = path.dirname(directory);
        if (parent === directory) return null;
        directory = parent;
    }
}

/**
The version of a Runtime dependency as it is installed now, read from the
same installed manifest the bin is read from.

The installed copy is the truth about what runs: a Runtime that launches a
dependency, and the same Runtime telling a collaborator which version to
launch, must agree on one version rather than on two declarations of it.
*/
export function findRuntimePackageVersion(packageName: string, moduleDirectory?: string): string | null {
    const packageDirectory = findRuntimePackageDirectory(packageName, moduleDirectory);
    if (!packageDirectory) return null;
    try {
        const manifest = JSON.parse(readFileSync(path.join(packageDirectory, "package.json"), "utf8")) as { version?: string };
        return typeof manifest.version === "string" ? manifest.version : null;
    } catch {
        return null;
    }
}

/**
The physical entry script of a Runtime dependency's bin, read from its
installed manifest as it is now. Callers run it with the current Node, so no
package-manager shim or caller PATH entry chooses what executes. A declared
entry that was not built is returned as declared, so callers can report it
apart from a package that is not installed.
*/
export function findRuntimePackageBin(packageName: string, binName: string, moduleDirectory?: string): string | null {
    const packageDirectory = findRuntimePackageDirectory(packageName, moduleDirectory);
    if (!packageDirectory) return null;
    try {
        const manifest = JSON.parse(readFileSync(path.join(packageDirectory, "package.json"), "utf8")) as { bin?: string | Record<string, string> };
        const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[binName];
        if (!bin) return null;
        const entry = path.resolve(realpathSync(packageDirectory), bin);
        return existsSync(entry) ? realpathSync(entry) : entry;
    } catch {
        return null;
    }
}

/**
{@link findRuntimePackageBin}, failing with the package that is missing.
*/
export function resolveRuntimePackageBin(packageName: string, binName: string, moduleDirectory?: string): string {
    const entry = findRuntimePackageBin(packageName, binName, moduleDirectory);
    if (!entry) throw new Error(`Runtime dependency ${packageName} (bin ${binName}) is not installed; reinstall AutoDev.`);
    if (!existsSync(entry)) throw new Error(`${packageName} entry point is missing: ${entry}`);
    return entry;
}

/**
The `node_modules/.bin` directory of the dependency tree that holds
`packageName`, for a tool that spawns a sibling executable by bare name.
*/
export function runtimeBinDirectory(packageName: string, moduleDirectory?: string): string | null {
    const packageDirectory = findRuntimePackageDirectory(packageName, moduleDirectory);
    if (!packageDirectory) return null;
    const segments = packageName.split("/").length;
    let nodeModules = packageDirectory;
    for (let index = 0; index < segments; index++) nodeModules = path.dirname(nodeModules);
    return path.join(nodeModules, ".bin");
}

/**
The same lookup without the failure, for callers that only ask whether it exists.
*/
export function findOpencliCommand(environment: NodeJS.ProcessEnv = process.env): OpencliCommand | null {
    try {
        return resolveOpencliCommand(environment);
    } catch {
        return null;
    }
}

export interface CodexAppMcpServer {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
}

/**
The CLI version probe and ACP adapter share this package resolution.
*/
export function findClaudeBinary(environment: NodeJS.ProcessEnv = process.env): string | null {
    try {
        return managedAgentBinary("@anthropic-ai/claude-code", "claude", environment.CLAUDE_BIN, environment);
    } catch {
        return null;
    }
}

/**
The Antigravity CLI (`agy`): `AGY_CLI_PATH` as given, else the install under
`~/.local/bin`.

Resolved here for the same reason as the Claude CLI: the bridge that
spawns it and the reading of its version have to name the same file.
*/
export function resolveAgyBinary(environment: NodeJS.ProcessEnv = process.env): string {
    const configured = environment.AGY_CLI_PATH?.trim();
    if (configured) {
        const resolved = resolveCommandOnPath(configured, environment);
        if (resolved) return path.resolve(resolved);
        if (path.isAbsolute(configured)) return configured;
        throw new Error(`AGY_CLI_PATH is not an executable path: ${configured}`);
    }
    return path.join(environment.HOME?.trim() || homedir(), ".local", "bin", "agy");
}

/**
The same lookup without the failure: where the CLI is, or null when it is not there.
*/
export function findAgyBinary(environment: NodeJS.ProcessEnv = process.env): string | null {
    try {
        return resolveCommandOnPath(resolveAgyBinary(environment), environment);
    } catch {
        return null;
    }
}

/**
MiniMax Code is a Runtime dependency, not a global installation.
*/
export function findMcodeBinary(environment: NodeJS.ProcessEnv = process.env): string | null {
    try {
        return managedAgentBinary("@minimax-ai/code", "mcode", environment.MCODE_BIN?.trim() || environment.MINIMAX_BIN, environment);
    } catch {
        return null;
    }
}

/**
The Codex App tools plugin, without depending on a version that Codex
Desktop may replace on its next startup.
*/
export function findCodexAppMcpServer(
    environment: NodeJS.ProcessEnv = process.env,
    home = environment.HOME?.trim() || homedir()
): CodexAppMcpServer | null {
    const codeHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");
    const cacheRoot = path.join(codeHome, "plugins", "cache", BUNDLED_MARKETPLACE, "codex-app-tools");
    if (!existsSync(cacheRoot)) return null;
    const versions = readdirSync(cacheRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((left, right) => NUMERIC_COLLATOR.compare(right, left));
    for (const version of versions) {
        const cwd = path.join(cacheRoot, version);
        const command = path.join(cwd, "scripts", "launch_codex_app_tools_mcp");
        if (isExecutable(command) && existsSync(path.join(cwd, "server.mjs"))) {
            return { command, args: ["./server.mjs"], cwd };
        }
    }
    return null;
}

/**
One release asset: the archive name, the SHA-256 digest its publisher states for
it, and the directory inside the archive that holds the executable (the
archive root when absent).
*/
export interface PinnedReleaseAsset {
    readonly name: string;
    readonly sha256: string;
    readonly directory?: string;
}

/**
An executable AutoDev installs from its publisher's GitHub release, pinned to
one version and to the published digest of every platform archive (keyed
`<platform>-<arch>`). It is installed to
`$AUTODEV_HOME/tools/<tool>/<version>/<executable>`; `overrideEnvironment`
names the variable that selects an operator-owned executable instead.
Upgrading changes the version and every digest together.
*/
export interface PinnedRelease {
    readonly tool: string;
    readonly executable: string;
    readonly overrideEnvironment: string;
    readonly repository: string;
    readonly tagPrefix: string;
    readonly version: string;
    readonly assets: Readonly<Record<string, PinnedReleaseAsset>>;
}

/**
GitHub's official `github-mcp-server`.
*/
export const GITHUB_MCP_RELEASE: PinnedRelease = {
    tool: "github-mcp-server",
    executable: "github-mcp-server",
    overrideEnvironment: "AUTODEV_GITHUB_MCP_BIN",
    repository: "github/github-mcp-server",
    tagPrefix: "v",
    version: "2.4.1",
    assets: {
        "darwin-arm64": { name: "github-mcp-server_Darwin_arm64.tar.gz", sha256: "1828c3ceeca346ef8c27646b05266bb1a66748660b0c145203d38a7599812f70" },
        "darwin-x64": { name: "github-mcp-server_Darwin_x86_64.tar.gz", sha256: "228ddc256e4f5b7093e194a2926f1980801bc1dc1e87c2f6118b8eaed55335f8" },
        "linux-arm64": { name: "github-mcp-server_Linux_arm64.tar.gz", sha256: "dda9898e823dacf2da849406ca33387cf60636a2d93cff1dd85514620daa88dd" },
        "linux-ia32": { name: "github-mcp-server_Linux_i386.tar.gz", sha256: "be9be700ba9cec4baa84e8074654fa066c2b82e34914072ad073197be79969f1" },
        "linux-x64": { name: "github-mcp-server_Linux_x86_64.tar.gz", sha256: "0cfa5ad51b4351c33d4f8ffd81a7216a08dc30833af578d25d5df1bb8c662c17" },
        "win32-arm64": { name: "github-mcp-server_Windows_arm64.zip", sha256: "9f6a832917c337c781418643ff53ff4782dd2bc99e319c4d32c24d80f2cd5020" },
        "win32-ia32": { name: "github-mcp-server_Windows_i386.zip", sha256: "82d78c248ad4480c833ee00309afc03e6e65414abc30bf3396eba457e4f50c6c" },
        "win32-x64": { name: "github-mcp-server_Windows_x86_64.zip", sha256: "afd67ae06e307298d63335ff9621d2294e50bcdd05acf96f2437686593c87c99" }
    }
};

/**
Astral's `uv`, which provisions AutoDev's hash-locked Python environments
(CocoIndex Code and the Playtesting statistics worker) and the managed
CPython they run on. Linux uses the statically linked musl builds, which run
on glibc and musl hosts alike.
*/
export const UV_RELEASE: PinnedRelease = {
    tool: "uv",
    executable: "uv",
    overrideEnvironment: "AUTODEV_UV_BIN",
    repository: "astral-sh/uv",
    tagPrefix: "",
    version: "0.14.0",
    assets: {
        "darwin-arm64": {
            name: "uv-aarch64-apple-darwin.tar.gz",
            sha256: "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1",
            directory: "uv-aarch64-apple-darwin"
        },
        "darwin-x64": {
            name: "uv-x86_64-apple-darwin.tar.gz",
            sha256: "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45",
            directory: "uv-x86_64-apple-darwin"
        },
        "linux-arm64": {
            name: "uv-aarch64-unknown-linux-musl.tar.gz",
            sha256: "b2e6fd5c9810c7a510850c23d53b673c46c38cbdf88c20c20a4e2f2fcc6c699c",
            directory: "uv-aarch64-unknown-linux-musl"
        },
        "linux-ia32": {
            name: "uv-i686-unknown-linux-musl.tar.gz",
            sha256: "c9750f5c1d7889ee8157e430534c5a4b77d5aa0edab51c29f46a64a483b295fb",
            directory: "uv-i686-unknown-linux-musl"
        },
        "linux-x64": {
            name: "uv-x86_64-unknown-linux-musl.tar.gz",
            sha256: "faea6f7a44be208b108a0356a889cad02491e558920276c8622cf8c9d2caca08",
            directory: "uv-x86_64-unknown-linux-musl"
        },
        "win32-arm64": { name: "uv-aarch64-pc-windows-msvc.zip", sha256: "8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404" },
        "win32-ia32": { name: "uv-i686-pc-windows-msvc.zip", sha256: "47fc25bc672b9c1616e00fb3503ea22187c0d7503d1aab2d9b8d5c8db835844a" },
        "win32-x64": { name: "uv-x86_64-pc-windows-msvc.zip", sha256: "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f" }
    }
};

/**
Where AutoDev installs `release` for `platform`.
*/
export function pinnedReleaseInstallPath(
    release: PinnedRelease,
    environment: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform
): string {
    return path.join(
        autodevHome(environment),
        "tools",
        release.tool,
        release.version,
        platform === "win32" ? `${release.executable}.exe` : release.executable
    );
}

/**
The executable `release` runs as: the operator override when set (an error
when it is not executable, never a fall-through), else AutoDev's pinned
install, else null. A copy on PATH or in a package manager's prefix is never
adopted, since its version and provenance are unknown.
*/
export function resolvePinnedReleaseBinary(release: PinnedRelease, environment: NodeJS.ProcessEnv = process.env): string | null {
    const configured = environment[release.overrideEnvironment]?.trim();
    if (configured) {
        const resolved = resolveCommandOnPath(configured, environment);
        if (resolved) return path.resolve(resolved);
        throw new Error(`${release.overrideEnvironment} is not an executable path: ${configured}`);
    }
    const installed = pinnedReleaseInstallPath(release, environment);
    return isExecutable(installed) ? installed : null;
}

/**
The Chromium launcher of the pinned `playwright-core`. It is loaded when a
browser is first needed: most processes that can open one never do, and the
library is a large part of their start.
*/
export function playwrightChromium(): typeof PlaywrightCoreModule.chromium {
    return (createRequire(import.meta.url)("playwright-core") as typeof PlaywrightCoreModule).chromium;
}

/**
The Chromium build the Runtime's pinned `playwright-core` launches, or null
when that exact revision is not installed.

Visual playtesting and the Console's browser acceptance both drive this
build, and a Playwright upgrade moves it to a new revision: a browser left
from an earlier revision is not this one, so it is never adopted in its
place. `playwright-core` is loaded on first use, so the many importers of
this module that never ask about a browser do not load it.
*/
export function resolvePlaywrightChromium(): string | null {
    try {
        const executable = playwrightChromium().executablePath();
        return existsSync(executable) ? executable : null;
    } catch {
        return null;
    }
}

/**
The Chromium build the pinned Playwright MCP package launches, or null when
that exact revision is not installed. Resolve Playwright from the MCP CLI's
package tree so the installer and launcher use the same package version.
*/
export function resolvePlaywrightMcpChromium(): string | null {
    try {
        const cli = resolveRuntimePackageBin("@playwright/mcp", "playwright-mcp");
        const { chromium } = createRequire(cli)("playwright-core") as typeof PlaywrightCoreModule;
        const executable = chromium.executablePath();
        return existsSync(executable) ? executable : null;
    } catch {
        return null;
    }
}

/**
The uv settings every AutoDev Python environment runs with: CPython comes only
from uv's managed builds, installed under `$AUTODEV_HOME/tools/python`, and
user and project uv configuration files are ignored, so no host interpreter or
operator setting changes what runs.
*/
export interface ManagedPythonEnvironment {
    readonly UV_PYTHON_INSTALL_DIR: string;
    readonly UV_PYTHON_PREFERENCE: "only-managed";
    readonly UV_NO_CONFIG: "1";
}

export function managedPythonEnvironment(environment: NodeJS.ProcessEnv = process.env): ManagedPythonEnvironment {
    return {
        UV_PYTHON_INSTALL_DIR: path.join(autodevHome(environment), "tools", "python"),
        UV_PYTHON_PREFERENCE: "only-managed",
        UV_NO_CONFIG: "1"
    };
}

/**
The Runtime-owned Python project that pins CocoIndex Code: `pyproject.toml`
declares the exact release and `uv.lock` the hash of every package in its
closure.
*/
export const COCOINDEX_PROJECT_DIRECTORY = path.join(import.meta.dirname, "cocoindex-code");
const PINNED_COCOINDEX_VERSION_PATTERN = /"cocoindex-code\[full\]==([^"]+)"/u;

/**
The CocoIndex Code release `pyproject.toml` pins, read from its exact
`cocoindex-code[full]==<version>` requirement.
*/
export function pinnedCocoIndexVersion(): string {
    const manifest = readFileSync(path.join(COCOINDEX_PROJECT_DIRECTORY, "pyproject.toml"), "utf8");
    const version = PINNED_COCOINDEX_VERSION_PATTERN.exec(manifest)?.[1];
    if (!version) throw new Error("CocoIndex Code pyproject.toml declares no exact cocoindex-code[full] release");
    return version;
}

/**
The virtual environment AutoDev syncs CocoIndex Code into: one directory per
lockfile digest under `$AUTODEV_HOME/tools/cocoindex-code/`, so a changed lock
gets a fresh environment and never mutates the one a running server uses.
*/
export function cocoIndexEnvironmentDirectory(environment: NodeJS.ProcessEnv = process.env): string {
    const digest = createHash("sha256")
        .update(readFileSync(path.join(COCOINDEX_PROJECT_DIRECTORY, "uv.lock")))
        .digest("hex")
        .slice(0, 16);
    return path.join(autodevHome(environment), "tools", "cocoindex-code", digest);
}

/**
`ccc` inside {@link cocoIndexEnvironmentDirectory}.
*/
export function cocoIndexInstallPath(environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
    const directory = cocoIndexEnvironmentDirectory(environment);
    return platform === "win32" ? path.join(directory, "Scripts", "ccc.exe") : path.join(directory, "bin", "ccc");
}

/**
The CocoIndex Code CLI (`ccc`): `AUTODEV_COCOINDEX_BIN` as given, else the
hash-locked environment AutoDev installed, else null. A `ccc` on PATH (a pipx
install, for one) is never adopted, since its closure is not the locked one.
*/
export function resolveCocoIndexBinary(environment: NodeJS.ProcessEnv = process.env): string | null {
    const configured = environment.AUTODEV_COCOINDEX_BIN?.trim();
    if (configured) return configured;
    const installed = cocoIndexInstallPath(environment);
    return isExecutable(installed) ? installed : null;
}
