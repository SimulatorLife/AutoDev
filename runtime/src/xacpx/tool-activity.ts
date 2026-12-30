/**
ACP reports tool creations and partial updates by a session-unique id. They
are evidence of provider tool activity, not proof of MCP execution or usage.
Only counts leave this owner; titles, inputs, outputs, locations and raw ids
are never reported. The bounded session ledger avoids counting replays again.
*/
import type { SessionUpdate } from "@agentclientprotocol/sdk";

import type { ProviderToolActivityEvidence } from "../router/telemetry.ts";

type TerminalStatus = "completed" | "failed" | "cancelled";

interface ToolObservation {
    created: boolean;
    terminal: TerminalStatus | null;
    conflicting: boolean;
}

const MAX_SESSION_TOOL_IDS = 8192;
const MAX_TOOL_ID_LENGTH = 512;

function terminalStatus(value: unknown): TerminalStatus | null {
    switch (value) {
        case "completed":
        case "failed":
        case "cancelled": {
            return value;
        }
        default: {
            return null;
        }
    }
}

export class AcpToolActivityCollector {
    private readonly seen = new Set<string>();

    startTurn() {
        type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;
        const calls = new Map<string, ToolObservation>();
        let isObserved = false;
        let isPartial = false;
        return {
            observe: (update: ToolUpdate): void => {
                isObserved = true;
                const id = update.toolCallId;
                if (typeof id !== "string" || id.length === 0 || id.length > MAX_TOOL_ID_LENGTH) {
                    isPartial = true;
                    return;
                }
                let entry = calls.get(id);
                if (!entry) {
                    if (this.seen.has(id) || this.seen.size >= MAX_SESSION_TOOL_IDS) {
                        // A prior-turn or untrackable id is not a new invocation.
                        isPartial = true;
                        return;
                    }
                    this.seen.add(id);
                    entry = { created: false, terminal: null, conflicting: false };
                    calls.set(id, entry);
                }
                if (update.sessionUpdate === "tool_call") entry.created = true;
                const terminal = terminalStatus(update.status);
                if (terminal === null) return;
                if (entry.terminal !== null && entry.terminal !== terminal) {
                    entry.conflicting = true;
                    isPartial = true;
                }
                entry.terminal = terminal;
            },
            evidence: (isTurnComplete: boolean): ProviderToolActivityEvidence | null => {
                if (!isObserved) return null;
                let observedCalls = 0;
                let completedCalls = 0;
                let failedCalls = 0;
                let cancelledCalls = 0;
                let unmatchedCalls = 0;
                for (const entry of calls.values()) {
                    if (!entry.created) {
                        unmatchedCalls += 1;
                        continue;
                    }
                    observedCalls += 1;
                    if (entry.conflicting) continue;
                    if (entry.terminal === "completed") completedCalls += 1;
                    else if (entry.terminal === "failed") failedCalls += 1;
                    else if (entry.terminal === "cancelled") cancelledCalls += 1;
                }
                return {
                    coverage: !isTurnComplete || isPartial || unmatchedCalls > 0 ? "partial" : "reported",
                    observedCalls,
                    completedCalls,
                    failedCalls,
                    cancelledCalls,
                    unknownOutcomes: observedCalls - completedCalls - failedCalls - cancelledCalls,
                    unmatchedCalls
                };
            }
        };
    }
}
