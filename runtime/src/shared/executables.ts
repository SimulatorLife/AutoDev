/**
Executable lookup shared by the MCP launcher and platform lifecycle code.
This entry point exposes filesystem path checks and provider binary discovery.

Agent CLIs follow the Runtime's pinned dependency closure unless an
operator explicitly overrides the binary.
*/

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
The official GitHub MCP server release AutoDev installs: GitHub's own
`github/github-mcp-server` release archives, pinned to one version and to the
SHA-256 digest GitHub publishes for each platform's archive. Upgrading means
changing the version and every digest together.
*/
export const GITHUB_MCP_RELEASE = {
    version: "2.3.0",
    assets: {
        "darwin-arm64": { name: "github-mcp-server_Darwin_arm64.tar.gz", sha256: "dbe8322b27ab50af8e378e0ceebabb98512ac481e498bd5d239d95a8c2a8a93e" },
        "darwin-x64": { name: "github-mcp-server_Darwin_x86_64.tar.gz", sha256: "38acb7d9794fde8e0bfe808ac2e6e3c99cd5d8191b7704758da7f9e6a476edf4" },
        "linux-arm64": { name: "github-mcp-server_Linux_arm64.tar.gz", sha256: "6f79d97406ab6ac5a19f418f25ad5eca2a739f8d651d3b59595cbb90c0b8b648" },
        "linux-ia32": { name: "github-mcp-server_Linux_i386.tar.gz", sha256: "322dd3f37edc776b6c5c35da4dc997051694166b83503606c57814ebebcf6137" },
        "linux-x64": { name: "github-mcp-server_Linux_x86_64.tar.gz", sha256: "c420926e6a59bf29b18eb80c36f0f48fafb733c3c008bb1d487c294f4d3c6fd7" },
        "win32-arm64": { name: "github-mcp-server_Windows_arm64.zip", sha256: "0476af53024a9d9256737592b1e4b70cfb7bd815fd9d43cec4213b6b74856abf" },
        "win32-ia32": { name: "github-mcp-server_Windows_i386.zip", sha256: "ea2c7f8e2efca9b22ec0b97535e507aee6e53e6ca1a6d91aff16346826ad8489" },
        "win32-x64": { name: "github-mcp-server_Windows_x86_64.zip", sha256: "15b658171f82622975f9d72037c7ad1ce8a5124cd1d516925c19c908a5b646d8" }
    }
} as const satisfies { version: string; assets: Readonly<Record<string, { name: string; sha256: string }>> };

/**
Where the installer places the pinned GitHub MCP server: a directory of
AutoDev's own home named by the release version, so a different pin is a
different path and a copy from another release is never taken for this one.
*/
export function githubMcpInstallPath(
    environment: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
    version: string = GITHUB_MCP_RELEASE.version
): string {
    return path.join(
        autodevHome(environment),
        "tools",
        "github-mcp-server",
        version,
        platform === "win32" ? "github-mcp-server.exe" : "github-mcp-server"
    );
}

/**
The official GitHub MCP server (`github-mcp-server`): `AUTODEV_GITHUB_MCP_BIN`
as given, else the pinned release the installer placed in AutoDev's home.

An executable found on PATH or in a package manager's prefix is not adopted:
its version and provenance are unknown, and the installer provisions the
pinned, digest-verified release instead. An override that does not name an
executable is an error rather than a fall-through, so an operator's explicit
choice is never silently replaced with another copy.
*/
export function resolveGitHubMcpBinary(
    environment: NodeJS.ProcessEnv = process.env,
    version: string = GITHUB_MCP_RELEASE.version
): string | null {
    const configured = environment.AUTODEV_GITHUB_MCP_BIN?.trim();
    if (configured) {
        const resolved = resolveCommandOnPath(configured, environment);
        if (resolved) return path.resolve(resolved);
        throw new Error(`AUTODEV_GITHUB_MCP_BIN is not an executable path: ${configured}`);
    }
    const installed = githubMcpInstallPath(environment, process.platform, version);
    return isExecutable(installed) ? installed : null;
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
        const { chromium } = createRequire(import.meta.url)("playwright-core") as typeof PlaywrightCoreModule;
        const executable = chromium.executablePath();
        return existsSync(executable) ? executable : null;
    } catch {
        return null;
    }
}

/**
The CocoIndex Code CLI (`ccc`): `AUTODEV_COCOINDEX_BIN` as given, else
pipx's `~/.local/bin` install, else the first executable on PATH.

The install is looked for before PATH because pipx's is the copy AutoDev
installed, and it is looked for at all because the home it lives in is not
necessarily the process's own. Under a home that holds no install that path
names a file that is not there, and answering with it would report an
installed tool as missing while a working copy sits on PATH.
*/
export function resolveCocoIndexBinary(environment: NodeJS.ProcessEnv = process.env): string | null {
    const configured = environment.AUTODEV_COCOINDEX_BIN;
    if (configured) return configured;
    const installed = environment.HOME ? path.join(environment.HOME, ".local/bin/ccc") : null;
    if (installed && isExecutable(installed)) return installed;
    return findExecutable("ccc", environment.PATH);
}
