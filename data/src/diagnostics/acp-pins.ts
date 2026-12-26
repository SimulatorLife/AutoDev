import path from "node:path";

import { type AcpPinRecord, extractCoordinatorThreadId, parseAcpPinLedger, type SessionThreadTrace } from "@simulatorlife/autodev-core";

import { readPrivateDiagnosticJson } from "./private-json.ts";

function acpPinsFile(codexHome: string): string {
    return path.join(codexHome, "run", "acp-pins.json");
}

/**
Read the private Runtime/ACP pin ledger under `$CODEX_HOME/run/acp-pins.json`.
Refuses symlinks or unreadable/malformed files cleanly (returning an empty list).
*/
export function readAcpPinLedger(codexHome: string): readonly AcpPinRecord[] {
    try {
        const parsed = parseAcpPinLedger(readPrivateDiagnosticJson(acpPinsFile(codexHome)));
        return parsed?.pins ?? [];
    } catch {
        return [];
    }
}

/**
Find all source-confirmed ACP pins belonging to a requested session/thread tree
using explicit ID links (`sessionId`, `acpSessionId`, `parentSessionId`, or
coordinator thread ID parsed from local gateway handles).
*/
export function linkedAcpPinsForSession(seedIds: ReadonlySet<string>, pins: readonly AcpPinRecord[]): AcpPinRecord[] {
    const knownIds = new Set(seedIds);
    const linked = new Map<string, AcpPinRecord>();
    let hasChanged = true;
    while (hasChanged) {
        hasChanged = false;
        for (const pin of pins) {
            const coordinatorId = extractCoordinatorThreadId(pin.parentSessionId);
            const isLinked =
                knownIds.has(pin.sessionId) ||
                (pin.acpSessionId !== null && knownIds.has(pin.acpSessionId)) ||
                (pin.parentSessionId !== null && knownIds.has(pin.parentSessionId)) ||
                (coordinatorId !== null && knownIds.has(coordinatorId));
            if (!isLinked) continue;
            if (!linked.has(pin.sessionId)) {
                linked.set(pin.sessionId, pin);
                hasChanged = true;
            }
            if (!knownIds.has(pin.sessionId)) {
                knownIds.add(pin.sessionId);
                hasChanged = true;
            }
            if (!pin.acpSessionId || knownIds.has(pin.acpSessionId)) continue;
            knownIds.add(pin.acpSessionId);
            hasChanged = true;
        }
    }
    return linked.values().toArray();
}

interface AcpPinIndex {
    readonly pinsLength: number;
    readonly byIdentifier: Map<string, AcpPinRecord>;
}

const acpPinIndexCache = new WeakMap<readonly AcpPinRecord[], AcpPinIndex>();

function getAcpPinIndex(pins: readonly AcpPinRecord[]): AcpPinIndex {
    const existing = acpPinIndexCache.get(pins);
    if (existing && existing.pinsLength === pins.length) return existing;

    // First-match semantics mirror `pins.find(pin => pin.acpSessionId === id || pin.sessionId === id)`:
    // store only the earliest pin claiming each identifier.
    const byIdentifier = new Map<string, AcpPinRecord>();
    for (const pin of pins) {
        if (pin.acpSessionId !== null && !byIdentifier.has(pin.acpSessionId)) {
            byIdentifier.set(pin.acpSessionId, pin);
        }
        if (!byIdentifier.has(pin.sessionId)) {
            byIdentifier.set(pin.sessionId, pin);
        }
    }
    const built: AcpPinIndex = { pinsLength: pins.length, byIdentifier };
    acpPinIndexCache.set(pins, built);
    return built;
}

/**
Attribute a traced thread to its owning ACP pin using only source-confirmed
thread/session identities. Exact thread ID matches take priority over
session-level matches; returns null when no pin owns the thread.
*/
export function matchThreadAcpPin(thread: Pick<SessionThreadTrace, "id" | "sessionId">, pins: readonly AcpPinRecord[]): AcpPinRecord | null {
    if (pins.length === 0) return null;
    const { byIdentifier } = getAcpPinIndex(pins);
    const exactThread = byIdentifier.get(thread.id);
    if (exactThread) return exactThread;
    if (thread.sessionId === null) return null;
    return byIdentifier.get(thread.sessionId) ?? null;
}

/**
Only these explicit pin aliases can own one physical Router session. A match
through a rollout's parent session is useful attribution, not an alias.
*/
export function isExactThreadAcpPin(thread: Pick<SessionThreadTrace, "id">, pin: AcpPinRecord): boolean {
    return thread.id === pin.sessionId || thread.id === pin.acpSessionId;
}
