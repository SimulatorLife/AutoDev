/**
 * Canonical AutoDev implementation of durable XACPX peer-message admission.
 *
 * A peer message (`agent.send`) is admitted before it is delivered. Admission
 * names the message, records it with the coordinator's journal and returns
 * immediately; the worker turn the message triggers runs afterwards, in the
 * target's own queue. A coordinator therefore never waits for a busy worker,
 * and a message whose delivery outcome the coordinator could not observe stays
 * recoverable: its identity, its state and its outcome remain in the record.
 *
 * Retries are idempotent. A repeated send of the same content to the same
 * target returns the admitted message instead of delivering it twice, which is
 * what an ambiguous timeout -- the coordinator gave up before the admission
 * receipt arrived -- requires. Delivery therefore happens at most once per
 * admitted message.
 */

import { createHash, randomUUID } from "node:crypto";

import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import {
    TERMINAL_XACPX_AGENT_MESSAGE_STATES,
    type XacpxAgentMessageCompletion,
    type XacpxAgentMessageMode,
    type XacpxAgentMessageRecord,
    type XacpxAgentMessageRequestedMode
} from "./orchestration-contracts.ts";
import { boundPeerResult, sanitizePeerCompletionError } from "./peer-delegation.ts";

export type {
    XacpxAgentMessageCompletion,
    XacpxAgentMessageMode,
    XacpxAgentMessageRecord,
    XacpxAgentMessageRequestedMode,
    XacpxAgentMessageReceipt
} from "./orchestration-contracts.ts";

/**
 * The window a repeated send of the same content is answered with the
 * admitted message instead of a new admission. It covers the orchestration
 * RPC timeout the coordinator gives up on, so a retry after an ambiguous
 * timeout never delivers the message twice.
 */
export const DEFAULT_AGENT_MESSAGE_DEDUPE_WINDOW_MS = 5 * 60 * 1000;

/**
 * The number of admitted messages one coordinator keeps. The oldest settled
 * message is dropped first; an unsettled message is never dropped.
 */
const MAX_MESSAGES_PER_COORDINATOR = 200;

/**
 * The message identity the coordinator may supply itself. It matches the
 * opaque identifier upstream `@ganglion/xacpx` uses for reply correlation.
 */
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * A caller-supplied identity that was already admitted for a different
 * message. The two messages are not interchangeable, so the second admission
 * is refused instead of silently replacing the first.
 */
export class AgentMessageConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AgentMessageConflictError";
    }
}

export interface AgentMessageAdmissionRequest {
    readonly coordinatorSession: string;
    readonly sourceHandle: string;
    readonly targetSession: string;
    readonly targetRole: string;
    readonly targetWorkspace: string;
    readonly content: string;
    readonly requestedMode: XacpxAgentMessageRequestedMode;
    readonly mode: XacpxAgentMessageMode;
    readonly completion: XacpxAgentMessageCompletion;
    readonly replyTo?: string;
    /**
     * The identity the caller supplies, when it retries an admission it could
     * not observe. A repeated identity for the same message returns the
     * admitted message.
     */
    readonly messageId?: string;
}

export interface AgentMessageAdmission {
    readonly record: XacpxAgentMessageRecord;
    /**
     * True when the message was already admitted and is therefore not
     * delivered a second time.
     */
    readonly deduplicated: boolean;
}

/**
 * The mode the coordinator asked for, or null when the request carries a mode
 * this contract does not know.
 */
export function parseAgentMessageRequestedMode(value: unknown): XacpxAgentMessageRequestedMode | null {
    if (value === undefined || value === null) return "auto";
    return value === "auto" || value === "steer" || value === "queue" || value === "interrupt" ? value : null;
}

/**
 * The completion signal the coordinator asked for, or null when the request
 * carries a completion this contract does not know.
 */
export function parseAgentMessageCompletion(value: unknown): XacpxAgentMessageCompletion | null {
    if (value === undefined || value === null) return "none";
    return value === "none" || value === "notify" || value === "result" ? value : null;
}

/**
 * The prompt one admitted peer message is delivered as. The peer sees the
 * message's identity, so the answer it produces can be correlated with the
 * message the coordinator admitted.
 */
export function renderAgentMessagePrompt(record: XacpxAgentMessageRecord, content: string): string {
    return `[xacpx-peer-message id=${record.messageId} from=${record.sourceHandle}]\n${content}`;
}

export interface AgentMessagingControllerOptions {
    readonly now?: () => Date;
    readonly dedupeWindowMs?: number;
}

function hashContent(content: string): string {
    return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * The identity two sends share when they carry the same content to the same
 * target. A reply is a distinct message even when it repeats its parent's
 * content.
 */
function duplicateKey(
    coordinatorSession: string,
    targetSession: string,
    replyTo: string | undefined,
    contentHash: string
): string {
    return [coordinatorSession, targetSession, replyTo ?? "", contentHash].join("\u0000");
}

/**
 * The durable ledger of the peer messages one coordinator admitted.
 */
export class AgentMessagingController {
    private readonly records = new Map<string, XacpxAgentMessageRecord>();
    private readonly now: () => Date;
    private readonly dedupeWindowMs: number;

    constructor(options: AgentMessagingControllerOptions = {}) {
        this.now = options.now ?? (() => new Date());
        this.dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_AGENT_MESSAGE_DEDUPE_WINDOW_MS;
    }

    /**
     * Admit one peer message, or return the message an earlier identical send
     * already admitted.
     */
    admit(request: AgentMessageAdmissionRequest): AgentMessageAdmission {
        const createdAt = this.now().toISOString();
        const contentHash = hashContent(request.content);
        if (request.messageId !== undefined && !MESSAGE_ID_PATTERN.test(request.messageId)) {
            throw new AgentMessageConflictError(`Message identity '${request.messageId}' is not a valid opaque message id.`);
        }
        if (request.messageId !== undefined) {
            const existing = this.records.get(request.messageId);
            if (existing) {
                if (
                    existing.coordinatorSession !== request.coordinatorSession ||
                    existing.targetSession !== request.targetSession ||
                    existing.contentHash !== contentHash
                ) {
                    throw new AgentMessageConflictError(
                        `Message identity '${request.messageId}' was already admitted for a different message.`
                    );
                }
                return { record: existing, deduplicated: true };
            }
        } else {
            const duplicate = this.findDuplicate(
                duplicateKey(request.coordinatorSession, request.targetSession, request.replyTo, contentHash),
                createdAt
            );
            if (duplicate) return { record: duplicate, deduplicated: true };
        }
        const messageId = request.messageId ?? `msg_${randomUUID().replace(/-/gu, "").slice(0, 16)}`;
        const record: XacpxAgentMessageRecord = {
            messageId,
            coordinatorSession: request.coordinatorSession,
            sourceHandle: request.sourceHandle,
            targetSession: request.targetSession,
            targetRole: request.targetRole,
            targetWorkspace: request.targetWorkspace,
            contentHash,
            contentLength: Buffer.byteLength(request.content, "utf8"),
            requestedMode: request.requestedMode,
            mode: request.mode,
            completion: request.completion,
            ...(request.replyTo !== undefined && { replyTo: request.replyTo }),
            status: "queued",
            createdAt,
            updatedAt: createdAt
        };
        this.records.set(messageId, record);
        this.prune(request.coordinatorSession);
        return { record, deduplicated: false };
    }

    /**
     * The admitted message an identical send already produced, while it is
     * still inside the duplicate-suppression window.
     */
    private findDuplicate(key: string, now: string): XacpxAgentMessageRecord | undefined {
        const windowMs = this.dedupeWindowMs;
        if (windowMs <= 0) return undefined;
        const nowMs = Date.parse(now);
        for (const record of this.records.values()) {
            if (
                duplicateKey(record.coordinatorSession, record.targetSession, record.replyTo, record.contentHash) !== key
            ) {
                continue;
            }
            const age = nowMs - Date.parse(record.createdAt);
            if (age >= 0 && age < windowMs) return record;
        }
        return undefined;
    }

    /**
     * Forget a message that was admitted but never delivered, because the
     * coordinator's own record of it could not be written.
     */
    discard(messageId: string): void {
        this.records.delete(messageId);
    }

    markDelivering(messageId: string): void {
        this.update(messageId, (record) => ({
            ...record,
            status: "delivering",
            deliveredAt: this.now().toISOString(),
            updatedAt: this.now().toISOString()
        }));
    }

    markCompleted(messageId: string, resultText: string): void {
        const bounded = boundPeerResult(resultText);
        this.update(messageId, (record) => ({
            ...record,
            status: "completed",
            resultText: bounded,
            resultTruncated: bounded !== resultText,
            completedAt: this.now().toISOString(),
            updatedAt: this.now().toISOString()
        }));
    }

    markFailed(messageId: string, error: unknown): void {
        const now = this.now().toISOString();
        this.update(messageId, (record) => ({
            ...record,
            status: "failed",
            error: sanitizePeerCompletionError(errorMessage(error)),
            completedAt: now,
            updatedAt: now
        }));
    }

    /**
     * Mark a message that was still unsettled when the previous Router
     * generation was lost. Its outcome is unknown, so it is never replayed.
     */
    markUnsettled(messageId: string, reason: string): void {
        const now = this.now().toISOString();
        this.update(messageId, (record) => ({
            ...record,
            status: "failed",
            error: reason,
            completedAt: now,
            updatedAt: now
        }));
    }

    record(messageId: string): XacpxAgentMessageRecord | undefined {
        return this.records.get(messageId);
    }

    /**
     * Every message one coordinator admitted, oldest first.
     */
    snapshot(coordinatorSession: string): XacpxAgentMessageRecord[] {
        return [...this.records.values()]
            .filter((record) => record.coordinatorSession === coordinatorSession)
            .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.messageId.localeCompare(right.messageId));
    }

    /**
     * The messages one coordinator admitted for one target.
     */
    forTarget(coordinatorSession: string, targetSession: string): XacpxAgentMessageRecord[] {
        return this.snapshot(coordinatorSession).filter((record) => record.targetSession === targetSession);
    }

    /**
     * True while the coordinator has an admitted message that has not settled.
     */
    hasPending(coordinatorSession: string): boolean {
        return this.snapshot(coordinatorSession).some((record) => !TERMINAL_XACPX_AGENT_MESSAGE_STATES.has(record.status));
    }

    restore(records: readonly XacpxAgentMessageRecord[]): void {
        for (const record of records) {
            if (this.records.has(record.messageId)) {
                throw new Error("Conflicting recovered peer message identity.");
            }
            this.records.set(record.messageId, record);
        }
    }

    forget(coordinatorSession: string): void {
        for (const [messageId, record] of this.records) {
            if (record.coordinatorSession === coordinatorSession) this.records.delete(messageId);
        }
    }

    private update(messageId: string, change: (record: XacpxAgentMessageRecord) => XacpxAgentMessageRecord): void {
        const record = this.records.get(messageId);
        if (!record) return;
        this.records.set(messageId, change(record));
    }

    /**
     * Keep the ledger bounded. Only settled messages are dropped.
     */
    private prune(coordinatorSession: string): void {
        const owned = [...this.records.values()].filter((record) => record.coordinatorSession === coordinatorSession);
        if (owned.length <= MAX_MESSAGES_PER_COORDINATOR) return;
        const surplus = owned.length - MAX_MESSAGES_PER_COORDINATOR;
        const settled = owned
            .filter((record) => TERMINAL_XACPX_AGENT_MESSAGE_STATES.has(record.status))
            .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
        for (const record of settled.slice(0, surplus)) {
            this.records.delete(record.messageId);
        }
    }
}
