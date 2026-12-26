/**
Canonical AutoDev implementation of durable XACPX peer-message admission.

A peer message (`agent.send`) is admitted before it is delivered. Admission
names the message, records it with the coordinator's journal and returns
immediately; the worker turn the message triggers runs afterwards, in the
target's own queue. A coordinator therefore never waits for a busy worker,
and a message whose delivery outcome the coordinator could not observe stays
recoverable: its identity, its state and its outcome remain in the record.

A caller-supplied message identity makes retry admission idempotent.
Identical content without the same identity is a distinct send. Records are
retained for the lifetime of the owning coordinator, including recovery.
*/

import { createHash, randomUUID } from "node:crypto";

import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { compareStrings } from "../shared/sorting.ts";
import {
    TERMINAL_XACPX_AGENT_MESSAGE_STATES,
    type XacpxAgentMessageCompletion,
    type XacpxAgentMessageMode,
    type XacpxAgentMessageRecord,
    type XacpxAgentMessageRequestedMode
} from "./orchestration-contracts.ts";
import { boundPeerResult, sanitizePeerCompletionError } from "./peer-delegation.ts";

export type { XacpxAgentMessageCompletion, XacpxAgentMessageRecord, XacpxAgentMessageRequestedMode } from "./orchestration-contracts.ts";

/**
The message identity the coordinator may supply itself. It matches the
opaque identifier upstream `@ganglion/xacpx` uses for reply correlation.
*/
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

/**
A caller-supplied identity that was already admitted for a different
message. The two messages are not interchangeable, so the second admission
is refused instead of silently replacing the first.
*/
export class AgentMessageConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AgentMessageConflictError";
    }
}

export type AgentMessageTargetIntent =
    { readonly to: string } | { readonly selector: { readonly agent?: string; readonly workspace?: string; readonly displayName?: string } };

interface AgentMessageIntent {
    readonly coordinatorSession: string;
    readonly sourceHandle: string;
    readonly targetIntent: AgentMessageTargetIntent;
    readonly content: string;
    readonly requestedMode: XacpxAgentMessageRequestedMode;
    readonly completion: XacpxAgentMessageCompletion;
    readonly replyTo?: string;
    /**
    The identity the caller supplies, when it retries an admission it could
    not observe. A repeated identity for the same message returns the
    admitted message.
    */
    readonly messageId?: string;
}

export interface AgentMessageAdmissionRequest extends AgentMessageIntent {
    readonly targetSession: string;
    readonly targetRole: string;
    readonly targetWorkspace: string;
    readonly targetState: "idle" | "busy";
    readonly mode: XacpxAgentMessageMode;
}

export interface AgentMessageAdmission {
    readonly record: XacpxAgentMessageRecord;
    /**
    True when the message was already admitted and is therefore not
    delivered a second time.
    */
    readonly deduplicated: boolean;
}

const AGENT_MESSAGE_REQUESTED_MODES = ["auto", "steer", "queue", "interrupt"] as const satisfies readonly XacpxAgentMessageRequestedMode[];
const AGENT_MESSAGE_COMPLETION_MODES = ["none", "notify", "result"] as const satisfies readonly XacpxAgentMessageCompletion[];

function isOneOf<const Values extends readonly string[]>(value: unknown, values: Values): value is Values[number] {
    return typeof value === "string" && values.includes(value as Values[number]);
}

/**
The mode the coordinator asked for, or null when the request carries a mode
this contract does not know.
*/
export function parseAgentMessageRequestedMode(value: unknown): XacpxAgentMessageRequestedMode | null {
    if (value === undefined || value === null) return "auto";
    return isOneOf(value, AGENT_MESSAGE_REQUESTED_MODES) ? value : null;
}

/**
The completion signal the coordinator asked for, or null when the request
carries a completion this contract does not know.
*/
export function parseAgentMessageCompletion(value: unknown): XacpxAgentMessageCompletion | null {
    if (value === undefined || value === null) return "none";
    return isOneOf(value, AGENT_MESSAGE_COMPLETION_MODES) ? value : null;
}

/**
The prompt one admitted peer message is delivered as. The peer sees the
message's identity, so the answer it produces can be correlated with the
message the coordinator admitted.
*/
export function renderAgentMessagePrompt(record: XacpxAgentMessageRecord, content: string): string {
    return `[xacpx-peer-message id=${record.messageId} from=${record.sourceHandle}]\n${content}`;
}

export interface AgentMessagingControllerOptions {
    readonly now?: () => Date;
}

function hashContent(content: string): string {
    return createHash("sha256").update(content, "utf8").digest("hex");
}

function hashTargetIntent(intent: AgentMessageTargetIntent): string {
    if ("to" in intent) return hashContent(JSON.stringify(["handle", intent.to]));
    const { agent, workspace, displayName } = intent.selector;
    return hashContent(JSON.stringify(["selector", agent ?? null, workspace ?? null, displayName ?? null]));
}

function recordKey(coordinatorSession: string, messageId: string): string {
    return JSON.stringify([coordinatorSession, messageId]);
}

/**
The durable ledger of the peer messages one coordinator admitted.
*/
export class AgentMessagingController {
    private readonly records = new Map<string, XacpxAgentMessageRecord>();
    private readonly waiters = new Map<string, Set<() => void>>();
    private readonly now: () => Date;

    constructor(options: AgentMessagingControllerOptions = {}) {
        this.now = options.now ?? (() => new Date());
    }

    private update(coordinatorSession: string, messageId: string, change: (record: XacpxAgentMessageRecord) => XacpxAgentMessageRecord): void {
        const key = recordKey(coordinatorSession, messageId);
        const record = this.records.get(key);
        if (!record || TERMINAL_XACPX_AGENT_MESSAGE_STATES.has(record.status)) return;
        this.records.set(key, change(record));
    }

    /**
    Recover an admitted identity before resolving any mutable worker state.
    Historical records can prove an explicit handle but not selector intent.
    */
    recover(request: AgentMessageIntent): XacpxAgentMessageRecord | null {
        if (request.messageId === undefined) return null;
        if (!MESSAGE_ID_PATTERN.test(request.messageId)) {
            throw new AgentMessageConflictError(`Message identity '${request.messageId}' is not a valid opaque message id.`);
        }
        const existing = this.record(request.coordinatorSession, request.messageId);
        if (!existing) return null;
        if (existing.targetIntentHash === undefined && !("to" in request.targetIntent)) {
            throw new AgentMessageConflictError(
                "Historical selector intent cannot be verified; recover the retained outcome with agent_message_get."
            );
        }
        const isSameTarget =
            existing.targetIntentHash === undefined
                ? "to" in request.targetIntent && request.targetIntent.to === existing.targetSession
                : existing.targetIntentHash === hashTargetIntent(request.targetIntent);
        if (
            !isSameTarget ||
            existing.coordinatorSession !== request.coordinatorSession ||
            existing.contentHash !== hashContent(request.content) ||
            existing.sourceHandle !== request.sourceHandle ||
            existing.requestedMode !== request.requestedMode ||
            existing.completion !== request.completion ||
            existing.replyTo !== request.replyTo
        ) {
            throw new AgentMessageConflictError(`Message identity '${request.messageId}' was already admitted for a different message.`);
        }
        return existing;
    }

    /**
    Admit one peer message, or return the existing record for an explicit
    retry of the same semantic request.
    */
    admit(request: AgentMessageAdmissionRequest): AgentMessageAdmission {
        const existing = this.recover(request);
        if (existing) return { record: existing, deduplicated: true };
        const createdAt = this.now().toISOString();
        const messageId = request.messageId ?? `msg_${randomUUID()}`;
        const record: XacpxAgentMessageRecord = {
            messageId,
            coordinatorSession: request.coordinatorSession,
            sourceHandle: request.sourceHandle,
            targetSession: request.targetSession,
            targetRole: request.targetRole,
            targetWorkspace: request.targetWorkspace,
            targetIntentHash: hashTargetIntent(request.targetIntent),
            targetStateAtAdmission: request.targetState,
            contentHash: hashContent(request.content),
            contentLength: Buffer.byteLength(request.content, "utf8"),
            requestedMode: request.requestedMode,
            mode: request.mode,
            completion: request.completion,
            ...(request.replyTo !== undefined && { replyTo: request.replyTo }),
            status: "queued",
            createdAt,
            updatedAt: createdAt
        };
        this.records.set(recordKey(request.coordinatorSession, messageId), record);
        return { record, deduplicated: false };
    }

    /**
    Forget a message that was admitted but never delivered, because the
    coordinator's own record of it could not be written.
    */
    discard(coordinatorSession: string, messageId: string): void {
        this.records.delete(recordKey(coordinatorSession, messageId));
    }

    markDelivering(coordinatorSession: string, messageId: string, interruptOutcome?: "requested" | "not_active"): void {
        const now = this.now().toISOString();
        this.update(coordinatorSession, messageId, (record) => ({
            ...record,
            status: "delivering",
            deliveredAt: now,
            updatedAt: now,
            ...(interruptOutcome !== undefined && { interruptOutcome })
        }));
    }

    markCompleted(coordinatorSession: string, messageId: string, resultText: string): void {
        this.update(coordinatorSession, messageId, (record) => {
            const bounded = record.completion === "result" ? boundPeerResult(resultText) : undefined;
            return {
                ...record,
                status: "completed",
                ...(bounded !== undefined && { resultText: bounded, resultTruncated: bounded !== resultText }),
                completedAt: this.now().toISOString(),
                updatedAt: this.now().toISOString()
            };
        });
    }

    markFailed(coordinatorSession: string, messageId: string, error: unknown): void {
        const now = this.now().toISOString();
        this.update(coordinatorSession, messageId, (record) => ({
            ...record,
            status: "failed",
            error: sanitizePeerCompletionError(errorMessage(error)),
            completedAt: now,
            updatedAt: now
        }));
    }

    markCancelled(coordinatorSession: string, messageId: string, reason: string): void {
        const now = this.now().toISOString();
        this.update(coordinatorSession, messageId, (record) => ({
            ...record,
            status: "cancelled",
            error: reason,
            completedAt: now,
            updatedAt: now
        }));
    }

    record(coordinatorSession: string, messageId: string): XacpxAgentMessageRecord | undefined {
        return this.records.get(recordKey(coordinatorSession, messageId));
    }

    /**
    Wait at most one bounded interval for a terminal outcome. The caller
    supplies the timeout so the RPC always settles before its transport.
    */
    async wait(coordinatorSession: string, messageId: string, timeoutMs: number): Promise<XacpxAgentMessageRecord | undefined> {
        const key = recordKey(coordinatorSession, messageId);
        const existing = this.records.get(key);
        if (timeoutMs === 0 || !existing || TERMINAL_XACPX_AGENT_MESSAGE_STATES.has(existing.status)) return existing;
        await new Promise<void>((resolve) => {
            const waiters = this.waiters.get(key) ?? new Set<() => void>();
            const wake = () => {
                clearTimeout(timer);
                waiters.delete(wake);
                if (waiters.size === 0) this.waiters.delete(key);
                resolve();
            };
            const timer = setTimeout(wake, timeoutMs);
            timer.unref();
            waiters.add(wake);
            this.waiters.set(key, waiters);
        });
        return this.records.get(key);
    }

    /**
    Wake observers only after the caller has attempted the terminal checkpoint.
    */
    notify(coordinatorSession: string, messageId: string): void {
        const key = recordKey(coordinatorSession, messageId);
        const waiters = this.waiters.get(key);
        if (!waiters) return;
        for (const wake of waiters) wake();
    }

    close(): void {
        for (const waiters of this.waiters.values()) {
            for (const wake of waiters) wake();
        }
    }

    /**
    Every message one coordinator admitted, oldest first.
    */
    snapshot(coordinatorSession: string): XacpxAgentMessageRecord[] {
        return this.records
            .values()
            .filter((record) => record.coordinatorSession === coordinatorSession)
            .toArray()
            .sort((left, right) => compareStrings(left.createdAt, right.createdAt) || compareStrings(left.messageId, right.messageId));
    }

    /**
    The messages one coordinator admitted for one target.
    */
    forTarget(coordinatorSession: string, targetSession: string): XacpxAgentMessageRecord[] {
        return this.snapshot(coordinatorSession).filter((record) => record.targetSession === targetSession);
    }

    /**
    True while the coordinator has an admitted message that has not settled.
    */
    hasPending(coordinatorSession: string, targetSession?: string): boolean {
        return this.snapshot(coordinatorSession).some(
            (record) =>
                (targetSession === undefined || record.targetSession === targetSession) && !TERMINAL_XACPX_AGENT_MESSAGE_STATES.has(record.status)
        );
    }

    restore(records: readonly XacpxAgentMessageRecord[]): void {
        for (const record of records) {
            const key = recordKey(record.coordinatorSession, record.messageId);
            if (this.records.has(key)) {
                throw new Error("Conflicting recovered peer message identity.");
            }
            this.records.set(key, record);
        }
    }

    forget(coordinatorSession: string): void {
        for (const [key, record] of this.records) {
            if (record.coordinatorSession !== coordinatorSession) {
                continue;
            }

            this.records.delete(key);
            this.notify(coordinatorSession, record.messageId);
        }
    }
}
