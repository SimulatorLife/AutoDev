import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { isMainThread } from "node:worker_threads";

import type * as FsExt from "fs-ext";

// Read-only Data consumers (including GitHub source workflows) do not need
// to load the native locking binding. Writers load the already pinned
// filesystem lock implementation only when acquiring a lease.
const require = createRequire(import.meta.url);
function lockDescriptor(descriptor: number, mode: "shared" | "exclusive"): void {
    const { flockSync } = require("fs-ext") as typeof FsExt;
    flockSync(descriptor, mode === "shared" ? "shnb" : "exnb");
}

const WINDOWS_DIRECTORY_LOCK_FILE = ".autodev-directory.lock";
const WINDOWS_DIRECTORY_LEASE_CONTENTION_CODES: ReadonlySet<string> = new Set(["EAGAIN", "EWOULDBLOCK", "EBUSY", "EACCES"]);
const UNIX_DIRECTORY_LEASE_CONTENTION_CODES: ReadonlySet<string> = new Set(["EAGAIN", "EWOULDBLOCK"]);

function tryAcquireWindowsDirectoryLease(directory: string, mode: "shared" | "exclusive"): number | null {
    const target = lstatSync(directory, { throwIfNoEntry: false });
    if (!target) return null;
    if (!target.isDirectory()) {
        const error = new Error(`ENOTDIR: not a directory, open '${directory}'`) as NodeJS.ErrnoException;
        error.code = "ENOTDIR";
        throw error;
    }

    const lockPath = path.join(directory, WINDOWS_DIRECTORY_LOCK_FILE);
    let descriptor: number;
    try {
        descriptor = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }

    let hasLease = false;
    try {
        lockDescriptor(descriptor, mode);
        const current = lstatSync(directory, { throwIfNoEntry: false });
        const opened = fstatSync(descriptor);
        const lock = lstatSync(lockPath, { throwIfNoEntry: false });
        if (
            current?.dev !== target.dev ||
            current.ino !== target.ino ||
            !opened.isFile() ||
            opened.nlink !== 1 ||
            !lock?.isFile() ||
            lock.dev !== opened.dev ||
            lock.ino !== opened.ino ||
            lock.nlink !== 1
        )
            return null;
        hasLease = true;
        return descriptor;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (WINDOWS_DIRECTORY_LEASE_CONTENTION_CODES.has(code ?? "")) return null;
        throw error;
    } finally {
        if (!hasLease) closeSync(descriptor);
    }
}

/**
The pinned fs-ext native addon is not safe across Worker isolates. Kernel
lease ownership belongs to the main thread of each process, not a worker
that may concurrently initialize or tear down the same native addon.
*/
export class DirectoryLeaseThreadError extends Error {
    constructor() {
        super("Directory leases must be acquired by the owning process's main thread.");
        this.name = "DirectoryLeaseThreadError";
    }
}

/**
Hold the directory inode itself until the caller closes the descriptor.
A collector needs an exclusive lease before removing that directory.
*/
export function tryAcquireDirectoryLease(directory: string, mode: "shared" | "exclusive"): number | null {
    if (!isMainThread) throw new DirectoryLeaseThreadError();
    if (process.platform === "win32") return tryAcquireWindowsDirectoryLease(directory, mode);
    let descriptor: number;
    try {
        descriptor = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }

    let hasLease = false;
    try {
        lockDescriptor(descriptor, mode);
        // The directory may have been collected between open and flock.
        const opened = fstatSync(descriptor);
        const current = lstatSync(directory, { throwIfNoEntry: false });
        if (current?.dev !== opened.dev || current.ino !== opened.ino) return null;
        hasLease = true;
        return descriptor;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (UNIX_DIRECTORY_LEASE_CONTENTION_CODES.has(code ?? "")) return null;
        throw error;
    } finally {
        if (!hasLease) closeSync(descriptor);
    }
}
