import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import path from "node:path";

import { flockSync } from "fs-ext";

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

    let descriptor: number;
    try {
        descriptor = openSync(path.join(directory, WINDOWS_DIRECTORY_LOCK_FILE), constants.O_RDWR | constants.O_CREAT, 0o600);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }

    let hasLease = false;
    try {
        flockSync(descriptor, mode === "shared" ? "shnb" : "exnb");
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
Hold the directory inode itself until the caller closes the descriptor.
A collector needs an exclusive lease before removing that directory.
*/
export function tryAcquireRuntimeDirectoryLease(directory: string, mode: "shared" | "exclusive"): number | null {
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
        flockSync(descriptor, mode === "shared" ? "shnb" : "exnb");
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
