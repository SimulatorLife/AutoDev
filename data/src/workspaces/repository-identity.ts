import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

import { isPathWithin } from "../files/path-containment.ts";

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
const REMOTE_OR_BRANCH_SECTION_PATTERN = /^\[(remote|branch)\s+"([^"\\]+)"\]$/iu;
const SIMPLE_CONFIG_TOKEN_PATTERN = /^[^\s"\\#;]+$/u;
const CONFIG_WHITESPACE_PATTERN = /\s/u;
const TRACKING_KEY_PATTERN = /^(?:remote|merge|url)\b/iu;
const EXTERNAL_CONFIG_SECTION_PATTERN = /^\[include(?:if)?(?:\s|\])/iu;
const URL_SCHEME_PATTERN = /^(?:https?|ssh|git):\/\//iu;
const NETWORK_HOST_PATTERN = /^[a-z0-9.-]+$/iu;
const LOCAL_DRIVE_PATTERN = /^[a-z]:[/\\]/iu;
const GIT_SUFFIX_PATTERN = /\.git$/gu;
const SLASH_EDGES_PATTERN = /^\/+|\/+$/gu;
const SEGMENT_PATTERN = /^[a-z0-9._-]+$/iu;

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

interface RepositoryRemoteAlias {
    readonly id: string;
    readonly host: string;
}

interface RepositoryRemoteEvidence {
    readonly aliases: readonly RepositoryRemoteAlias[];
    readonly trackedId: string | null;
    readonly hasTracking: boolean;
}

/**
All unambiguous named remote aliases, not an authorization grant.
*/
export function readRepositoryRemoteIds(repositoryRoot: string, host?: string): readonly string[] {
    const aliases = repositoryRemoteEvidence(repositoryRoot)?.aliases ?? [];
    return Array.from(new Set(aliases.filter((alias) => host === undefined || alias.host === host).map((alias) => alias.id)));
}

/**
Resolve descriptive repository attribution: exact local branch tracking
first, then a unique available remote alias. The caller's optional list
restricts candidates; it cannot turn an upstream outside that list into a
different repository. Never choose the first or named origin by convention.
*/
export function readRepositoryWorkspaceId(repositoryRoot: string, workspaces?: readonly string[] | undefined): string | null {
    const evidence = repositoryRemoteEvidence(repositoryRoot);
    if (!evidence) return null;
    if (evidence.hasTracking) {
        return evidence.trackedId && (workspaces === undefined || workspaces.includes(evidence.trackedId)) ? evidence.trackedId : null;
    }
    const eligible = evidence.aliases.filter((alias) => workspaces === undefined || workspaces.includes(alias.id));
    const first = eligible[0];
    return first && eligible.every((alias) => alias.host === first.host && alias.id === first.id) ? first.id : null;
}

interface ConfigValueSet {
    readonly values: Set<string>;
    invalid: boolean;
}

function configValueSet(): ConfigValueSet {
    return { values: new Set(), invalid: false };
}

interface TrackingValues {
    readonly remote: ConfigValueSet;
    readonly merge: ConfigValueSet;
}

function singleConfigValue(entry: ConfigValueSet): string | null {
    return !entry.invalid && entry.values.size === 1 ? (entry.values.values().next().value ?? null) : null;
}

interface RemoteTrackingConfig {
    readonly remotes: Map<string, ConfigValueSet>;
    readonly branches: Map<string, TrackingValues>;
}

function hasOnlyConfigComment(remainder: string): boolean {
    const suffix = remainder.trim();
    return suffix.length === 0 || suffix.startsWith("#") || suffix.startsWith(";");
}

function configSection(line: string): { readonly kind: string; readonly name: string } | null {
    const end = line.indexOf('"]');
    if (end === -1 || !hasOnlyConfigComment(line.slice(end + 2))) return null;
    const match = REMOTE_OR_BRANCH_SECTION_PATTERN.exec(line.slice(0, end + 2));
    return match ? { kind: match[1]!.toLowerCase(), name: match[2]! } : null;
}

function simpleConfigValue(value: string): string | null {
    if (value.startsWith('"')) {
        const end = value.indexOf('"', 1);
        if (end === -1 || !hasOnlyConfigComment(value.slice(end + 1))) return null;
        const token = value.slice(1, end);
        return SIMPLE_CONFIG_TOKEN_PATTERN.test(token) ? token : null;
    }
    const separator = value.search(CONFIG_WHITESPACE_PATTERN);
    const token = separator < 0 ? value : value.slice(0, separator);
    return SIMPLE_CONFIG_TOKEN_PATTERN.test(token) && (separator < 0 || hasOnlyConfigComment(value.slice(separator))) ? token : null;
}

type TrackingKey = "url" | "remote" | "merge";
type TrackingSection = Partial<Record<TrackingKey, ConfigValueSet>>;

function collectTrackingValue(line: string, key: TrackingKey, values: ConfigValueSet): void {
    const equals = line.indexOf("=");
    const value = equals === -1 || line.slice(0, equals).trim().toLowerCase() !== key ? null : simpleConfigValue(line.slice(equals + 1).trim());
    if (value === null) values.invalid = true;
    else values.values.add(value);
}

function establishTrackingSection(line: string, config: RemoteTrackingConfig): TrackingSection | null {
    const section = configSection(line);
    if (!section) return null;
    if (section.kind === "remote") {
        const values = config.remotes.get(section.name) ?? configValueSet();
        config.remotes.set(section.name, values);
        return { url: values };
    }
    const values = config.branches.get(section.name) ?? { remote: configValueSet(), merge: configValueSet() };
    config.branches.set(section.name, values);
    return values;
}

function parseRemoteTrackingConfig(content: string): RemoteTrackingConfig | null {
    const config: RemoteTrackingConfig = { remotes: new Map(), branches: new Map() };
    let section: TrackingSection | null = null;
    for (const raw of content.split("\n")) {
        const line = raw.trim();
        if (line.startsWith("[")) {
            if (EXTERNAL_CONFIG_SECTION_PATTERN.test(line)) return null;
            section = establishTrackingSection(line, config);
            continue;
        }
        if (!section) continue;
        const key = TRACKING_KEY_PATTERN.exec(line)?.[0]?.toLowerCase() as TrackingKey | undefined;
        if (key === undefined) continue;
        const entry = section[key];
        if (entry) collectTrackingValue(line, key, entry);
    }
    return config;
}

function resolveRemoteAliases(remotes: ReadonlyMap<string, ConfigValueSet>): Map<string, RepositoryRemoteAlias> {
    const remoteAliases = new Map<string, RepositoryRemoteAlias>();
    for (const [name, entry] of remotes) {
        if (entry.values.size === 0 || entry.invalid) continue;
        const aliases = Array.from(entry.values, parseRemoteRepository);
        const first = aliases[0];
        if (first && aliases.every((alias) => alias?.id === first.id && alias.host === first.host)) remoteAliases.set(name, first);
    }
    return remoteAliases;
}

function resolveTrackingAlias(
    head: RepositoryHeadState,
    branches: ReadonlyMap<string, TrackingValues>,
    remoteAliases: ReadonlyMap<string, RepositoryRemoteAlias>
): { readonly trackedId: string | null; readonly hasTracking: boolean } {
    const upstream = head.status === "branch" ? branches.get(head.branch) : undefined;
    if (!upstream || (!upstream.remote.invalid && !upstream.merge.invalid && upstream.remote.values.size === 0 && upstream.merge.values.size === 0)) {
        return { trackedId: null, hasTracking: false };
    }
    const remote = singleConfigValue(upstream.remote);
    const merge = singleConfigValue(upstream.merge);
    const mergePrefix = "refs/heads/";
    const trackedId =
        remote && merge?.startsWith(mergePrefix) && isValidGitBranchName(merge.slice(mergePrefix.length))
            ? (remoteAliases.get(remote)?.id ?? null)
            : null;
    return { trackedId, hasTracking: true };
}

function repositoryRemoteEvidence(repositoryRoot: string): RepositoryRemoteEvidence | null {
    const metadata = resolveRepositoryMetadataDirectories(repositoryRoot, MAX_SUBMODULE_DEPTH);
    if (metadata === null) return null;
    const content = readRepositoryMetadata(path.join(metadata.commonDirectory, "config"), MAX_GIT_CONFIG_BYTES);
    if (content === null) return null;
    // We read only the verified common config and local HEAD. Unreadable or
    // external config cannot prove how Git would interpret an override.
    try {
        lstatSync(path.join(metadata.gitDirectory, "config.worktree"));
        return null;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    const config = parseRemoteTrackingConfig(content);
    if (!config) return null;
    const remoteAliases = resolveRemoteAliases(config.remotes);
    let head = readRepositoryHeadFile(metadata.gitDirectory);
    // Detached linked checkouts have no branch upstream. The verified common
    // primary HEAD may still supply descriptive repository evidence.
    if (head.status === "detached" && metadata.gitDirectory !== metadata.commonDirectory) {
        head = readRepositoryHeadFile(metadata.commonDirectory);
    }
    const aliases = Array.from(remoteAliases.values());
    return { aliases, ...resolveTrackingAlias(head, config.branches, remoteAliases) };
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
    return readRepositoryHeadFile(metadata.gitDirectory);
}

function readRepositoryHeadFile(gitDirectory: string): RepositoryHeadState {
    const content = readRepositoryMetadata(path.join(gitDirectory, "HEAD"), MAX_POINTER_BYTES);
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

function remoteLocation(url: string): { host: string; pathname: string } | null {
    if (URL_SCHEME_PATTERN.test(url)) {
        try {
            const parsed = new URL(url);
            return { host: parsed.hostname.toLowerCase(), pathname: parsed.pathname };
        } catch {
            return null;
        }
    }
    // The other supported Git spelling is an SCP-style remote, not a local
    // filesystem path. A host alias is descriptive evidence, not github.com.
    if (url.includes("://") || LOCAL_DRIVE_PATTERN.test(url)) return null;
    const colon = url.indexOf(":");
    if (colon === -1) return null;
    const host = url.slice(0, colon).split("@").at(-1)?.toLowerCase();
    return host && NETWORK_HOST_PATTERN.test(host) ? { host, pathname: url.slice(colon + 1) } : null;
}

function parseRemoteRepository(url: string): RepositoryRemoteAlias | null {
    const location = remoteLocation(url);
    if (!location || !NETWORK_HOST_PATTERN.test(location.host)) return null;
    const segments = location.pathname
        .replaceAll(GIT_SUFFIX_PATTERN, "")
        .replaceAll(SLASH_EDGES_PATTERN, "")
        .split("/")
        .filter((segment) => segment.length > 0);
    if (segments.length < 2 || (location.host === "github.com" && segments.length !== 2)) return null;
    const owner = segments.at(-2);
    const repository = segments.at(-1);
    if (
        !owner ||
        !repository ||
        owner === "." ||
        owner === ".." ||
        repository === "." ||
        repository === ".." ||
        !SEGMENT_PATTERN.test(owner) ||
        !SEGMENT_PATTERN.test(repository)
    )
        return null;
    return { host: location.host, id: owner + "/" + repository };
}

/**
Return a normalized owner/repository pair from a network Git remote. Never
derive repository labels from a local filesystem path or URL credentials.
*/
export function projectIdFromRemoteUrl(url: string): string | null {
    return parseRemoteRepository(url)?.id ?? null;
}
