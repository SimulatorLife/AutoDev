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
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { didStopChild, didWaitForProbe } from "../shared/bounded-wait.ts";
import { resolveCocoIndexBinary } from "../shared/executables.ts";
import { isIpcEndpointListening } from "../shared/unix-socket-ownership.ts";
import {
    cocoIndexDaemonSocketPath,
    cocoIndexHostDaemonEnvironment,
    cocoIndexRuntimeDirectory,
    type CocoIndexSocketPathOptions,
    isCocoIndexDaemonCommandCompatible,
    isCocoIndexDaemonProcess,
    isSameExecutablePath,
    type ProcessCommand,
    readCocoIndexDaemonPid,
    readProcessCommand,
    stopDaemonProcess
} from "./cocoindex-daemon-identity.ts";

const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_GRACE_MS = 5000;
const MIN_RESPAWN_UPTIME_MS = 2000;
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
    /**
    Whether a live daemon process is compatible with the binary this supervisor
    would start. Incompatible daemons (for example, a daemon left running from a
    pruned `uv.lock` environment) are stopped and replaced even when their
    socket is listening.
    */
    readonly isDaemonCompatible?: (pid: number, expectedBinary: string) => boolean;
    readonly stopDaemon?: (pid: number) => Promise<void>;
    readonly spawnProcess?: typeof spawn;
    readonly pollIntervalMs?: number;
    readonly startTimeoutMs?: number;
    readonly stopGraceMs?: number;
}

function requireCocoIndexBinary(binary: string | null): string {
    if (binary) return binary;
    throw new Error("AutoDev CocoIndex Code environment is missing; run the AutoDev installer or set AUTODEV_COCOINDEX_BIN");
}

/**
Create a host-side supervisor for `ccc run-daemon`.

If a compatible external host daemon is already listening on the socket, it is
reused and never terminated on `close()`. If the recorded `daemon.pid` belongs
to a live `run-daemon` process from a different binary/environment (for example,
an environment pruned after a `uv.lock` upgrade), the supervisor stops it and
starts the current binary even when the old socket is still listening, so
Seatbelt-confined `ccc mcp` clients never hit protocol/version mismatches and
fail with EPERM trying to stop the daemon themselves.

If no daemon is listening, the supervisor starts `ccc run-daemon` outside
Seatbelt, waits for its socket to accept connections, respawns it on graceful
reload exit (`StopRequest`), and stops only the child it owns on `close()`.

A failed connection does not mean there is no daemon. Upstream listens with a
backlog of one, so a live daemon that is busy or paged out refuses new
connections, and every new daemon unlinks the socket and binds its own; a
supervised daemon never idle-exits, so a daemon displaced that way runs
forever with its embedding worker. The supervisor therefore never starts a
second daemon while a compatible recorded owner process is alive: it waits for
that owner to accept connections and stops it only after it stays unresponsive
for the whole startup budget.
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
    const isDaemonCompatible =
        options.isDaemonCompatible ??
        ((pid: number, expectedBinary: string) => {
            const command: ProcessCommand | null = readProcessCommand(pid);
            return command !== null && isCocoIndexDaemonCommandCompatible(command, expectedBinary);
        });
    const spawnProcess = options.spawnProcess ?? spawn;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    const stopDaemon = options.stopDaemon ?? ((pid: number) => stopDaemonProcess(pid, stopGraceMs));

    const runtimeDirectory = cocoIndexRuntimeDirectory(gatewayEnvironment);
    const socketPathOptions: CocoIndexSocketPathOptions = { environment: gatewayEnvironment };
    const socketPath = cocoIndexDaemonSocketPath(socketPathOptions);
    const homeDirectory = gatewayEnvironment.HOME?.trim() || homedir();

    let ownedChild: ChildProcess | null = null;
    let ownedChildBinary: string | null = null;
    let ensuring: Promise<void> | null = null;
    let isClosed = false;

    const setOwnedChild = (child: ChildProcess | null, binary: string | null): void => {
        ownedChild = child;
        ownedChildBinary = binary;
    };

    const didStartListening = (): Promise<boolean> =>
        didWaitForProbe(
            {
                probe: () => (isClosed ? Promise.resolve(true) : isListening(socketPath)),
                sleep: delay,
                intervalMs: pollIntervalMs
            },
            startTimeoutMs
        );

    const stopOwnedChild = async (child: ChildProcess): Promise<void> => {
        if (child.exitCode === null && child.signalCode === null) {
            await didStopChild(child, {
                termGraceMs: stopGraceMs,
                killGraceMs: 1000,
                group: true
            });
        }
    };

    const isCompatibleDaemonReady = async (binary: string | null): Promise<boolean> => {
        if (isClosed || (await isListening(socketPath)) || (await didStartListening())) return true;
        requireCocoIndexBinary(binary);
        return false;
    };

    const isOwnedChildReady = async (child: ChildProcess, binary: string | null): Promise<boolean> => {
        const isOwnedCompatible = binary === null || ownedChildBinary === null || isSameExecutablePath(ownedChildBinary, binary);
        if (isOwnedCompatible && (await isCompatibleDaemonReady(binary))) return true;
        if (isClosed) return true;
        requireCocoIndexBinary(binary);
        setOwnedChild(null, null);
        await stopOwnedChild(child);
        return false;
    };

    const isExternalDaemonReady = async (binary: string | null): Promise<boolean> => {
        const owner = findDaemonOwner(runtimeDirectory);
        if (owner === null) return isListening(socketPath);
        const isCompatible = binary === null ? true : isDaemonCompatible(owner, binary);
        if (isCompatible && (await isCompatibleDaemonReady(binary))) return true;
        await stopDaemon(owner);
        return false;
    };

    const startAndWait = async (): Promise<void> => {
        const binary = resolveBinary(gatewayEnvironment);
        const currentOwned = ownedChild;
        const hasLiveOwnedChild = currentOwned?.pid !== undefined && currentOwned.exitCode === null && currentOwned.signalCode === null;
        const isExistingReady = hasLiveOwnedChild ? await isOwnedChildReady(currentOwned, binary) : await isExternalDaemonReady(binary);
        if (isExistingReady || isClosed) return;
        const resolvedBinary = requireCocoIndexBinary(binary);

        mkdirSync(runtimeDirectory, { recursive: true });
        const logPath = path.join(runtimeDirectory, "daemon.log");
        const logFd = openSync(logPath, "w");
        const startedAt = Date.now();
        let child: ChildProcess;
        try {
            child = spawnProcess(resolvedBinary, ["run-daemon"], {
                cwd: homeDirectory,
                env: cocoIndexHostDaemonEnvironment(gatewayEnvironment),
                stdio: ["ignore", logFd, logFd],
                detached: true
            });
        } finally {
            closeSync(logFd);
        }

        setOwnedChild(child, resolvedBinary);
        const childState: { spawnError: Error | null } = { spawnError: null };
        child.once("error", (error) => {
            childState.spawnError = error;
        });
        child.once("exit", (code) => {
            const wasOwned = ownedChild === child;
            if (wasOwned) {
                setOwnedChild(null, null);
            }
            // Graceful exit (e.g. StopRequest after global_settings.yml change):
            // respawn automatically so supervised `ccc mcp` clients waiting on the
            // socket recover without timing out.
            if (wasOwned && !isClosed && code === 0 && Date.now() - startedAt >= MIN_RESPAWN_UPTIME_MS) {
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
        setOwnedChild(null, null);
        if (child) {
            await stopOwnedChild(child);
        }
    };

    return { socketPath, ensureRunning, close };
}
