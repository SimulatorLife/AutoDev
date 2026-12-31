import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { isDeliveryBranch, type WorkspaceDelivery } from "@simulatorlife/autodev-core";

export interface GitHubRepositoryIdentity {
    readonly owner: string;
    readonly repository: string;
}

/**
What a command may ask the broker's GitHub transport to do: publish one branch,
or read the repository.
*/
export type GitHubOperation = "push" | "fetch";

export interface GitHubTransport {
    readonly repository: GitHubRepositoryIdentity;
    readonly endpoint: string;
    readonly remoteUrl: string;
    readonly clientAuthorization: string;
}

const MAX_GIT_CONFIG_BYTES = 128 * 1024;
const GIT_CONFIG_VALUE_TERMINATOR_PATTERN = /[\s#;]/u;
const NUL_CHARACTER = String.fromCharCode(0);
const UNICODE_REPLACEMENT_CHARACTER = "\u{FFFD}";

function isAsciiLetter(character: string): boolean {
    const code = character.charCodeAt(0);
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(character: string): boolean {
    const code = character.charCodeAt(0);
    return code >= 48 && code <= 57;
}

function isAsciiAlphaNumeric(character: string): boolean {
    return isAsciiLetter(character) || isAsciiDigit(character);
}

function isValidOwner(owner: string): boolean {
    if (owner.length === 0 || owner.length > 39 || !isAsciiAlphaNumeric(owner[0]!) || !isAsciiAlphaNumeric(owner.at(-1)!)) return false;
    for (const character of owner) {
        if (character !== "-" && !isAsciiAlphaNumeric(character)) return false;
    }
    return true;
}

function isValidRepository(repository: string): boolean {
    if (repository.length === 0 || repository.length > 100 || !isAsciiAlphaNumeric(repository[0]!)) return false;
    for (const character of repository) {
        if (character !== "." && character !== "_" && character !== "-" && !isAsciiAlphaNumeric(character)) return false;
    }
    return !repository.endsWith(".");
}

export function parseGitHubRepositoryIdentity(workspaceId: string | null | undefined): GitHubRepositoryIdentity | null {
    if (!workspaceId || workspaceId.length > 140) return null;
    const separator = workspaceId.indexOf("/");
    if (separator <= 0 || separator !== workspaceId.lastIndexOf("/")) return null;
    const owner = workspaceId.slice(0, separator);
    const repository = workspaceId.slice(separator + 1);
    if (!isValidOwner(owner) || !isValidRepository(repository)) return null;
    return { owner, repository };
}

/**
Validate one Git branch name before using it to build a fully qualified ref.
This intentionally accepts a conservative ASCII subset of Git's ref grammar.
*/
export function isSafeGitBranchName(value: string): boolean {
    if (
        value === "@" ||
        value.length === 0 ||
        value.length > 128 ||
        value.startsWith("-") ||
        value.startsWith("/") ||
        value.endsWith("/") ||
        value.includes("//") ||
        value.includes("..") ||
        value.includes("@{")
    ) {
        return false;
    }
    for (const character of value) {
        if (character !== "." && character !== "_" && character !== "-" && character !== "/" && !isAsciiAlphaNumeric(character)) {
            return false;
        }
    }
    return value.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}

/**
Whether a workspace's delivery lets this branch be pushed. Pull-request
delivery publishes only its own `autodev/` branches, so its base branch moves
through a reviewed merge and nothing else.
*/
export function isPublishableBranch(branch: string, delivery: WorkspaceDelivery): boolean {
    return delivery === "local" || isDeliveryBranch(branch);
}

function hasSameFileIdentity(before: ReturnType<typeof fstatSync>, after: ReturnType<typeof fstatSync>): boolean {
    return before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs;
}

function isWhitespace(character: string): boolean {
    return character.trim().length === 0;
}

function parseSimpleGitConfigValue(value: string): string | null {
    if (value.startsWith('"')) {
        const closingQuote = value.indexOf('"', 1);
        if (closingQuote === -1) return null;
        const remainder = value.slice(closingQuote + 1).trimStart();
        if (remainder.length > 0 && remainder[0] !== "#" && remainder[0] !== ";") return null;
        return value.slice(1, closingQuote);
    }

    const separatorIndex = value.search(GIT_CONFIG_VALUE_TERMINATOR_PATTERN);
    const tokenEnd = separatorIndex === -1 ? value.length : separatorIndex;
    const token = value.slice(0, tokenEnd);
    if (token.length === 0) return null;
    const remainder = value.slice(tokenEnd);
    if (remainder.length === 0) return token;
    if (!isWhitespace(remainder[0]!)) return null;
    const comment = remainder.trimStart();
    return comment.startsWith("#") || comment.startsWith(";") ? token : null;
}

interface GitConfigSection {
    readonly section: string;
    readonly subsection: string;
}

function isSectionNameCharacter(character: string): boolean {
    return isAsciiAlphaNumeric(character) || character === "." || character === "-";
}

function parseGitConfigSectionHeader(line: string): GitConfigSection | null {
    const closingBracket = line.indexOf("]");
    if (closingBracket === -1 || !line.startsWith("[")) return null;
    const trailing = line.slice(closingBracket + 1).trimStart();
    if (trailing.length > 0 && trailing[0] !== "#" && trailing[0] !== ";") return null;

    const contents = line.slice(1, closingBracket);
    let sectionEnd = 0;
    while (sectionEnd < contents.length && !isWhitespace(contents[sectionEnd]!)) sectionEnd += 1;
    const section = contents.slice(0, sectionEnd);
    if (section.length === 0 || !isAsciiLetter(section[0]!)) return null;
    for (const character of section) {
        if (!isSectionNameCharacter(character)) return null;
    }

    const subsectionText = contents.slice(sectionEnd).trim();
    if (subsectionText.length === 0) return { section: section.toLowerCase(), subsection: "" };
    if (!subsectionText.startsWith('"') || !subsectionText.endsWith('"')) return null;
    const subsection = subsectionText.slice(1, -1);
    if (subsection.includes('"')) return null;
    return { section: section.toLowerCase(), subsection };
}

interface GitConfigAssignment {
    readonly key: string;
    readonly value: string;
}

function parseGitConfigAssignment(line: string): GitConfigAssignment | null {
    const equals = line.indexOf("=");
    const key = (equals === -1 ? line : line.slice(0, equals)).trimEnd();
    if (key.length === 0 || !isAsciiLetter(key[0]!)) return null;
    for (const character of key) {
        if (character !== "-" && !isAsciiAlphaNumeric(character)) return null;
    }
    return { key: key.toLowerCase(), value: equals === -1 ? "" : line.slice(equals + 1).trimStart() };
}

interface GitConfigState {
    section: string;
    subsection: string;
    remoteSections: number;
    originSections: number;
    originUrl: string | null;
    readonly seenOriginKeys: Set<string>;
}

function isGitConfigSectionSelected(state: GitConfigState, next: GitConfigSection): boolean {
    state.section = next.section;
    state.subsection = next.subsection;
    if (next.section === "include" || next.section === "includeif") return false;
    if (next.section !== "remote") return true;
    state.remoteSections += 1;
    if (next.subsection !== "origin") return false;
    state.originSections += 1;
    return state.originSections === 1;
}

function isGitConfigAssignmentAccepted(state: GitConfigState, assignment: GitConfigAssignment): boolean {
    const { key, value } = assignment;
    if (state.section === "url" && (key === "insteadof" || key === "pushinsteadof")) return false;
    if (state.section !== "remote" || state.subsection !== "origin") return true;
    if (state.seenOriginKeys.has(key)) return false;
    state.seenOriginKeys.add(key);

    if (key === "url") {
        state.originUrl = parseSimpleGitConfigValue(value);
        return state.originUrl !== null;
    }
    if (key === "fetch") return parseSimpleGitConfigValue(value) !== null;
    return false;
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
        if (!before.isFile() || before.size === 0 || before.size > MAX_GIT_CONFIG_BYTES) return false;
        const text = readFileSync(descriptor).toString("utf8");
        const after = fstatSync(descriptor);
        if (
            !hasSameFileIdentity(before, after) ||
            text.includes(NUL_CHARACTER) ||
            text.includes(UNICODE_REPLACEMENT_CHARACTER) ||
            text.includes("\\")
        ) {
            return false;
        }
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
    const state: GitConfigState = {
        section: "",
        subsection: "",
        remoteSections: 0,
        originSections: 0,
        originUrl: null,
        seenOriginKeys: new Set()
    };

    for (const rawLine of text.split("\n")) {
        const line = rawLine.trim();
        if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;

        if (line.startsWith("[")) {
            const section = parseGitConfigSectionHeader(line);
            if (section === null || !isGitConfigSectionSelected(state, section)) return null;
            continue;
        }

        if (state.section.length === 0) return null;
        const assignment = parseGitConfigAssignment(line);
        if (assignment === null || !isGitConfigAssignmentAccepted(state, assignment)) return null;
    }

    return state.remoteSections === 1 && state.originSections === 1 ? state.originUrl : null;
}
