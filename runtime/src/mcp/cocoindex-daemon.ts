/**
Host-side supervision for the shared CocoIndex Code daemon (`ccc run-daemon`).

`cocoindex-code` uses a single per-user daemon (`~/.cocoindex_code/daemon.sock`)
that caches one embedding model and serves every initialized project workspace.
A Seatbelt-confined `ccc mcp` process is jailed to one workspace, so if it
auto-starts `ccc run-daemon` on the shared socket, the daemon inherits that
workspace's sandbox and fails every other workspace with EPERM (`os error 1`)
in `Project.create -> coco.Environment`.

The unsandboxed MCP gateway therefore owns daemon startup/supervision on the
host, while every Seatbelt-confined `ccc mcp` backend always runs with
`COCOINDEX_CODE_DAEMON_SUPERVISED=1` and no write access to `~/.cocoindex_code`.
*/

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { isProcessAlive, runCommandSync } from "@simulatorlife/autodev-data/subprocess";

import { didStopChild, didWaitForProbe } from "../shared/bounded-wait.ts";
import { resolveCocoIndexBinary } from "../shared/executables.ts";
import { isIpcEndpointListening } from "../shared/unix-socket-ownership.ts";

const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_GRACE_MS = 5000;
const MIN_RESPAWN_UPTIME_MS = 2000;
const RUN_DAEMON_ARGUMENT = /(?:^|\s)run-daemon(?:\s|$)/u;

const HOST_DAEMON_ENV_KEYS = [
    "HOME",
    "PATH",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "USER",
    "LOGNAME",
    "COCOINDEX_CODE_DIR",
    "COCOINDEX_CODE_RUNTIME_DIR",
    "COCOINDEX_CODE_DB_PATH_MAPPING",
    "COCOINDEX_CODE_HOST_PATH_MAPPING",
    "HF_HOME",
    "HF_HUB_OFFLINE",
    "TRANSFORMERS_OFFLINE",
    "AUTODEV_COCOINDEX_BIN"
] as const;

/**
Resolve CocoIndex's daemon runtime directory, matching upstream
`cocoindex_code._daemon_paths.daemon_runtime_dir()`.
*/
export function cocoIndexRuntimeDirectory(environment: NodeJS.ProcessEnv = process.env): string {
    const runtimeOverride = environment.COCOINDEX_CODE_RUNTIME_DIR?.trim();
    if (runtimeOverride) return runtimeOverride;
    const directoryOverride = environment.COCOINDEX_CODE_DIR?.trim();
    if (directoryOverride) return directoryOverride;
    const home = environment.HOME?.trim() || homedir();
    return path.join(home, ".cocoindex_code");
}

export interface CocoIndexSocketPathOptions {
    readonly environment?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly tmpDir?: string;
    readonly uid?: number;
}

/**
Resolve CocoIndex's daemon Unix socket path, matching upstream
`cocoindex_code._daemon_paths.daemon_socket_path()` including the short
tmpdir fallback when `sun_path` would exceed the platform limit.
*/
export function cocoIndexDaemonSocketPath(options: CocoIndexSocketPathOptions = {}): string {
    const environment = options.environment ?? process.env;
    const platform = options.platform ?? process.platform;
    const runtimeDirectory = cocoIndexRuntimeDirectory(environment);
    const candidate = path.join(runtimeDirectory, "daemon.sock");
    const sunPathMax = platform === "darwin" ? 104 : 108;
    if (Buffer.byteLength(candidate, "utf8") < sunPathMax) {
        return candidate;
    }
    const hash = createHash("md5").update(runtimeDirectory).digest("hex").slice(0, 12);
    // Python's tempfile.gettempdir() inspects TMPDIR/TEMP/TMP in the child
    // environment and falls back to "/tmp" on POSIX — never the parent's TMPDIR.
    const temporaryRoot = options.tmpDir ?? (environment.TMPDIR?.trim() || environment.TEMP?.trim() || environment.TMP?.trim() || "/tmp");
    const uid = options.uid ?? process.getuid?.() ?? 0;
    return path.join(temporaryRoot, `ccc-${String(uid)}-${hash}.sock`);
}

/**
The PID the running daemon records in `daemon.pid`, matching upstream
`cocoindex_code._daemon_paths.daemon_pid_path()`. Upstream writes it at
startup and removes it only on its own graceful exit.
*/
export function readCocoIndexDaemonPid(runtimeDirectory: string): number | null {
    let contents: string;
    try {
        contents = readFileSync(path.join(runtimeDirectory, "daemon.pid"), "utf8");
    } catch {
        return null;
    }
    const pid = Number(contents.trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
Whether `pid` is a live `ccc run-daemon` process, so a reused PID never counts
as the daemon.
*/
export function isCocoIndexDaemonProcess(pid: number): boolean {
    if (!isProcessAlive(pid)) return false;
    if (process.platform === "win32") return true;
    const result = runCommandSync("ps", ["-o", "command=", "-p", String(pid)], { maxOutput: 64 * 1024 });
    return result.status === 0 && RUN_DAEMON_ARGUMENT.test(result.stdout.trim());
}

/**
Stop a daemon this supervisor did not spawn. Supervised daemons are started
detached as their own process group, which also holds their embedding and
resource-tracker workers.
*/
async function stopDaemonProcess(pid: number, termGraceMs: number): Promise<void> {
    const hasExited = (): Promise<boolean> => Promise.resolve(!isProcessAlive(pid));
    const signal = (name: NodeJS.Signals): void => {
        try {
            process.kill(-pid, name);
        } catch {
            try {
                process.kill(pid, name);
            } catch {
                // Already gone.
            }
        }
    };
    signal("SIGTERM");
    if (await didWaitForProbe({ probe: hasExited, sleep: delay, intervalMs: 100 }, termGraceMs)) return;
    signal("SIGKILL");
    await didWaitForProbe({ probe: hasExited, sleep: delay, intervalMs: 100 }, 1000);
}

/**
Clean, workspace-agnostic host environment for `ccc run-daemon`.
Never forwards workspace bindings, role overrides, or gateway/tunnel secrets.
*/
export function cocoIndexHostDaemonEnvironment(gatewayEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {
        COCOINDEX_CODE_DAEMON_SUPERVISED: "1"
    };
    for (const key of HOST_DAEMON_ENV_KEYS) {
        const value = gatewayEnvironment[key];
        if (value !== undefined && value !== "") {
            environment[key] = value;
        }
    }
    return environment;
}

export interface CocoIndexDaemonSupervisor {
    readonly socketPath: string;
    ensureRunning(): Promise<void>;
    close(): Promise<void>;
}

export interface CocoIndexDaemonSupervisorOptions {
    readonly resolveBinary?: (environment: NodeJS.ProcessEnv) => string | null;
    readonly isListening?: (socketPath: string) => Promise<boolean>;
    /**
    The live daemon process that owns the runtime directory, if any.
    */
    readonly findDaemonOwner?: (runtimeDirectory: string) => number | null;
    readonly stopDaemon?: (pid: number) => Promise<void>;
    readonly spawnProcess?: typeof spawn;
    readonly pollIntervalMs?: number;
    readonly startTimeoutMs?: number;
    readonly stopGraceMs?: number;
}

/**
Create a host-side supervisor for `ccc run-daemon`.

If an external host daemon is already listening on the socket, it is reused
and never terminated on `close()`. If no daemon is listening, the supervisor
starts `ccc run-daemon` outside Seatbelt, waits for its socket to accept
connections, respawns it on graceful reload exit (`StopRequest`), and stops
only the child it owns on `close()`.

A failed connection does not mean there is no daemon. Upstream listens with a
backlog of one, so a live daemon that is busy or paged out refuses new
connections, and every new daemon unlinks the socket and binds its own; a
supervised daemon never idle-exits, so a daemon displaced that way runs
forever with its embedding worker. The supervisor therefore never starts a
daemon while the recorded owner process is alive: it waits for that owner to
accept connections and stops it only after it stays unresponsive for the
whole startup budget.
*/
export function createCocoIndexDaemonSupervisor(
    gatewayEnvironment: NodeJS.ProcessEnv,
    options: CocoIndexDaemonSupervisorOptions = {}
): CocoIndexDaemonSupervisor {
    const resolveBinary = options.resolveBinary ?? resolveCocoIndexBinary;
    const isListening = options.isListening ?? isIpcEndpointListening;
    const findDaemonOwner =
        options.findDaemonOwner ??
        ((directory: string) => {
            const pid = readCocoIndexDaemonPid(directory);
            return pid !== null && isCocoIndexDaemonProcess(pid) ? pid : null;
        });
    const spawnProcess = options.spawnProcess ?? spawn;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    const stopDaemon = options.stopDaemon ?? ((pid: number) => stopDaemonProcess(pid, stopGraceMs));

    const runtimeDirectory = cocoIndexRuntimeDirectory(gatewayEnvironment);
    const socketPath = cocoIndexDaemonSocketPath({
        environment: gatewayEnvironment
    });
    const homeDirectory = gatewayEnvironment.HOME?.trim() || homedir();

    let ownedChild: ChildProcess | null = null;
    let ensuring: Promise<void> | null = null;
    let isClosed = false;

    const didStartListening = (): Promise<boolean> =>
        didWaitForProbe(
            {
                probe: () => (isClosed ? Promise.resolve(true) : isListening(socketPath)),
                sleep: delay,
                intervalMs: pollIntervalMs
            },
            startTimeoutMs
        );

    const liveOwner = (): number | null => {
        // A spawned daemon records its PID only after loading its embedder.
        const child = ownedChild;
        if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) return child.pid;
        return findDaemonOwner(runtimeDirectory);
    };

    const startAndWait = async (): Promise<void> => {
        if (await isListening(socketPath)) return;
        const owner = liveOwner();
        if (owner !== null) {
            if (await didStartListening()) return;
            await stopDaemon(owner);
        }

        const binary = resolveBinary(gatewayEnvironment);
        if (!binary) {
            throw new Error("AutoDev CocoIndex Code environment is missing; run the AutoDev installer or set AUTODEV_COCOINDEX_BIN");
        }

        mkdirSync(runtimeDirectory, { recursive: true });
        const logPath = path.join(runtimeDirectory, "daemon.log");
        const logFd = openSync(logPath, "w");
        const startedAt = Date.now();
        let child: ChildProcess;
        try {
            child = spawnProcess(binary, ["run-daemon"], {
                cwd: homeDirectory,
                env: cocoIndexHostDaemonEnvironment(gatewayEnvironment),
                stdio: ["ignore", logFd, logFd],
                detached: true
            });
        } finally {
            closeSync(logFd);
        }

        ownedChild = child;
        const childState: { spawnError: Error | null } = { spawnError: null };
        child.once("error", (error) => {
            childState.spawnError = error;
        });
        child.once("exit", (code) => {
            if (ownedChild === child) {
                ownedChild = null;
            }
            // Graceful exit (e.g. StopRequest after global_settings.yml change):
            // respawn automatically so supervised `ccc mcp` clients waiting on the
            // socket recover without timing out.
            if (!isClosed && code === 0 && Date.now() - startedAt >= MIN_RESPAWN_UPTIME_MS) {
                void ensureRunning().catch(() => {});
            }
        });

        const isReady = await didWaitForProbe(
            {
                probe: async () => {
                    // Check socket before process exit: if another host process won the
                    // bind race and our child exited, the socket is ready.
                    if (isClosed || (await isListening(socketPath))) return true;
                    if (childState.spawnError) {
                        throw new Error(`Failed to start CocoIndex host daemon: ${childState.spawnError.message}`);
                    }
                    if (child.exitCode !== null || child.signalCode !== null) {
                        throw new Error(
                            `CocoIndex host daemon exited before becoming ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)}); see ${logPath}`
                        );
                    }
                    return false;
                },
                sleep: delay,
                intervalMs: pollIntervalMs
            },
            startTimeoutMs
        );
        if (isReady) return;
        throw new Error(`CocoIndex host daemon did not become ready within ${String(startTimeoutMs)}ms; see ${logPath}`);
    };

    const ensureRunning = async (): Promise<void> => {
        if (isClosed) {
            throw new Error("CocoIndex daemon supervisor is closed");
        }
        if (!ensuring) {
            ensuring = (async () => {
                try {
                    await startAndWait();
                } finally {
                    ensuring = null;
                }
            })();
        }
        await ensuring;
    };

    const close = async (): Promise<void> => {
        isClosed = true;
        const child = ownedChild;
        ownedChild = null;
        if (child && child.exitCode === null && child.signalCode === null) {
            await didStopChild(child, {
                termGraceMs: stopGraceMs,
                killGraceMs: 1000,
                group: true
            });
        }
    };

    return { socketPath, ensureRunning, close };
}
