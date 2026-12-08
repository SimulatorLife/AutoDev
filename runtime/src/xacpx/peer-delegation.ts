/**
Canonical AutoDev implementation of the seven upstream `@ganglion/xacpx`
peer-delegation RPC methods (`peer.delegate`, `peer.approve`, `peer.watch`,
`peer.confirm`, `peer.cancel`, `peer.list`, `peer.get`).

Follows the upstream `@ganglion/xacpx` wire contract, state machine, result
bounding, error sanitization, and authorization semantics while strictly
enforcing AutoDev's coordinator ownership, delegated role validation, and
workspace confinement boundaries.
*/

import { randomUUID } from "node:crypto";
import path from "node:path";

import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import type { XacpxTaskProvenance } from "../shared/execution-context.ts";
import { isSameXacpxCoordinatorSession } from "../shared/xacpx-coordinator-session.ts";
import { type PinnedSessionRecord, type SessionTurnResult, validateDelegatedRole, validateDelegatedWorkspace } from "./manager.ts";
import {
    TERMINAL_XACPX_PEER_STATES,
    type XacpxPeerRequestRecord,
    type XacpxPeerRequestStatus,
    xacpxPeerRequestStatusSchema,
    type XacpxPeerWatchResult
} from "./orchestration-contracts.ts";

export type { XacpxPeerRequestRecord, XacpxPeerWatchResult } from "./orchestration-contracts.ts";

export const PEER_RPC_METHODS = new Set<string>([
    "peer.delegate",
    "peer.approve",
    "peer.watch",
    "peer.confirm",
    "peer.cancel",
    "peer.list",
    "peer.get"
]);

export const DISCOVERY_ALLOWED_PEER_RPC_METHODS = new Set<string>(["peer.list", "peer.get"]);

const PEER_STATUSES = new Set<XacpxPeerRequestStatus>(xacpxPeerRequestStatusSchema.options);

const DEFAULT_PEER_WATCH_TIMEOUT_MS = 25_000;
const MAX_PEER_WATCH_TIMEOUT_MS = 45_000;
const MAX_PEER_WATCH_POLL_INTERVAL_MS = 10_000;
const MAX_PEER_COMPLETION_RESULT_BYTES = 16 * 1024;
const PEER_TRUNCATION_MARKER = "\n[xacpx: result truncated]";
const MAX_PEER_ERROR_CHARS = 500;

export interface PeerDelegationControllerDependencies {
    readonly listCoordinatorWorkers: (coordinatorSession: string) => PinnedSessionRecord[];
    readonly isKnownWorkerOfCoordinator: (workerSession: string, coordinatorSession: string) => boolean;
    readonly resolveBoundWorkspaceRoot: (coordinatorSession: string) => string | null;
    readonly formatAgentDisplayName: (session: PinnedSessionRecord) => string;
    readonly beginWorkerOperation: (workerSession: string, coordinatorSession: string) => () => void;
    readonly enqueueWorkerTurn: <T>(workerSession: string, operation: () => Promise<T>) => Promise<T>;
    readonly promptWorkerSession: (workerSession: string, promptText: string) => Promise<SessionTurnResult>;
    readonly createInvalidRequestError: (message: string) => Error;
    /**
    Verify a gateway-signed execution context for this peer admission and
    return its provenance; throws when it is invalid or already admitted.
    */
    readonly admitExecutionContext: (token: unknown, coordinatorSession: string, workspace: string) => XacpxTaskProvenance;
    readonly now?: () => Date;
    readonly recordChanged?: (coordinatorSession: string) => void;
}

function isPeerRequestTerminal(status: XacpxPeerRequestStatus): boolean {
    return TERMINAL_XACPX_PEER_STATES.has(status);
}

/**
Match upstream `@ganglion/xacpx` UTF-8 byte-bounded result truncation.
*/
export function boundPeerResult(text: string, maxBytes = MAX_PEER_COMPLETION_RESULT_BYTES): string {
    const buffer = Buffer.from(text, "utf8");
    if (buffer.byteLength <= maxBytes) return text;
    const markerBytes = Buffer.byteLength(PEER_TRUNCATION_MARKER, "utf8");
    const maxBodyBytes = Math.max(0, maxBytes - markerBytes);
    let end = maxBodyBytes;
    while (end > 0 && (buffer[end]! & 0xc0) === 0x80) {
        end -= 1;
    }
    if (end > 0) {
        const lead = buffer[end]!;
        const charLength = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
        if (end + charLength <= maxBodyBytes) {
            end += charLength;
        }
    }
    return buffer.subarray(0, end).toString("utf8") + PEER_TRUNCATION_MARKER;
}

/**
Match upstream `@ganglion/xacpx` single-line stack-stripped error sanitizer.
*/
export function sanitizePeerCompletionError(raw: string, maxChars = MAX_PEER_ERROR_CHARS): string {
    if (!raw) return "Peer turn failed";
    const lines = raw
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("at "));
    let clean = lines.join(" ").trim() || "Peer turn failed";
    if (clean.length > maxChars) {
        clean = `${clean.slice(0, maxChars - 3)}...`;
    }
    return clean;
}

function requireOnlyKeys(parameters: Record<string, unknown>, allowed: readonly string[], createError: (message: string) => Error): void {
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(parameters)) {
        if (!allowedSet.has(key)) {
            throw createError(`Unexpected parameter '${key}'`);
        }
    }
}

function requireNonEmptyString(parameters: Record<string, unknown>, key: string, createError: (message: string) => Error, message?: string): string {
    const value = parameters[key];
    if (typeof value !== "string" || value.trim().length === 0) {
        throw createError(message ?? `${key} must be a non-empty string`);
    }
    return value.trim();
}

function optionalString(parameters: Record<string, unknown>, key: string, createError: (message: string) => Error): string | undefined {
    const value = parameters[key];
    if (value !== undefined && (typeof value !== "string" || value.trim().length === 0)) {
        throw createError(`${key} must be a non-empty string when provided`);
    }
    return typeof value === "string" ? value.trim() : undefined;
}

function optionalIntegerInRange(
    parameters: Record<string, unknown>,
    key: string,
    min: number,
    max: number,
    createError: (message: string) => Error
): number | undefined {
    const value = parameters[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)) {
        throw createError(`${key} must be an integer between ${min} and ${max}`);
    }
    return typeof value === "number" ? value : undefined;
}

function optionalPeerStatus(parameters: Record<string, unknown>, createError: (message: string) => Error): XacpxPeerRequestStatus | undefined {
    const value = parameters.status;
    if (value !== undefined && (typeof value !== "string" || !PEER_STATUSES.has(value as XacpxPeerRequestStatus))) {
        throw createError(`Invalid peer request status '${String(value)}'`);
    }
    return typeof value === "string" ? (value as XacpxPeerRequestStatus) : undefined;
}

function isTargetWorkspaceMatching(requestedWorkspace: string, target: PinnedSessionRecord, boundWorkspaceRoot: string | null): boolean {
    if (requestedWorkspace === path.basename(target.cwd) || requestedWorkspace === target.cwd) return true;
    if (!path.isAbsolute(requestedWorkspace)) return false;
    try {
        return validateDelegatedWorkspace(requestedWorkspace, boundWorkspaceRoot) === target.cwd;
    } catch {
        return false;
    }
}

export class PeerDelegationController {
    private readonly deps: PeerDelegationControllerDependencies;
    private readonly now: () => Date;
    private readonly records = new Map<string, XacpxPeerRequestRecord>();
    private readonly targetSessions = new Map<string, string>();
    private readonly locks = new Map<string, Promise<void>>();
    private readonly executions = new Map<string, { coordinator: string; finished: Promise<void> }>();
    private readonly waiters = new Map<string, Set<() => void>>();
    private closed = false;

    constructor(dependencies: PeerDelegationControllerDependencies) {
        this.deps = dependencies;
        this.now = dependencies.now ?? (() => new Date());
    }

    private notifyWaiters(requestId: string): void {
        const set = this.waiters.get(requestId);
        if (!set) return;
        this.waiters.delete(requestId);
        for (const wake of set) wake();
    }

    private async withRequestLock<T>(requestId: string, operation: () => T | Promise<T>): Promise<T> {
        const previous = this.locks.get(requestId) ?? Promise.resolve();
        const { promise: gate, resolve: release } = Promise.withResolvers<void>();
        this.locks.set(requestId, gate);
        try {
            await previous;
        } catch {
            // A failed earlier holder must not block the next one.
        }
        try {
            return await operation();
        } finally {
            if (this.locks.get(requestId) === gate) {
                this.locks.delete(requestId);
            }
            release();
        }
    }

    private upsert(record: XacpxPeerRequestRecord): XacpxPeerRequestRecord {
        this.records.set(record.requestId, record);
        this.deps.recordChanged?.(record.coordinator);
        this.notifyWaiters(record.requestId);
        return record;
    }

    private requireRecord(requestId: string): XacpxPeerRequestRecord {
        const record = this.records.get(requestId);
        if (!record) {
            throw this.deps.createInvalidRequestError(`peer request "${requestId}" not found`);
        }
        return record;
    }

    private resolveTargetSession(coordinatorSession: string, targetAlias: string): PinnedSessionRecord {
        const owned = this.deps.listCoordinatorWorkers(coordinatorSession);
        const byId = owned.find((session) => session.sessionId === targetAlias);
        if (byId) return byId;
        const byDisplayName = owned.filter((session) => this.deps.formatAgentDisplayName(session) === targetAlias);
        if (byDisplayName.length === 1) return byDisplayName[0]!;
        if (byDisplayName.length > 1) {
            throw this.deps.createInvalidRequestError(`peer target alias "${targetAlias}" is ambiguous; use the target's sessionAlias`);
        }
        throw this.deps.createInvalidRequestError(`peer target session "${targetAlias}" not found`);
    }

    private assertOriginatorAuthorized(originatorAlias: string, coordinatorSession: string): void {
        if (
            isSameXacpxCoordinatorSession(originatorAlias, coordinatorSession) ||
            this.deps.isKnownWorkerOfCoordinator(originatorAlias, coordinatorSession)
        ) {
            return;
        }
        throw this.deps.createInvalidRequestError(`peer originator "${originatorAlias}" is not authorized under coordinator "${coordinatorSession}"`);
    }

    private validateTarget(
        target: PinnedSessionRecord,
        coordinatorSession: string,
        targetWorkspace: string | undefined,
        targetAlias: string
    ): string {
        try {
            validateDelegatedRole(target.role);
        } catch (error) {
            throw this.deps.createInvalidRequestError(errorMessage(error));
        }
        const boundRoot = this.deps.resolveBoundWorkspaceRoot(coordinatorSession);
        try {
            validateDelegatedWorkspace(target.cwd, boundRoot);
        } catch (error) {
            throw this.deps.createInvalidRequestError(errorMessage(error));
        }
        const workspaceName = path.basename(target.cwd);
        if (targetWorkspace !== undefined && !isTargetWorkspaceMatching(targetWorkspace, target, boundRoot)) {
            throw this.deps.createInvalidRequestError(
                `peer target session "${targetAlias}" is in workspace "${workspaceName}", not "${targetWorkspace}"`
            );
        }
        return workspaceName;
    }

    private delegate(parameters: Record<string, unknown>): XacpxPeerRequestRecord {
        const error = this.deps.createInvalidRequestError;
        requireOnlyKeys(
            parameters,
            [
                "originatorAlias",
                "originatorWorkspace",
                "targetAlias",
                "targetWorkspace",
                "task",
                "requestId",
                "coordinatorSession",
                "executionContext"
            ],
            error
        );
        const originatorAlias = requireNonEmptyString(parameters, "originatorAlias", error, "peer_delegate requires a non-empty originator");
        const targetAlias = requireNonEmptyString(parameters, "targetAlias", error, "peer_delegate requires a non-empty targetAlias");
        const task = requireNonEmptyString(parameters, "task", error, "peer_delegate requires a non-empty task");
        const coordinatorSession = requireNonEmptyString(
            parameters,
            "coordinatorSession",
            error,
            "peer_delegate requires a non-empty coordinatorSession"
        );
        const originatorWorkspace = optionalString(parameters, "originatorWorkspace", error);
        const targetWorkspace = optionalString(parameters, "targetWorkspace", error);
        const explicitRequestId = optionalString(parameters, "requestId", error);

        this.assertOriginatorAuthorized(originatorAlias, coordinatorSession);
        if (originatorAlias === targetAlias) {
            throw error("peer delegation to self is not allowed");
        }

        const requestId = explicitRequestId ?? randomUUID();
        const existing = this.records.get(requestId);
        if (existing) {
            if (
                isSameXacpxCoordinatorSession(existing.coordinator, coordinatorSession) &&
                existing.originator.alias === originatorAlias &&
                existing.target.alias === targetAlias &&
                existing.task === task &&
                (targetWorkspace === undefined ||
                    existing.target.workspace === targetWorkspace ||
                    existing.target.workspace === path.basename(targetWorkspace))
            ) {
                return existing;
            }
            throw error(`peer requestId "${requestId}" is already used by a different delegation`);
        }

        const target = this.resolveTargetSession(coordinatorSession, targetAlias);
        if (originatorAlias === target.sessionId) {
            throw error("peer delegation to self is not allowed");
        }
        const workspaceName = this.validateTarget(target, coordinatorSession, targetWorkspace, targetAlias);
        // An idempotent resend returned the existing record above, so its
        // provenance is never replaced; every new request must carry its own
        // gateway-signed context, never inherited from the reused target session.
        const provenance = this.deps.admitExecutionContext(parameters.executionContext, coordinatorSession, target.cwd);
        const now = this.now().toISOString();
        const record: XacpxPeerRequestRecord = {
            requestId,
            originator: {
                alias: originatorAlias,
                ...(originatorWorkspace !== undefined && {
                    workspace: originatorWorkspace
                })
            },
            target: {
                alias: targetAlias,
                workspace: workspaceName
            },
            coordinator: coordinatorSession,
            task,
            status: "needs_confirmation",
            createdAt: now,
            updatedAt: now,
            provenance
        };
        this.targetSessions.set(requestId, target.sessionId);
        return this.upsert(record);
    }

    private async approve(parameters: Record<string, unknown>): Promise<XacpxPeerRequestRecord> {
        const error = this.deps.createInvalidRequestError;
        requireOnlyKeys(parameters, ["requestId", "approverAlias", "coordinatorSession"], error);
        const requestId = requireNonEmptyString(parameters, "requestId", error);
        const approverAlias = requireNonEmptyString(parameters, "approverAlias", error, "peer approve requires a binding-derived approver identity");
        const coordinatorSession = requireNonEmptyString(
            parameters,
            "coordinatorSession",
            error,
            "peer approve requires a binding-derived coordinatorSession"
        );

        const running = await this.withRequestLock(requestId, () => {
            if (this.closed) throw error("Peer delegation controller is shutting down.");
            const record = this.requireRecord(requestId);
            if (record.status !== "needs_confirmation") {
                throw error(`peer request "${requestId}" is not awaiting approval (status=${record.status})`);
            }
            const targetSessionId = this.targetSessions.get(requestId);
            if (approverAlias === record.target.alias || (targetSessionId !== undefined && approverAlias === targetSessionId)) {
                throw error(`the target session cannot approve a delegation addressed to itself (target=${record.target.alias})`);
            }
            if (
                !isSameXacpxCoordinatorSession(approverAlias, record.coordinator) ||
                !isSameXacpxCoordinatorSession(coordinatorSession, record.coordinator)
            ) {
                throw error(`only the record's coordinator can approve peer request "${requestId}" (coordinator=${record.coordinator})`);
            }
            const now = this.now().toISOString();
            return this.upsert({
                ...record,
                status: "running",
                approvedAt: now,
                approvedBy: approverAlias,
                startedAt: now,
                updatedAt: now
            });
        });

        const finished = this.trackExecution(requestId, running);
        this.executions.set(requestId, {
            coordinator: running.coordinator,
            finished
        });
        void finished.catch(() => undefined);
        return running;
    }

    /**
    Runs a delegated peer turn and records its outcome, so a failed peer turn
    still resolves the waiting request instead of leaving it running.
    */
    private async trackExecution(requestId: string, record: XacpxPeerRequestRecord): Promise<void> {
        try {
            await this.runExecution(record);
        } catch (executionError) {
            await this.backfillIfRunning(requestId, { error: errorMessage(executionError) });
        } finally {
            this.executions.delete(requestId);
        }
    }

    private async watch(parameters: Record<string, unknown>): Promise<XacpxPeerWatchResult> {
        const error = this.deps.createInvalidRequestError;
        requireOnlyKeys(parameters, ["requestId", "timeoutMs", "pollIntervalMs"], error);
        const requestId = requireNonEmptyString(parameters, "requestId", error);
        const timeoutMs = optionalIntegerInRange(parameters, "timeoutMs", 0, MAX_PEER_WATCH_TIMEOUT_MS, error) ?? DEFAULT_PEER_WATCH_TIMEOUT_MS;
        optionalIntegerInRange(parameters, "pollIntervalMs", 1, MAX_PEER_WATCH_POLL_INTERVAL_MS, error);

        const initial = this.requireRecord(requestId);
        if (isPeerRequestTerminal(initial.status)) {
            return { status: "terminal", request: initial };
        }
        if (timeoutMs === 0 || this.closed) {
            return { status: "timeout", request: initial };
        }

        const deadline = Date.now() + timeoutMs;
        let terminalRecord: XacpxPeerRequestRecord | null = null;
        for await (const record of this.watchPeerUpdates(requestId, deadline)) {
            terminalRecord = record;
        }
        if (terminalRecord) {
            return { status: "terminal", request: terminalRecord };
        }

        const finalRecord = this.requireRecord(requestId);
        return { status: isPeerRequestTerminal(finalRecord.status) ? "terminal" : "timeout", request: finalRecord };
    }

    /**
    Yields the peer request once it reaches a terminal status, or nothing when
    the watch deadline passes first.
    */
    private async *watchPeerUpdates(requestId: string, deadline: number): AsyncGenerator<XacpxPeerRequestRecord> {
        if (this.closed || Date.now() >= deadline) return;
        const current = this.requireRecord(requestId);
        if (isPeerRequestTerminal(current.status)) {
            yield current;
            return;
        }
        const remaining = Math.max(0, deadline - Date.now());
        if (remaining === 0) return;
        await this.waitForPeerWake(requestId, remaining);
        yield* this.watchPeerUpdates(requestId, deadline);
    }

    /**
    Resolves once the request changes or the timeout elapses.
    */
    private waitForPeerWake(requestId: string, timeoutMs: number): Promise<void> {
        const { promise, resolve } = Promise.withResolvers<void>();
        const waiters = this.waiters.get(requestId) ?? new Set<() => void>();
        const wake = () => {
            clearTimeout(timer);
            waiters.delete(wake);
            resolve();
        };
        const timer = setTimeout(wake, timeoutMs);
        timer.unref();
        waiters.add(wake);
        this.waiters.set(requestId, waiters);
        return promise;
    }

    private confirm(parameters: Record<string, unknown>): Promise<XacpxPeerRequestRecord> {
        const error = this.deps.createInvalidRequestError;
        requireOnlyKeys(parameters, ["requestId", "originatorAlias"], error);
        const requestId = requireNonEmptyString(parameters, "requestId", error);
        const originatorAlias = requireNonEmptyString(parameters, "originatorAlias", error);

        return this.withRequestLock(requestId, () => {
            const record = this.requireRecord(requestId);
            if (record.status !== "completed") {
                throw error(`only a completed peer request can be confirmed as delivered (status=${record.status})`);
            }
            if (record.originator.alias !== originatorAlias) {
                throw error("only the originator can confirm delivery of a peer request");
            }
            const now = this.now().toISOString();
            return this.upsert({
                ...record,
                status: "delivered",
                deliveredAt: now,
                updatedAt: now
            });
        });
    }

    private cancel(parameters: Record<string, unknown>): Promise<XacpxPeerRequestRecord> {
        const error = this.deps.createInvalidRequestError;
        requireOnlyKeys(parameters, ["requestId", "originatorAlias"], error);
        const requestId = requireNonEmptyString(parameters, "requestId", error);
        const originatorAlias = requireNonEmptyString(parameters, "originatorAlias", error);

        return this.withRequestLock(requestId, () => {
            const record = this.requireRecord(requestId);
            if (record.status !== "running" && record.status !== "needs_confirmation") {
                throw error(`only a running or unapproved peer request can be cancelled (status=${record.status})`);
            }
            if (record.originator.alias !== originatorAlias) {
                throw error("only the originator can cancel a peer request");
            }
            const now = this.now().toISOString();
            return this.upsert({
                ...record,
                status: "cancelled",
                cancelledAt: now,
                updatedAt: now
            });
        });
    }

    private list(parameters: Record<string, unknown>): XacpxPeerRequestRecord[] {
        const error = this.deps.createInvalidRequestError;
        requireOnlyKeys(parameters, ["callerAlias", "coordinatorSession", "status"], error);
        const callerAlias = requireNonEmptyString(parameters, "callerAlias", error);
        const coordinatorSession = requireNonEmptyString(parameters, "coordinatorSession", error);
        const statusFilter = optionalPeerStatus(parameters, error);
        const isCoordinatorCaller = isSameXacpxCoordinatorSession(callerAlias, coordinatorSession);
        const results: XacpxPeerRequestRecord[] = [];
        for (const record of this.records.values()) {
            if (!isSameXacpxCoordinatorSession(record.coordinator, coordinatorSession)) {
                continue;
            }
            if (statusFilter !== undefined && record.status !== statusFilter) {
                continue;
            }
            if (isCoordinatorCaller || this.isParty(record, callerAlias)) {
                results.push(record);
            }
        }
        return results;
    }

    private get(parameters: Record<string, unknown>): XacpxPeerRequestRecord | null {
        const error = this.deps.createInvalidRequestError;
        requireOnlyKeys(parameters, ["requestId", "callerAlias", "coordinatorSession"], error);
        const requestId = requireNonEmptyString(parameters, "requestId", error);
        const callerAlias = requireNonEmptyString(parameters, "callerAlias", error);
        const coordinatorSession = requireNonEmptyString(parameters, "coordinatorSession", error);
        const record = this.records.get(requestId);
        if (!record || !isSameXacpxCoordinatorSession(record.coordinator, coordinatorSession)) {
            return null;
        }
        if (isSameXacpxCoordinatorSession(callerAlias, coordinatorSession) || this.isParty(record, callerAlias)) {
            return record;
        }
        return null;
    }

    private isParty(record: XacpxPeerRequestRecord, callerAlias: string): boolean {
        return (
            record.originator.alias === callerAlias ||
            record.target.alias === callerAlias ||
            this.targetSessions.get(record.requestId) === callerAlias
        );
    }

    private resolveLiveTargetForExecution(record: XacpxPeerRequestRecord): PinnedSessionRecord | null {
        const owned = this.deps.listCoordinatorWorkers(record.coordinator);
        const pinnedId = this.targetSessions.get(record.requestId);
        if (pinnedId) {
            return owned.find((session) => session.sessionId === pinnedId) ?? null;
        }
        return owned.find((session) => session.sessionId === record.target.alias) ?? null;
    }

    private async runExecution(record: XacpxPeerRequestRecord): Promise<void> {
        const target = this.resolveLiveTargetForExecution(record);
        if (!target) {
            await this.backfillIfRunning(record.requestId, {
                error: `peer target session "${record.target.alias}" is no longer resolvable`
            });
            return;
        }

        const finishOperation = this.deps.beginWorkerOperation(target.sessionId, record.coordinator);
        try {
            await this.deps.enqueueWorkerTurn(target.sessionId, async () => {
                const liveTarget = this.resolveLiveTargetForExecution(record);
                if (!liveTarget) {
                    await this.backfillIfRunning(record.requestId, {
                        error: `peer target session "${record.target.alias}" is no longer resolvable`
                    });
                    return;
                }
                try {
                    this.validateTarget(liveTarget, record.coordinator, undefined, record.target.alias);
                } catch (error) {
                    await this.backfillIfRunning(record.requestId, {
                        error: errorMessage(error)
                    });
                    return;
                }

                const shouldProceed = await this.withRequestLock(record.requestId, () => {
                    const latest = this.records.get(record.requestId);
                    if (!latest || latest.status !== "running") return false;
                    this.upsert({
                        ...latest,
                        targetTransportSession: liveTarget.sessionId
                    });
                    return true;
                });
                if (!shouldProceed) return;

                const promptText = `Peer delegation from ${record.originator.alias} (request ${record.requestId}):\n\n${record.task}`;
                try {
                    const result = await this.deps.promptWorkerSession(liveTarget.sessionId, promptText);
                    await this.backfillIfRunning(record.requestId, {
                        result: result.outputText
                    });
                } catch (error) {
                    await this.backfillIfRunning(record.requestId, {
                        error: errorMessage(error)
                    });
                }
            });
        } finally {
            finishOperation();
        }
    }

    private async backfillIfRunning(requestId: string, outcome: { readonly result: string } | { readonly error: string }): Promise<void> {
        await this.withRequestLock(requestId, () => {
            const record = this.records.get(requestId);
            if (!record || record.status !== "running") return;
            const now = this.now().toISOString();
            if ("result" in outcome) {
                const bounded = boundPeerResult(outcome.result);
                this.upsert({
                    ...record,
                    status: "completed",
                    result: bounded,
                    resultTruncated: bounded !== outcome.result,
                    completedAt: now,
                    updatedAt: now
                });
                return;
            }
            this.upsert({
                ...record,
                status: "failed",
                error: sanitizePeerCompletionError(outcome.error),
                completedAt: now,
                updatedAt: now
            });
        });
    }

    close(): void {
        this.closed = true;
        for (const requestId of this.waiters.keys()) {
            this.notifyWaiters(requestId);
        }
    }

    hasActiveExecutions(coordinatorSession: string): boolean {
        return this.executions.values().some((execution) => isSameXacpxCoordinatorSession(execution.coordinator, coordinatorSession));
    }

    async settleExecutions(coordinatorSession: string): Promise<void> {
        await Promise.allSettled(
            this.executions
                .values()
                .filter((execution) => isSameXacpxCoordinatorSession(execution.coordinator, coordinatorSession))
                .map((execution) => execution.finished)
        );
    }

    snapshot(coordinatorSession: string): XacpxPeerRequestRecord[] {
        return this.records
            .values()
            .filter((record) => isSameXacpxCoordinatorSession(record.coordinator, coordinatorSession))
            .toArray();
    }

    cancelPendingForCoordinator(coordinatorSession: string): void {
        const now = this.now().toISOString();
        for (const record of this.snapshot(coordinatorSession)) {
            if (record.status === "needs_confirmation") {
                this.upsert({
                    ...record,
                    status: "cancelled",
                    cancelledAt: now,
                    updatedAt: now
                });
            }
        }
    }

    assertCanRestore(records: readonly XacpxPeerRequestRecord[]): void {
        const ids = new Set<string>();
        for (const record of records) {
            if (ids.has(record.requestId) || this.records.has(record.requestId))
                throw this.deps.createInvalidRequestError("Conflicting recovered peer request identity.");
            ids.add(record.requestId);
        }
    }

    forget(coordinatorSession: string): void {
        for (const [requestId, record] of this.records) {
            if (!isSameXacpxCoordinatorSession(record.coordinator, coordinatorSession)) continue;
            this.records.delete(requestId);
            this.targetSessions.delete(requestId);
        }
    }

    restore(records: readonly XacpxPeerRequestRecord[]): void {
        this.assertCanRestore(records);
        for (const record of records) {
            this.records.set(record.requestId, record);
            if (record.targetTransportSession) this.targetSessions.set(record.requestId, record.targetTransportSession);
        }
    }

    hasAdmission(isAdmission: (provenance: XacpxTaskProvenance | undefined) => boolean): boolean {
        return this.records.values().some((record) => isAdmission(record.provenance));
    }

    coordinatorForRequest(requestId: string): string | undefined {
        return this.records.get(requestId)?.coordinator;
    }

    handleMethod(method: string, parameters: Record<string, unknown>): Promise<unknown> {
        switch (method) {
            case "peer.delegate": {
                return Promise.resolve(this.delegate(parameters));
            }
            case "peer.approve": {
                return this.approve(parameters);
            }
            case "peer.watch": {
                return this.watch(parameters);
            }
            case "peer.confirm": {
                return this.confirm(parameters);
            }
            case "peer.cancel": {
                return this.cancel(parameters);
            }
            case "peer.list": {
                return Promise.resolve(this.list(parameters));
            }
            case "peer.get": {
                return Promise.resolve(this.get(parameters));
            }
            default: {
                return Promise.reject(this.deps.createInvalidRequestError(`Unsupported peer orchestration RPC method: ${method}`));
            }
        }
    }
}
