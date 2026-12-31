/**
Authoritative rollout discovery.

A Codex session is not one file: it is a root rollout plus a rollout per
subagent, and the root file names the session the children belong to. The
Codex app also *moves* a finished session's rollout out of `sessions/` and
into `archived_sessions/`, so a search of `sessions/` alone reports "no
rollout found" for exactly the sessions someone has finished with.

This module finds the files. It reads only the head of each rollout -- the
`session_meta` line -- because a rollout reaches tens of megabytes and the
head is all the join needs.
*/

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, type Stats, statSync } from "node:fs";
import path from "node:path";

import {
    clientSurfaceFromOriginator,
    compareStrings,
    isCodexNativeSessionClient,
    isRecord,
    type RecentSessionSummary,
    safeAutoDevelopmentSessionId,
    SESSION_RECENT_LIST_SCHEMA,
    type SessionRecentListResponse
} from "@simulatorlife/autodev-core";

import { bindingTimestampsForNativeChatgpt, readChatgptWorkspaceBindings, workspaceLabelForNativeChatgpt } from "./chatgpt-bindings.ts";
import type { MutableRecentSession } from "./mutable-session-types.ts";
import { readNativeSessionEvidence } from "./native-session-evidence.ts";

/**
The `session_meta` record, as it appears at the head of every rollout JSONL.
*/
export interface SessionMetaPayload {
    id?: string;
    session_id?: string;
    parent_thread_id?: string;
    thread_source?: string;
    agent_role?: string;
    agent_nickname?: string;
    model_provider?: string;
    cli_version?: string;
    originator?: string;
    cwd?: string;
    timestamp?: string;
}

const COLLATOR = new Intl.Collator();
const HEAD_READ_LIMIT = 4 * 1024 * 1024;
const HEAD_CHUNK_BYTES = 65_536;
const RECENT_SCAN_FILE_LIMIT = 600;

/**
Read the `session_meta` payload of a rollout, keeping only the known fields.

The rollout is untrusted JSON, so every field is read as `unknown` and
narrowed before it is kept.
*/
export function parseSessionMetaPayload(raw: unknown): SessionMetaPayload {
    if (!isRecord(raw)) return {};
    const meta: SessionMetaPayload = {};
    if (typeof raw.id === "string") meta.id = raw.id;
    if (typeof raw.session_id === "string") meta.session_id = raw.session_id;
    if (typeof raw.parent_thread_id === "string") meta.parent_thread_id = raw.parent_thread_id;
    if (typeof raw.thread_source === "string") meta.thread_source = raw.thread_source;
    if (typeof raw.agent_role === "string") meta.agent_role = raw.agent_role;
    if (typeof raw.agent_nickname === "string") meta.agent_nickname = raw.agent_nickname;
    if (typeof raw.model_provider === "string") meta.model_provider = raw.model_provider;
    if (typeof raw.cli_version === "string") meta.cli_version = raw.cli_version;
    if (typeof raw.originator === "string") meta.originator = raw.originator;
    if (typeof raw.cwd === "string") meta.cwd = raw.cwd;
    if (typeof raw.timestamp === "string") meta.timestamp = raw.timestamp;
    return meta;
}

/**
Where rollouts live.

The Codex app archives a session by moving its rollout out of `sessions/` and
into `archived_sessions/`, so an archived session is still worth reading.
*/
export function rolloutRoots(codexHome: string): string[] {
    return [path.join(codexHome, "sessions"), path.join(codexHome, "archived_sessions")];
}

interface DirectoryListing {
    readonly modifiedNs: bigint;
    readonly inode: bigint;
    readonly rollouts: readonly string[];
    readonly directories: readonly string[];
}

/**
The most directory listings kept between walks.

The rollout roots hold one directory per day, so a long-lived process keeps
a listing per day it has seen; the bound only stops unrelated roots, such as
the temporary homes tests create, from accumulating without end.
*/
const DIRECTORY_LISTING_LIMIT = 8192;

const directoryListings = new Map<string, DirectoryListing>();

/**
Forget every cached directory listing.
*/
export function clearRolloutDirectoryCache(): void {
    directoryListings.clear();
}

/**
One directory's rollouts and subdirectories, read again only when the
directory changed.

A directory's modification time moves whenever an entry is added, removed
or renamed, so a listing taken at the same modification time (to the
nanosecond) and inode is still the directory's listing. The rollout roots
hold one directory per day and only today's changes, so a walk costs one
`stat` per directory rather than one `readdir`.
*/
function listDirectory(directory: string): DirectoryListing {
    const stats = statSync(directory, { bigint: true });
    const cached = directoryListings.get(directory);
    if (cached?.modifiedNs === stats.mtimeNs && cached.inode === stats.ino) return cached;
    const rollouts: string[] = [];
    const directories: string[] = [];
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) directories.push(entryPath);
        else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) rollouts.push(entryPath);
    }
    const listing: DirectoryListing = { modifiedNs: stats.mtimeNs, inode: stats.ino, rollouts, directories };
    directoryListings.delete(directory);
    directoryListings.set(directory, listing);
    if (directoryListings.size > DIRECTORY_LISTING_LIMIT) {
        const oldest = directoryListings.keys().next();
        if (!oldest.done) directoryListings.delete(oldest.value);
    }
    return listing;
}

/**
Every rollout file under one root, sorted by path.
*/
export function rolloutFiles(root: string): string[] {
    const files: string[] = [];
    const visit = (directory: string): void => {
        const listing = listDirectory(directory);
        files.push(...listing.rollouts);
        for (const child of listing.directories) visit(child);
    };
    try {
        visit(root);
    } catch {
        // A root that does not exist yet is not an error: Codex creates it when
        // the first session runs.
    }
    return files.sort(compareStrings);
}

/**
The `session_meta` line, read without loading the whole rollout.

Only the head is read, because the head is where the join key lives and a
rollout reaches tens of megabytes.
*/
export function readHeadMeta(file: string): SessionMetaPayload | null {
    let fd: number;
    let before: Stats;
    try {
        before = lstatSync(file);
        if (!before.isFile()) return null;
        fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    } catch {
        return null;
    }
    try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) return null;
        const chunks: Buffer[] = [];
        const buffer = Buffer.alloc(HEAD_CHUNK_BYTES);
        let isComplete = false;
        for (let total = 0; total < HEAD_READ_LIMIT;) {
            const read = readSync(fd, buffer, 0, Math.min(buffer.length, HEAD_READ_LIMIT - total), total);
            if (read === 0) {
                isComplete = true;
                break;
            }
            const newline = buffer.subarray(0, read).indexOf(10);
            chunks.push(Buffer.from(buffer.subarray(0, newline === -1 ? read : newline)));
            if (newline !== -1) {
                isComplete = true;
                break;
            }
            total += read;
        }
        if (!isComplete) return null;
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!isRecord(parsed) || parsed.type !== "session_meta") return null;
        const payload = isRecord(parsed.payload) ? parseSessionMetaPayload(parsed.payload) : undefined;
        return payload === undefined ? null : payload;
    } catch {
        return null;
    } finally {
        closeSync(fd);
    }
}

/**
The rollouts belonging to one id.

The id may name a session or a thread: either way every thread of that
session is returned. Newest files are checked first because a debugged
session is almost always recent.
*/
export function findSessionRollouts(sessionsRoot: string | readonly string[], id: string, extraIds: readonly string[] = []): string[] {
    const sessionId = safeAutoDevelopmentSessionId(id);
    if (!sessionId) return [];
    const roots = Array.isArray(sessionsRoot) ? [...sessionsRoot] : [sessionsRoot as string];
    const files = roots.flatMap((root) => rolloutFiles(root)).reverse();
    const seedIds = new Set<string>([sessionId]);
    for (const extra of extraIds) {
        const valid = safeAutoDevelopmentSessionId(extra);
        if (valid) seedIds.add(valid);
    }
    // A filename is a discovery hint, never evidence that its contents belong to an exact session.
    const candidates = files
        .map((file) => {
            const meta = readHeadMeta(file);
            return meta === null ? null : { file, meta };
        })
        .filter((candidate) => candidate !== null);
    const sessionIds = new Set<string>(seedIds);
    for (const { meta } of candidates) {
        if (typeof meta.id !== "string" || !seedIds.has(meta.id)) continue;
        const session = typeof meta.session_id === "string" ? safeAutoDevelopmentSessionId(meta.session_id) : null;
        if (session) sessionIds.add(session);
    }
    const matched = new Set<string>();
    for (const { file, meta } of candidates) {
        if (
            (typeof meta.id === "string" && sessionIds.has(meta.id)) ||
            (typeof meta.session_id === "string" && sessionIds.has(meta.session_id)) ||
            (typeof meta.parent_thread_id === "string" && sessionIds.has(meta.parent_thread_id))
        ) {
            matched.add(file);
        }
    }
    return [...matched].sort(compareStrings);
}

function addRecentSession(sessions: Map<string, MutableRecentSession>, file: string, meta: SessionMetaPayload): void {
    const sessionId = typeof meta.session_id === "string" ? meta.session_id : typeof meta.id === "string" ? meta.id : "";
    if (!sessionId) return;
    const modified = statSync(file).mtime.toISOString();
    const isRoot = meta.id === sessionId;
    const observedSurface = isRoot ? clientSurfaceFromOriginator(typeof meta.originator === "string" ? meta.originator : null) : null;
    const entry = sessions.get(sessionId) ?? {
        id: sessionId,
        started: typeof meta.timestamp === "string" ? meta.timestamp : "",
        lastWrite: modified,
        threads: 0,
        cwd: typeof meta.cwd === "string" ? meta.cwd : null,
        clientSurface: observedSurface
    };
    entry.threads += 1;
    if (modified > entry.lastWrite) entry.lastWrite = modified;
    if (isRoot) {
        if (typeof meta.timestamp === "string") entry.started = meta.timestamp;
        if (typeof meta.cwd === "string") entry.cwd = meta.cwd;
        entry.clientSurface = observedSurface;
    }
    sessions.set(sessionId, entry);
}

/**
The newest root sessions across one or more rollout roots.
*/
export function listRecentSessions(sessionsRoot: string | readonly string[], limit: number): RecentSessionSummary[] {
    const roots = Array.isArray(sessionsRoot) ? [...sessionsRoot] : [sessionsRoot as string];
    const files = roots
        .flatMap((root) => rolloutFiles(root))
        .sort((a, b) => COLLATOR.compare(path.basename(b), path.basename(a)))
        .slice(0, RECENT_SCAN_FILE_LIMIT);
    const sessions = new Map<string, MutableRecentSession>();
    for (const file of files) {
        const meta = readHeadMeta(file);
        if (meta) addRecentSession(sessions, file, meta);
    }
    return sessions
        .values()
        .toArray()
        .sort((a, b) => COLLATOR.compare(b.lastWrite, a.lastWrite) || compareStrings(a.id, b.id))
        .slice(0, limit);
}

/**
Merge bounded native lifecycle evidence without inventing rollout metrics.
*/
export function mergeNativeRecentSessions(
    rolloutSessions: readonly RecentSessionSummary[],
    limit: number,
    routerLog?: string,
    codexHome?: string
): RecentSessionSummary[] {
    const sessions = new Map(rolloutSessions.map((session) => [session.id, session]));
    const boundWorkspaces = new Map<string, string | null>();
    const add = (session: RecentSessionSummary): void => {
        const previous = sessions.get(session.id);
        if (previous === undefined) {
            sessions.set(session.id, session);
            return;
        }
        const latest = COLLATOR.compare(session.lastWrite, previous.lastWrite) > 0 ? session : previous;
        const other = latest === session ? previous : session;
        const started = [previous.started, session.started].filter(Boolean).sort(compareStrings)[0] ?? "";
        sessions.set(session.id, {
            ...latest,
            started,
            threads: Math.max(previous.threads, session.threads),
            cwd: boundWorkspaces.has(session.id) ? (boundWorkspaces.get(session.id) ?? null) : (latest.cwd ?? other.cwd),
            clientSurface: latest.clientSurface ?? other.clientSurface
        });
    };
    if (routerLog) {
        for (const native of readNativeSessionEvidence(routerLog)) {
            if (native.workspaceBindingObserved) boundWorkspaces.set(native.id, native.workspace);
            add({
                id: native.id,
                clientSurface: native.clientSurface,
                started: native.startedAt ?? native.firstObservedAt ?? "",
                lastWrite: native.lastObservedAt,
                threads: 0,
                cwd: isCodexNativeSessionClient(native.clientSurface) ? null : native.workspace
            });
        }
    }
    if (codexHome) {
        const bindings = readChatgptWorkspaceBindings(codexHome);
        const digests = new Set(bindings.map((binding) => binding.conversationKey));
        for (const digest of digests) {
            const id = `native:chatgpt:${digest}`;
            const stamps = bindingTimestampsForNativeChatgpt(id, bindings);
            if (!stamps.latestActivityAt) continue;
            add({
                id,
                clientSurface: "chatgpt",
                started: stamps.firstAdmittedAt ?? "",
                lastWrite: stamps.latestActivityAt,
                threads: 0,
                cwd: workspaceLabelForNativeChatgpt(id, bindings)
            });
        }
    }
    return sessions
        .values()
        .toArray()
        .sort((a, b) => COLLATOR.compare(b.lastWrite, a.lastWrite) || compareStrings(a.id, b.id))
        .slice(0, limit);
}

/**
The recent-sessions listing, in the shape the Control API publishes.
*/
export function listRecentSessionsResponse(
    sessionsRoot: string | readonly string[],
    limit: number,
    routerLog?: string,
    codexHome?: string
): SessionRecentListResponse {
    return {
        schema: SESSION_RECENT_LIST_SCHEMA,
        limit,
        sessions: mergeNativeRecentSessions(listRecentSessions(sessionsRoot, limit), limit, routerLog, codexHome)
    };
}
