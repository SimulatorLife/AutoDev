/**
Copy and remove the private directory trees of a game session.
*/
import { constants, type Stats } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, readlink, rm, symlink } from "node:fs/promises";
import path from "node:path";

import { runCommand } from "@simulatorlife/autodev-data/subprocess";

import { mapConcurrentOrdered } from "../../shared/map-concurrent-ordered.ts";

const COPY_CONCURRENCY = 32;
const FLAG_CLEAR_TIMEOUT_MS = 60_000;

/**
Copy a read-only snapshot tree into a writable one. File contents are
copy-on-write clones where the filesystem supports them.
*/
export async function cloneWritableTree(source: string, target: string): Promise<void> {
    await mkdir(target, { mode: 0o700 });
    const entries = await readdir(source, { withFileTypes: true });
    const directories = entries.filter((entry) => entry.isDirectory());
    const leaves = entries.filter((entry) => !entry.isDirectory());
    await mapConcurrentOrdered(leaves, COPY_CONCURRENCY, async (entry) => {
        const from = path.join(source, entry.name);
        const to = path.join(target, entry.name);
        if (entry.isSymbolicLink()) {
            await symlink(await readlink(from), to);
            return;
        }
        await copyFile(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        const { mode } = await lstat(from);
        await chmod(to, (mode & 0o700) | 0o600);
    });
    for (const entry of directories) {
        // eslint-disable-next-line no-await-in-loop -- one directory at a time bounds open descriptors
        await cloneWritableTree(path.join(source, entry.name), path.join(target, entry.name));
    }
}

async function clearImmutableFlags(target: string, isRecursive: boolean): Promise<void> {
    if (process.platform !== "darwin") return;
    await runCommand("/usr/bin/chflags", [...(isRecursive ? ["-R", "-P"] : ["-h"]), "nouchg,nouappnd", target], {
        stdio: "ignore",
        timeoutMs: FLAG_CLEAR_TIMEOUT_MS
    });
}

/**
Make every directory of a tree writable and searchable by its owner, so its
entries can be removed. Links are never followed.
*/
async function unlockDirectories(directory: string): Promise<void> {
    try {
        await chmod(directory, 0o700);
    } catch {
        // A directory flagged immutable refuses the change.
        await clearImmutableFlags(directory, false);
        await chmod(directory, 0o700);
    }
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
        // eslint-disable-next-line no-await-in-loop -- one directory at a time bounds open descriptors
        if (entry.isDirectory()) await unlockDirectories(path.join(directory, entry.name));
    }
}

/**
Remove a tree whose contents a game may have written: unreadable directories
and immutable files included. Throws when something is left.
*/
export async function removePrivateTree(directory: string): Promise<void> {
    let stat: Stats;
    try {
        stat = await lstat(directory);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    if (!stat.isDirectory()) throw new Error("A private tree must be a directory.");
    await unlockDirectories(directory);
    await clearImmutableFlags(directory, true);
    await rm(directory, { recursive: true, force: true });
}
