import { spawn, type SpawnOptions } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import type { ConsumerLanguageServer } from "@simulatorlife/autodev-core";
import { loadEffectiveConsumerConfig } from "@simulatorlife/autodev-data";
import {
    arePathsOverlapping,
    isPathWithin,
    resolveExistingPhysicalDirectory,
    resolvePathWithExistingAncestor
} from "@simulatorlife/autodev-data/files";
import { runCommandSync } from "@simulatorlife/autodev-data/subprocess";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import {
    GITHUB_MCP_RELEASE,
    isExecutable,
    resolveCocoIndexBinary,
    resolvePinnedReleaseBinary,
    resolveRuntimePackageBin,
    runtimeBinDirectory
} from "@simulatorlife/autodev-runtime/shared/executables";
import { declaredDelegatedRoleNames } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";
import { type KeychainDependencies, readRuntimeSecret } from "@simulatorlife/autodev-runtime/shared/runtime-secrets";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";
import { resolveSkillRoots } from "@simulatorlife/autodev-runtime/shared/skill-reads";
import {
    MCP_FILESYSTEM_READ_ONLY_ENV,
    MCP_FILESYSTEM_WORKSPACE_ONLY_ENV,
    MCP_SERVER_AUTODEV,
    MCP_SERVER_CODE_GRAPH,
    MCP_SERVER_COMMANDS,
    MCP_SERVER_DELIVERY,
    MCP_SERVER_FILESYSTEM,
    MCP_SERVER_GITHUB,
    MCP_SERVER_PLAYTEST,
    MCP_SERVER_XACPX
} from "@simulatorlife/autodev-runtime/shared/tool-names";

import { resolveXacpxPublicSocketPath } from "../shared/xacpx-socket-path.ts";
import { withXacpxLaunchEnvironment } from "../xacpx/mcp-launch-environment.ts";
import { localFilesystemReadOnlyDirectories } from "./filesystem-server.ts";

/**
The Runtime source directory this launcher module belongs to.
*/
const RUNTIME_SOURCE_DIRECTORY = path.resolve(import.meta.dirname, "..");

export type McpName =
    | "lsp"
    | "playwright"
    | "cocoindex-code"
    | typeof MCP_SERVER_AUTODEV
    | typeof MCP_SERVER_CODE_GRAPH
    | typeof MCP_SERVER_COMMANDS
    | typeof MCP_SERVER_DELIVERY
    | typeof MCP_SERVER_FILESYSTEM
    | typeof MCP_SERVER_GITHUB
    | typeof MCP_SERVER_PLAYTEST
    | typeof MCP_SERVER_XACPX;
/**
The GitHub MCP server's toolsets: the server's own default set, named
explicitly so a release that changes its default cannot widen or narrow the
surface AutoDev grants. They carry the repository, issue, pull request and
user tools the `github` server has always offered, plus the identity read
(`get_me`) the `context` toolset adds.
*/
export const GITHUB_MCP_TOOLSETS = ["context", "repos", "issues", "pull_requests", "users"] as const;

/**
The runtime secret holding the token the GitHub MCP server acts with.
*/
export const GITHUB_MCP_TOKEN_SECRET = "AUTODEV_GITHUB_TOKEN";

/**
Environment variables the GitHub MCP server reads to choose its tools or its
credential. Any inherited copy is dropped: `GITHUB_TOOLSETS` takes
precedence over `--toolsets`, so an inherited value would replace the granted
surface, and the token is supplied only from the runtime secret.
*/
const GITHUB_MCP_CONTROLLED_ENVIRONMENT = [
    "GITHUB_TOOLSETS",
    "GITHUB_TOOLS",
    "GITHUB_READ_ONLY",
    "GITHUB_PERSONAL_ACCESS_TOKEN",
    GITHUB_MCP_TOKEN_SECRET
];

/**
The runtime secrets a server's launch refuses to start without. A gateway
that offers a server checks these first, so an unconfigured optional server
is left out instead of failing discovery for every other server.
*/
export function requiredLaunchSecretNames(server: string): readonly string[] {
    return server === MCP_SERVER_GITHUB ? [GITHUB_MCP_TOKEN_SECRET] : [];
}

/**
Resolve only the credentials declared by this local backend in the trusted gateway.
*/
export function localMcpCredentialEnvironment(
    server: string,
    environment: NodeJS.ProcessEnv,
    dependencies: KeychainDependencies = {}
): Record<string, string> {
    return Object.fromEntries(
        requiredLaunchSecretNames(server).map((name) => {
            const value = readRuntimeSecret(name, environment, dependencies);
            if (!value) throw new Error(`AutoDev MCP server ${server} needs ${name} in the runtime secrets`);
            return [name, value];
        })
    );
}

/**
The environment the GitHub MCP server runs with: the launcher's own, without
any inherited tool or credential selection, plus the token from the runtime
secret as the one variable the server reads it from.

A missing token fails closed. There is no `gh auth` or OAuth fallback, so the
server never acts with a credential the operator did not give AutoDev.
*/
export function githubMcpEnvironment(environment: NodeJS.ProcessEnv, dependencies: KeychainDependencies = {}): NodeJS.ProcessEnv {
    const token = readRuntimeSecret(GITHUB_MCP_TOKEN_SECRET, environment, dependencies);
    if (!token) throw new Error(`AutoDev GitHub MCP server needs ${GITHUB_MCP_TOKEN_SECRET} in the runtime secrets; it will not start without it`);
    const child: NodeJS.ProcessEnv = { ...environment };
    for (const name of GITHUB_MCP_CONTROLLED_ENVIRONMENT) delete child[name];
    child.GITHUB_PERSONAL_ACCESS_TOKEN = token;
    return child;
}

/**
`pathPrepend` holds directories the server needs ahead of the caller's PATH.
lsp-mcp-server spawns its language servers (`typescript-language-server`,
`pyright-langserver`) by bare name, and the environment Codex starts MCP
servers in does not carry AutoDev's `node_modules/.bin`: without it every
request fails with ENOENT and lsp-mcp-server exits, which Codex reports as
"Transport closed".

Servers start in the workspace, except lsp-mcp-server: it reads its
configuration from its working directory before any other location, so it
starts in {@link LSP_MCP_CONFIG_DIRECTORY} or the composed directory
`lspMcpWorkingDirectory` gives. AutoDev's server selection applies, and a
workspace's own `.lsp-mcp.json` cannot choose the commands the server spawns.
*/
export interface McpCommand {
    binary: string;
    args: string[];
    pathPrepend: string[];
}

/**
The Runtime-owned directory the LSP MCP server starts in. Its `lsp-mcp.json`
replaces the server's own `pylsp` default for Python with the pinned Pyright
language server, which needs no Python interpreter to run. The directory is
read-only Runtime source, so confined launches need no write access for it.
*/
export const LSP_MCP_CONFIG_DIRECTORY = path.join(import.meta.dirname, "lsp-mcp");

const LSP_MCP_CONFIG_FILE = "lsp-mcp.json";

/**
The LSP MCP configuration with the operator's language servers from
`consumer.json` (`lsp.servers`, already validated there) added to the Runtime's
own. The consumer schema refuses ids of servers AutoDev provisions, so an
operator server only ever adds a language.
*/
export function composeLspMcpConfig(operatorServers: readonly ConsumerLanguageServer[]): { readonly servers: readonly object[] } {
    const runtime = JSON.parse(readFileSync(path.join(LSP_MCP_CONFIG_DIRECTORY, LSP_MCP_CONFIG_FILE), "utf8")) as { servers: object[] };
    return { ...runtime, servers: [...runtime.servers, ...operatorServers] };
}

/**
The directory the LSP MCP server starts in, and how to release it. With no
operator language servers it is the read-only Runtime directory. Otherwise the
composed configuration is written to a private temporary directory (writable
in confined launches) that is removed when the server exits.
*/
export function lspMcpWorkingDirectory(environment: NodeJS.ProcessEnv): { readonly cwd: string; readonly release: () => void } {
    const operatorServers = loadEffectiveConsumerConfig({ environment }).lsp.servers;
    if (operatorServers.length === 0) return { cwd: LSP_MCP_CONFIG_DIRECTORY, release: () => {} };
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-lsp-mcp-"));
    writeFileSync(path.join(directory, LSP_MCP_CONFIG_FILE), `${JSON.stringify(composeLspMcpConfig(operatorServers))}\n`, { mode: 0o600 });
    return { cwd: directory, release: () => rmSync(directory, { recursive: true, force: true }) };
}

/**
The command an MCP server runs, and the tools it is resolved from.

The tool is resolved from the launcher's own environment, so the home that
holds the user's install is the one the server runs with. A bridge that
isolates HOME -- the Antigravity bridge runs its CLI under a temporary one --
has to tell the servers it starts the user's own home, or the launcher looks
for `ccc` in a home that does not hold it and reports it as missing.
*/
/**
The command a locally installed MCP binary runs, or the failure that names
the missing binary.
*/
function resolveBinaryMcpCommand(binary: string | null, missing: string, arguments_: string[]): McpCommand {
    if (!binary) throw new Error(missing);
    return { binary, args: arguments_, pathPrepend: [] };
}

/**
The command the XACPX MCP server runs, with the coordinator session and the
workspace the environment names.
*/
function resolveXacpxMcpCommand(environment: NodeJS.ProcessEnv, node: string, nodeBin: string): McpCommand {
    const arguments_ = [resolveRuntimePackageBin("@ganglion/xacpx", "xacpx"), "mcp-stdio"];
    const coordinatorSession = environment.AUTODEV_XACPX_COORDINATOR_SESSION?.trim();
    if (coordinatorSession) arguments_.push("--coordinator-session", coordinatorSession);
    const xacpxWorkspace = environment.AUTODEV_XACPX_WORKSPACE?.trim();
    if (xacpxWorkspace) arguments_.push("--workspace", xacpxWorkspace);
    const acpBins = runtimeBinDirectory("@ganglion/xacpx");
    return {
        binary: node,
        args: arguments_,
        pathPrepend: [...(acpBins ? [acpBins] : []), nodeBin]
    };
}

export function resolveMcpCommand(name: string, environment: NodeJS.ProcessEnv = process.env): McpCommand {
    const tool = name as McpName;
    // Every Node-based server runs from the Runtime's own dependency tree with
    // the current Node: the walk starts at this module, so an installed Runtime
    // runs its protected closure and no configured root or caller PATH can swap
    // the executable for one from an editable checkout.
    const node = process.execPath;
    const nodeBin = path.dirname(node);
    if (tool === "lsp") {
        const languageServers = [
            ...new Set(["typescript-language-server", "pyright"].flatMap((packageName) => runtimeBinDirectory(packageName) ?? []))
        ];
        return {
            binary: node,
            args: [resolveRuntimePackageBin("lsp-mcp-server", "lsp-mcp-server")],
            pathPrepend: [...languageServers, nodeBin]
        };
    }
    if (tool === "playwright")
        return {
            binary: node,
            args: [
                resolveRuntimePackageBin("@playwright/mcp", "playwright-mcp"),
                ...(environment.AUTODEV_PLAYWRIGHT_HEADED === "1" ? [] : ["--headless"]),
                "--no-sandbox",
                "--isolated"
            ],
            pathPrepend: []
        };
    if (tool === MCP_SERVER_FILESYSTEM)
        // `runMcp` supplies the workspace and any local read roots. A read-only
        // role's server lists only the tools that cannot change the filesystem.
        return {
            binary: node,
            args: [
                resolveRuntimePackageBin("@modelcontextprotocol/server-filesystem", "mcp-server-filesystem"),
                ...(environment[MCP_FILESYSTEM_READ_ONLY_ENV] === "1" ? ["--read-only"] : [])
            ],
            pathPrepend: [nodeBin]
        };
    if (tool === "cocoindex-code") {
        return resolveBinaryMcpCommand(
            resolveCocoIndexBinary(environment),
            "AutoDev CocoIndex Code environment is missing; run the AutoDev installer or set AUTODEV_COCOINDEX_BIN",
            ["mcp"]
        );
    }
    if (tool === MCP_SERVER_GITHUB) {
        return resolveBinaryMcpCommand(
            resolvePinnedReleaseBinary(GITHUB_MCP_RELEASE, environment),
            "AutoDev GitHub MCP server is missing; run the AutoDev installer or set AUTODEV_GITHUB_MCP_BIN",
            ["stdio", "--toolsets", GITHUB_MCP_TOOLSETS.join(",")]
        );
    }
    if (tool === MCP_SERVER_XACPX) {
        return resolveXacpxMcpCommand(environment, node, nodeBin);
    }
    if (tool === MCP_SERVER_AUTODEV) {
        return {
            binary: node,
            args: [path.join(RUNTIME_SOURCE_DIRECTORY, "mcp/autodev-main.ts")],
            pathPrepend: [nodeBin]
        };
    }
    if (tool === MCP_SERVER_CODE_GRAPH) {
        return {
            binary: node,
            args: [path.join(RUNTIME_SOURCE_DIRECTORY, "mcp/code-graph-main.ts")],
            pathPrepend: [nodeBin]
        };
    }
    if (tool === MCP_SERVER_DELIVERY) {
        return {
            binary: node,
            args: [path.join(RUNTIME_SOURCE_DIRECTORY, "mcp/delivery-main.ts")],
            pathPrepend: [nodeBin]
        };
    }
    if (tool === MCP_SERVER_COMMANDS) {
        // Runtime-owned servers are this launcher's own sibling modules, so the
        // code that runs is the tree the launcher itself was loaded from.
        return {
            binary: node,
            args: [path.join(RUNTIME_SOURCE_DIRECTORY, "mcp/commands-main.ts")],
            pathPrepend: [nodeBin]
        };
    }
    if (tool === MCP_SERVER_PLAYTEST || tool === "playtest") {
        return {
            binary: node,
            args: [path.join(RUNTIME_SOURCE_DIRECTORY, "playtesting/mcp-main.ts")],
            pathPrepend: []
        };
    }
    throw new Error(`unsupported AutoDev MCP: ${name || "<missing>"}`);
}

/**
The directories a local `filesystem` server may touch: the workspace,
skill roots, and provider directories declared in the permission policy.

Skills are instructions the model reads, and the user-level ones live
outside any workspace (`~/.agents/skills`, `~/.codex/skills`), so the one
file surface has to reach them to read a skill at all. They are given with
`--read-only-dir`: a turn reads a skill, it does not rewrite the user's
catalogue. A root inside the workspace is left to the workspace, so a
repository's own skills stay as editable as the rest of it.

`--confine-roots` keeps an MCP client's Roots from replacing these
directories: a client that sends its own roots can narrow them, never widen
them past the workspace.
*/
export function filesystemDirectoryArguments(workspace: string, repositoryRoot: string, home = homedir(), codexHome?: string): string[] {
    const root = resolveExistingPhysicalDirectory(workspace);
    const readOnly = [
        ...new Set([
            ...resolveSkillRoots(repositoryRoot).map(resolvePathWithExistingAncestor),
            ...localFilesystemReadOnlyDirectories(RUNTIME_SOURCE_DIRECTORY, home, codexHome)
        ])
    ].filter((directory) => !arePathsOverlapping(directory, root));
    return ["--confine-roots", ...readOnly.flatMap((directory) => ["--read-only-dir", directory]), "--", root];
}

/**
The directory an MCP server runs in. `ccc mcp` binds its index to the nearest
ancestor holding `.cocoindex_code` and refuses to start without one, so a
caller that starts servers from its own process directory leaves
cocoindex-code with no project and no workspace to bind to. Callers that know
the active workspace say so through `AUTODEV_MCP_WORKSPACE`; without it the
caller's own directory stays authoritative.
*/
export function resolveMcpWorkspace(environment: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
    const configured = environment.AUTODEV_MCP_WORKSPACE?.trim();
    if (!configured) return cwd;
    if (!path.isAbsolute(configured)) throw new Error(`AUTODEV_MCP_WORKSPACE must be an absolute path; got "${configured}"`);
    const workspace = path.resolve(configured);
    if (!existsSync(workspace)) throw new Error(`AUTODEV_MCP_WORKSPACE does not exist: ${workspace}`);
    return workspace;
}

/**
The nearest ancestor of `startDirectory` that holds a cocoindex project, or null
when the directory sits outside every initialized cocoindex project.

A project is marked by `.cocoindex_code/settings.yml`, not by the directory
alone: `~/.cocoindex_code/` is ccc's user-level directory (its
`global_settings.yml` and daemon socket), so a walk that stopped at any
`.cocoindex_code` directory took the home directory for a project from every
workspace under it, skipped initialization, and left `ccc mcp` exiting with
"Not in an initialized project directory". The launcher follows the same
physical ancestors and looks for the same marker as `ccc mcp`.
*/
export function findCocoindexProjectRoot(startDirectory: string): string | null {
    let directory: string;
    try {
        directory = resolveExistingPhysicalDirectory(startDirectory);
    } catch {
        return null;
    }
    for (;;) {
        if (existsSync(path.join(directory, ".cocoindex_code", "settings.yml"))) return directory;
        const parent = path.dirname(directory);
        if (parent === directory) return null;
        directory = parent;
    }
}

/**
The directory `ccc init` should run in to give `workspace` a project.

`ccc init` refuses to initialize below a directory that already carries a
project marker -- a `.git` directory or a project's settings, looked for
strictly below the home directory -- and ccc's own auto-init anchors at that
marker, so a workspace inside a repository initializes the repository's root.
Without a marker the workspace itself is the project. The home directory,
its ancestors and the filesystem root are never a project: initializing one
would index everything beneath it, so a server started there is refused
rather than bound to the wrong tree.
*/
export function resolveCocoindexInitRoot(workspace: string, home: string = homedir()): string {
    const resolvedHome = resolveExistingPhysicalDirectory(home);
    let root = resolveExistingPhysicalDirectory(workspace);
    for (let directory = root; directory !== resolvedHome;) {
        const parent = path.dirname(directory);
        if (parent === directory) break;
        if (existsSync(path.join(directory, ".cocoindex_code", "settings.yml")) || existsSync(path.join(directory, ".git"))) {
            root = directory;
            break;
        }
        directory = parent;
    }
    const coversHome = isPathWithin(root, resolvedHome);
    if (coversHome || path.dirname(root) === root)
        throw new Error(
            `AutoDev cocoindex-code will not index ${root}: it is the home directory, one of its ancestors or the filesystem root. Start the server inside a project workspace or point AUTODEV_MCP_WORKSPACE at one.`
        );
    return root;
}

/**
Run one AutoDev MCP server. `serverArguments` are the arguments the launcher's
caller supplied after the server name -- the trusted renderer that wrote the
launch command (the ChatGPT gateway passes the Commands MCP its role and
workspace this way); they are passed to the server unchanged.
*/
export function runMcp(
    name: string,
    repositoryRoot: string,
    environment: NodeJS.ProcessEnv = process.env,
    serverArguments: readonly string[] = []
): Promise<number> {
    return Promise.try(() => {
        const workspace = resolveMcpWorkspace(environment);
        if (name !== MCP_SERVER_XACPX) return runMcpCommand(name, repositoryRoot, workspace, environment, serverArguments);
        return withXacpxLaunchEnvironment(
            workspace,
            {
                ...environment,
                XACPX_ORCHESTRATION_SOCKET: resolveXacpxPublicSocketPath(undefined, environment)
            },
            declaredDelegatedRoleNames(),
            (launchEnvironment) => runMcpCommand(name, repositoryRoot, workspace, launchEnvironment, serverArguments)
        );
    });
}

async function runMcpCommand(
    name: string,
    repositoryRoot: string,
    workspace: string,
    environment: NodeJS.ProcessEnv,
    serverArguments: readonly string[]
): Promise<number> {
    const command = resolveMcpCommand(name, environment);
    if (!isExecutable(command.binary)) throw new Error(`AutoDev MCP binary is missing or not executable: ${command.binary}`);
    const serverEnvironment =
        name === MCP_SERVER_GITHUB
            ? githubMcpEnvironment(environment)
            : name === "lsp"
              ? { ...environment, AUTODEV_MCP_WORKSPACE: resolveExistingPhysicalDirectory(workspace) }
              : environment;
    const childEnvironment =
        command.pathPrepend.length > 0
            ? {
                  ...serverEnvironment,
                  PATH: [...command.pathPrepend, serverEnvironment.PATH ?? ""].filter(Boolean).join(path.delimiter)
              }
            : serverEnvironment;
    if (name === "cocoindex-code" && !findCocoindexProjectRoot(workspace)) {
        runCommandSync(command.binary, ["init"], {
            cwd: resolveCocoindexInitRoot(workspace, environment.HOME || homedir()),
            env: environment,
            stdio: ["ignore", "ignore", "inherit"]
        });
        if (!findCocoindexProjectRoot(workspace))
            throw new Error(
                `AutoDev cocoindex-code has no project under ${workspace}; run \`ccc init\` there or point AUTODEV_MCP_WORKSPACE at an initialized project directory.`
            );
    }
    const arguments_ = [
        ...command.args,
        ...serverArguments,
        ...(name === MCP_SERVER_FILESYSTEM
            ? environment[MCP_FILESYSTEM_WORKSPACE_ONLY_ENV] === "1"
                ? ["--confine-roots", "--", resolveExistingPhysicalDirectory(workspace)]
                : filesystemDirectoryArguments(workspace, repositoryRoot, environment.HOME || homedir(), environment.CODEX_HOME)
            : [])
    ];
    const lspDirectory = name === "lsp" ? lspMcpWorkingDirectory(environment) : undefined;
    const options = {
        cwd: lspDirectory?.cwd ?? workspace,
        env: childEnvironment,
        stdio: "inherit" as const
    };
    try {
        return await runOwnedServer(command.binary, arguments_, options);
    } finally {
        lspDirectory?.release();
    }
}

/**
Signals the launcher passes on to the server it runs. An MCP client stops a
stdio server by signalling the process it started -- the MCP SDK sends SIGTERM
two seconds after closing stdin -- and that process is this launcher, not the
server.
*/
const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

/**
Run an MCP server as a direct child for the client's whole session, on the
inherited stdio, and resolve with its exit status.

The launcher stays alive and owns the child: every forwarded signal it
receives goes to the server, which then stops the processes it owns (for
lsp-mcp-server, its language servers). A launcher that blocked in `spawnSync`
instead died on the signal and left the server running under PID 1. Staying
alive until the child closes also lets XACPX dispose its private launch
configuration after the server exits.
*/
function runOwnedServer(binary: string, arguments_: readonly string[], options: SpawnOptions): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        const child = spawn(binary, arguments_, options);
        const forwarders = FORWARDED_SIGNALS.map((signal) => {
            const forward = () => child.kill(signal);
            process.on(signal, forward);
            return () => process.off(signal, forward);
        });
        const detach = () => {
            for (const remove of forwarders) remove();
        };
        child.once("error", (error) => {
            detach();
            reject(error);
        });
        child.once("close", (code) => {
            detach();
            resolve(code ?? 1);
        });
    });
}

/**
Run the MCP server this module launches and set the process exit code.

The run lives in a function so that importing the module never mutates the
process it was imported into: only the entry point starts a server.
*/
async function runMcpEntryPoint(argv: string[], environment: NodeJS.ProcessEnv): Promise<void> {
    try {
        const repositoryRoot = resolveRuntimeSourceRoot(import.meta.dirname, environment.AUTODEV_REPO_ROOT);
        process.exitCode = await runMcp(argv[2] ?? "", repositoryRoot, environment, argv.slice(3));
    } catch (error) {
        writeErrorLine(`autodev mcp: ${error instanceof Error ? error.message : error}`);
        process.exitCode = 2;
    }
}

if (isEntryPoint(import.meta.url)) {
    void runMcpEntryPoint(process.argv, process.env);
}
