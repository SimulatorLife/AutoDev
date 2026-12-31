/**
The confinement one game process runs under: its writable directories, its
environment and its Seatbelt profile.

The profile is the one Commands MCP owns. A game may read the operating
system, the toolchain, Runtime's listen preloads and its own session
directory, write only the latter, accept connections from this machine, and
open none -- except, during an install the grant allows, to the
package-registry proxy.
*/
import { accessSync, constants, mkdirSync } from "node:fs";
import path from "node:path";

import type { PlaytestPackageManager } from "@simulatorlife/autodev-core";
import { arePathsOverlapping } from "@simulatorlife/autodev-data/files";

import {
    commandSandboxProfile,
    packageManagerEnvironment,
    type PreparedCommand,
    resolveTrustedExecutables,
    SANDBOX,
    type TrustedExecutables
} from "../../mcp/commands-execution.ts";
import { REGISTRY_IDENTITY_ORIGIN } from "../../mcp/commands-registry-proxy.ts";
import type { GameSandboxAvailability } from "./availability.ts";
import { listenLoopbackEnvironment } from "./listen-preload.ts";
import { SESSION_MARKER_ENV } from "./session-processes.ts";

/**
Whether this machine can confine a game. There is no unconfined fallback.
*/
export function gameSandboxAvailability(platform: NodeJS.Platform = process.platform, launcher: string = SANDBOX): GameSandboxAvailability {
    if (platform !== "darwin") {
        return {
            status: "unavailable",
            code: "sandbox-unavailable",
            reason: "Runtime can start a game only on macOS, where it can confine the game's processes. This host has no supported sandbox."
        };
    }
    try {
        accessSync(launcher, constants.X_OK);
        return { status: "available" };
    } catch {
        return {
            status: "unavailable",
            code: "sandbox-unavailable",
            reason: "The macOS sandbox launcher is missing, so Runtime cannot confine a game."
        };
    }
}

/**
The directories one session may write, all below `box`. The names are short
because tools put Unix sockets, whose paths are limited, in `temporary`.
*/
export interface GameSessionDirectories {
    readonly box: string;
    readonly work: string;
    readonly home: string;
    readonly temporary: string;
    readonly cache: string;
    readonly runtime: string;
}

export function createGameSessionDirectories(box: string): GameSessionDirectories {
    const directories = {
        box,
        work: path.join(box, "w"),
        home: path.join(box, "h"),
        temporary: path.join(box, "t"),
        cache: path.join(box, "c"),
        runtime: path.join(box, "r")
    };
    // `work` is created by the copy that fills it.
    for (const directory of [box, directories.home, directories.temporary, directories.cache, directories.runtime])
        mkdirSync(directory, { mode: 0o700 });
    return directories;
}

export type ResolveGameTools = (names: readonly string[]) => TrustedExecutables;

export function createGameToolResolver(environment: NodeJS.ProcessEnv): ResolveGameTools {
    return (names) => resolveTrustedExecutables(names, environment);
}

export interface GameCommandRequest {
    readonly directories: GameSessionDirectories;
    readonly cwd: string;
    readonly packageManager: PlaytestPackageManager;
    readonly tools: TrustedExecutables;
    readonly arguments: readonly string[];
    readonly marker: string;
    /**
  A loopback port nothing listens on, offered as `PORT`.
  */
    readonly port: number;
    /**
  The Runtime-owned directory of the listen preloads the game's processes load.
  */
    readonly preloads: string;
    /**
  The registry proxy, for an install the grant allows.
  */
    readonly registryEndpoint?: string;
}

/**
The whole environment of a game process. Nothing is inherited.
*/
function gameEnvironment(request: GameCommandRequest): Record<string, string> {
    const { directories, packageManager, tools, registryEndpoint } = request;
    const { node, python3 } = tools.executables;
    const executables = [node!, tools.executables[packageManager]!, ...(python3 === undefined ? [] : [python3])];
    const binaries = executables.map((executable) => path.dirname(executable));
    return {
        PATH: [...new Set([...binaries, "/usr/bin", "/bin"])].join(path.delimiter),
        HOME: directories.home,
        TMPDIR: directories.temporary,
        XDG_CACHE_HOME: directories.cache,
        XDG_CONFIG_HOME: path.join(directories.home, ".config"),
        XDG_DATA_HOME: path.join(directories.cache, "data"),
        XDG_STATE_HOME: path.join(directories.cache, "state"),
        XDG_RUNTIME_DIR: directories.runtime,
        LANG: "en_US.UTF-8",
        CI: "1",
        NO_COLOR: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        // Ask for a loopback bind on a free port. The preloads place a
        // Node or Python server that asks for every interface on loopback; any
        // other listener seen beyond loopback is refused.
        HOST: "127.0.0.1",
        ...listenLoopbackEnvironment(request.preloads),
        PORT: String(request.port),
        BROWSER: "none",
        // File-change events come from a system service the sandbox denies, and
        // nothing edits this copy while it is played.
        CHOKIDAR_USEPOLLING: "1",
        WATCHPACK_POLLING: "true",
        ...packageManagerEnvironment(packageManager, registryEndpoint),
        // A declared script runs as it is; only an explicit install installs.
        pnpm_config_verify_deps_before_run: "false",
        // Dependencies whose build scripts the project has not approved are
        // skipped, as they are for its contributors, instead of failing.
        pnpm_config_strict_dep_builds: "false",
        YARN_ENABLE_TELEMETRY: "0",
        YARN_ENABLE_GLOBAL_CACHE: "false",
        ...(registryEndpoint !== undefined && {
            YARN_NPM_REGISTRY_SERVER: REGISTRY_IDENTITY_ORIGIN,
            YARN_HTTP_PROXY: registryEndpoint,
            YARN_UNSAFE_HTTP_WHITELIST: new URL(REGISTRY_IDENTITY_ORIGIN).hostname,
            BUN_CONFIG_REGISTRY: REGISTRY_IDENTITY_ORIGIN,
            http_proxy: registryEndpoint
        }),
        [SESSION_MARKER_ENV]: request.marker
    };
}

export function prepareGameCommand(request: GameCommandRequest): PreparedCommand {
    const { directories, tools, registryEndpoint } = request;
    const executable = tools.executables[request.packageManager];
    if (executable === undefined || tools.executables.node === undefined) throw new Error("The game's toolchain is not installed.");
    if (tools.toolchainRoots.some((root) => arePathsOverlapping(root, directories.box))) {
        throw new Error("The game session overlaps a toolchain directory.");
    }
    return {
        executable: SANDBOX,
        args: [
            "-p",
            commandSandboxProfile(directories.work, directories.box, directories.cache, tools.toolchainRoots, {
                acceptsLoopbackConnections: true,
                readOnlyRoots: [request.preloads],
                ...(registryEndpoint !== undefined && { registryPort: Number(new URL(registryEndpoint).port) })
            }),
            executable,
            ...request.arguments
        ],
        cwd: request.cwd,
        env: gameEnvironment(request)
    };
}
