import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";

import { flockSync } from "fs-ext";

/**
Hold the directory inode itself until the caller closes the descriptor.
A collector needs an exclusive lease before removing that directory.
*/
export function tryAcquireRuntimeDirectoryLease(directory: string, mode: "shared" | "exclusive"): number | null {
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
        if (code === "EAGAIN" || code === "EWOULDBLOCK") return null;
        throw error;
    } finally {
        if (!hasLease) closeSync(descriptor);
    }
}
