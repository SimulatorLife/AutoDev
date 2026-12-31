/**
What a path inside an authorized workspace holds, for records about a change.

A path is a name, and what it names can be replaced: the workspace itself, or
a directory above the file, can become a link to somewhere else. So the
workspace is remembered by its physical directory, and a file's content is
taken from an opened file only after that same file is found at a physical path
inside it. Nothing outside the workspace, and no file the filesystem tools
refuse to read, is ever read.
*/
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

import { isPathWithin, resolvePathWithExistingAncestor } from "@simulatorlife/autodev-data/files";

import { isEnvironmentFileDenied } from "./environment-file-policy.ts";

const MAX_OBSERVED_BYTES = 16 * 1024 * 1024;

/**
The physical directory a workspace was when it was authorized.
*/
export interface WorkspaceRoot {
    readonly path: string;
    readonly identity: string;
}

/**
`content` is null when the file is in the workspace but cannot be vouched for:
it is over the size limit, has another hard link, changed while it was read, or
cannot be opened.
*/
export type WorkspaceObservation =
    | { readonly kind: "missing" | "directory" | "other"; readonly physicalPath: string }
    | { readonly kind: "file"; readonly physicalPath: string; readonly size: number; readonly content: Buffer | null };

export function resolveWorkspaceRoot(workspace: string): WorkspaceRoot | null {
    try {
        const physical = realpathSync(workspace);
        const stats = lstatSync(physical, { bigint: true });
        return stats.isDirectory() ? { path: physical, identity: `${String(stats.dev)}:${String(stats.ino)}` } : null;
    } catch {
        return null;
    }
}

function isRootInPlace(root: WorkspaceRoot): boolean {
    const current = resolveWorkspaceRoot(root.path);
    return current?.path === root.path && current.identity === root.identity;
}

function isObservable(root: WorkspaceRoot, physicalPath: string): boolean {
    return physicalPath !== root.path && isPathWithin(root.path, physicalPath) && !isEnvironmentFileDenied(root.path, physicalPath);
}

/**
The physical path of `target`. Its last name is kept as it is, so a link there
is seen as a link.
*/
function physicalName(target: string): string {
    return path.join(resolvePathWithExistingAncestor(path.dirname(target)), path.basename(target));
}

function isSameFile(left: BigIntStats | undefined, right: BigIntStats): boolean {
    return left?.dev === right.dev && left.ino === right.ino;
}

function readWhole(descriptor: number, opened: BigIntStats): Buffer | null {
    // One byte more than expected shows a file that is still growing.
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < buffer.length) {
        const count = readSync(descriptor, buffer, length, buffer.length - length, null);
        if (count === 0) break;
        length += count;
    }
    const after = fstatSync(descriptor, { bigint: true });
    const isStable = BigInt(length) === opened.size && after.mtimeNs === opened.mtimeNs && after.ctimeNs === opened.ctimeNs;
    return isStable ? buffer.subarray(0, length) : null;
}

function readConfined(root: WorkspaceRoot, physicalPath: string): Buffer | null {
    let descriptor: number | null = null;
    try {
        descriptor = openSync(physicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const opened = fstatSync(descriptor, { bigint: true });
        // Another link to the same file can lie outside the workspace.
        if (!opened.isFile() || opened.nlink !== 1n || opened.size > BigInt(MAX_OBSERVED_BYTES)) return null;
        // The names may have been replaced while the file was opened.
        const named = lstatSync(physicalPath, { bigint: true, throwIfNoEntry: false });
        if (!isSameFile(named, opened) || physicalName(physicalPath) !== physicalPath || !isRootInPlace(root)) return null;
        return readWhole(descriptor, opened);
    } catch {
        return null;
    } finally {
        if (descriptor !== null) closeSync(descriptor);
    }
}

/**
Observe `target`, or return null when the workspace is no longer the directory
that was authorized, or the path leads outside it or to a file that may not be
read. Nothing is then known about the path, not even whether it exists.
*/
export function observeWorkspacePath(root: WorkspaceRoot, target: string): WorkspaceObservation | null {
    try {
        const physicalPath = physicalName(path.resolve(root.path, target));
        if (!isObservable(root, physicalPath)) return null;
        const stats = lstatSync(physicalPath, { throwIfNoEntry: false });
        const content = stats?.isFile() ? readConfined(root, physicalPath) : null;
        if (!isRootInPlace(root) || physicalName(physicalPath) !== physicalPath) return null;
        if (!stats) return { kind: "missing", physicalPath };
        if (stats.isFile()) return { kind: "file", physicalPath, size: content?.length ?? stats.size, content };
        if (stats.isDirectory()) return { kind: "directory", physicalPath };
        if (!stats.isSymbolicLink()) return { kind: "other", physicalPath };
        const linked = realpathSync(physicalPath);
        return isObservable(root, linked) ? { kind: "other", physicalPath: linked } : null;
    } catch {
        return null;
    }
}
