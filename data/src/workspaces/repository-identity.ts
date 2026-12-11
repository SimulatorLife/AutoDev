import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const REMOTE_URL_PATTERN = /^url\s*=\s*(\S.*)$/u;
const GITDIR_PATTERN = /^gitdir:\s*(\S.*)$/mu;
const REMOTE_SECTION_PATTERN = /^\[remote\s+"[^"]+"\]$/u;
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const URL_CREDENTIALS_PATTERN = /^[^/@]*@/u;
const URL_PATH_PREFIX_PATTERN = /^[^/:]+[:/]/u;
const GIT_SUFFIX_PATTERN = /\.git$/gu;
const SLASH_EDGES_PATTERN = /^\/+|\/+$/gu;
const SEGMENT_PATTERN = /^[^/\s]+$/u;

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
    const configPath = gitConfigPath(repositoryRoot);
    if (configPath === null) return [];
    let content: string;
    try {
        content = readFileSync(configPath, "utf8");
    } catch {
        return [];
    }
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

function gitConfigPath(repositoryRoot: string): string | null {
    const dotGit = path.join(repositoryRoot, ".git");
    const config = path.join(dotGit, "config");
    if (existsSync(config)) return config;
    if (!existsSync(dotGit)) return null;
    let pointer: string;
    try {
        pointer = readFileSync(dotGit, "utf8");
    } catch {
        return null;
    }
    const match = GITDIR_PATTERN.exec(pointer);
    if (match === null) return null;
    const gitDirectory = match[1];
    if (gitDirectory === undefined) return null;
    const worktreeConfig = path.join(gitDirectory.trim(), "config");
    return existsSync(worktreeConfig) ? worktreeConfig : null;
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
