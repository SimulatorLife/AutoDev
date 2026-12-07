/**
Read-only projection of verified external ChatGPT workspace bindings from
`$CODEX_HOME/mcp-gateway/external-workspaces.json`.

Used solely to join a `native:chatgpt:<digest>` session with the exact
`chatgpt:<role>:<workspaceLabel>:<session>` XACPX coordinator handles (and
admitted workspace labels) recorded at gateway admission. Never grants
authority, never guesses by workspace or time, and fails closed to empty when
missing, symlinked, world-readable, or malformed.
*/
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";

import { compareStrings, isChatgptConversationDigest, isRecord, safeAutoDevelopmentSessionId } from "@simulatorlife/autodev-core";

const MAX_EXTERNAL_WORKSPACES_BYTES = 1024 * 1024;
const NATIVE_CHATGPT_PREFIX = "native:chatgpt:";
const ROLE_PATTERN = /^[a-z0-9-]+$/u;
const WORKSPACE_LABEL_PATTERN = /^[A-Za-z0-9_. -]{1,128}$/u;

export interface ChatgptWorkspaceBindingEvidence {
    readonly conversationKey: string;
    readonly role: string;
    readonly workspaceLabel: string;
    readonly session: string;
    readonly admittedAt: string;
    readonly endedAt: string | null;
}

function externalWorkspacesFile(codexHome: string): string {
    return path.join(codexHome, "mcp-gateway", "external-workspaces.json");
}

function parseBindingEntry(raw: unknown): ChatgptWorkspaceBindingEvidence | null {
    if (!isRecord(raw)) return null;
    const conversationKey = typeof raw.conversationKey === "string" ? raw.conversationKey.trim().toLowerCase() : "";
    if (!isChatgptConversationDigest(conversationKey)) return null;
    const role = typeof raw.role === "string" ? raw.role.trim().toLowerCase() : "";
    if (!ROLE_PATTERN.test(role)) return null;
    const workspaceLabel = typeof raw.workspaceLabel === "string" ? raw.workspaceLabel.trim() : "";
    if (!WORKSPACE_LABEL_PATTERN.test(workspaceLabel)) return null;
    const session = safeAutoDevelopmentSessionId(raw.session);
    if (session === null) return null;
    const admittedAt = typeof raw.admittedAt === "string" && Number.isFinite(Date.parse(raw.admittedAt)) ? raw.admittedAt : "";
    const endedAt = typeof raw.endedAt === "string" && Number.isFinite(Date.parse(raw.endedAt)) ? raw.endedAt : null;
    return { conversationKey, role, workspaceLabel, session, admittedAt, endedAt };
}

export function readChatgptWorkspaceBindings(codexHome: string): readonly ChatgptWorkspaceBindingEvidence[] {
    const file = externalWorkspacesFile(codexHome);
    try {
        const directoryStat = lstatSync(path.dirname(file));
        if (!directoryStat.isDirectory() || (directoryStat.mode & 0o077) !== 0) return [];
    } catch {
        return [];
    }
    let descriptor: number;
    try {
        descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        return [];
    }
    try {
        const stat = fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > MAX_EXTERNAL_WORKSPACES_BYTES) {
            return [];
        }
        const parsed: unknown = JSON.parse(readFileSync(descriptor, "utf8"));
        if (!isRecord(parsed)) return [];
        const entries: ChatgptWorkspaceBindingEvidence[] = [];
        // Read active bindings and archived historical bindings (workspace switches,
        // revocations, expirations) so historical coordinator handles stay joinable.
        for (const list of [parsed.bindings, parsed.history, parsed.revoked]) {
            if (!Array.isArray(list)) continue;
            for (const candidate of list) {
                const entry = parseBindingEntry(candidate);
                if (entry) entries.push(entry);
            }
        }
        return entries;
    } catch {
        return [];
    } finally {
        closeSync(descriptor);
    }
}

export function chatgptDigestFromNativeSessionId(sessionId: string): string | null {
    if (!sessionId.startsWith(NATIVE_CHATGPT_PREFIX)) return null;
    const digest = sessionId.slice(NATIVE_CHATGPT_PREFIX.length);
    return isChatgptConversationDigest(digest) ? digest : null;
}

/**
Exact XACPX coordinator session handles owned by `native:chatgpt:<digest>`
according to verified active and historical gateway workspace bindings.
*/
export function coordinatorSessionsForNativeChatgpt(sessionId: string, bindings: readonly ChatgptWorkspaceBindingEvidence[]): string[] {
    const digest = chatgptDigestFromNativeSessionId(sessionId);
    if (digest === null) return [];
    const handles = new Set<string>();
    for (const binding of bindings) {
        if (binding.conversationKey !== digest) continue;
        handles.add(`chatgpt:${binding.role}:${binding.workspaceLabel}:${binding.session}`);
    }
    return [...handles];
}

/**
Reverse-resolve a bound `chatgpt:<role>:<workspaceLabel>:<session>` coordinator
handle back to its verified `native:chatgpt:<digest>` parent session. Fails
closed to null when unmatched or ambiguous.
*/
export function nativeChatgptSessionForCoordinator(
    parentSessionId: string | null | undefined,
    bindings: readonly ChatgptWorkspaceBindingEvidence[]
): string | null {
    if (!parentSessionId || !parentSessionId.startsWith("chatgpt:")) return null;
    const firstColon = parentSessionId.indexOf(":");
    const secondColon = parentSessionId.indexOf(":", firstColon + 1);
    const lastColon = parentSessionId.lastIndexOf(":");
    if (secondColon <= firstColon + 1 || lastColon <= secondColon + 1 || lastColon >= parentSessionId.length - 1) {
        return null;
    }
    const role = parentSessionId.slice(firstColon + 1, secondColon);
    const workspaceLabel = parentSessionId.slice(secondColon + 1, lastColon);
    const session = parentSessionId.slice(lastColon + 1);
    if (session.startsWith("conversation-")) {
        const digest = session.slice("conversation-".length);
        return isChatgptConversationDigest(digest) ? `${NATIVE_CHATGPT_PREFIX}${digest}` : null;
    }
    const matchedKeys = new Set<string>();
    for (const binding of bindings) {
        if (binding.role === role && binding.workspaceLabel === workspaceLabel && binding.session === session) {
            matchedKeys.add(binding.conversationKey);
        }
    }
    if (matchedKeys.size !== 1) return null;
    const [key] = matchedKeys;
    return key ? `${NATIVE_CHATGPT_PREFIX}${key}` : null;
}

/**
Most recently admitted verified workspace label for a `native:chatgpt:<digest>`
session, or null when none is recorded.
*/
export function workspaceLabelForNativeChatgpt(sessionId: string, bindings: readonly ChatgptWorkspaceBindingEvidence[]): string | null {
    const digest = chatgptDigestFromNativeSessionId(sessionId);
    if (digest === null) return null;
    let latest: ChatgptWorkspaceBindingEvidence | null = null;
    for (const binding of bindings) {
        if (binding.conversationKey !== digest) continue;
        if (latest === null || binding.admittedAt > latest.admittedAt) latest = binding;
    }
    return latest?.workspaceLabel ?? null;
}

/**
Chronological unique workspace labels admitted for a `native:chatgpt:<digest>`
session across its full binding history (including workspace switches).
*/
export function workspaceHistoryForNativeChatgpt(sessionId: string, bindings: readonly ChatgptWorkspaceBindingEvidence[]): string[] {
    const digest = chatgptDigestFromNativeSessionId(sessionId);
    if (digest === null) return [];
    const matched = bindings.filter((binding) => binding.conversationKey === digest).sort((a, b) => compareStrings(a.admittedAt, b.admittedAt));
    const labels: string[] = [];
    for (const binding of matched) {
        if (!labels.includes(binding.workspaceLabel)) labels.push(binding.workspaceLabel);
    }
    return labels;
}

/**
Chronological timestamps (`firstAdmittedAt`, `latestActivityAt`) for a
`native:chatgpt:<digest>` session from its verified binding records.
*/
export function bindingTimestampsForNativeChatgpt(
    sessionId: string,
    bindings: readonly ChatgptWorkspaceBindingEvidence[]
): { readonly firstAdmittedAt: string | null; readonly latestActivityAt: string | null } {
    const digest = chatgptDigestFromNativeSessionId(sessionId);
    if (digest === null) return { firstAdmittedAt: null, latestActivityAt: null };
    let first: string | null = null;
    let latest: string | null = null;
    for (const binding of bindings) {
        if (binding.conversationKey !== digest) continue;
        if (binding.admittedAt) {
            if (first === null || binding.admittedAt < first) first = binding.admittedAt;
            if (latest === null || binding.admittedAt > latest) latest = binding.admittedAt;
        }
        if (binding.endedAt && (latest === null || binding.endedAt > latest)) latest = binding.endedAt;
    }
    return { firstAdmittedAt: first, latestActivityAt: latest };
}
