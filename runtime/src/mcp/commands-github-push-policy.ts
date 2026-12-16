import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

export interface GitHubRepositoryIdentity {
    readonly owner: string;
    readonly repository: string;
}

export interface GitHubPushTransport {
    readonly repository: GitHubRepositoryIdentity;
    readonly endpoint: string;
    readonly remoteUrl: string;
    readonly clientAuthorization: string;
}

const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;
const REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const MAX_GIT_CONFIG_BYTES = 128 * 1024;

export function parseGitHubRepositoryIdentity(workspaceId: string | null | undefined): GitHubRepositoryIdentity | null {
    if (!workspaceId || workspaceId.length > 140) return null;
    const separator = workspaceId.indexOf("/");
    if (separator <= 0 || separator !== workspaceId.lastIndexOf("/")) return null;
    const owner = workspaceId.slice(0, separator);
    const repository = workspaceId.slice(separator + 1);
    if (!OWNER_PATTERN.test(owner) || !REPOSITORY_PATTERN.test(repository) || repository.endsWith(".")) return null;
    return { owner, repository };
}

/**
Validate one Git branch name before using it to build a fully qualified ref.
This intentionally accepts a conservative ASCII subset of Git's ref grammar.
*/
export function isSafeGitBranchName(value: string): boolean {
    if (
        !BRANCH_PATTERN.test(value) ||
        value === "@" ||
        value.startsWith("/") ||
        value.endsWith("/") ||
        value.includes("//") ||
        value.includes("..") ||
        value.includes("@{") ||
        /[\u0000-\u0020\u007f~^:?*\[\]\\]/u.test(value)
    ) {
        return false;
    }
    return value.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}

function sameFileIdentity(before: ReturnType<typeof fstatSync>, after: ReturnType<typeof fstatSync>): boolean {
    return before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs;
}

function parseSimpleGitConfigValue(value: string): string | null {
    const quoted = /^"([^"\\]*)"(?:\s*[#;].*)?$/u.exec(value);
    if (quoted) return quoted[1] ?? "";
    const plain = /^([^#;\s]+)(?:\s+[#;].*)?$/u.exec(value);
    return plain?.[1] ?? null;
}

/**
Read only the local origin declaration without following includes. The result
is a check against trusted workspace identity; the URL never selects the push
destination. Linked worktrees and noncanonical configuration fail closed.
*/
export function hasCanonicalGitHubOrigin(workspace: string, identity: GitHubRepositoryIdentity): boolean {
    let descriptor: number | undefined;
    try {
        const canonicalWorkspace = realpathSync(workspace);
        const gitDirectory = path.join(canonicalWorkspace, ".git");
        const gitDirectoryStat = lstatSync(gitDirectory);
        if (!gitDirectoryStat.isDirectory() || gitDirectoryStat.isSymbolicLink() || realpathSync(gitDirectory) !== gitDirectory) return false;

        const configPath = path.join(gitDirectory, "config");
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
        descriptor = openSync(configPath, flags);
        const before = fstatSync(descriptor);
        if (!before.isFile() || before.size <= 0 || before.size > MAX_GIT_CONFIG_BYTES) return false;
        const text = readFileSync(descriptor).toString("utf8");
        const after = fstatSync(descriptor);
        if (!sameFileIdentity(before, after) || text.includes("\u0000") || text.includes("\uFFFD") || text.includes("\\")) return false;
        const origin = readOriginUrl(text);
        if (origin === null) return false;

        const base = "https://github.com/" + identity.owner + "/" + identity.repository;
        return origin === base || origin === base + ".git";
    } catch {
        return false;
    } finally {
        if (descriptor !== undefined) closeSync(descriptor);
    }
}

function readOriginUrl(text: string): string | null {
    let section = "";
    let subsection = "";
    let remoteSections = 0;
    let originSections = 0;
    let originUrl: string | null = null;
    const seenOriginKeys = new Set<string>();

    for (const rawLine of text.split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || line.startsWith(";")) continue;

        if (line.startsWith("[")) {
            const header = /^\[([A-Za-z][A-Za-z0-9.-]*)(?:\s+"((?:[^"\\]|\\.)*)")?\]\s*(?:[#;].*)?$/u.exec(line);
            if (!header) return null;
            section = (header[1] ?? "").toLowerCase();
            subsection = header[2] ?? "";
            if (section === "include" || section === "includeif") return null;
            if (section === "remote") {
                remoteSections += 1;
                if (subsection !== "origin") return null;
                originSections += 1;
                if (originSections > 1) return null;
            }
            continue;
        }

        if (!section) return null;
        const assignment = /^([A-Za-z][A-Za-z0-9-]*)(?:\s*=\s*(.*))?$/u.exec(line);
        if (!assignment) return null;
        const key = (assignment[1] ?? "").toLowerCase();
        const value = assignment[2] ?? "";

        if (section === "url" && (key === "insteadof" || key === "pushinsteadof")) return null;
        if (section !== "remote" || subsection !== "origin") continue;
        if (seenOriginKeys.has(key)) return null;
        seenOriginKeys.add(key);

        if (key === "url") {
            originUrl = parseSimpleGitConfigValue(value);
            if (originUrl === null) return null;
        } else if (key === "fetch") {
            if (parseSimpleGitConfigValue(value) === null) return null;
        } else {
            return null;
        }
    }

    return remoteSections === 1 && originSections === 1 ? originUrl : null;
}
