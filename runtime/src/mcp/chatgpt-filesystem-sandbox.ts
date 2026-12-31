/**
Role-aware OS confinement for local AutoDev MCP backends served via Supergateway.
*/
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    arePathsOverlapping,
    isPathWithin,
    resolveExistingPhysicalDirectory,
    resolvePathWithExistingAncestor
} from "@simulatorlife/autodev-data/files";
import { runCommand, runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { z } from "zod";

import { ENVIRONMENT_EXAMPLE_PATTERN, ENVIRONMENT_FILE_PATTERN } from "../shared/environment-file-policy.ts";
import { findRuntimePackageDirectory } from "../shared/executables.ts";
import { isReadOnlyRole } from "../shared/execution-contract.ts";
import { resolveSkillRoots } from "../shared/skill-reads.ts";
import {
    MCP_SERVER_AUTODEV,
    MCP_SERVER_COCOINDEX,
    MCP_SERVER_CODE_GRAPH,
    MCP_SERVER_COMMANDS,
    MCP_SERVER_DELIVERY,
    MCP_SERVER_FILESYSTEM,
    MCP_SERVER_GITHUB,
    MCP_SERVER_LSP,
    MCP_SERVER_PLAYWRIGHT,
    MCP_SERVER_XACPX
} from "../shared/tool-names.ts";
import { codeGraphCacheRoot } from "./code-graph-service.ts";
import { localFilesystemReadOnlyDirectories } from "./filesystem-server.ts";

const packageName = "@modelcontextprotocol/server-filesystem";
const sandboxExecutable = "/usr/bin/sandbox-exec";
const goalPathDigestPattern = /^[a-f0-9]{64}$/u;
const pnpmVirtualStorePattern = /^(.*\/node_modules\/\.pnpm)\//u;
const manifestBinRecordSchema = z.record(z.string(), z.string());
const manifestSchema = z.object({
    bin: z.union([z.string(), manifestBinRecordSchema])
});

/**
A Seatbelt literal path rule.
*/
function sandboxLiteral(value: string): string {
    return "(literal " + JSON.stringify(value) + ")";
}

/**
A Seatbelt subpath rule.
*/
function sandboxSubtree(value: string): string {
    return "(subpath " + JSON.stringify(value) + ")";
}

export interface ExternalBackend {
    command: string;
    args: string[];
}

export interface ExternalMcpBackendOptions {
    /**
  Override whether the backend enforces read-only confinement; defaults to the assigned role's contract.
  */
    readonly readOnly?: boolean;
    /**
  The authenticated gateway surface. Only local clients get provider read roots.
  */
    readonly surface?: "local" | "external";
    /**
  Canonical AutoDev role governing this backend's capabilities.
  */
    readonly role?: string;
    /**
  Optional explicit read-only skill roots to mount on the filesystem MCP.
  */
    readonly skillRoots?: readonly string[];
    /**
  The Runtime source tree the backends run from. The ChatGPT gateway passes
  the installed `$CODEX_HOME/src`, so its backends never run the editable
  checkout the installer itself was started from. Defaults to the tree this
  module was loaded from.
  */
    readonly runtimeSource?: string;
}

const SUPPORTED_LOCAL_GATEWAY_SERVERS = new Set<string>([
    MCP_SERVER_AUTODEV,
    MCP_SERVER_FILESYSTEM,
    MCP_SERVER_LSP,
    MCP_SERVER_COCOINDEX,
    MCP_SERVER_CODE_GRAPH,
    MCP_SERVER_XACPX,
    MCP_SERVER_PLAYWRIGHT,
    MCP_SERVER_GITHUB,
    MCP_SERVER_DELIVERY,
    MCP_SERVER_COMMANDS
]);

/**
Servers whose own process needs no sandbox of the gateway's: they reach a
remote service or a browser, and do not work on the workspace's files.
*/
const LAUNCHED_AS_IS_SERVERS = new Set<string>([MCP_SERVER_PLAYWRIGHT, MCP_SERVER_GITHUB, MCP_SERVER_DELIVERY]);

export function hasExternalMcpProfile(server: string): boolean {
    return SUPPORTED_LOCAL_GATEWAY_SERVERS.has(server);
}

/**
The Runtime source tree this module was loaded from.
*/
const OWN_RUNTIME_SOURCE = path.resolve(import.meta.dirname, "..");

/**
The MCP launcher of the Runtime tree the backends run from, in its physical
form: a backend keeps running the generation it was rendered against.
*/
function resolveLauncherScript(runtimeSource: string): string {
    return realpathSync(path.join(runtimeSource, "mcp", "launcher.ts"));
}

const directNodeExecutableCache = new Map<string, string>();

function resolveDirectNodeExecutable(node: string, cwd: string): string {
    const resolved = realpathSync(node);
    if (resolved === realpathSync(process.execPath)) return resolved;
    const cached = directNodeExecutableCache.get(resolved);
    if (cached !== undefined) return cached;
    // Version-manager/package-manager shims (such as ~/Library/pnpm/bin/node)
    // re-exec the real Node binary at runtime, which Seatbelt's closed sandbox
    // blocks. Resolve the underlying Node executable before building the profile.
    // A path that cannot evaluate the JS probe falls back to itself.
    const probe = runCommandSync(resolved, ["-e", "process.stdout.write(process.execPath)"], {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
        timeoutMs: 5000
    });
    const target = probe.status === 0 ? probe.stdout.trim() : "";
    if (!target || !path.isAbsolute(target) || !existsSync(target)) return resolved;
    const physical = realpathSync(target);
    directNodeExecutableCache.set(resolved, physical);
    return physical;
}

function filesystemReadOnlyRoots(
    workspace: string,
    repositoryRoot: string,
    runtimeSource: string,
    home: string,
    codexHome: string,
    options: ExternalMcpBackendOptions
): string[] {
    const skills = options.skillRoots ?? resolveSkillRoots(repositoryRoot);
    const providerRoots = options.surface === "local" ? localFilesystemReadOnlyDirectories(runtimeSource, home, codexHome) : [];
    const roots = [...skills.filter((directory) => existsSync(directory)), ...providerRoots];
    return [...new Set(roots.map(resolvePathWithExistingAncestor))].filter((directory) => !arePathsOverlapping(directory, workspace));
}

/**
Resolve the confined launch command for a role-authorized AutoDev MCP server.

Confinement follows the assigned role's canonical execution contract (writable
roles may mutate inside the confined workspace; read-only roles remain strictly
read-only), never a blanket provider- or external-only read-only restriction.
*/
export function externalMcpBackend(
    server: string,
    repositoryRoot: string,
    workspace: string,
    node: string,
    ...[home = homedir(), codexHome = path.join(home, ".codex"), options = {}]: [
        home?: string,
        codexHome?: string,
        options?: ExternalMcpBackendOptions
    ]
): ExternalBackend {
    if (process.platform !== "darwin" || !existsSync(sandboxExecutable)) throw new Error("External MCP confinement requires macOS sandbox-exec");
    const readOnly = options.readOnly === undefined ? (options.role === undefined ? false : isReadOnlyRole(options.role)) : options.readOnly;
    const binary = resolveDirectNodeExecutable(node, workspace);
    const physicalHome = resolveExistingPhysicalDirectory(home);
    const physicalCodexHome = resolvePathWithExistingAncestor(codexHome);
    const physicalWorkspace = resolveExistingPhysicalDirectory(workspace);
    const runtimeSource = options.runtimeSource ?? OWN_RUNTIME_SOURCE;

    if (server === MCP_SERVER_FILESYSTEM) {
        return filesystemMcpBackend({
            binary,
            options,
            physicalHome,
            physicalCodexHome,
            physicalWorkspace,
            readOnly,
            repositoryRoot,
            runtimeSource
        });
    }

    const launcher = resolveLauncherScript(runtimeSource);

    if (server === MCP_SERVER_LSP) {
        return {
            command: sandboxExecutable,
            args: [
                "-p",
                workspaceCodeToolSandboxProfile({
                    workspace: physicalWorkspace,
                    home: physicalHome,
                    codexHome: physicalCodexHome,
                    writableSubpaths: readOnly ? [] : [physicalWorkspace]
                }),
                binary,
                launcher,
                MCP_SERVER_LSP
            ]
        };
    }
    if (server === MCP_SERVER_COCOINDEX) {
        return {
            command: sandboxExecutable,
            args: [
                "-p",
                workspaceCodeToolSandboxProfile({
                    workspace: physicalWorkspace,
                    home: physicalHome,
                    codexHome: physicalCodexHome,
                    // `ccc mcp` runs with COCOINDEX_CODE_DAEMON_SUPERVISED=1 and connects
                    // to the gateway-supervised host `ccc run-daemon` over Unix-socket IPC
                    // (which needs `allowUnixSockets`, not `file-write*` on ~/.cocoindex_code).
                    // Keep ~/.cocoindex_code non-writable so a workspace-confined client
                    // can never spawn or hijack a jailed daemon on the shared socket.
                    writableSubpaths: [path.join(physicalWorkspace, ".cocoindex_code")],
                    allowUnixSockets: true,
                    allowPosixIpc: true,
                    allowSysvIpc: true
                }),
                binary,
                launcher,
                MCP_SERVER_COCOINDEX
            ]
        };
    }
    if (server === MCP_SERVER_CODE_GRAPH) {
        // The code graph reads the workspace and writes only its index cache,
        // which lives in AutoDev state rather than the repository. It needs
        // no network.
        return {
            command: sandboxExecutable,
            args: [
                "-p",
                workspaceCodeToolSandboxProfile({
                    workspace: physicalWorkspace,
                    home: physicalHome,
                    codexHome: physicalCodexHome,
                    writableSubpaths: [codeGraphCacheRoot({ ...process.env, HOME: physicalHome })]
                }),
                binary,
                launcher,
                MCP_SERVER_CODE_GRAPH
            ]
        };
    }
    if (server === MCP_SERVER_AUTODEV) {
        return {
            command: sandboxExecutable,
            args: [
                "-p",
                workspaceCodeToolSandboxProfile({
                    workspace: physicalWorkspace,
                    home: physicalHome,
                    codexHome: physicalCodexHome,
                    allowUnixSockets: true,
                    allowPosixIpc: true
                }),
                binary,
                launcher,
                MCP_SERVER_AUTODEV
            ]
        };
    }
    if (server === MCP_SERVER_XACPX) {
        return {
            command: sandboxExecutable,
            args: [
                "-p",
                workspaceCodeToolSandboxProfile({
                    workspace: physicalWorkspace,
                    home: physicalHome,
                    codexHome: physicalCodexHome,
                    writableSubpaths: [path.join(physicalCodexHome, "run"), path.join(physicalHome, ".xacpx")],
                    allowUnixSockets: true,
                    allowLocalhostNetwork: true,
                    allowPosixIpc: true
                }),
                binary,
                launcher,
                MCP_SERVER_XACPX
            ]
        };
    }
    if (server === MCP_SERVER_COMMANDS) {
        // The Commands MCP server is a trusted execution broker, not a workload:
        // it runs only the installed Runtime against the operator-approved
        // catalogue, and confinement is applied once, at the boundary to
        // untrusted execution -- every command it runs starts under its own
        // mandatory Seatbelt profile (`commands-execution.ts`), and a profile
        // that cannot be applied refuses the command. It cannot itself run under
        // Seatbelt: macOS refuses `sandbox_apply` from inside any profile that
        // restricts anything, so a wrapped server could run no command at all.
        return {
            command: binary,
            args: [
                launcher,
                MCP_SERVER_COMMANDS,
                // The Runtime knows the role and the workspace; the agent never
                // supplies either.
                "--role",
                options.role ?? "default",
                "--workspace",
                physicalWorkspace
            ]
        };
    }
    if (LAUNCHED_AS_IS_SERVERS.has(server)) {
        return {
            command: binary,
            args: [launcher, server]
        };
    }
    throw new Error("No externally confined execution profile for MCP: " + server);
}

interface WorkspaceToolSandboxOptions {
    workspace: string;
    home: string;
    codexHome: string;
    writableSubpaths?: string[];
    readableEnvFiles?: string[];
    allowUnixSockets?: boolean;
    allowLocalhostNetwork?: boolean;
    allowPosixIpc?: boolean;
    allowSysvIpc?: boolean;
}

/**
The confined launch command for the filesystem MCP server.
*/
function filesystemMcpBackend(input: {
    readonly runtimeSource: string;
    readonly repositoryRoot: string;
    readonly physicalWorkspace: string;
    readonly physicalHome: string;
    readonly physicalCodexHome: string;
    readonly binary: string;
    readonly readOnly: boolean;
    readonly options: ExternalMcpBackendOptions;
}): ExternalBackend {
    // The server package comes from the dependency closure of the Runtime
    // tree the backends run from, never from the caller's checkout.
    const packageDirectory = findRuntimePackageDirectory(packageName, path.join(input.runtimeSource, "mcp"));
    if (!packageDirectory) throw new Error("Filesystem MCP package is not in the Runtime dependency tree");
    const packageRoot = realpathSync(packageDirectory);
    // The server reads its own manifest and dependencies from where they
    // physically live. pnpm's isolated layout links the package out of the
    // `node_modules/.pnpm` virtual store, which holds it and every dependency;
    // a flat closure holds them in the `node_modules` containing the package.
    const modules = pnpmVirtualStorePattern.exec(packageRoot)?.[1] ?? path.dirname(path.dirname(packageRoot));
    const manifestPath = path.join(packageRoot, "package.json");
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
    const entry = typeof manifest.bin === "string" ? manifest.bin : manifest.bin["mcp-server-filesystem"];
    if (!entry) throw new Error("Filesystem MCP executable is missing");
    const script = realpathSync(path.join(packageRoot, entry));
    const readOnlyRoots = filesystemReadOnlyRoots(
        input.physicalWorkspace,
        input.repositoryRoot,
        input.runtimeSource,
        input.physicalHome,
        input.physicalCodexHome,
        input.options
    );
    return {
        command: sandboxExecutable,
        args: [
            "-p",
            filesystemSandboxProfile(input.physicalWorkspace, modules, input.binary, {
                readOnly: input.readOnly,
                readOnlyRoots
            }),
            input.binary,
            script,
            ...(input.readOnly ? ["--read-only"] : []),
            "--confine-roots",
            ...readOnlyRoots.flatMap((directory) => ["--read-only-dir", directory]),
            "--",
            input.physicalWorkspace
        ]
    };
}

/**
Confinement profile for workspace code/orchestration servers (LSP, CocoIndex,
code-graph, XACPX): enforces role-scoped write boundaries, blocks host
secrets/tunnels/`.env*`, and blocks outbound non-local network traffic.
*/
function workspaceCodeToolSandboxProfile(options: WorkspaceToolSandboxOptions): string {
    const writeTargets = [
        ...(options.writableSubpaths ?? []).map(sandboxSubtree),
        sandboxSubtree("/private/tmp"),
        sandboxSubtree("/private/var/folders"),
        sandboxLiteral("/dev/null")
    ];
    // The gateway's bearer key and the tunnel's private profile.
    const deniedSecrets = [
        path.join(options.codexHome, "mcp-gateway"),
        path.join(options.codexHome, "chatgpt-tunnel"),
        path.join(options.home, ".ssh"),
        path.join(options.home, ".aws"),
        path.join(options.home, ".gnupg")
    ].map(sandboxSubtree);
    const rules = [
        "(version 1)",
        "(deny default)",
        '(import "dyld-support.sb")',
        "(allow process*)",
        // Seatbelt's `process*` omits signals; language server watchdogs (`kill -0`)
        // and in-sandbox daemon/child supervision require same-sandbox signaling.
        "(allow signal (target same-sandbox))",
        "(allow sysctl-read)",
        "(allow mach-lookup)",
        "(allow file-read*)",
        "(allow file-write* " + writeTargets.join(" ") + ")",
        `(deny file-read-data (regex #"${ENVIRONMENT_FILE_PATTERN}"))`,
        "(allow file-read-data (require-all " + sandboxSubtree(options.workspace) + `(regex #"${ENVIRONMENT_EXAMPLE_PATTERN}")))`,
        ...(options.readableEnvFiles ?? []).map((file) => "(allow file-read-data " + sandboxLiteral(file) + ")"),
        "(deny file-read* " + deniedSecrets.join(" ") + ")"
    ];
    if (options.allowUnixSockets) {
        rules.push("(allow network* (remote unix-socket))", "(allow network* (local unix-socket))");
    }
    if (options.allowLocalhostNetwork) {
        rules.push('(allow network* (local ip "localhost:*"))', '(allow network* (remote ip "localhost:*"))');
    }
    if (options.allowPosixIpc) {
        rules.push("(allow ipc-posix*)");
    }
    if (options.allowSysvIpc) {
        rules.push("(allow ipc-sysv*)");
    }
    return rules.join("\n");
}

interface FilesystemSandboxProfileOptions {
    /**
  When true, deny all workspace writes; when false, permit writes strictly inside `workspace`.
  */
    readonly readOnly?: boolean;
    /**
  Additional read-only roots mounted outside the workspace.
  */
    readonly readOnlyRoots?: readonly string[];
}

/**
Default deny, including all network and arbitrary host paths.
Reads are limited to the workspace, optional read-only roots, installed
runtime modules, and system libraries. Writes are denied for read-only roles
and strictly confined to `workspace` for writable roles. Never exposes `.env*`
secret files (except workspace `.env.example`) or host credentials.
*/
function filesystemSandboxProfile(workspace: string, modules: string, node: string, options: FilesystemSandboxProfileOptions = {}): string {
    const readOnly = options.readOnly ?? false;
    const roots = [workspace, ...(options.readOnlyRoots ?? []), modules, "/System", "/usr/lib", "/usr/share", "/Library/Apple/System"];
    const rules = [
        "(version 1)",
        "(deny default)",
        '(import "dyld-support.sb")',
        "(allow process-exec " + sandboxLiteral(node) + ")",
        "(allow sysctl-read)",
        "(allow mach-lookup)",
        "(allow file-read-metadata)",
        "(allow file-read* " +
            [
                ...roots.map(sandboxSubtree),
                sandboxLiteral(node),
                sandboxLiteral("/dev/null"),
                sandboxLiteral("/dev/random"),
                sandboxLiteral("/dev/urandom"),
                sandboxLiteral("/private/etc/localtime")
            ].join(" ") +
            ")",
        // Never expose local .env / .env.* secret files (including via symlinks)
        // through MCP reads; permit only .env.example inside the workspace.
        `(deny file-read-data (regex #"${ENVIRONMENT_FILE_PATTERN}"))`,
        "(allow file-read-data (require-all " + sandboxSubtree(workspace) + `(regex #"${ENVIRONMENT_EXAMPLE_PATTERN}")))`,
        "(allow file-write-data " + sandboxLiteral("/dev/null") + ")"
    ];
    if (!readOnly) {
        // Permit workspace mutations strictly inside the confined workspace, while
        // blocking writes to .env* secret files and anything outside workspace.
        rules.push(
            "(allow file-write* " + sandboxSubtree(workspace) + ")",
            `(deny file-write* (regex #"${ENVIRONMENT_FILE_PATTERN}"))`,
            "(allow file-write* (require-all " + sandboxSubtree(workspace) + `(regex #"${ENVIRONMENT_EXAMPLE_PATTERN}")))`
        );
    }
    return rules.join("\n");
}

// Compare content and existence. File timestamps fence races during a read,
// but never enter the digest, since a no-op write can replace the inode.
const GOAL_PATH_PROBE = `
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync
} from "node:fs";
import path from "node:path";

const [workspace, ...targets] = process.argv.slice(1);
const maxBytes = 4 * 1024 * 1024;
const buffer = Buffer.alloc(64 * 1024);
const digest = createHash("sha256");
const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
function observe(target) {
  let initial;
  try {
    initial = lstatSync(target, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") return "missing";
    throw error;
  }
  if (realpathSync(target) !== target) throw new Error("redirect");
  if (initial.isDirectory()) return "directory";
  if (!initial.isFile() || initial.size > maxBytes) throw new Error("unobservable");
  const signature = identity(initial);
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || identity(before) !== signature) throw new Error("changed");
    const hash = createHash("sha256");
    let size = 0;
    for (;;) {
      const read = readSync(fd, buffer);
      if (read === 0) break;
      size += read;
      if (size > maxBytes) throw new Error("byte limit");
      hash.update(buffer.subarray(0, read));
    }
    if (BigInt(size) !== before.size ||
        identity(fstatSync(fd, { bigint: true })) !== signature ||
        identity(lstatSync(target, { bigint: true })) !== signature) throw new Error("changed");
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}
try {
  for (const target of targets) {
    digest.update(JSON.stringify([path.relative(workspace, target), observe(target)]));
  }
  process.stdout.write(digest.digest("hex"));
} catch {
  process.exitCode = 1;
}
`;

export async function observeGoalFilesystemPaths(workspace: string, paths: readonly string[], signal?: AbortSignal): Promise<string | null> {
    // Without the qualified confinement mechanism there is no authorized
    // observation. Do not attempt to spawn a POSIX sandbox on another host.
    if (process.platform !== "darwin" || !existsSync(sandboxExecutable)) return null;
    const targets = paths.map((target) => path.resolve(workspace, target));
    if (targets.length === 0 || targets.some((target) => !isPathWithin(workspace, target))) {
        return null;
    }
    const node = realpathSync(process.execPath);
    const result = await runCommand(
        sandboxExecutable,
        [
            "-p",
            filesystemSandboxProfile(workspace, workspace, node, { readOnly: true }),
            node,
            "--input-type=module",
            "--eval",
            GOAL_PATH_PROBE,
            "--",
            workspace,
            ...targets
        ],
        {
            cwd: workspace,
            env: {},
            stdio: ["ignore", "pipe", "ignore"],
            timeoutMs: 2000,
            maxOutput: 1024,
            signal
        }
    );
    // A probe that failed, timed out, overflowed or was cancelled observed
    // nothing; the caller treats the paths as unobservable.
    return result.status === 0 && goalPathDigestPattern.test(result.stdout) ? result.stdout : null;
}
