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

/**
What a running turn's tools have done so far. The time is when the Runtime
received the update, so provider timestamps cannot reorder it.
*/
export interface TurnToolProgress {
    readonly toolCalls: number;
    readonly lastToolActivityAt: string;
    /**
    Calls the agent started and has not reported an outcome for.
    */
    readonly openToolCalls: number;
}

export class AcpToolActivityCollector {
    private readonly seen = new Set<string>();

    /**
    Start one turn, as its prompt is submitted. `onFirstOutput` is called once,
    with how long the model took to send its first text, reasoning or call.
    */
    startTurn(onFirstOutput: (elapsedMs: number) => void = () => {}) {
        type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;
        const calls = new Map<string, ToolObservation>();
        let isObserved = false;
        let isPartial = false;
        let progress: TurnToolProgress | null = null;
        let openSinceMs = 0;
        let runningMs = 0;
        // Since when no call has run and the model has sent nothing.
        let waitingSinceMs: number | null = Date.now();
        let waitingMs = 0;
        const startedMs = Date.now();
        let hasOutput = false;
        const markOutput = (): void => {
            if (hasOutput) return;
            hasOutput = true;
            onFirstOutput(Math.max(0, Date.now() - startedMs));
        };
        const endWaiting = (nowMs: number): void => {
            if (waitingSinceMs !== null) waitingMs += Math.max(0, nowMs - waitingSinceMs);
            waitingSinceMs = null;
        };
        // A call first reported with its outcome says nothing about its length.
        let hasUntimedCall = false;
        return {
            /**
            The model sent text or reasoning.
            */
            observeOutput: (): void => {
                markOutput();
                if ((progress?.openToolCalls ?? 0) === 0) endWaiting(Date.now());
            },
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
                const isNewCall = update.sessionUpdate === "tool_call" && !entry.created;
                if (isNewCall) {
                    entry.created = true;
                    markOutput();
                }
                const terminal = terminalStatus(update.status);
                const wasOpen = !isNewCall && entry.created && entry.terminal === null;
                const isOpen = entry.created && entry.terminal === null && terminal === null;
                const nowMs = Date.now();
                const openBefore = progress?.openToolCalls ?? 0;
                const openToolCalls = openBefore + Number(isOpen) - Number(wasOpen);
                if (openBefore === 0 && openToolCalls > 0) {
                    openSinceMs = nowMs;
                    endWaiting(nowMs);
                }
                if (openToolCalls === 0 && openBefore > 0) {
                    runningMs += Math.max(0, nowMs - openSinceMs);
                    waitingSinceMs = nowMs;
                }
                if (isNewCall && !isOpen) hasUntimedCall = true;
                progress = {
                    toolCalls: (progress?.toolCalls ?? 0) + (isNewCall ? 1 : 0),
                    lastToolActivityAt: new Date(nowMs).toISOString(),
                    openToolCalls
                };
                if (terminal === null) return;
                if (entry.terminal !== null && entry.terminal !== terminal) {
                    entry.conflicting = true;
                    isPartial = true;
                }
                entry.terminal = terminal;
            },
            /**
            Null until the turn's first tool update of its own.
            */
            progress: (): TurnToolProgress | null => progress,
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
                const coverage = !isTurnComplete || isPartial || unmatchedCalls > 0 ? "partial" : "reported";
                const isTimed = coverage === "reported" && !hasUntimedCall && progress?.openToolCalls === 0;
                return {
                    coverage,
                    observedCalls,
                    completedCalls,
                    failedCalls,
                    cancelledCalls,
                    unknownOutcomes: observedCalls - completedCalls - failedCalls - cancelledCalls,
                    unmatchedCalls,
                    runningMs: isTimed ? runningMs : null,
                    waitingMs: isTimed ? waitingMs : null
                };
            }
        };
    }
}
