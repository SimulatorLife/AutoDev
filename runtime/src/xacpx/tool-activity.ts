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

/**
Reasoning, or text that carries a message id or does not.
*/
type ModelOutputKind = "reasoning" | "identified" | "unidentified";

/**
When the model first sent something, and how long it kept the turn waiting.
*/
class ModelOutputClock {
    private readonly startedMs: number;
    // Since when no call has run and the model has sent nothing.
    private waitingSinceMs: number | null;
    waitingMs = 0;
    firstOutputMs: number | null = null;

    constructor(startedMs: number) {
        this.startedMs = startedMs;
        this.waitingSinceMs = startedMs;
    }

    output(nowMs: number): void {
        this.firstOutputMs ??= Math.max(0, nowMs - this.startedMs);
    }

    wait(nowMs: number): void {
        this.waitingSinceMs = nowMs;
    }

    endWaiting(nowMs: number): void {
        if (this.waitingSinceMs !== null) this.waitingMs += Math.max(0, nowMs - this.waitingSinceMs);
        this.waitingSinceMs = null;
    }
}

/**
The turn's output timed under both readings of text without a message id. It is
a notice only if the agent identifies its messages, which a later update may be
the first to show.
*/
class TurnOutputTiming {
    private readonly withUnidentified: ModelOutputClock;
    private readonly identifiedOnly: ModelOutputClock;
    private hasIdentifiedMessage = false;

    constructor(startedMs: number) {
        this.withUnidentified = new ModelOutputClock(startedMs);
        this.identifiedOnly = new ModelOutputClock(startedMs);
    }

    private get clocks(): readonly ModelOutputClock[] {
        return [this.withUnidentified, this.identifiedOnly];
    }

    /**
    The reading that fits what the agent has sent so far.
    */
    get model(): Pick<ModelOutputClock, "firstOutputMs" | "waitingMs"> {
        return this.hasIdentifiedMessage ? this.identifiedOnly : this.withUnidentified;
    }

    text(nowMs: number, kind: ModelOutputKind, isCallOpen: boolean): void {
        if (kind === "identified") this.hasIdentifiedMessage = true;
        const clocks = kind === "unidentified" ? [this.withUnidentified] : this.clocks;
        for (const clock of clocks) {
            clock.output(nowMs);
            if (!isCallOpen) clock.endWaiting(nowMs);
        }
    }

    call(nowMs: number): void {
        for (const clock of this.clocks) clock.output(nowMs);
    }

    callsStarted(nowMs: number): void {
        for (const clock of this.clocks) clock.endWaiting(nowMs);
    }

    callsEnded(nowMs: number): void {
        for (const clock of this.clocks) clock.wait(nowMs);
    }
}

export class AcpToolActivityCollector {
    private readonly seen = new Set<string>();

    /**
    Start one turn, as its prompt is submitted.
    */
    startTurn() {
        type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;
        const calls = new Map<string, ToolObservation>();
        let isObserved = false;
        let isPartial = false;
        let progress: TurnToolProgress | null = null;
        let openSinceMs = 0;
        let runningMs = 0;
        const timing = new TurnOutputTiming(Date.now());
        // A call first reported with its outcome says nothing about its length.
        let hasUntimedCall = false;
        return {
            /**
            The agent sent text or reasoning.
            */
            observeOutput: (kind: ModelOutputKind): void => {
                timing.text(Date.now(), kind, (progress?.openToolCalls ?? 0) > 0);
            },
            /**
            How long the model took to send its first text, reasoning or call,
            read once the turn has ended. Null when it sent none.
            */
            firstOutputMs: (): number | null => timing.model.firstOutputMs,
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
                const nowMs = Date.now();
                if (isNewCall) {
                    entry.created = true;
                    timing.call(nowMs);
                }
                const terminal = terminalStatus(update.status);
                const wasOpen = !isNewCall && entry.created && entry.terminal === null;
                const isOpen = entry.created && entry.terminal === null && terminal === null;
                const openBefore = progress?.openToolCalls ?? 0;
                const openToolCalls = openBefore + Number(isOpen) - Number(wasOpen);
                if (openBefore === 0 && openToolCalls > 0) {
                    openSinceMs = nowMs;
                    timing.callsStarted(nowMs);
                }
                if (openToolCalls === 0 && openBefore > 0) {
                    runningMs += Math.max(0, nowMs - openSinceMs);
                    timing.callsEnded(nowMs);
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
                    waitingMs: isTimed ? timing.model.waitingMs : null
                };
            }
        };
    }
}
