/**
Executable lookup shared by the MCP launcher and platform lifecycle code.
This entry point exposes filesystem path checks and provider binary discovery.

Agent CLIs follow the Runtime's pinned dependency closure unless an
operator explicitly overrides the binary.
*/

import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BUNDLED_MARKETPLACE } from "./bundled-plugins.ts";
import { findExecutable, isExecutable, resolveCommandOnPath } from "./executable-path.ts";
import { runCommandSync } from "./subprocess.ts";

export {
  findExecutable,
  isExecutable,
  resolveCommandOnPath
} from "./executable-path.ts";

const NUMERIC_COLLATOR = new Intl.Collator(undefined, { numeric: true });
const OPENCLI_PACKAGE = "@jackwener/opencli";

/** Node-based vendor entry points use the same Node as the Runtime. */
export function runtimeNodePath(environment: NodeJS.ProcessEnv): string {
  return [...new Set([path.dirname(process.execPath), ...(environment.PATH ?? "").split(path.delimiter).filter(Boolean)])].join(path.delimiter);
}

/**
Find a CLI installed globally by pnpm even under launchd's minimal PATH.
PNPM_HOME can override the platform default without depending on a shell profile.
*/
export function findPnpmGlobalBinary(
  name: string,
  home = homedir(),
  environment: NodeJS.ProcessEnv = process.env
): string | null {
  const pnpmHome =
    environment.PNPM_HOME?.trim() ||
    path.join(
      home,
      process.platform === "darwin" ? "Library/pnpm" : ".local/share/pnpm"
    );
  const candidate = path.join(pnpmHome, "bin", name);
  return isExecutable(candidate) ? candidate : null;
}

const CODEX_VERSION_PATTERN = /(\d+)\.(\d+)\.(\d+)/u;

/**
The versions this process has read, keyed by the binary they came from.
*/
const codexVersionCache = new Map<
  string,
  {
    readonly mtimeMs: number;
    readonly size: number;
    readonly version: string | null;
  }
>();

function defaultCodexVersionRunner(
  file: string,
  arguments_: readonly string[]
): string {
  const result = runCommandSync(file, arguments_, {
    stdio: "pipe",
    timeoutMs: 5000,
    env: { ...process.env, PATH: runtimeNodePath(process.env) }
  });
  if (result.status !== 0)
    throw (
      result.error ??
      new Error(`command exited with status ${String(result.status)}`)
    );
  return result.stdout;
}

function probeCodexCliVersion(
  binary: string,
  run: (file: string, arguments_: readonly string[]) => string
): string | null {
  let output: string;
  try {
    output = run(binary, ["--version"]);
  } catch {
    return null;
  }
  return CODEX_VERSION_PATTERN.exec(output)?.[0] ?? null;
}

/**
The version a Codex CLI reports, or null when it does not report one.

The reading is cached against the binary's size and modification time, so
the cost is paid once per install rather than once per lookup.
*/
export function codexCliVersion(
  binary: string,
  run?: (file: string, arguments_: readonly string[]) => string
): string | null {
  if (run) return probeCodexCliVersion(binary, run);
  let stat: { mtimeMs: number; size: number } | null = null;
  try {
    stat = statSync(binary);
  } catch {
    /*
    unavailable
    */
  }
  const cached = stat ? codexVersionCache.get(binary) : undefined;
  if (
    stat &&
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    return cached.version;
  }
  const version = probeCodexCliVersion(binary, defaultCodexVersionRunner);
  if (stat) {
    codexVersionCache.set(binary, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      version
    });
  }
  return version;
}

/**
 * An agent CLI is resolved from this Runtime generation's production
 * dependency closure, never from a checkout, login-shell PATH or global
 * installation. Only an explicit operator override may select another copy.
 *
 * Use the installed package's executable entry point, not a package-manager
 * shim that could select a different Node via the caller's PATH.
 */
function managedAgentBinary(
  packageName: string,
  binName: string,
  configured: string | undefined,
  environment: NodeJS.ProcessEnv
): string | null {
  if (configured?.trim()) {
    const resolved = resolveCommandOnPath(configured.trim(), environment);
    if (resolved) return path.resolve(resolved);
    throw new Error(`${binName} CLI is not executable: ${configured}`);
  }
  const entry = findRuntimePackageBin(packageName, binName);
  return entry ? resolveCommandOnPath(entry, environment) : null;
}

export function findCodexBinary(
  environment: NodeJS.ProcessEnv = process.env
): string | null {
  return managedAgentBinary("@openai/codex", "codex", environment.CODEX_BIN, environment);
}

export function resolveCodexBinary(
  environment: NodeJS.ProcessEnv = process.env
): string {
  const binary = findCodexBinary(environment);
  if (binary) return binary;
  throw new Error("Codex CLI not found in the Runtime dependency closure; reinstall AutoDev.");
}

export function findCopilotBinary(
  environment: NodeJS.ProcessEnv = process.env
): string | null {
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

export function resolveOpencliCommand(
  environment: NodeJS.ProcessEnv = process.env
): OpencliCommand {
  const configured = environment.OPENCLI_BIN?.trim();
  if (configured) {
    const resolved = configured.includes(path.sep)
      ? configured
      : findExecutable(configured, environment.PATH ?? "");
    if (resolved && isExecutable(resolved))
      return { command: resolved, args: [] };
    throw new Error(`opencli is not executable: ${configured}`);
  }
  const entry = findOpencliPackageEntry();
  if (!entry)
    throw new Error(
      "opencli is not installed; run pnpm install --frozen-lockfile in the AutoDev checkout."
    );
  if (!existsSync(entry))
    throw new Error(`opencli entry point is missing: ${entry}`);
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
    if (existsSync(path.join(packageDirectory, "package.json")))
      return packageDirectory;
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
export function findRuntimePackageVersion(
  packageName: string,
  moduleDirectory?: string
): string | null {
  const packageDirectory = findRuntimePackageDirectory(
    packageName,
    moduleDirectory
  );
  if (!packageDirectory) return null;
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(packageDirectory, "package.json"), "utf8")
    ) as { version?: string };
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
export function findRuntimePackageBin(
  packageName: string,
  binName: string,
  moduleDirectory?: string
): string | null {
  const packageDirectory = findRuntimePackageDirectory(
    packageName,
    moduleDirectory
  );
  if (!packageDirectory) return null;
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(packageDirectory, "package.json"), "utf8")
    ) as { bin?: string | Record<string, string> };
    const bin =
      typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[binName];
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
export function resolveRuntimePackageBin(
  packageName: string,
  binName: string,
  moduleDirectory?: string
): string {
  const entry = findRuntimePackageBin(packageName, binName, moduleDirectory);
  if (!entry)
    throw new Error(
      `Runtime dependency ${packageName} (bin ${binName}) is not installed; reinstall AutoDev.`
    );
  if (!existsSync(entry))
    throw new Error(`${packageName} entry point is missing: ${entry}`);
  return entry;
}

/**
The `node_modules/.bin` directory of the dependency tree that holds
`packageName`, for a tool that spawns a sibling executable by bare name.
*/
export function runtimeBinDirectory(
  packageName: string,
  moduleDirectory?: string
): string | null {
  const packageDirectory = findRuntimePackageDirectory(
    packageName,
    moduleDirectory
  );
  if (!packageDirectory) return null;
  const segments = packageName.split("/").length;
  let nodeModules = packageDirectory;
  for (let index = 0; index < segments; index++)
    nodeModules = path.dirname(nodeModules);
  return path.join(nodeModules, ".bin");
}

/**
The same lookup without the failure, for callers that only ask whether it exists.
*/
export function findOpencliCommand(
  environment: NodeJS.ProcessEnv = process.env
): OpencliCommand | null {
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

/** The CLI version probe and ACP adapter share this package resolution. */
export function findClaudeBinary(
  environment: NodeJS.ProcessEnv = process.env
): string | null {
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
export function findAgyBinary(
  environment: NodeJS.ProcessEnv = process.env
): string | null {
  try {
    return resolveCommandOnPath(resolveAgyBinary(environment), environment);
  } catch {
    return null;
  }
}

/** MiniMax Code is a Runtime dependency, not a global installation. */
export function findMcodeBinary(
  environment: NodeJS.ProcessEnv = process.env
): string | null {
  try {
    return managedAgentBinary(
      "@minimax-ai/code",
      "mcode",
      environment.MCODE_BIN?.trim() || environment.MINIMAX_BIN,
      environment
    );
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
  const cacheRoot = path.join(
    codeHome,
    "plugins",
    "cache",
    BUNDLED_MARKETPLACE,
    "codex-app-tools"
  );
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
The CodeGraphContext CLI: `AUTODEV_CODEGRAPHCONTEXT_BIN` as given, else the
first executable on PATH, else pipx's `~/.local/bin` install.
*/
export function resolveCodeGraphContextBinary(
  environment: NodeJS.ProcessEnv = process.env
): string | null {
  const configured = environment.AUTODEV_CODEGRAPHCONTEXT_BIN;
  if (configured) return configured;
  const candidate =
    findExecutable("codegraphcontext", environment.PATH) ??
    (environment.HOME ? path.join(environment.HOME, ".local/bin/codegraphcontext") : null);
  return candidate && isExecutable(candidate) ? candidate : null;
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
export function resolveCocoIndexBinary(
  environment: NodeJS.ProcessEnv = process.env
): string | null {
  const configured = environment.AUTODEV_COCOINDEX_BIN;
  if (configured) return configured;
  const installed = environment.HOME ? path.join(environment.HOME, ".local/bin/ccc") : null;
  if (installed && isExecutable(installed)) return installed;
  return findExecutable("ccc", environment.PATH);
}
