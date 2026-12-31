import path from "node:path";

import {
    type ClientSurface,
    clientSurfaceFromOriginator,
    exactSessionReference,
    formatClientSurface,
    hasAllSearchWords,
    nativeSessionHostId,
    searchWords
} from "@simulatorlife/autodev-core";

import { readAcpPinLedger } from "./acp-pins.ts";
import { readChatgptWorkspaceBindings, workspaceLabelForNativeChatgpt } from "./chatgpt-bindings.ts";
import { readNativeSessionEvidence } from "./native-session-evidence.ts";
import { findSessionRollouts, listRecentSessions, mergeNativeRecentSessions, readHeadMeta, rolloutRoots } from "./rollout-discovery.ts";

export interface ObservedSessionSearchHit {
    readonly id: string;
    readonly clientSurface: ClientSurface | null;
    readonly workspace: string | null;
    readonly role: string | null;
    readonly matchType: "exact" | "text";
}

/**
How many recent sessions a text search scans.
*/
const RECENT_SESSION_SCAN_LIMIT = 50;

export interface SessionSearchOptions {
    readonly codexHome: string;
    readonly routerLog: string;
    readonly query: string;
    readonly limit: number;
}

function workspaceDisplay(cwd: string | null | undefined): string | null {
    if (typeof cwd !== "string") return null;
    const trimmed = cwd.trim();
    if (trimmed.length === 0) return null;
    const label = path.isAbsolute(trimmed) ? path.basename(trimmed) : trimmed;
    return label.length > 0 && label.length <= 128 ? label : null;
}

interface SessionEvidence {
    readonly roots: ReturnType<typeof rolloutRoots>;
    readonly nativeSessions: ReturnType<typeof readNativeSessionEvidence>;
    readonly acpPins: ReturnType<typeof readAcpPinLedger>;
    readonly bindings: ReturnType<typeof readChatgptWorkspaceBindings>;
}

function exactHit(id: string, clientSurface: ClientSurface | null, workspace: string | null, role: string | null): ObservedSessionSearchHit {
    return { id, clientSurface, workspace, role, matchType: "exact" };
}

/**
The host-native session an id names: its full identity, or the one session
whose host id it is (two clients reporting one host id resolve to neither).
*/
function nativeSessionNamed(id: string, sessions: SessionEvidence["nativeSessions"]): SessionEvidence["nativeSessions"][number] | undefined {
    const identity = sessions.find((session) => session.id === id);
    if (identity) return identity;
    const hostMatches = sessions.filter((session) => nativeSessionHostId(session.id) === id);
    return hostMatches.length === 1 ? hostMatches[0] : undefined;
}

function exactNativeHit(id: string, evidence: SessionEvidence): ObservedSessionSearchHit | null {
    const native = nativeSessionNamed(id, evidence.nativeSessions);
    return native ? exactHit(native.id, native.clientSurface, workspaceDisplay(native.workspace), native.role ?? null) : null;
}

function exactChatgptBindingHit(id: string, evidence: SessionEvidence): ObservedSessionSearchHit | null {
    if (!id.startsWith("native:chatgpt:")) return null;
    const workspace = workspaceLabelForNativeChatgpt(id, evidence.bindings);
    const isBound = workspace !== null || evidence.bindings.some((binding) => `native:chatgpt:${binding.conversationKey}` === id);
    return isBound ? exactHit(id, "chatgpt", workspace, null) : null;
}

function exactAcpPinHit(id: string, evidence: SessionEvidence): ObservedSessionSearchHit | null {
    const pin = evidence.acpPins.find((candidate) => candidate.sessionId === id || candidate.acpSessionId === id);
    return pin ? exactHit(pin.sessionId, null, workspaceDisplay(pin.cwd), pin.role) : null;
}

/**
The root session a rollout id belongs to: a subagent thread's id resolves to
the session that spawned it.
*/
function exactRolloutHit(id: string, evidence: SessionEvidence): ObservedSessionSearchHit | null {
    const metas = findSessionRollouts(evidence.roots, id)
        .map((file) => readHeadMeta(file))
        .filter((meta) => meta !== null);
    if (metas.length === 0) return null;
    const rootMeta = metas.find((meta) => meta.parent_thread_id === undefined && (meta.session_id === id || meta.id === id)) ?? metas[0];
    return exactHit(
        rootMeta?.session_id ?? rootMeta?.id ?? id,
        clientSurfaceFromOriginator(typeof rootMeta?.originator === "string" ? rootMeta.originator : null),
        workspaceDisplay(rootMeta?.cwd),
        typeof rootMeta?.agent_role === "string" ? rootMeta.agent_role : null
    );
}

function exactSessionHits(id: string, evidence: SessionEvidence): readonly ObservedSessionSearchHit[] {
    if (exactSessionReference(id) === null) return [];
    return [exactNativeHit(id, evidence), exactChatgptBindingHit(id, evidence), exactAcpPinHit(id, evidence), exactRolloutHit(id, evidence)].filter(
        (hit) => hit !== null
    );
}

/**
Recent sessions and ACP pins whose ids, surface, role, provider or workspace
contain every query word.
*/
function textSessionHits(query: string, evidence: SessionEvidence, codexHome: string, routerLog: string): readonly ObservedSessionSearchHit[] {
    const words = searchWords(query);
    const lowerQuery = query.toLowerCase();
    const recent = mergeNativeRecentSessions(
        listRecentSessions(evidence.roots, RECENT_SESSION_SCAN_LIMIT),
        RECENT_SESSION_SCAN_LIMIT,
        routerLog,
        codexHome
    );
    const recentHits = recent.flatMap((session) => {
        const workspace = workspaceDisplay(session.cwd);
        const hostId = nativeSessionHostId(session.id) ?? "";
        const text = `${session.id} ${hostId} ${session.clientSurface ?? ""} ${formatClientSurface(session.clientSurface)} ${workspace ?? ""}`;
        if (!hasAllSearchWords(text, words)) return [];
        const isExact = session.id.toLowerCase() === lowerQuery || (hostId !== "" && hostId.toLowerCase() === lowerQuery);
        return [{ id: session.id, clientSurface: session.clientSurface, workspace, role: null, matchType: isExact ? "exact" : "text" } as const];
    });
    const pinHits = evidence.acpPins.flatMap((pin) => {
        const workspace = workspaceDisplay(pin.cwd);
        const text = `${pin.sessionId} ${pin.acpSessionId ?? ""} ${pin.role} ${pin.provider} ${workspace ?? ""}`;
        if (!hasAllSearchWords(text, words)) return [];
        const isExact = pin.sessionId.toLowerCase() === lowerQuery || pin.acpSessionId?.toLowerCase() === lowerQuery;
        return [{ id: pin.sessionId, clientSurface: null, workspace, role: pin.role, matchType: isExact ? "exact" : "text" } as const];
    });
    return [...recentHits, ...pinHits];
}

/**
Resolve an exact session ID or search observed recent sessions (rollouts,
host-native sessions, ACP pins, and ChatGPT bindings) without loading full
rollout transcripts. One hit per session id, an exact hit preferred, exact
hits first.
*/
export function searchObservedSessions(options: SessionSearchOptions): readonly ObservedSessionSearchHit[] {
    const query = options.query.trim();
    const limit = Math.max(1, Math.min(options.limit, 100));
    const evidence: SessionEvidence = {
        roots: rolloutRoots(options.codexHome),
        nativeSessions: readNativeSessionEvidence(options.routerLog),
        acpPins: readAcpPinLedger(options.codexHome),
        bindings: readChatgptWorkspaceBindings(options.codexHome)
    };
    const hits = new Map<string, ObservedSessionSearchHit>();
    for (const hit of [...exactSessionHits(query, evidence), ...textSessionHits(query, evidence, options.codexHome, options.routerLog)]) {
        const existing = hits.get(hit.id);
        if (!existing || (existing.matchType === "text" && hit.matchType === "exact")) hits.set(hit.id, hit);
    }
    return hits
        .values()
        .toArray()
        .sort((a, b) => (a.matchType === b.matchType ? 0 : a.matchType === "exact" ? -1 : 1))
        .slice(0, limit);
}
