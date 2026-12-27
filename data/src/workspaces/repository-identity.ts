import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

import { isPathWithin } from "../files/path-containment.ts";

const REMOTE_URL_PATTERN = /^url\s*=\s*(\S.*)$/u;
const GITDIR_PATTERN = /^gitdir: (.+)$/u;
const POINTER_PATTERN = /^(.+)$/u;
const FINAL_NEWLINE_PATTERN = /\r?\n$/u;
const INVALID_POINTER_CHARACTERS = /[\r\n\0]/u;
const MAX_POINTER_BYTES = 4096;
const MAX_GIT_CONFIG_BYTES = 1024 * 1024;

const DETACHED_HEAD_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
const CORE_SECTION_PATTERN = /^\[core\]$/iu;
const CORE_WORKTREE_PATTERN = /^worktree[ \t]*=[ \t]*(?:"([^"\\]+)"|([^ \t"\\][^"\\]*))$/iu;
const CORE_WORKTREE_KEY_PATTERN = /^worktree\b/iu;
const MAX_SUBMODULE_DEPTH = 32;
const MAX_ENCLOSING_ANCESTORS = 64;
const REMOTE_SECTION_PATTERN = /^\[remote\s+"[^"]+"\]$/u;
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const URL_CREDENTIALS_PATTERN = /^[^/@]*@/u;
const URL_PATH_PREFIX_PATTERN = /^[^/:]+[:/]/u;
const GIT_SUFFIX_PATTERN = /\.git$/gu;
const SLASH_EDGES_PATTERN = /^\/+|\/+$/gu;
const SEGMENT_PATTERN = /^[^/\s]+$/u;

/**
The nearest physical checkout boundary. A malformed/redirected marker remains
a boundary; unreadable metadata must not masquerade as its absence.
*/
export function nearestRepositoryBoundary(directory: string): { readonly root: string; readonly status: "found" | "absent" | "unavailable" } {
    for (let candidate = directory; ; candidate = path.dirname(candidate)) {
        try {
            lstatSync(path.join(candidate, ".git"));
            return { root: candidate, status: "found" };
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ENOTDIR") return { root: candidate, status: "unavailable" };
        }
        const parent = path.dirname(candidate);
        if (parent === candidate) return { root: directory, status: "absent" };
    }
}

/**
Return the workspace ID named by the repository's Git remotes.

When a workspace list is supplied, only IDs present in it qualify. Without
that list, the first usable remote is returned.
*/
export function readRepositoryWorkspaceId(repositoryRoot: string, workspaces?: readonly string[] | undefined): string | null {
    const ids = repositoryRemoteIds(repositoryRoot);
    if (ids.length === 0) return null;
    if (workspaces === undefined) return ids[0] ?? null;
    for (const id of ids) {
        if (workspaces.includes(id)) return id;
    }
    return null;
}

function repositoryRemoteIds(repositoryRoot: string): readonly string[] {
    const common = readRepositoryCommonDirectory(repositoryRoot);
    if (common === null) return [];
    const content = readRepositoryMetadata(path.join(common, "config"), MAX_GIT_CONFIG_BYTES);
    if (content === null) return [];
    const ids: string[] = [];
    let isInRemote = false;
    for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("[")) {
            isInRemote = REMOTE_SECTION_PATTERN.test(trimmed);
            continue;
        }
        if (!isInRemote) continue;
        const match = REMOTE_URL_PATTERN.exec(trimmed);
        if (match === null) continue;
        const url = match[1];
        if (url === undefined) continue;
        const id = projectIdFromRemoteUrl(url.trim());
        if (id !== null && !ids.includes(id)) ids.push(id);
    }
    return ids;
}

/**
Read a bounded regular metadata file without following its final symlink.
Repository metadata informs identity, never authorization. A malformed or
unavailable pointer is not evidence for a different repository.
*/
function readRepositoryMetadata(file: string, maximumBytes: number): string | null {
    let descriptor: number | undefined;
    try {
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximumBytes) return null;
        const bytes = Buffer.alloc(stat.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
            const length = readSync(descriptor, bytes, offset, bytes.length - offset, null);
            if (length === 0) break;
            offset += length;
        }
        return offset === stat.size ? bytes.subarray(0, offset).toString("utf8") : null;
    } catch {
        return null;
    } finally {
        if (descriptor !== undefined) closeSync(descriptor);
    }
}

function resolveMetadataDirectory(directory: string): string | null {
    try {
        return lstatSync(directory).isDirectory() ? realpathSync(directory) : null;
    } catch {
        return null;
    }
}

function metadataPointer(file: string, pattern = POINTER_PATTERN): string | null {
    const content = readRepositoryMetadata(file, MAX_POINTER_BYTES);
    if (content === null) return null;
    const line = content.replace(FINAL_NEWLINE_PATTERN, "");
    if (INVALID_POINTER_CHARACTERS.test(line)) return null;
    const value = pattern.exec(line)?.[1];
    return value ? path.resolve(path.dirname(file), value) : null;
}

/**
The state of a checkout's validated HEAD file.
*/
export type RepositoryHeadState =
    { readonly status: "branch"; readonly branch: string } | { readonly status: "detached" } | { readonly status: "unavailable" };

interface RepositoryMetadataDirectories {
    readonly gitDirectory: string;
    readonly commonDirectory: string;
}

function isValidGitBranchName(branch: string): boolean {
    if (
        branch === "@" ||
        branch.length === 0 ||
        branch.startsWith("/") ||
        branch.endsWith("/") ||
        branch.endsWith(".") ||
        branch.includes("//") ||
        branch.includes("@{") ||
        Array.from(branch).some((character) => {
            const code = character.charCodeAt(0);
            return code <= 0x20 || code === 0x7f || [0x7e, 0x5e, 0x3a, 0x3f, 0x2a, 0x5b, 0x5c].includes(code);
        })
    ) {
        return false;
    }
    return branch
        .split("/")
        .every((segment) => segment.length > 0 && segment !== "." && segment !== ".." && !segment.startsWith(".") && !segment.endsWith(".lock"));
}

/**
A submodule's own metadata is inside a verified enclosing repository's
modules tree. A direct, unambiguous core.worktree setting must point back
to this exact checkout. Never follow Git config includes to infer identity.
*/
function isWithinEnclosingModules(checkout: string, gitDirectory: string, remainingDepth: number): boolean {
    if (remainingDepth === 0) return false;
    let ancestor = path.dirname(checkout);
    for (let inspected = 0; inspected < MAX_ENCLOSING_ANCESTORS && ancestor !== path.dirname(ancestor); inspected += 1) {
        try {
            lstatSync(path.join(ancestor, ".git"));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
            ancestor = path.dirname(ancestor);
            continue;
        }
        // Only the nearest enclosing Git boundary can supply submodule
        // ownership; an invalid marker cannot be skipped to a grandparent.
        const parent = resolveRepositoryMetadataDirectories(ancestor, remainingDepth - 1);
        if (parent === null) return false;
        const modules = resolveMetadataDirectory(path.join(parent.commonDirectory, "modules"));
        return modules !== null && modules !== gitDirectory && isPathWithin(modules, gitDirectory);
    }
    return false;
}

function isVerifiedSubmodule(checkout: string, gitDirectory: string, remainingDepth: number): boolean {
    if (!isWithinEnclosingModules(checkout, gitDirectory, remainingDepth)) return false;
    const config = readRepositoryMetadata(path.join(gitDirectory, "config"), MAX_GIT_CONFIG_BYTES);
    if (config === null) return false;
    let isCore = false;
    let worktree: string | undefined;
    for (const rawLine of config.split("\n")) {
        const line = rawLine.trim();
        if (line.startsWith("[")) {
            isCore = CORE_SECTION_PATTERN.test(line);
            continue;
        }
        if (!isCore) continue;
        const match = CORE_WORKTREE_PATTERN.exec(line);
        if (!match) {
            if (CORE_WORKTREE_KEY_PATTERN.test(line)) return false;
            continue;
        }
        if (worktree !== undefined) return false;
        worktree = match[1] ?? match[2];
    }
    return !!worktree && resolveMetadataDirectory(path.resolve(gitDirectory, worktree)) === checkout;
}

/**
Resolve a repository's physical shared Git directory. A linked checkout must
have the Git-created worktrees/<id> metadata and a reciprocal gitdir pointer
back to that exact checkout's .git file. Do not follow a lone .git/commondir
claim into another project's configuration. Ordinary .git directories are
still valid, including repositories without a remote. The returned directory
identifies a project; it is not the checkout root or a permission grant.
*/
export function readRepositoryCommonDirectory(repositoryRoot: string): string | null {
    return resolveRepositoryMetadataDirectories(repositoryRoot, MAX_SUBMODULE_DEPTH)?.commonDirectory ?? null;
}

/**
Return the current branch state from the validated checkout Git directory.
A detached HEAD is distinct from metadata that cannot be read safely.
*/
export function readRepositoryHeadState(repositoryRoot: string): RepositoryHeadState {
    const metadata = resolveRepositoryMetadataDirectories(repositoryRoot, MAX_SUBMODULE_DEPTH);
    if (metadata === null) return { status: "unavailable" };
    const content = readRepositoryMetadata(path.join(metadata.gitDirectory, "HEAD"), MAX_POINTER_BYTES);
    if (content === null) return { status: "unavailable" };
    const head = content.replace(FINAL_NEWLINE_PATTERN, "");
    if (INVALID_POINTER_CHARACTERS.test(head)) return { status: "unavailable" };
    const branchPrefix = "ref: refs/heads/";
    if (head.startsWith(branchPrefix)) {
        const branch = head.slice(branchPrefix.length);
        return isValidGitBranchName(branch) ? { status: "branch", branch } : { status: "unavailable" };
    }
    if (DETACHED_HEAD_PATTERN.test(head)) return { status: "detached" };
    return { status: "unavailable" };
}

function resolveRepositoryMetadataDirectories(repositoryRoot: string, remainingDepth: number): RepositoryMetadataDirectories | null {
    const checkout = resolveMetadataDirectory(repositoryRoot);
    if (checkout === null) return null;
    const dotGit = path.join(checkout, ".git");
    const ordinary = resolveMetadataDirectory(dotGit);
    if (ordinary !== null) return { gitDirectory: ordinary, commonDirectory: ordinary };

    const gitDirectoryPointer = metadataPointer(dotGit, GITDIR_PATTERN);
    const gitDirectory = gitDirectoryPointer === null ? null : resolveMetadataDirectory(gitDirectoryPointer);
    if (gitDirectory === null) return null;
    // A separate Git directory inside the exact checkout is already local
    // observation. External pointer-only metadata needs verified submodule
    // ownership; a standalone external separate-git-dir has no such proof.
    const commonFile = path.join(gitDirectory, "commondir");
    try {
        lstatSync(commonFile);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
        const isOwnedGitDirectory = isPathWithin(checkout, gitDirectory) || isVerifiedSubmodule(checkout, gitDirectory, remainingDepth);
        return isOwnedGitDirectory ? { gitDirectory, commonDirectory: gitDirectory } : null;
    }
    const worktrees = path.dirname(gitDirectory);
    const expectedCommon = path.dirname(worktrees);
    if (path.basename(worktrees) !== "worktrees" || resolveMetadataDirectory(path.join(expectedCommon, "worktrees")) !== worktrees) return null;
    const commonPointer = metadataPointer(commonFile);
    const common = commonPointer === null ? null : resolveMetadataDirectory(commonPointer);
    if (common !== expectedCommon) return null;

    const backlink = metadataPointer(path.join(gitDirectory, "gitdir"));
    if (backlink === null) return null;
    try {
        return lstatSync(backlink).isFile() && realpathSync(backlink) === dotGit ? { gitDirectory, commonDirectory: common } : null;
    } catch {
        return null;
    }
}

/**
Return the owner/repository pair encoded in a GitHub-style remote URL.
*/
export function projectIdFromRemoteUrl(url: string): string | null {
    const withoutScheme = url.replace(URL_SCHEME_PATTERN, "");
    const withoutCredentials = withoutScheme.replace(URL_CREDENTIALS_PATTERN, "");
    const withoutHost = withoutCredentials.replace(URL_PATH_PREFIX_PATTERN, "");
    const segments = withoutHost
        .replaceAll(GIT_SUFFIX_PATTERN, "")
        .replaceAll(SLASH_EDGES_PATTERN, "")
        .split("/")
        .filter((segment) => segment.length > 0);
    if (segments.length < 2) return null;
    const owner = segments.at(-2);
    const repository = segments.at(-1);
    if (owner === undefined || repository === undefined || !SEGMENT_PATTERN.test(owner) || !SEGMENT_PATTERN.test(repository)) {
        return null;
    }
    return owner + "/" + repository;
}
