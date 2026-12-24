/**
Execute a catalogued command under a closed macOS Seatbelt profile.

This module owns two things and refuses to own a third: the confinement
profile a command runs under, and the process that runs it. It never
decides *whether* a command may run -- that is the Runtime's admission, the
execution contract and the catalogue's business -- and it never grants a
command an authority the catalogue did not declare.

A fixed command allowlist is not a sandbox. `pnpm test` runs repository
code and `pnpm install` runs package lifecycle scripts, so every descendant
is constrained independently of the command's own text.
*/
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hasModeBits } from "@simulatorlife/autodev-core";
import { arePathsOverlapping, isPathWithin, resolvePathWithExistingAncestor } from "@simulatorlife/autodev-data/files";
import { runCheckedCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { findExecutable } from "@simulatorlife/autodev-runtime/shared/executables";
import { findPnpmGlobalBinary, managedNode, pnpmHome } from "@simulatorlife/autodev-runtime/shared/managed-toolchain";

import type { SupervisedCommandProgress, SupervisedCommandStart } from "./command-supervisor.ts";
import {
    type CommandDefinition,
    commandExecutableNameSchema,
    type CommandResult,
    commandResultSchema,
    isPackageRegistryRequired
} from "./commands-catalogue.ts";
import { type GitHubPushTransport, isSafeGitBranchName, parseGitHubRepositoryIdentity } from "./commands-github-push-policy.ts";
import { REGISTRY_IDENTITY_ORIGIN, REGISTRY_PROXY_MAX_ACTIVE_REQUESTS } from "./commands-registry-proxy.ts";

const SANDBOX = "/usr/bin/sandbox-exec";
const BEARER_AUTHORIZATION_PATTERN = /^Bearer [A-Za-z0-9_-]{40,}$/u;
/**
Upper bound for detached supervisor startup and cleanup response.
*/
const SUPERVISOR_GRACE_MS = 30_000;

/**
The stable key one workspace's command scope is named by.

It is derived from the workspace's own path so that every process that
serves that workspace -- the launcher, the gateway backend, the session's
server -- agrees on the same scratch root, cache root and lease without
exchanging any identity.
*/
export function commandWorkspaceKey(workspace: string, options: { readonly allowMissing?: boolean } = {}): string {
    const physical = options.allowMissing ? resolvePathWithExistingAncestor(workspace) : directory(workspace);
    return createHash("sha256").update(physical).digest("hex").slice(0, 16);
}

export interface CommandExecutionScope {
    /**
  Canonical, independently authorized workspace.
  */
    readonly workspace: string;
    /**
  Private scratch root provisioned by the trusted Runtime, not a caller.
  */
    readonly scratch: string;
    /**
  A private, per-workspace cache root (the package store, the tool caches).
  It lives outside the workspace so a command cannot poison another
  workspace's cache, and it is writable only by this workspace's commands.
  */
    readonly cache: string;
    /**
    Broker-only durable dependency state; never admitted to a command.
    */
    readonly dependencyStateRoot?: string;
    // Set only by the broker after a previous install failed to settle successfully.
    readonly isDependencyRepair?: boolean;
    /**
  Runtime-private cache root exposed only to the trusted input observer.
  Workspace commands never receive this path.
  */
    readonly inputRevisionCacheRoot?: string;
    /**
  Only reviewed, protected toolchain roots, never agent-writable paths.
  */
    readonly toolchainRoots: readonly string[];
    /**
  Executable name to reviewed absolute executable, resolved by the operator.
  */
    readonly executables: Readonly<Record<string, string>>;
    /**
  The loopback registry proxy endpoint dependency installation is pointed
  at. Absent means dependency installation is not available at all.
  */
    readonly registryEndpoint?: string;
    /**
  One execution's loopback GitHub transport. The broker creates and destroys
  it around this command; it contains only an ephemeral client nonce.
  */
    readonly gitHubPushTransport?: GitHubPushTransport;
    /**
  The environment a command's Git commits are attributed through.

  A confined command runs with a private HOME, so Git finds no identity of
  its own and refuses to commit at all. The identity is the Runtime's own
  bounded agent identity -- the same one every other AutoDev agent path
  commits under -- so a commit made through this surface is attributable in
  exactly the same way. It travels in the environment rather than by granting
  the command read access to the operator's Git configuration, which also
  names credential helpers no confined command may reach.
  */
    readonly commitIdentityEnv?: Readonly<Record<string, string>>;
    /**
  The operator's real home directory. Only a `host_install` command sees it:
  its declared `hostWriteRoots` resolve against it, and it runs with it as
  `HOME` so the install lands in the operator's installation rather than in
  the command's private scratch. Absent means no host install can run.
  */
    readonly hostHome?: string;
    /**
  The broker's own search path, appended to a `host_install` command's PATH
  so the install finds the host tools it configures (the agent CLIs whose
  settings it projects). No other command sees it.
  */
    readonly hostSearchPath?: string;
    /**
  Host files a `host_install` command may never write even inside its
  declared roots: the Workspaces records and the broker's dependency state.
  */
    readonly protectedHostPaths?: readonly string[];
}

/**
The directories a command's executable may be resolved from.

The workspace is deliberately absent: an executable resolved out of the
workspace is a file the agent controls, and a command that runs it runs
whatever the agent last wrote there.
*/
function trustedExecutableSearchPath(environment: NodeJS.ProcessEnv, home: string): string {
    const entries = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", "/usr/local/go/bin"];
    try {
        const managedNodeDirectory = path.dirname(realpathSync(managedNode()));
        entries.push(managedNodeDirectory);
    } catch {
        // Managed node binary may be unavailable in custom synthetic test environments.
    }
    if (home && path.isAbsolute(home)) {
        entries.push(path.join(home, ".cargo", "bin"), path.join(home, ".local", "bin"), path.join(home, "go", "bin"));
    }
    const extraNodeDirectory = path.dirname(realpathSync(process.execPath));
    if (!entries.includes(extraNodeDirectory)) {
        entries.push(extraNodeDirectory);
    }
    void environment;
    return entries.join(path.delimiter);
}

export interface TrustedExecutables {
    /**
  Executable name to the absolute path it was resolved at.
  */
    readonly executables: Readonly<Record<string, string>>;
    /**
  The directories the resolved executables and their runtime live in.
  */
    readonly toolchainRoots: readonly string[];
}

/**
The binary a macOS developer-tool stub runs.

`/usr/bin/git` and its siblings are `xcrun` trampolines: at run time they
load `libxcrun` from the selected developer directory and re-exec the real
tool there. Under a confined profile that directory is unreadable, so the
stub fails before the tool starts ("unable to load libxcrun"). The real
binary is resolved here, outside the sandbox, so the confined command runs
it directly and its toolchain root is the developer directory -- not the
stub's `/usr/bin`. A name `xcrun` does not resolve inside the selected
developer directory is not a stub and stays as resolved.
*/
function developerToolBinary(name: string, resolved: string): string {
    if (process.platform !== "darwin" || path.dirname(resolved) !== "/usr/bin") return resolved;
    try {
        const options = {
            stdio: ["ignore", "pipe", "ignore"] as const,
            timeoutMs: 5000
        };
        const developer = realpathSync(runCheckedCommandSync("/usr/bin/xcode-select", ["-p"], options).trim());
        const found = realpathSync(runCheckedCommandSync("/usr/bin/xcrun", ["--find", name], options).trim());
        return isPathWithin(developer, found) ? found : resolved;
    } catch {
        return resolved;
    }
}

const FORBIDDEN_HOME_TOOLCHAIN_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".config", ".codex", ".autodev", ".cargo"]);

function resolveOptionalRealpath(target: string): string | null {
    if (!target || !path.isAbsolute(target)) return null;
    try {
        return realpathSync(target);
    } catch {
        return path.resolve(target);
    }
}

function isSafeHomeToolchainRoot(candidate: string, home: string, allowedHomeRoots: readonly string[]): boolean {
    if (candidate === path.parse(candidate).root) return false;
    if (!home || !path.isAbsolute(home)) return true;
    const resolvedHome = resolveOptionalRealpath(home) ?? path.resolve(home);
    if (candidate === resolvedHome) return false;
    if (!isPathWithin(resolvedHome, candidate)) return true;
    const relative = path.relative(resolvedHome, candidate);
    const firstSegment = relative.split(path.sep)[0];
    if (firstSegment && FORBIDDEN_HOME_TOOLCHAIN_SEGMENTS.has(firstSegment)) return false;
    return allowedHomeRoots.some((root) => isPathWithin(root, candidate));
}

function resolveAllowedHomeRoots(environment: NodeJS.ProcessEnv, home: string): { resolvedPnpmHome: string | null; allowedHomeRoots: string[] } {
    const resolvedPnpmHome = resolveOptionalRealpath(pnpmHome(environment, home));
    const allowedHomeRoots: string[] = [];
    if (resolvedPnpmHome && isSafeHomeToolchainRoot(resolvedPnpmHome, home, [resolvedPnpmHome])) {
        allowedHomeRoots.push(resolvedPnpmHome);
    }
    return { resolvedPnpmHome, allowedHomeRoots };
}

function addResolvedExecutableRoots(
    roots: Set<string>,
    executables: Readonly<Record<string, string>>,
    unresolvedSources: ReadonlyMap<string, string>,
    environment: NodeJS.ProcessEnv,
    home: string
): void {
    const { resolvedPnpmHome, allowedHomeRoots } = resolveAllowedHomeRoots(environment, home);
    const hasSafePnpmHome = resolvedPnpmHome !== null && allowedHomeRoots.includes(resolvedPnpmHome);
    for (const [name, entry] of Object.entries(executables)) {
        roots.add(path.dirname(entry));
        const parent = path.dirname(path.dirname(entry));
        // The filesystem root and raw user home / credential parents (~/.cargo)
        // are never broad toolchain roots: only grant system/package-manager
        // toolchain subtrees cleanly outside credential stores.
        if (isSafeHomeToolchainRoot(parent, home, allowedHomeRoots)) {
            roots.add(parent);
        }
        // pnpm shims and symlinks (cmd-shim -> ../global/... or .pnpm virtual
        // store links) resolve within PNPM_HOME; grant that subtree when safe.
        const source = unresolvedSources.get(name);
        if (hasSafePnpmHome && (isPathWithin(resolvedPnpmHome, entry) || (source !== undefined && isPathWithin(resolvedPnpmHome, source)))) {
            roots.add(resolvedPnpmHome);
        }
        if (!home || !path.isAbsolute(home) || (name !== "cargo" && name !== "rustc")) continue;
        const rustupToolchains = path.join(home, ".rustup", "toolchains");
        if (existsSync(rustupToolchains)) {
            roots.add(realpathSync(rustupToolchains));
        }
    }
}

/**
Resolve the executables a catalogue names, from trusted locations only.

The resolution never consults the workspace and never trusts a PATH the
workspace could influence. Missing or invalid executables are omitted, so
the affected commands fail closed at registration without preventing
independent commands from being discovered. Never substitute a different
executable for an unavailable definition.
*/
export function resolveTrustedExecutables(
    names: readonly string[],
    environment: NodeJS.ProcessEnv = process.env,
    home: string = environment.HOME?.trim() || ""
): TrustedExecutables {
    const entries: Array<[string, string]> = [];
    const unresolvedSources = new Map<string, string>();
    const roots = new Set<string>();
    const uniqueNames = new Set(names);
    const searchPath = trustedExecutableSearchPath(environment, home);
    for (const name of uniqueNames) {
        try {
            if (!commandExecutableNameSchema.safeParse(name).success) continue;
            // Node is the Runtime's own pinned binary, the one every managed
            // process and the input probe run; never a second copy elsewhere.
            const resolved = name === "node" ? managedNode() : (findPnpmGlobalBinary(name, home, environment) ?? findExecutable(name, searchPath));
            if (!resolved || !path.isAbsolute(resolved)) {
                throw new Error("Executable is unavailable.");
            }
            const executable = developerToolBinary(name, realpathSync(resolved));
            if (!statSync(executable).isFile()) {
                throw new Error("Executable is not a regular file.");
            }
            accessSync(executable, constants.X_OK);
            entries.push([name, executable]);
            unresolvedSources.set(name, resolved);
        } catch {
            // Omit an unavailable executable, not the entire role's command surface.
        }
    }
    const executables = Object.fromEntries(entries);
    addResolvedExecutableRoots(roots, executables, unresolvedSources, environment, home);
    // A package manager is a script that runs the Node binary, and the Node
    // binary a version manager installed is reached through a shim that re-execs
    // the real one. The real binary's directory has to be readable and
    // executable, or the confined command cannot start at all.
    try {
        roots.add(path.dirname(realpathSync(process.execPath)));
    } catch {
        // The running Node binary is always resolvable; a failure here only means
        // the extra root is missing.
    }
    return { executables, toolchainRoots: [...roots] };
}

function directory(value: string): string {
    if (!path.isAbsolute(value)) throw new Error("Command scope requires absolute paths.");
    const resolved = realpathSync(value);
    if (!statSync(resolved).isDirectory()) throw new Error("Command scope root is not a directory.");
    return resolved;
}

/**
Require a private root the Runtime's own commands write into.

0o077 rejects any group or other access at all. 0o300 requires that the owner
can still write and search it: a private root nobody can write into is
useless, and it is not a usable lock directory for the package manager
either, which insists on owning a directory it can create files in.
*/
function assertPrivateCommandRoot(root: string): void {
    const stat = statSync(root);
    if (hasModeBits(stat.mode, 0o077, process.platform) || (stat.mode & 0o300) !== 0o300 || (process.getuid && stat.uid !== process.getuid())) {
        throw new Error("Command scratch and cache must be private and owned by the Runtime user.");
    }
}

function subtree(value: string): string {
    return "(subpath " + JSON.stringify(value) + ")";
}

function literal(value: string): string {
    return "(literal " + JSON.stringify(value) + ")";
}

export function commandSandboxReadRoots(workspace: string, scratch: string, cache: string, toolchainRoots: readonly string[]): readonly string[] {
    return [workspace, scratch, cache, ...toolchainRoots, "/System", "/usr/lib", "/usr/share", "/usr/bin", "/bin", "/Library/Apple/System"];
}

/**
The Seatbelt profile one command runs under.

Intentionally narrower than the language-server profile: no blanket host
file reads, no Mach services, no host IPC and no general network. Every
descendant inherits the profile, so a command's own children cannot widen
it. The network entitlements are a single loopback port -- the registry
proxy -- for the commands that need it, and local IPC for commands that
declare `allowsLocalListening`.
*/
export function commandSandboxProfile(
    workspace: string,
    scratch: string,
    cache: string,
    toolchainRoots: readonly string[],
    options: {
        readonly registryPort?: number;
        readonly gitHubPushPort?: number;
        readonly readOnly?: boolean;
        /**
        pnpm owns the generated virtual store during an explicit install.
        */
        readonly pnpmDependencyInstall?: boolean;
        readonly observationCacheRoot?: string;
        /**
    The persistent cache is inaccessible to an execution-private validation.
    */
        readonly excludedCacheRoot?: string;
        /**
    Workspace-relative paths the command may neither read nor write.
    */
        readonly isolatedPaths?: readonly string[];
        /**
    Loopback TCP and Unix sockets inside `scratch` may be bound, accepted
    and connected to.
    */
        readonly allowsLocalListening?: boolean;
        /**
    Host directories a `host_install` command may write, already resolved
    to real absolute paths under the operator's home. Their presence also
    grants host-wide reads and process execution: an install builds from the
    host's toolchain. Writes, the network and the credential denies stay
    as narrow as for any command.
    */
        readonly hostRoots?: readonly string[];
        /**
    Host paths denied to writes even inside `hostRoots`.
    */
        readonly protectedHostPaths?: readonly string[];
    } = {}
): string {
    const hostRoots = options.hostRoots ?? [];
    // A host install reads its own checkout's agent configuration (`.codex/`)
    // and environment file to project them; for it, the workspace is exempt
    // from those denies exactly like its declared roots.
    const hostExempt = hostRoots.length > 0 ? [...hostRoots, workspace] : [];
    const virtualStore = path.posix.join(workspace, "node_modules", ".pnpm");
    // Packages can ship literal .env and .npmrc files. Only the canonical
    // generated virtual store of an explicit pnpm install may handle them;
    // project configuration, credential directories and Runtime state stay denied.
    const packageArtifacts = options.pnpmDependencyInstall ? [virtualStore] : [];
    const readRoots = commandSandboxReadRoots(workspace, scratch, cache, toolchainRoots);
    const observationCacheRoot = options.observationCacheRoot ? directory(options.observationCacheRoot) : undefined;
    if (observationCacheRoot) assertPrivateCommandRoot(observationCacheRoot);
    const rules = [
        "(version 1)",
        "(deny default)",
        '(import "dyld-support.sb")',
        "(allow file-read-metadata)",
        "(allow sysctl-read)",
        "(allow process-fork)",
        // A host install builds from the host's own toolchain (Xcode, the
        // system Python, native addons), so it may read and execute host
        // files; the credential denies below still apply to its reads.
        hostRoots.length > 0 ? "(allow process-exec)" : "(allow process-exec " + readRoots.map(subtree).join(" ") + ")",
        "(allow signal (target same-sandbox))",
        ...(hostRoots.length > 0 ? ["(allow file-read*)"] : []),
        "(allow file-read* " +
            [
                ...readRoots.map(subtree),
                ...(observationCacheRoot ? [subtree(observationCacheRoot)] : []),
                ...["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/private/etc/localtime"].map(literal),
                // The host's public TLS configuration and trust store. LibreSSL
                // reads openssl.cnf at initialisation, so Git and openssl fail
                // to start without it; it holds no credentials.
                subtree("/private/etc/ssl"),
                // A process's own open descriptors; reopening one grants nothing new.
                subtree("/dev/fd")
            ].join(" ") +
            ")",
        "(allow file-write* " +
            [
                ...(options.readOnly ? [] : [subtree(workspace), subtree(scratch), subtree(cache)]),
                ...hostRoots.map(subtree),
                ...(observationCacheRoot ? [subtree(observationCacheRoot)] : []),
                literal("/dev/null"),
                subtree("/dev/fd")
            ].join(" ") +
            ")",
        // Workspace files can contain secrets too. Never grant dotenv/registry
        // credentials or agent-private auth directories by virtue of the cwd.
        // The execution's own scratch is exempt: it starts empty and is private
        // to this execution, so a credential-named file there is one the
        // command made itself (a test's fixture home), never a host secret.
        // An declared host root is exempt too: an installer manages the
        // configuration files (its own `.env` included) in the roots the
        // install declares.
        String.raw`(deny file-read-data file-write* (require-all (regex #"/(\.env(\.[^/]*)?|\.npmrc)(/|$)") ` +
            "(require-not (require-any " +
            [scratch, ...hostExempt, ...packageArtifacts].map(subtree).join(" ") +
            "))))",
        String.raw`(deny file-read-data file-write* (require-all (regex #"/(\.netrc|\.git-credentials)(/|$)") ` +
            "(require-not (require-any " +
            [scratch, ...hostExempt].map(subtree).join(" ") +
            "))))",
        String.raw`(deny file-read-data file-write* (require-all (regex #"/(\.ssh|\.aws|\.gnupg|\.config/gh)(/|$)") ` +
            "(require-not " +
            subtree(scratch) +
            ")))",
        // Runtime state is denied except for the two precisely admitted,
        // private writable roots. The credential rules above still apply there.
        String.raw`(deny file-read-data file-write* (require-all (regex #"/(\.codex|\.autodev)(/|$)") ` +
            "(require-not (require-any " +
            [scratch, cache, ...(observationCacheRoot ? [observationCacheRoot] : []), ...hostExempt].map(subtree).join(" ") +
            "))))",
        "(allow file-read-data (require-all " + subtree(workspace) + String.raw` (regex #"/\.env\.example$")))`,
        ...(options.excludedCacheRoot ? ["(deny file-read-data file-write* " + subtree(options.excludedCacheRoot) + ")"] : []),
        // Declared isolation: incidental activity there is provably not an
        // input, because the command cannot see it at all.
        // Protected host files stay unwritable inside every declared root.
        ...(hostRoots.length > 0 && options.protectedHostPaths?.length
            ? ["(deny file-write* " + options.protectedHostPaths.map(subtree).join(" ") + ")"]
            : []),
        ...(options.isolatedPaths?.length
            ? [
                  "(deny file-read-data file-write* " +
                      options.isolatedPaths.map((isolatedPath) => subtree(path.posix.join(workspace, ...isolatedPath.split("/")))).join(" ") +
                      ")"
              ]
            : [])
    ];
    if (options.registryPort !== undefined && options.gitHubPushPort !== undefined) {
        throw new Error("A command may use only one broker network transport.");
    }
    const brokerPort = options.gitHubPushPort ?? options.registryPort;
    if (brokerPort !== undefined) {
        // The only reachable network peer is the trusted broker proxy, on one
        // known loopback port. Seatbelt cannot express "this host", so the
        // restriction is expressed as "this port", and the proxy is what
        // restricts the host. Seatbelt's `remote ip` filter accepts only `*` or
        // `localhost` as the host, so the loopback name is the only spelling
        // that parses.
        rules.push(`(allow network-outbound (remote ip "localhost:${brokerPort}"))`, `(allow network-inbound (remote ip "localhost:${brokerPort}"))`);
    }
    if (options.allowsLocalListening) {
        // Seatbelt's `ip` filters accept only `*` or `localhost` as the host,
        // so `localhost:*` is the narrowest loopback rule that parses. Unix
        // sockets stay inside this execution's private scratch.
        rules.push(
            '(allow network-bind network-inbound (local ip "localhost:*"))',
            '(allow network-outbound (remote ip "localhost:*"))',
            "(allow network-bind network-inbound network-outbound (local unix-socket " + subtree(scratch) + "))",
            "(allow network-outbound (remote unix-socket " + subtree(scratch) + "))"
        );
    }
    return rules.join("\n");
}

function resolveHostHome(scope: CommandExecutionScope): string {
    if (!scope.hostHome) throw new Error("Host installation requires the operator's home in the command scope.");
    const home = directory(scope.hostHome);
    if (home === path.parse(home).root) throw new Error("Host installation requires a real home directory.");
    return home;
}

/**
Resolve declared home-relative roots to absolute paths inside the home. A
root that exists must resolve, through any link, to a directory still inside
the home; one that does not exist yet is granted at its lexical path, where
the install may create it. `.` is the home itself.
*/
function resolveHostRoots(home: string, roots: readonly string[]): readonly string[] {
    return roots.map((root) => {
        if (root === ".") return home;
        const lexical = path.join(home, ...root.split("/"));
        let resolved = lexical;
        try {
            resolved = realpathSync(lexical);
            if (!statSync(resolved).isDirectory()) throw new Error("A host write root must be a directory.");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (resolved === home || !isPathWithin(home, resolved)) throw new Error("A host write root must resolve inside the operator's home.");
        return resolved;
    });
}

/**
The trusted executable is no longer present or runnable where it was
resolved when the scope was admitted. Nothing was started, so the command has
no exit status, and the caller reports a startup failure rather than an
infrastructure fault or a command that ran and failed.
*/
class CommandExecutableUnavailableError extends Error {
    constructor() {
        super("The command's trusted executable is unavailable.");
        this.name = "CommandExecutableUnavailableError";
    }
}

export interface PreparedCommand {
    readonly executable: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
}

/**
Prepare one command's confined launch, using only the independently
supplied scope.

Nothing here consults the caller's environment or working directory: the
workspace, the executables and the toolchain all come from the scope the
Runtime established. `arguments_` is the vector `resolveCommandInvocation`
produced, whose selector values it has already confined to the workspace.

`executionScratch` is the command's own `HOME`/`TMPDIR`: a fresh private
child of the scope's scratch root for a real execution, so no execution reads
another's leftovers and nothing accumulates between runs. Callers that only
need the command's identity or launchability pass the scratch root itself;
the name of a per-execution directory is not part of what a command is.
*/
/**
The loopback registry proxy's port for a command that installs packages;
undefined for any other command.
*/
function resolveRegistryPort(scope: CommandExecutionScope, definition: CommandDefinition): number | null {
    if (!isPackageRegistryRequired(definition)) return null;
    if (!scope.registryEndpoint) throw new Error("Dependency installation requires an configured package-registry boundary.");
    const endpoint = new URL(scope.registryEndpoint);
    if (
        endpoint.protocol !== "http:" ||
        endpoint.hostname !== "127.0.0.1" ||
        endpoint.username ||
        endpoint.password ||
        endpoint.pathname !== "/" ||
        endpoint.search ||
        endpoint.hash ||
        !endpoint.port
    ) {
        throw new Error("Dependency installation requires a dedicated loopback registry endpoint.");
    }
    return Number(endpoint.port);
}

/**
What a `host_install` command acts on: the operator's home, its declared
write roots there, and the broker's own search path for the host tools it
configures. Every other command gets none of them.
*/
function resolveHostInstall(
    scope: CommandExecutionScope,
    definition: CommandDefinition
): { readonly home: string; readonly roots: readonly string[]; readonly searchPath: readonly string[] } | null {
    if (definition.executionClass !== "host_install") return null;
    const home = resolveHostHome(scope);
    return {
        home,
        roots: resolveHostRoots(home, definition.hostWriteRoots ?? []),
        searchPath: (scope.hostSearchPath ?? "").split(path.delimiter).filter((entry) => path.isAbsolute(entry))
    };
}

/**
An execution-private cache belongs to the same fresh, confined directory
as HOME/TMPDIR. Explicitly deny the persistent root even if another read
allowance would otherwise cover it.
*/
function commandCacheBoundary(
    definition: Pick<CommandDefinition, "cacheScope">,
    scratch: string,
    persistentCache: string
): { readonly directory: string; readonly excludedCacheRoot?: string } {
    return definition.cacheScope === "execution" ? { directory: scratch, excludedCacheRoot: persistentCache } : { directory: persistentCache };
}

export interface GitHubPushGitInvocation {
    readonly arguments: readonly string[];
    readonly gitHubPushPort: number;
    readonly gitConfiguration: readonly (readonly [string, string])[];
}

/**
Build the only Git invocation the push broker permits. The input is the
catalogue's `push -- <branch>` tuple; URL, refspec and transport settings are
constructed from trusted broker state.
*/
export function createGitHubPushGitInvocation(
    transport: GitHubPushTransport | undefined,
    requestedArguments: readonly string[]
): GitHubPushGitInvocation {
    const branch =
        requestedArguments.length === 3 && requestedArguments[0] === "push" && requestedArguments[1] === "--" ? requestedArguments[2] : undefined;
    if (!transport || !branch || !isSafeGitBranchName(branch)) throw new Error("GitHub push transport is unavailable.");

    const identity = parseGitHubRepositoryIdentity(transport.repository.owner + "/" + transport.repository.repository);
    let endpoint: URL;
    try {
        endpoint = new URL(transport.endpoint);
    } catch {
        throw new Error("GitHub push transport is unavailable.");
    }
    if (
        !identity ||
        endpoint.protocol !== "http:" ||
        endpoint.hostname !== "127.0.0.1" ||
        endpoint.port.length === 0 ||
        endpoint.username ||
        endpoint.password ||
        endpoint.pathname !== "/" ||
        endpoint.search ||
        endpoint.hash ||
        endpoint.origin !== transport.endpoint ||
        transport.remoteUrl !== endpoint.origin + "/" + identity.owner + "/" + identity.repository + ".git" ||
        !BEARER_AUTHORIZATION_PATTERN.test(transport.clientAuthorization)
    ) {
        throw new Error("GitHub push transport is unavailable.");
    }

    return {
        arguments: [
            "--no-pager",
            "push",
            "--porcelain",
            "--no-verify",
            "--no-follow-tags",
            "--no-force",
            "--",
            transport.remoteUrl,
            "refs/heads/" + branch + ":refs/heads/" + branch
        ],
        gitHubPushPort: Number(endpoint.port),
        gitConfiguration: [
            ["core.hooksPath", "/dev/null"],
            ["core.askPass", "/usr/bin/false"],
            ["credential.helper", ""],
            ["credential.interactive", "false"],
            ["protocol.allow", "never"],
            ["protocol.http.allow", "always"],
            ["http.proxy", ""],
            ["http.followRedirects", "false"],
            ["http.saveCookies", "false"],
            ["http.extraHeader", ""],
            ["http.extraHeader", "Authorization: " + transport.clientAuthorization],
            ["push.followTags", "false"],
            ["push.recurseSubmodules", "no"],
            ["push.gpgSign", "false"],
            ["push.pushOption", ""]
        ]
    };
}

function runtimeNodeDirectories(roots: readonly string[]): string[] {
    const nodeDirectory = path.dirname(realpathSync(process.execPath));
    return roots.some((root) => isPathWithin(root, nodeDirectory)) ? [nodeDirectory] : [];
}

function hasInvalidCommandScopeRoots(scope: {
    readonly workspace: string;
    readonly scratchRoot: string;
    readonly scratch: string;
    readonly persistentCache: string;
    readonly toolchainRoots: readonly string[];
}): boolean {
    const { workspace, scratchRoot, scratch, persistentCache, toolchainRoots } = scope;
    return (
        workspace === path.parse(workspace).root ||
        scratchRoot === path.parse(scratchRoot).root ||
        persistentCache === path.parse(persistentCache).root ||
        !isPathWithin(scratchRoot, scratch) ||
        arePathsOverlapping(workspace, scratchRoot) ||
        arePathsOverlapping(workspace, persistentCache) ||
        arePathsOverlapping(scratchRoot, persistentCache) ||
        toolchainRoots.length === 0 ||
        toolchainRoots.some(
            (root) =>
                root === path.parse(root).root ||
                arePathsOverlapping(root, workspace) ||
                arePathsOverlapping(root, scratchRoot) ||
                arePathsOverlapping(root, persistentCache)
        )
    );
}

function assertIsolatedPathsDoNotRedirect(workspace: string, isolatedPaths: readonly string[]): void {
    for (const isolated of isolatedPaths) {
        const target = path.join(workspace, isolated);
        if (resolvePathWithExistingAncestor(target) !== target) {
            throw new Error("A command's isolated validation path must not redirect through a symbolic link.");
        }
    }
}

export function prepareCommand(
    scope: CommandExecutionScope,
    definition: CommandDefinition,
    arguments_: readonly string[],
    executionScratch: string
): PreparedCommand {
    if (process.platform !== "darwin") {
        throw new Error("Commands MCP requires qualified macOS process confinement.");
    }
    accessSync(SANDBOX, constants.X_OK);
    const workspace = directory(scope.workspace);
    assertIsolatedPathsDoNotRedirect(workspace, definition.isolatedPaths ?? []);
    const scratchRoot = directory(scope.scratch);
    const scratch = directory(executionScratch);
    const persistentCache = directory(scope.cache);
    const roots = scope.toolchainRoots.map(directory);
    for (const root of [scratchRoot, scratch, persistentCache]) {
        assertPrivateCommandRoot(root);
    }
    if (hasInvalidCommandScopeRoots({ workspace, scratchRoot, scratch, persistentCache, toolchainRoots: roots })) {
        throw new Error("Command scope overlaps a protected toolchain or scratch root.");
    }
    const { directory: cache, ...cacheBoundary } = commandCacheBoundary(definition, scratch, persistentCache);
    const configured = Object.hasOwn(scope.executables, definition.executable) ? scope.executables[definition.executable] : undefined;
    if (!configured || !path.isAbsolute(configured)) {
        throw new Error("Command executable is not in the trusted toolchain.");
    }
    let executable: string;
    try {
        executable = realpathSync(configured);
        if (!statSync(executable).isFile()) throw new Error("Command executable is not a file.");
        accessSync(executable, constants.X_OK);
    } catch {
        throw new CommandExecutableUnavailableError();
    }
    if (roots.every((root) => !isPathWithin(root, executable))) {
        throw new Error("Command executable is outside the trusted toolchain.");
    }
    // PATH holds only trusted executable directories, OS binaries and the
    // workspace's own tool directory. Everything else a child resolves is
    // confined by the profile.
    const binDirectories = Object.values(scope.executables).map((entry) => {
        if (!path.isAbsolute(entry)) throw new Error("Invalid trusted executable path.");
        const resolved = realpathSync(entry);
        if (roots.every((root) => !isPathWithin(root, resolved))) {
            throw new Error("Trusted executable lies outside its toolchain.");
        }
        return path.dirname(resolved);
    });
    const registryPort = resolveRegistryPort(scope, definition);
    const gitHubPush = definition.requiresGitHubPushTransport ? createGitHubPushGitInvocation(scope.gitHubPushTransport, arguments_) : null;
    const hostInstall = resolveHostInstall(scope, definition);
    const isPnpmDependencyInstall = isConfinedPnpmInstall(workspace, definition);
    // pnpm and other installed scripts may use /usr/bin/env node. Include
    // the running Runtime's Node directory when it is already admitted,
    // before workspace shims. Do not broaden the profile to discover Node.
    const runtimeNode = runtimeNodeDirectories(roots);
    const environment: Record<string, string> = {
        PATH: [
            ...new Set([
                ...runtimeNode,
                ...binDirectories,
                "/usr/bin",
                "/bin",
                path.join(workspace, "node_modules", ".bin"),
                ...(hostInstall?.searchPath ?? [])
            ])
        ].join(path.delimiter),
        // A host install acts on the operator's installation, so it runs with
        // the operator's home; every other command gets its private scratch.
        HOME: hostInstall?.home ?? scratch,
        TMPDIR: scratch,
        XDG_CACHE_HOME: path.join(cache, "xdg"),
        /**
    Where the package manager keeps the locks that coordinate the processes
    sharing a store.

    pnpm keeps those locks outside the store, in a per-user directory. On
    Unix that directory is `$XDG_RUNTIME_DIR` when the variable holds an
    absolute path to a directory the current user owns, can write to and
    search, and no other user can write to; otherwise it is `/tmp`. The
    confined command cannot write to `/tmp` -- the profile grants writes only
    inside the workspace, the scratch and the cache -- so without this the
    store lock lands in `/tmp` and every store-touching command fails with
    "Operation not permitted". The private cache satisfies the upstream
    conditions exactly, and it is the same directory that holds the store the
    lock coordinates.
    */
        XDG_RUNTIME_DIR: cache,
        LANG: "C",
        LC_ALL: "C",
        CI: "1",
        // The package manager's own settings are written separately, in the
        // namespace the package manager actually reads.
        // Git must never read the host's configuration. The operator's global
        // file names credential helpers, commit templates and aliases that point
        // outside the workspace, and the system file is host configuration. An
        // empty global configuration leaves Git with no identity of its own, so
        // the Runtime's own identity is the only one a commit can carry. A host
        // install is the exception: configuring the operator's global Git (its
        // excludes file) is part of what it installs.
        ...(hostInstall === null && { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }),
        // A host fsmonitor daemon is outside the command sandbox. Use Git's
        // ordinary index/worktree scan instead of attempting its IPC or hook.
        ...gitConfigEnvironment([["core.fsmonitor", "false"], ...(gitHubPush?.gitConfiguration ?? [])]),
        // A confined command has no terminal to answer a credential prompt on.
        GIT_TERMINAL_PROMPT: "0",
        // Inspection must not attempt optional index refreshes or other locks.
        ...(definition.concurrency === "read_only" && { GIT_OPTIONAL_LOCKS: "0" }),
        // The Runtime's own commit identity, and nothing else from the operator's
        // Git configuration.
        ...(definition.executable === "git" && definition.executionClass === "workspace_mutation" && scope.commitIdentityEnv)
    };
    return {
        executable: SANDBOX,
        args: [
            "-p",
            commandSandboxProfile(workspace, scratch, cache, roots, {
                ...(registryPort !== null && { registryPort }),
                ...(gitHubPush && { gitHubPushPort: gitHubPush.gitHubPushPort }),
                ...(definition.concurrency === "read_only" && { readOnly: true }),
                pnpmDependencyInstall: isPnpmDependencyInstall,
                ...cacheBoundary,
                ...(definition.isolatedPaths?.length && { isolatedPaths: definition.isolatedPaths }),
                ...(definition.allowsLocalListening && { allowsLocalListening: true }),
                ...(hostInstall && { hostRoots: hostInstall.roots, protectedHostPaths: scope.protectedHostPaths ?? [] }),
                ...(scope.inputRevisionCacheRoot && {
                    observationCacheRoot: scope.inputRevisionCacheRoot
                })
            }),
            executable,
            ...(gitHubPush?.arguments ?? arguments_)
        ],
        cwd: workspace,
        env: {
            ...environment,
            ...packageManagerEnvironment(definition.executable, registryPort === null ? undefined : scope.registryEndpoint),
            ...confinedDependencyEnvironment(cache, hostInstall !== null, isPnpmDependencyInstall, scope.isDependencyRepair === true)
        }
    };
}

export function gitConfigEnvironment(entries: readonly (readonly [string, string])[]): Record<string, string> {
    const environment: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
    for (const [index, [key, value]] of entries.entries()) {
        environment[`GIT_CONFIG_KEY_${index}`] = key;
        environment[`GIT_CONFIG_VALUE_${index}`] = value;
    }
    return environment;
}

function isConfinedPnpmInstall(workspace: string, definition: CommandDefinition): boolean {
    if (definition.executable !== "pnpm" || definition.executionClass !== "dependency_install") return false;
    const virtualStore = path.join(workspace, "node_modules", ".pnpm");
    if (resolvePathWithExistingAncestor(virtualStore) !== virtualStore) {
        throw new Error("The pnpm virtual store must not redirect outside its generated directory.");
    }
    return true;
}

function confinedDependencyEnvironment(cache: string, isHostInstall: boolean, isPnpmInstall: boolean, isRepair: boolean): Record<string, string> {
    if (isHostInstall) return {};
    // Keep the default store private without overriding a repository's native
    // storeDir, and require explicit installation before running checks.
    return {
        XDG_DATA_HOME: path.join(cache, "xdg-data"),
        pnpm_config_verify_deps_before_run: "error",
        // Explicit installation must check the real dependency layout even
        // when the manifest and lockfile match an earlier installation.
        ...(isPnpmInstall && { pnpm_config_optimistic_repeat_install: "false" }),
        // Only a full install following an interrupted/failed install uses
        // native repair mode; filtered installs always retain their scope.
        ...(isPnpmInstall && isRepair && { pnpm_config_force: "true" })
    };
}

/**
The environment a Node package manager reads its own settings from.

A package manager reads its own settings from its own namespace: pnpm reads
`pnpm_config_*` and ignores npm's `npm_config_*` entirely. Written only in
npm's namespace, the registry stays the public one, so the confined install
cannot reach the broker proxy. The trusted executable names the namespace the
program that runs certainly reads, and npm's is written alongside it because
it is the convention the other Node package managers follow.

The package manager never asks the broker proxy for more concurrent
requests than it relays.

The package manager must also not phone home for anything but the packages.
The private XDG data directory supplies a default store, while a workspace's
native store configuration can select a store inside the admitted checkout.
The package manager that runs is the
trusted one -- a workspace that pins a different version must not make the
install download that version and run it instead, because the operator
names an executable, not whatever it fetches at install time. That is
pnpm's own setting, so it is written in the executable's namespace alone.
*/
function packageManagerEnvironment(executable: string, proxy: string | undefined): Record<string, string> {
    const namespaces = [...new Set(["npm_config_", `${executable}_config_`])];
    const settings: Record<string, string> = {
        update_notifier: "false",
        fund: "false",
        audit: "false"
    };
    if (proxy) {
        // A registry identity that never changes, reached through the
        // broker loopback proxy: package managers key their metadata
        // caches by registry URL, so the proxy's per-start port must not be
        // part of it.
        settings.registry = `${REGISTRY_IDENTITY_ORIGIN}/`;
        settings.proxy = proxy;
        settings.noproxy = "";
        // The proxy refuses requests beyond its own limit as busy; pnpm's
        // default concurrency is higher, so a cold install would fail.
        settings.network_concurrency = String(REGISTRY_PROXY_MAX_ACTIVE_REQUESTS);
        settings.maxsockets = String(REGISTRY_PROXY_MAX_ACTIVE_REQUESTS);
    }
    const environment: Record<string, string> = {};
    for (const [setting, value] of Object.entries(settings)) {
        for (const namespace of namespaces) {
            environment[`${namespace}${setting}`] = value;
        }
    }
    if (executable !== "npm") {
        environment[`${executable}_config_manage_package_manager_versions`] = "false";
    }
    return environment;
}

/**
Run one command and report what actually happened.

The exit status is the one the process reported. A failed test is a
completed command with a nonzero status, not a transport failure, and the
result never claims a status that was not observed.

Cancellation, deadline and normal completion share descendant cleanup.
The observer retains known descendants across reparenting; an independent
process group does not itself imply an escape. The Seatbelt profile remains
inherited by every descendant.

`onStarted` receives the independent supervisor PID before command launch.
The workspace lease records it for recovery. The optional inherited
descriptor is the original protected recovery inode. `onCleanupUncertain`
tells admission to retain the guard rather than claim the workspace is idle.
*/
export async function runConfinedCommand(
    commandId: string,
    definition: CommandDefinition,
    arguments_: readonly string[],
    scope: CommandExecutionScope,
    signal: AbortSignal,
    onStarted?: (pid: number) => void,
    onCleanupUncertain?: () => void,
    recoveryDescriptor?: number,
    onProgress?: (progress: SupervisedCommandProgress) => void
): Promise<CommandResult> {
    // A recovery-enabled supervisor may never launch without the durable
    // PID registration callback. Otherwise a prepared-only guard could be
    // misinterpreted as proof that no mutation ran.
    if (recoveryDescriptor !== undefined && !onStarted) throw new Error("Command recovery requires supervisor registration.");
    if (signal.aborted) {
        return {
            commandId,
            status: "cancelled",
            exitCode: null,
            durationMs: 0,
            stdout: "",
            stderr: "",
            outputTruncated: false
        };
    }
    const started = performance.now();
    // A fresh private HOME/TMPDIR for this execution only, removed once its
    // processes are verified gone: leftovers can neither accumulate in the
    // shared scratch root nor be read by a later command.
    // A bare random name keeps TMPDIR short enough for Unix socket paths.
    const executionScratch = mkdtempSync(directory(scope.scratch) + path.sep);
    const removeExecutionScratch = (): void => rmSync(executionScratch, { recursive: true, force: true });
    let prepared: PreparedCommand;
    try {
        prepared = prepareCommand(scope, definition, arguments_, executionScratch);
    } catch (error) {
        removeExecutionScratch();
        if (!(error instanceof CommandExecutableUnavailableError)) throw error;
        return {
            commandId,
            status: "startup_failure",
            exitCode: null,
            durationMs: Math.round(performance.now() - started),
            stdout: "",
            stderr: error.message,
            outputTruncated: false
        };
    }
    if (recoveryDescriptor !== undefined && !onStarted) throw new Error("Recovery descriptor requires supervisor registration.");
    // The supervisor has a separate session and only private IPC; no agent
    // credentials, Node preload options, or workspace-controlled entrypoint.
    // Its command cannot inherit the recovery descriptor or IPC channel.
    const supervisor = fork(
        fileURLToPath(new URL("command-supervisor.ts", import.meta.url)),
        recoveryDescriptor === undefined ? [] : ["--recovery"],
        {
            detached: true,
            execArgv: [],
            cwd: path.dirname(fileURLToPath(import.meta.url)),
            env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
            stdio: ["ignore", "ignore", "pipe", "ipc", recoveryDescriptor ?? "ignore"]
        }
    );
    let supervisorStderr = "";
    supervisor.stderr?.on("data", (chunk: Buffer | string) => {
        if (supervisorStderr.length >= 1024) return;
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        supervisorStderr = (supervisorStderr + text).slice(0, 1024);
    });
    const { result: commandResult } = await new Promise<{ result: CommandResult }>((resolve) => {
        let isFinished = false;
        let isStartedCommand = false;
        let isRecordingFailed = false;
        let reply: { result: CommandResult; cleanupVerified: boolean } | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const failure = (stderr: string): CommandResult => ({
            commandId,
            status: "infrastructure_error",
            exitCode: null,
            durationMs: Math.round(performance.now() - started),
            stdout: "",
            stderr,
            outputTruncated: false
        });
        const finish = (result: CommandResult, isVerified: boolean): void => {
            if (isFinished) return;
            isFinished = true;
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            // A process that may still run keeps its scratch.
            if (isVerified) removeExecutionScratch();
            else onCleanupUncertain?.();
            resolve({ result });
        };
        const disconnect = (): void => {
            if (supervisor.connected) {
                try {
                    supervisor.disconnect();
                } catch {
                    /*
          exit handler settles
          */
                }
            }
        };
        const arm = (milliseconds: number): void => {
            if (isFinished) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                disconnect();
                // Never kill a supervisor that may still be settling descendants.
                supervisor.unref();
                finish(failure("Independent command supervision did not settle."), !isStartedCommand);
            }, milliseconds);
        };
        const cancel = (): void => {
            // A live broker needs the supervisor's actual cancellation result.
            // Disconnect only if delivery fails (or no command was submitted).
            if (isStartedCommand && supervisor.connected) {
                try {
                    supervisor.send({ type: "cancel" }, (error) => {
                        if (error) disconnect();
                    });
                } catch {
                    disconnect();
                }
            } else {
                disconnect();
            }
            arm(SUPERVISOR_GRACE_MS);
        };
        supervisor.on("error", () => {
            disconnect();
            if (isStartedCommand) {
                arm(SUPERVISOR_GRACE_MS);
            } else {
                finish(failure("Independent command supervisor failed to start."), true);
            }
        });
        supervisor.on("message", (message: unknown) => {
            if (typeof message !== "object" || message === null || !("type" in message)) return;
            if (onProgress && message.type === "progress") {
                const candidate = message as Partial<SupervisedCommandProgress>;
                if (
                    typeof candidate.elapsedMs === "number" &&
                    typeof candidate.stdoutBytes === "number" &&
                    typeof candidate.stderrBytes === "number" &&
                    typeof candidate.lastActivityAt === "string" &&
                    typeof candidate.latestOutput === "string"
                ) {
                    try {
                        onProgress(candidate as SupervisedCommandProgress);
                    } catch {
                        // Progress reporting must never affect command lifecycle.
                    }
                }
                return;
            }
            if (
                reply ||
                message.type !== "result" ||
                !("result" in message) ||
                !("cleanupVerified" in message) ||
                typeof message.cleanupVerified !== "boolean"
            )
                return;
            const parsed = commandResultSchema.safeParse(message.result);
            if (parsed.success && parsed.data.commandId === commandId)
                reply = {
                    result: parsed.data,
                    cleanupVerified: message.cleanupVerified
                };
        });
        supervisor.once("exit", (code, exitSignal) => {
            const detail = supervisorStderr.trim().replaceAll(/\s+/gu, " ").slice(0, 240);
            const exitDetail = ` (code=${code ?? "null"}, signal=${exitSignal ?? "null"}${detail ? `: ${detail}` : ""})`;
            if (code === 0 && reply) {
                finish(reply.result, reply.cleanupVerified);
            } else if (isStartedCommand) {
                finish(failure(`Independent command supervisor exited without verified settlement${exitDetail}.`), false);
            } else {
                finish(
                    isRecordingFailed
                        ? failure("Command supervisor could not be recorded in the workspace lease.")
                        : signal.aborted
                          ? { ...failure(""), status: "cancelled" }
                          : failure(`Independent command supervisor failed before launch${exitDetail}.`),
                    true
                );
            }
        });
        signal.addEventListener("abort", cancel, { once: true });
        arm(definition.timeoutMs + SUPERVISOR_GRACE_MS);
        try {
            if (supervisor.pid === undefined) return;
            // No start message can be sent until the recovery record is durable.
            onStarted?.(supervisor.pid);
        } catch {
            isRecordingFailed = true;
            disconnect();
            arm(SUPERVISOR_GRACE_MS);
            return;
        }
        if (signal.aborted) {
            cancel();
            return;
        }
        const message: SupervisedCommandStart = {
            type: "start",
            commandId,
            prepared,
            timeoutMs: definition.timeoutMs,
            recovery: recoveryDescriptor !== undefined
        };
        isStartedCommand = true;
        try {
            supervisor.send(message, (error) => {
                if (!error) {
                    return;
                }

                disconnect();
                arm(SUPERVISOR_GRACE_MS);
            });
        } catch {
            disconnect();
            arm(SUPERVISOR_GRACE_MS);
        }
    });
    return commandResult;
}
