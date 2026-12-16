import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { createConnection, type Server, type Socket } from "node:net";

import { hasModeBits } from "@simulatorlife/autodev-core";
import { flockSync } from "fs-ext";

import { isWindowsNamedPipePath } from "./xacpx-socket-path.ts";

/**
Bounded connect-only observation; never sends an RPC or claims ownership.
*/
export function isIpcEndpointListening(socketPath: string, timeoutMs = 250): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        let isSettled = false;
        const socket = createConnection({ path: socketPath });
        const finish = (isOk: boolean): void => {
            if (isSettled) return;
            isSettled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(isOk);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        socket.once("connect", () => finish(true));
        socket.once("error", () => finish(false));
    });
}

export function tryLockRouterSocket(socketPath: string): number | null {
    // Keep the lock file's inode stable across restarts. The kernel releases
    // ownership when the descriptor closes, including on abrupt process exit.
    const lock = openSync(socketPath + ".lock", constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
        const stat = fstatSync(lock);
        if (!stat.isFile() || stat.nlink !== 1 || hasModeBits(stat.mode, 0o077, process.platform) || stat.uid !== process.getuid?.()) {
            throw new Error("Router socket lock must be a private owned file: " + socketPath);
        }
        flockSync(lock, "exnb");
        return lock;
    } catch (error) {
        closeSync(lock);
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EAGAIN" || code === "EWOULDBLOCK") return null;
        throw error;
    }
}

export async function checkRouterSocketInactive(socketPath: string) {
    const previous = lstatSync(socketPath, { throwIfNoEntry: false });
    if (!previous) return null;
    if (!previous.isSocket() || previous.uid !== process.getuid?.()) {
        throw new Error("Router socket path is not an owned socket: " + socketPath);
    }

    // A listener outside this lock's ownership contract still owns its socket
    // while it accepts connections. Only reclaim a socket proven to be stale.
    await new Promise<void>((resolve, reject) => {
        const probe = createConnection(socketPath);
        probe.setTimeout(1500, () => probe.destroy(new Error("Timed out checking Router socket: " + socketPath)));
        probe.once("connect", () => probe.destroy(new Error("Router socket already has a listener: " + socketPath)));
        probe.once("error", (error: NodeJS.ErrnoException) => {
            if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve();
            else reject(error);
        });
    });

    return previous;
}

async function clearStaleSocket(socketPath: string): Promise<void> {
    const previous = await checkRouterSocketInactive(socketPath);
    if (!previous) return;

    const current = lstatSync(socketPath, { throwIfNoEntry: false });
    if (!current) return;
    if (current.dev !== previous.dev || current.ino !== previous.ino) {
        throw new Error("Router socket path changed during startup: " + socketPath);
    }
    unlinkSync(socketPath);
}

function ignoreServerError(): void {
    // Post-listen socket errors are absorbed so transient accept failures do not
    // crash the long-lived daemon process.
}

export async function listenOnOwnedIpcEndpoint(server: Server, socketPath: string): Promise<() => Promise<void>> {
    const isNamedPipe = isWindowsNamedPipePath(socketPath);
    const lock = isNamedPipe ? null : tryLockRouterSocket(socketPath);
    if (!isNamedPipe && lock === null) {
        throw new Error("Router socket already has an owner: " + socketPath);
    }
    const connections = new Set<Socket>();
    const trackConnection = (connection: Socket) => {
        connections.add(connection);
        connection.once("close", () => connections.delete(connection));
    };
    server.on("connection", trackConnection);
    const close = async () => {
        try {
            if (server.listening) {
                const closed = new Promise<void>((resolve, reject) => {
                    server.close((error) => (error ? reject(error) : resolve()));
                });
                for (const connection of connections) connection.destroy();
                await closed;
            }
        } finally {
            server.off("connection", trackConnection);
            server.off("error", ignoreServerError);
            if (lock !== null) closeSync(lock);
        }
    };
    try {
        if (!isNamedPipe) await clearStaleSocket(socketPath);
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            const onListening = () => {
                server.off("error", reject);
                server.on("error", ignoreServerError);
                resolve();
            };
            if (isNamedPipe) {
                server.listen({ path: socketPath, readableAll: false, writableAll: false }, onListening);
            } else {
                server.listen(socketPath, onListening);
            }
        });
        if (!isNamedPipe) chmodSync(socketPath, 0o600);
        return close;
    } catch (error) {
        await close();
        throw error;
    }
}
