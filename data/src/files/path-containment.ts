import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export interface PathContainmentOptions {
    readonly platform?: "posix" | "win32";
}

export interface ExistingPhysicalDirectoryOptions {
    /**
    Refuse a symlink at the leaf path itself while still allowing symlinks in
    ancestor directories to canonicalize through `realpathSync`.
    */
    readonly rejectLeafSymlink?: boolean;
}

function pathModuleFor(platform?: "posix" | "win32"): typeof path {
    if (platform === "win32") return path.win32;
    if (platform === "posix") return path.posix;
    return path;
}

function createPathError(code: string, message: string): NodeJS.ErrnoException {
    const error = new Error(message) as NodeJS.ErrnoException;
    error.code = code;
    return error;
}

/**
The one owner of lexical "this path stays beneath that root".

Workspaces approvals, playtest artifact stores, sandbox snapshots, approved
configurations and memory capture each refuse a path that escapes the root
it was configured under -- a `..` segment, a symlink resolved elsewhere, a
sibling that merely shares a name prefix (`/a/bc` is not beneath `/a/b`), or a
different Windows drive (`D:\foo` is not beneath `C:\foo`).

The root itself counts as beneath the root. A caller that needs a strict
descendant also refuses the root. Both paths are compared lexically; callers
must resolve physical paths with {@link resolveExistingPhysicalPath},
{@link resolveExistingPhysicalDirectory}, or {@link resolvePathWithExistingAncestor}
whenever symlink/filesystem confinement is required.
*/
export function isPathWithin(root: string, candidate: string, options: PathContainmentOptions = {}): boolean {
    const module = pathModuleFor(options.platform);
    const relative = module.relative(root, candidate);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${module.sep}`) && !module.isAbsolute(relative));
}

/**
Equal paths or an ancestor/descendant pair overlap. Like {@link isPathWithin},
this is lexical; callers resolve physical paths when needed.
*/
export function arePathsOverlapping(left: string, right: string, options: PathContainmentOptions = {}): boolean {
    return isPathWithin(left, right, options) || isPathWithin(right, left, options);
}

/**
Strictly resolve an existing path through all symlinks to its canonical
physical path. Propagates missing (`ENOENT`), dangling symlink (`ENOENT`),
unreadable (`EACCES`/`EPERM`), and non-directory ancestor (`ENOTDIR`) errors
rather than falling back to `path.resolve`.
*/
export function resolveExistingPhysicalPath(target: string): string {
    return realpathSync(path.resolve(target));
}

/**
Strictly resolve an existing directory through symlinks to its canonical
physical path. Fails closed if the path does not exist, is a dangling symlink,
is unreadable, or is not a directory. When `rejectLeafSymlink` is true, also
refuses a symlink at the leaf path itself.
*/
export function resolveExistingPhysicalDirectory(target: string, options: ExistingPhysicalDirectoryOptions = {}): string {
    const absolute = path.resolve(target);
    if (options.rejectLeafSymlink) {
        const leaf = lstatSync(absolute);
        if (leaf.isSymbolicLink()) {
            throw createPathError("ELOOP", `Directory must not be a symlink: ${absolute}`);
        }
        if (!leaf.isDirectory()) {
            throw createPathError("ENOTDIR", `Path is not a directory: ${absolute}`);
        }
    }
    const physical = realpathSync(absolute);
    if (!statSync(physical).isDirectory()) {
        throw createPathError("ENOTDIR", `Path is not a directory: ${physical}`);
    }
    return physical;
}

/**
Resolve an as-yet uncreated path through its nearest existing ancestor.
Only missing components may be appended; an inaccessible path, non-directory
ancestor, or dangling symlink throws rather than silently becoming a missing
component. This is a snapshot, not an OS confinement guarantee against
concurrent filesystem changes.
*/
export function resolvePathWithExistingAncestor(target: string): string {
    const absolute = path.resolve(target);
    let ancestor = absolute;
    for (;;) {
        try {
            return path.join(realpathSync(ancestor), path.relative(ancestor, absolute));
        } catch (error) {
            const parent = path.dirname(ancestor);
            if (parent === ancestor || (error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw error;
            }
            // realpath may return ENOENT for an existing dangling symlink.
            // Do not silently turn that redirect into a missing path component.
            try {
                lstatSync(ancestor);
            } catch (statError) {
                if ((statError as NodeJS.ErrnoException).code !== "ENOENT") {
                    throw statError;
                }
                ancestor = parent;
                continue;
            }
            throw error;
        }
    }
}

/**
Best-effort physical resolution for non-authoritative observational labels,
display keys, and telemetry only. Falls back to `path.resolve` when `realpath`
cannot resolve the target.

NEVER use this for workspace admission, OS confinement, authorization, or
security boundary checks; use {@link resolveExistingPhysicalPath},
{@link resolveExistingPhysicalDirectory}, or {@link resolvePathWithExistingAncestor}.
*/
export function resolveObservationalPath(target: string): string {
    const resolved = path.resolve(target);
    try {
        return realpathSync(resolved);
    } catch {
        return resolved;
    }
}
