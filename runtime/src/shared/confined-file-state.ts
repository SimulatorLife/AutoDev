/**
What a path inside a workspace holds, as one comparable value.

A path is a name, and what it names can be replaced: a directory above it can
become a link to somewhere the workspace does not reach. The state is taken
from an opened file only after that same file is found at a physical path
inside the workspace, so nothing outside it is read or compared.
*/
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { isPathWithin } from "@simulatorlife/autodev-data/files";

import { sha256Hex } from "./secure-digest.ts";

const MAX_HASHED_BYTES = 16n * 1024n * 1024n;
const MISSING = "missing";

function isAbsent(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
The physical path of `target`, resolving every directory above it that exists.
The last name is kept as it is, so a link there is seen as a link.
*/
function physicalPath(target: string): string {
    const missing = [path.basename(target)];
    for (let directory = path.dirname(target); ; directory = path.dirname(directory)) {
        try {
            return path.join(realpathSync(directory), ...missing);
        } catch (error) {
            if (!isAbsent(error) || directory === path.dirname(directory)) throw error;
            missing.unshift(path.basename(directory));
        }
    }
}

function openWithoutFollowing(file: string): number | null {
    try {
        return openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        if (isAbsent(error)) return null;
        throw error;
    }
}

function openedState(descriptor: number, stats: BigIntStats): string | null {
    if (stats.isDirectory()) return "directory";
    // Another link to the same file can lie outside the workspace.
    if (!stats.isFile() || stats.nlink !== 1n) return null;
    if (stats.size > MAX_HASHED_BYTES) return `oversized:${String(stats.size)}:${String(stats.mtimeNs)}`;
    return `file:${sha256Hex(readFileSync(descriptor))}`;
}

/**
The state of `target`, or null when it is outside `workspace`, is a link, or
cannot be read.
*/
export function confinedFileState(workspace: string, target: string): string | null {
    let descriptor: number | null = null;
    try {
        const root = realpathSync(workspace);
        const physical = physicalPath(target);
        if (physical === root || !isPathWithin(root, physical)) return null;
        descriptor = openWithoutFollowing(physical);
        const opened = descriptor === null ? null : fstatSync(descriptor, { bigint: true });
        const named = lstatSync(physical, { bigint: true, throwIfNoEntry: false });
        // The names may have been replaced while the file was opened.
        if (physicalPath(target) !== physical || physicalPath(physical) !== physical) return null;
        if (descriptor === null || !opened) return named ? null : MISSING;
        if (named?.dev !== opened.dev || named.ino !== opened.ino) return null;
        return openedState(descriptor, opened);
    } catch {
        return null;
    } finally {
        if (descriptor !== null) closeSync(descriptor);
    }
}
