import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import {
    type DelegatedTaskEvidence,
    type DelegatedTaskList,
    type DelegatedTaskLookup,
    type ExecutorObservationGap,
    safeAutoDevelopmentSessionId,
    type TaskLifecycleEvent
} from "@simulatorlife/autodev-core";
import {
    isPathWithin,
    resolveExistingPhysicalDirectory,
    resolvePathWithExistingAncestor,
    tryAcquireDirectoryLease
} from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { xacpxTaskProvenanceSchema } from "../shared/execution-context.ts";
import { writeAndSyncPrivateRecord } from "../shared/private-record.ts";
import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { type ScopedCoordinatorTaskLookup, scopedTaskEvidenceSchema } from "../shared/scoped-task-evidence.ts";
import { isSameXacpxCoordinatorSession } from "../shared/xacpx-coordinator-session.ts";
import type { XacpxCheckpointSuccession } from "../shared/xacpx-recovery-contract.ts";
import { ACP_EXECUTOR_FAILURE_REASONS, ACP_EXECUTOR_SETTLED, type ExecutorAttribution, type ExecutorTicket } from "./executor-supervisor.ts";
import { type NativeCodexOrigin, nativeCodexOriginSchema } from "./native-codex-origin.ts";
import {
    TERMINAL_XACPX_AGENT_MESSAGE_STATES,
    TERMINAL_XACPX_PEER_STATES,
    TERMINAL_XACPX_TASK_STATES,
    type XacpxAgentMessageRecord,
    xacpxAgentMessageRecordSchema,
    type XacpxGroupRecord,
    xacpxGroupRecordSchema,
    type XacpxPeerRequestRecord,
    xacpxPeerRequestRecordSchema,
    type XacpxTaskEventRecord,
    type XacpxTaskRecord,
    xacpxTaskRecordSchema
} from "./orchestration-contracts.ts";

const CHECKPOINT_FILE_NAME = "checkpoint.json";
const JOURNAL_CLOSED_MESSAGE = "XACPX coordinator journal is closed.";
/**
A journal directory is named after the SHA-256 of its coordinator session.
*/
const JOURNAL_DIRECTORY_NAME_PATTERN = /^[a-f0-9]{64}$/u;
const COORDINATOR_SESSION_COLLATOR = new Intl.Collator();
const QUERY_WHITESPACE_PATTERN = /\s+/u;
const executorTicketUuidSchema = z.uuid();

const ticketMetadataSchema = z
    .object({
        ticketId: z.string().uuid(),
        workerSession: z.string().min(1),
        taskId: z.string().min(1).nullable(),
        role: z.string().min(1),
        cwd: z.string().min(1),
        readOnly: z.boolean(),
        provider: z.string().min(1),
        model: z.string().min(1),
        transport: z.enum(["acp", "opencli"]),
        executionId: z.string().uuid().optional(),
        admittedAt: z.string()
    })
    .strict();

export type ExecutorTicketMetadata = z.infer<typeof ticketMetadataSchema>;

const snapshotSchema = z
    .object({
        version: z.literal(1),
        coordinatorSession: z.string().min(1),
        workspaceRoot: z.string().min(1),
        createdAt: z.string(),
        // Set before dispatch and never cleared merely because a turn returned.
        // A dirty checkpoint permits history recovery, not another execution.
        mayHaveExecuted: z.boolean(),
        // Absent means legacy dirty history, for which no receipts can prove
        // settlement. Present means every executor launch was ticketed.
        recoveryTickets: z.array(z.string().uuid()).optional(),
        ticketMetadata: z.record(z.string().uuid(), ticketMetadataSchema).optional(),
        tasks: z.array(xacpxTaskRecordSchema),
        groups: z.array(xacpxGroupRecordSchema),
        peers: z.array(xacpxPeerRequestRecordSchema),
        // Peer messages admitted for the coordinator. Absent in checkpoints
        // written before peer-message admission became durable.
        messages: z.array(xacpxAgentMessageRecordSchema).optional()
    })
    .strict();

export interface XacpxCoordinatorCheckpoint {
    version: 1;
    coordinatorSession: string;
    workspaceRoot: string;
    createdAt: string;
    mayHaveExecuted: boolean;
    recoveryTickets?: string[];
    ticketMetadata?: Record<string, ExecutorTicketMetadata>;
    tasks: XacpxTaskRecord[];
    groups: XacpxGroupRecord[];
    peers: XacpxPeerRequestRecord[];
    messages?: XacpxAgentMessageRecord[];
}

export const XACPX_COORDINATOR_JOURNAL_ENV = "AUTODEV_XACPX_COORDINATOR_JOURNAL_DIR";

export function xacpxCoordinatorJournalDirectory(codexHome: string): string {
    return path.join(codexHome, "run", "xacpx-coordinators");
}

const diagnosticLabel = z.string().min(1).max(1024);
const diagnosticPid = z.number().int().positive();
const diagnosticAt = z.string().datetime();
const diagnosticAttributionSchema = z
    .object({
        workerSession: diagnosticLabel,
        taskId: diagnosticLabel.nullable(),
        role: diagnosticLabel,
        provider: diagnosticLabel,
        model: diagnosticLabel,
        transport: z.enum(["acp", "opencli"])
    })
    .strict();
const diagnosticSchema = z.discriminatedUnion("event", [
    z
        .object({
            event: z.literal("admitted"),
            at: diagnosticAt,
            attribution: diagnosticAttributionSchema
        })
        .strict(),
    z
        .object({
            event: z.literal("supervisor_started"),
            at: diagnosticAt,
            supervisorPid: diagnosticPid
        })
        .strict(),
    z
        .object({
            event: z.literal("executor_spawned"),
            at: diagnosticAt,
            executorPid: diagnosticPid
        })
        .strict(),
    z
        .object({
            event: z.literal("process_identity"),
            at: diagnosticAt,
            supervisorPid: diagnosticPid,
            supervisorStart: diagnosticLabel,
            executorPid: diagnosticPid,
            executorStart: diagnosticLabel
        })
        .strict(),
    z
        .object({
            event: z.literal("observation_warning"),
            at: diagnosticAt,
            consecutiveFailures: z.number().int().positive(),
            // Absent from records retained from before causes were kept.
            cause: z.enum(["timeout", "access-denied", "unsupported", "malformed", "command-failed", "unclassified"]).optional()
        })
        .strict(),
    z
        .object({
            event: z.literal("observation_recovered"),
            at: diagnosticAt,
            priorFailures: z.number().int().positive()
        })
        .strict(),
    z
        .object({
            event: z.literal("settlement"),
            at: diagnosticAt,
            outcome: z.enum(["settled", "failed"]),
            reason: z.string().min(1).max(256).optional(),
            source: z.enum(["acp", "opencli", "process_exit"]).optional()
        })
        .strict()
]);

export interface ExecutorReceiptEvidence {
    readonly ticketId: string;
    readonly state: "settled" | "unrecorded" | "failed" | "invalid" | "unreadable" | "unverified";
    readonly reason?: string;
    readonly recordDigest?: string;
    readonly diagnostics?: readonly z.infer<typeof diagnosticSchema>[];
    readonly diagnosticsState?: "invalid" | "unreadable";
    readonly diagnosticsDigest?: string;
}

export type XacpxRecoveryState =
    | "none"
    | "active_cleanup"
    | "recoverable_interruption"
    | "provider_failure"
    | "missing_evidence"
    | "failed_process_observation"
    | "legacy_recovery_state"
    | "genuinely_unresolved";

export interface XacpxBlockingScope {
    readonly scope: "coordinator" | "worker_and_path";
    readonly ticketId?: string;
    readonly executionId?: string;
    readonly workerSession?: string;
    readonly taskId?: string | null;
    readonly role?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly transport?: "acp" | "opencli";
    readonly cwd?: string;
    readonly readOnly?: boolean;
    readonly settlementState: string;
    readonly failureReason?: string;
    readonly observationGap?: ExecutorObservationGap;
}

/**
The worst observation gap an executor's supervisor recorded.
*/
function worstObservationGap(receipt: ExecutorReceiptEvidence): ExecutorObservationGap | null {
    let worst: ExecutorObservationGap | null = null;
    const events = receipt.diagnostics ?? [];
    for (const event of events) {
        if (event.event !== "observation_warning" || event.consecutiveFailures <= (worst?.consecutiveFailures ?? 0)) continue;
        worst = { at: event.at, consecutiveFailures: event.consecutiveFailures, cause: event.cause ?? null };
    }
    return worst;
}

function classifyCheckpointRecovery(
    snapshot: XacpxCoordinatorCheckpoint,
    receipts: readonly ExecutorReceiptEvidence[] | null,
    isLegacyDirty: boolean,
    isTerminal: boolean,
    hasLiveOwner: boolean
): {
    readonly recoveryState: XacpxRecoveryState;
    readonly blockingScopes: readonly XacpxBlockingScope[];
    readonly recommendedAction: string;
} {
    if (isTerminal && !snapshot.mayHaveExecuted) {
        return {
            recoveryState: "none",
            blockingScopes: [],
            recommendedAction: "No recovery action needed."
        };
    }
    if (isLegacyDirty) {
        return {
            recoveryState: "legacy_recovery_state",
            blockingScopes: [
                {
                    scope: "coordinator",
                    cwd: snapshot.workspaceRoot,
                    settlementState: "legacy_untracked"
                }
            ],
            recommendedAction:
                "Verify no prior worker subprocesses remain running, then run `autodev xacpx reconcile` with the inspected checkpointDigest."
        };
    }
    if (!receipts || receipts.length === 0) {
        return {
            recoveryState: "missing_evidence",
            blockingScopes: [
                {
                    scope: "coordinator",
                    cwd: snapshot.workspaceRoot,
                    settlementState: "missing_tickets"
                }
            ],
            recommendedAction:
                "Prior execution was recorded without machine settlement tickets. Verify no subprocesses remain and run `autodev xacpx reconcile`."
        };
    }
    const unresolved = receipts.filter((receipt) => receipt.state !== "settled");
    if (unresolved.length === 0) {
        return {
            recoveryState: "recoverable_interruption",
            blockingScopes: [],
            recommendedAction: "All executor receipts are settled; automatic reconciliation will clear this checkpoint without manual intervention."
        };
    }
    const blockingScopes: XacpxBlockingScope[] = unresolved.map((receipt) => {
        const meta = snapshot.ticketMetadata?.[receipt.ticketId];
        const admitted = receipt.diagnostics?.find((d) => d.event === "admitted");
        const workerSession = meta?.workerSession ?? admitted?.attribution.workerSession;
        const taskId = meta?.taskId ?? admitted?.attribution.taskId;
        const role = meta?.role ?? admitted?.attribution.role;
        const provider = meta?.provider ?? admitted?.attribution.provider;
        const model = meta?.model ?? admitted?.attribution.model;
        const transport = meta?.transport ?? admitted?.attribution.transport;
        const observationGap = receipt.reason === "observation_failed" ? worstObservationGap(receipt) : null;
        return {
            scope: meta ? "worker_and_path" : "coordinator",
            ticketId: receipt.ticketId,
            ...(meta?.executionId && { executionId: meta.executionId }),
            ...(workerSession && { workerSession }),
            ...(taskId !== undefined && { taskId }),
            ...(role && { role }),
            ...(provider && { provider }),
            ...(model && { model }),
            ...(transport && { transport }),
            cwd: meta?.cwd ?? snapshot.workspaceRoot,
            ...(meta !== undefined && { readOnly: meta.readOnly }),
            settlementState: receipt.state,
            ...(receipt.reason && { failureReason: receipt.reason }),
            ...(observationGap && { observationGap })
        };
    });

    if (unresolved.some((receipt) => receipt.state === "invalid" || receipt.state === "unreadable")) {
        return {
            recoveryState: "missing_evidence",
            blockingScopes,
            recommendedAction:
                "One or more executor receipts are unreadable or corrupted. Inspect the receipts and verify subprocesses manually before reconciling."
        };
    }
    if (unresolved.some((receipt) => receipt.state === "unverified")) {
        return {
            recoveryState: "missing_evidence",
            blockingScopes,
            recommendedAction:
                "A retained legacy process-exit settlement was inferred from diagnostics, not verified executor cleanup. Independently verify complete executor cleanup before operator reconciliation."
        };
    }
    if (unresolved.some((receipt) => receipt.state === "failed" && receipt.reason === "observation_failed")) {
        return {
            recoveryState: "failed_process_observation",
            blockingScopes,
            recommendedAction:
                "Process-tree observation failed during prior cleanup. Root process diagnostics cannot prove detached descendant cleanup. Await an authoritative settlement receipt, or independently verify complete executor cleanup before operator reconciliation."
        };
    }
    if (unresolved.some((receipt) => receipt.state === "failed")) {
        return {
            recoveryState: "genuinely_unresolved",
            blockingScopes,
            recommendedAction:
                "Executor cleanup reported a failure. Verify no lingering worker subprocesses exist, then run `autodev xacpx reconcile`."
        };
    }
    if (!hasLiveOwner && blockingScopes.some((scope) => scope.transport !== "opencli")) {
        return {
            recoveryState: "missing_evidence",
            blockingScopes,
            recommendedAction:
                "No authoritative executor settlement receipt is available. Process diagnostics may help locate prior executors but cannot prove cleanup. Await the supervisor receipt, or independently verify complete executor cleanup before operator reconciliation."
        };
    }
    const areAllOpencliUnrecorded = blockingScopes.every((scope) => scope.transport === "opencli");
    if (areAllOpencliUnrecorded) {
        return {
            recoveryState: "recoverable_interruption",
            blockingScopes,
            recommendedAction:
                "OpenCLI turn settlement is awaiting confirmation from the OpenCLI browser service; automatic reconciliation is in progress."
        };
    }
    return {
        recoveryState: "active_cleanup",
        blockingScopes,
        recommendedAction:
            "Detached executor supervisor has not yet written its settlement receipt. Await authoritative settlement, or independently verify complete executor cleanup before operator reconciliation."
    };
}

export function inspectCoordinatorCheckpoint(
    snapshot: XacpxCoordinatorCheckpoint,
    receipts: readonly ExecutorReceiptEvidence[] | null = null,
    hasLiveOwner = false
) {
    if (
        snapshot.recoveryTickets !== undefined &&
        (receipts === null ||
            receipts.length !== snapshot.recoveryTickets.length ||
            receipts.some((receipt, index) => receipt.ticketId !== snapshot.recoveryTickets?.[index]))
    ) {
        throw new Error("Receipt-aware inspection requires current executor evidence.");
    }
    // Preserve legacy digests; receipt-aware attestations bind both the exact
    // checkpoint and the current private receipt observations.
    const digestInput = receipts === null ? snapshot : { snapshot, receipts };
    const legacyDirty = snapshot.mayHaveExecuted && snapshot.recoveryTickets === undefined;
    const terminal =
        snapshot.tasks.every((task) => ["completed", "failed", "cancelled"].includes(task.status)) &&
        snapshot.peers.every((peer) => !["running", "needs_confirmation"].includes(peer.status));
    const classification = classifyCheckpointRecovery(snapshot, receipts, legacyDirty, terminal, hasLiveOwner);
    return {
        coordinatorSession: snapshot.coordinatorSession,
        workspace: snapshot.workspaceRoot,
        checkpointDigest: createHash("sha256").update(JSON.stringify(digestInput)).digest("hex"),
        legacyDirty,
        terminal,
        recoveryState: classification.recoveryState,
        blockingScopes: classification.blockingScopes,
        recommendedAction: classification.recommendedAction,
        recoveryTickets: snapshot.recoveryTickets?.length ?? null,
        settledTickets: receipts?.filter((receipt) => receipt.state === "settled").length ?? null,
        executorReceipts: receipts,
        tasks: snapshot.tasks.map(({ taskId, status, workerSession }) => ({
            taskId,
            status,
            workerSession
        }))
    };
}

/**
Only the current exclusive journal owner can publish an attestation.
*/
export function reconcileCoordinatorCheckpoint(
    journal: ReturnType<typeof openXacpxCoordinatorJournal>,
    snapshot: XacpxCoordinatorCheckpoint,
    digest: string,
    evidence: string
): void {
    const current = journal.readCurrent();
    if (!current || JSON.stringify(current) !== JSON.stringify(snapshot)) throw new Error("Only the exact inspected checkpoint can be reconciled.");
    const receipts = journal.inspectTickets(snapshot.recoveryTickets);
    const report = inspectCoordinatorCheckpoint(snapshot, receipts);
    if (
        !snapshot.mayHaveExecuted ||
        !report.terminal ||
        digest !== report.checkpointDigest ||
        !evidence.trim() ||
        (receipts &&
            (new Set(receipts.map((receipt) => receipt.ticketId)).size !== receipts.length ||
                receipts.some((receipt) => receipt.state === "invalid" || receipt.state === "unreadable")))
    )
        throw new Error(
            "Only the exact inspected, terminal, dirty checkpoint with readable receipt evidence can be reconciled by operator attestation."
        );
    // Missing or failed machine evidence is not settlement proof. A trusted
    // operator must independently verify every prior executor and remote turn.
    // Preserve the original receipts and record their observations in the audit;
    // never fabricate a machine settlement receipt or replay prior work.
    journal.recordOperatorReconciliation(digest, evidence, receipts, snapshot);
    const { ticketMetadata: _discarded, ...rest } = snapshot;
    journal.save({ ...rest, mayHaveExecuted: false, recoveryTickets: [] });
}

function directory(root: string, session: string): string {
    return path.join(root, createHash("sha256").update(session).digest("hex"));
}

function validateCheckpointOwnership(
    parsed: z.infer<typeof snapshotSchema>,
    session: string,
    root: string,
    isOwnedCwd: (cwd: string) => boolean
): XacpxCoordinatorCheckpoint {
    if (parsed.coordinatorSession !== session || parsed.workspaceRoot !== root)
        throw new Error("XACPX coordinator checkpoint workspace or identity mismatch.");
    const ids = new Set<string>();
    for (const task of parsed.tasks) {
        if (task.coordinatorSession !== session || task.sourceHandle !== session || !isOwnedCwd(task.cwd) || ids.has(task.taskId))
            throw new Error("XACPX coordinator checkpoint contains invalid task ownership.");
        ids.add(task.taskId);
    }
    if (parsed.ticketMetadata) {
        for (const [key, meta] of Object.entries(parsed.ticketMetadata)) {
            if (meta.ticketId !== key || !isOwnedCwd(meta.cwd)) {
                throw new Error("XACPX coordinator checkpoint contains invalid ticket metadata.");
            }
        }
    }
    if (
        parsed.groups.some((group) => group.coordinatorSession !== session) ||
        parsed.peers.some((peer) => !isSameXacpxCoordinatorSession(peer.coordinator, session))
    )
        throw new Error("XACPX coordinator checkpoint contains invalid record ownership.");
    const admittedMessages = parsed.messages ?? [];
    const messageIds = new Set<string>();
    for (const message of admittedMessages) {
        if (!isSameXacpxCoordinatorSession(message.coordinatorSession, session) || messageIds.has(message.messageId))
            throw new Error("XACPX coordinator checkpoint contains invalid peer message ownership.");
        messageIds.add(message.messageId);
    }
    // All optional fields come from JSON, which cannot contain explicit undefined.
    return parsed as XacpxCoordinatorCheckpoint;
}

/**
Current recovery and execution ownership must resolve through the live filesystem.
*/
function decode(raw: string, session: string, workspace: string): XacpxCoordinatorCheckpoint {
    const parsed = snapshotSchema.parse(JSON.parse(raw));
    const root = resolveExistingPhysicalDirectory(workspace);
    return validateCheckpointOwnership(
        parsed,
        session,
        root,
        (cwd) => path.isAbsolute(cwd) && isPathWithin(root, resolvePathWithExistingAncestor(cwd))
    );
}

/**
Operator-only retained task metadata describes the canonical paths captured
at admission, not their present filesystem state. A deleted or repurposed
historical checkout must not invalidate unrelated identities. This read
never grants workspace access or reopens a journal for execution.
*/
function validateRetainedTaskCheckpoint(snapshot: z.infer<typeof snapshotSchema>): XacpxCoordinatorCheckpoint {
    const root = snapshot.workspaceRoot;
    if (!path.isAbsolute(root) || path.resolve(root) !== root) throw new Error("Invalid retained coordinator workspace path.");
    return validateCheckpointOwnership(
        snapshot,
        snapshot.coordinatorSession,
        root,
        (cwd) => path.isAbsolute(cwd) && path.resolve(cwd) === cwd && isPathWithin(root, cwd)
    );
}

function ticketPathInDirectory(journalDirectory: string, id: string): string {
    if (!executorTicketUuidSchema.safeParse(id).success) throw new Error("Invalid executor ticket.");
    return path.join(journalDirectory, `executor-${id}.receipt`);
}

function diagnosticPathInDirectory(journalDirectory: string, id: string): string {
    return ticketPathInDirectory(journalDirectory, id) + ".diagnostics";
}

function inspectReceiptInDirectory(journalDirectory: string, ticketId: string): ExecutorReceiptEvidence {
    try {
        const raw = privateRead(ticketPathInDirectory(journalDirectory, ticketId));
        const recordDigest = createHash("sha256").update(raw).digest("hex");
        if (raw === ACP_EXECUTOR_SETTLED.trim()) return { ticketId, state: "settled", recordDigest };
        if (!raw) return { ticketId, state: "unrecorded", recordDigest };
        const reason = ACP_EXECUTOR_FAILURE_REASONS.find((candidate) => raw === `failed=${candidate}`);
        return reason ? { ticketId, state: "failed", reason, recordDigest } : { ticketId, state: "invalid", recordDigest };
    } catch {
        return { ticketId, state: "unreadable" };
    }
}

function inspectTicketInDirectory(journalDirectory: string, ticketId: string): ExecutorReceiptEvidence {
    const receipt = inspectReceiptInDirectory(journalDirectory, ticketId);
    try {
        const raw = privateRead(diagnosticPathInDirectory(journalDirectory, ticketId));
        if (!raw) return receipt; // old receipt, unchanged digest
        const diagnosticsDigest = createHash("sha256").update(raw).digest("hex");
        if (raw.length > 32_768) return { ...receipt, diagnosticsDigest, diagnosticsState: "invalid" };
        try {
            const diagnostics = raw.split("\n").map((line) => diagnosticSchema.parse(JSON.parse(line)));
            // Historical process-exit recovery wrote the same settled marker
            // as the supervisor. Where its explicit provenance survives, do
            // not mistake it for positive cleanup unless an independent ACP
            // producer also recorded successful durable settlement.
            const settlements = diagnostics.filter((event) => event.event === "settlement");
            if (
                receipt.state === "settled" &&
                settlements.some((event) => event.outcome === "settled" && event.source === "process_exit") &&
                settlements.every((event) => event.outcome !== "settled" || (event.source !== undefined && event.source !== "acp"))
            )
                return { ...receipt, state: "unverified", reason: "legacy_process_exit", diagnosticsDigest, diagnostics };
            return { ...receipt, diagnosticsDigest, diagnostics };
        } catch {
            return { ...receipt, diagnosticsDigest, diagnosticsState: "invalid" };
        }
    } catch {
        return { ...receipt, diagnosticsState: "unreadable" };
    }
}

const OPERATOR_RECONCILIATION_PREFIX = "operator-reconciliation-";
const operatorDigestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const reconciledAcpExecutorSchema = z.strictObject({
    executorId: z.uuid(),
    ticketId: z.uuid(),
    workerSession: z.string().min(1),
    provider: z.string().min(1),
    model: z.string().min(1),
    receiptDigest: operatorDigestSchema
});

export type ReconciledAcpExecutorQuery = Omit<z.infer<typeof reconciledAcpExecutorSchema>, "ticketId"> & {
    readonly coordinatorSession: string;
};

const operatorExecutorReceiptSchema = z.object({
    ticketId: z.uuid(),
    state: z.string(),
    recordDigest: operatorDigestSchema.optional()
});

const operatorReconciliationSchema = z.object({
    coordinatorSession: z.string().min(1),
    workspaceRoot: z.string().min(1),
    checkpointDigest: operatorDigestSchema,
    evidence: z.string().min(1),
    recordedAt: z.iso.datetime(),
    executorReceipts: z.array(operatorExecutorReceiptSchema).nullable(),
    acpExecutors: z.array(reconciledAcpExecutorSchema).optional()
});

function reconciledAcpExecutors(snapshot: XacpxCoordinatorCheckpoint, receipts: readonly ExecutorReceiptEvidence[] | null) {
    return (receipts ?? []).flatMap((receipt) => {
        const meta = snapshot.ticketMetadata?.[receipt.ticketId];
        if (meta?.transport !== "acp" || !meta.executionId || receipt.state !== "failed" || !receipt.recordDigest) return [];
        return [
            reconciledAcpExecutorSchema.parse({
                executorId: meta.executionId,
                ticketId: receipt.ticketId,
                workerSession: meta.workerSession,
                provider: meta.provider,
                model: meta.model,
                receiptDigest: receipt.recordDigest
            })
        ];
    });
}

/**
Only an exact, failed receipt bound to the admitted ACP executor can cover
its cleanup. Coordinator-wide and legacy unbound attestations alone cannot
free ingress capacity.
*/
export function lastOperatorExecutorReconciliationAt(root: string, query: ReconciledAcpExecutorQuery): number | null {
    const journalDirectory = directory(root, query.coordinatorSession);
    try {
        assertPrivateDirectory(journalDirectory);
        const times = readdirSync(journalDirectory)
            .filter((entry) => entry.startsWith(OPERATOR_RECONCILIATION_PREFIX))
            .flatMap((entry) => {
                try {
                    const raw = privateRead(path.join(journalDirectory, entry));
                    const result = operatorReconciliationSchema.safeParse(JSON.parse(raw));
                    return result.success ? [result.data] : [];
                } catch {
                    return [];
                }
            })
            .filter(
                (record) =>
                    record.coordinatorSession === query.coordinatorSession &&
                    path.isAbsolute(record.workspaceRoot) &&
                    record.acpExecutors?.some(
                        (executor) =>
                            executor.executorId === query.executorId &&
                            executor.workerSession === query.workerSession &&
                            executor.provider === query.provider &&
                            executor.model === query.model &&
                            executor.receiptDigest === query.receiptDigest &&
                            record.executorReceipts?.some(
                                (receipt) =>
                                    receipt.ticketId === executor.ticketId &&
                                    receipt.state === "failed" &&
                                    receipt.recordDigest === executor.receiptDigest
                            )
                    )
            )
            .map((record) => Date.parse(record.recordedAt));
        return times.length > 0 ? Math.max(...times) : null;
    } catch {
        return null;
    }
}

/**
Existing journal directories must never be routed to a pre-journal worker.
*/
export function hasXacpxCoordinatorJournal(root: string, session: string): boolean {
    return lstatSync(directory(root, session), { throwIfNoEntry: false }) !== undefined;
}

export function xacpxCheckpointRequiredVersion(root: string, session: string, workspace: string): 1 | 2 | null {
    if (!path.isAbsolute(workspace)) return null;
    const journalDirectory = directory(root, session);
    if (!lstatSync(journalDirectory, { throwIfNoEntry: false })) return null;
    assertPrivateDirectory(journalDirectory);
    const lease = tryAcquireDirectoryLease(journalDirectory, "shared");
    if (lease === null) return null; // a predecessor still owns the journal
    try {
        const raw = privateRead(path.join(journalDirectory, CHECKPOINT_FILE_NAME));
        if (!raw) return null;
        const checkpoint = decode(raw, session, workspace);
        return checkpoint.recoveryTickets === undefined ? 1 : 2;
    } catch {
        return null;
    } finally {
        closeSync(lease);
    }
}

/**
Read the last atomic checkpoint for an exact owner without taking its lease.
An absent checkpoint is distinct from an unreadable or invalid checkpoint.
*/
export function readXacpxCoordinatorCheckpoint(root: string, session: string, workspace: string): XacpxCoordinatorCheckpoint | "unavailable" | null {
    const journalDirectory = directory(root, session);
    const file = path.join(journalDirectory, CHECKPOINT_FILE_NAME);
    try {
        if (!lstatSync(root, { throwIfNoEntry: false })) return null;
        assertPrivateDirectory(root);
        if (!lstatSync(journalDirectory, { throwIfNoEntry: false })) return null;
        assertPrivateDirectory(journalDirectory);
        const raw = privateRead(file);
        if (raw) return decode(raw, session, workspace);
        return lstatSync(file, { throwIfNoEntry: false }) ? "unavailable" : null;
    } catch {
        return "unavailable";
    }
}

const FINAL_UNSETTLED_STATES: ReadonlySet<string> = new Set(["failed", "unverified"]);
const UNVERIFIABLE_STATES: ReadonlySet<string> = new Set(["invalid", "unreadable", "legacy_untracked"]);

/**
Reads without the lease, because the live owner holds it.
*/
export function readXacpxCheckpointSuccession(root: string, session: string): XacpxCheckpointSuccession {
    const journalDirectory = directory(root, session);
    try {
        assertPrivateDirectory(journalDirectory);
        const raw = privateRead(path.join(journalDirectory, CHECKPOINT_FILE_NAME));
        const snapshot = snapshotSchema.parse(JSON.parse(raw)) as XacpxCoordinatorCheckpoint;
        if (snapshot.coordinatorSession !== session) return "unverifiable";
        const receipts = snapshot.recoveryTickets?.map((id) => inspectTicketInDirectory(journalDirectory, id)) ?? null;
        const { blockingScopes, terminal } = inspectCoordinatorCheckpoint(snapshot, receipts, true);
        if (blockingScopes.some(({ settlementState }) => UNVERIFIABLE_STATES.has(settlementState))) return "unverifiable";
        if (!terminal) return "settling";
        if (blockingScopes.length === 0) return "restorable";
        return blockingScopes.every(({ settlementState }) => FINAL_UNSETTLED_STATES.has(settlementState)) ? "inherited" : "settling";
    } catch {
        return "unverifiable";
    }
}

/**
Only lease contention is eligible for routing to the live journal owner.
*/
export class XacpxJournalLeaseUnavailable extends Error {
    constructor() {
        super("XACPX coordinator journal still has a live owner or its lease is unavailable.");
    }
}

/**
The Router worker owns this exclusive lease until its coordinator retires.
*/
export function openXacpxCoordinatorJournal(
    root: string,
    session: string,
    workspace: string
): {
    readonly previous: XacpxCoordinatorCheckpoint | null;
    readCurrent(): XacpxCoordinatorCheckpoint | null;
    save(checkpoint: XacpxCoordinatorCheckpoint): void;
    createTicket(record: (id: string) => void): number;
    createAttributedTicket(record: (id: string) => void, attribution: ExecutorAttribution): ExecutorTicket;
    ticketsSettled(ids: readonly string[]): boolean;
    inspectTickets(ids: readonly string[] | undefined): ExecutorReceiptEvidence[] | null;
    recordAuthoritativeSettlement(ticketId: string, source: "opencli", reason?: string): boolean;
    discardTickets(ids: readonly string[]): void;
    recordOperatorReconciliation(
        digest: string,
        evidence: string,
        receipts: readonly ExecutorReceiptEvidence[] | null,
        snapshot: XacpxCoordinatorCheckpoint
    ): void;
    recordTaskNativeCodexOrigin(task: XacpxTaskRecord, origin: NativeCodexOrigin): void;
    close(): void;
} {
    ensurePrivateDirectory(root);
    const journalDirectory = directory(root, session);
    ensurePrivateDirectory(journalDirectory);
    const lease = tryAcquireDirectoryLease(journalDirectory, "exclusive");
    if (lease === null) throw new XacpxJournalLeaseUnavailable();
    const file = path.join(journalDirectory, CHECKPOINT_FILE_NAME);
    try {
        const raw = privateRead(file);
        const previous = raw ? decode(raw, session, workspace) : null;
        let isClosed = false;
        const ticketFile = (id: string): string => ticketPathInDirectory(journalDirectory, id);
        const diagnosticFile = (id: string): string => diagnosticPathInDirectory(journalDirectory, id);
        const inspectTicket = (ticketId: string): ExecutorReceiptEvidence => inspectTicketInDirectory(journalDirectory, ticketId);
        const allocateTicket = (record: (id: string) => void, attribution?: ExecutorAttribution): ExecutorTicket => {
            if (isClosed) throw new Error(JOURNAL_CLOSED_MESSAGE);
            const id = randomUUID();
            const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_NOFOLLOW;
            const receipt = openSync(ticketFile(id), flags, 0o600);
            let diagnostics: number | undefined;
            try {
                if (attribution) {
                    diagnostics = openSync(diagnosticFile(id), flags, 0o600);
                    const admitted = diagnosticSchema.parse({
                        event: "admitted",
                        at: new Date().toISOString(),
                        attribution
                    });
                    writeAndSyncPrivateRecord(diagnostics, JSON.stringify(admitted) + "\n");
                }
                record(id); // durable inclusion before the descriptor reaches an executor
                return {
                    ticketId: id,
                    receipt,
                    ...(diagnostics !== undefined && { diagnostics })
                };
            } catch (error) {
                closeSync(receipt);
                if (diagnostics !== undefined) closeSync(diagnostics);
                throw error;
            }
        };
        const writeSettlement = (ticketId: string, source: "opencli", reason: string | undefined): void => {
            const receiptFd = openSync(ticketFile(ticketId), constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
            try {
                writeAndSyncPrivateRecord(receiptFd, ACP_EXECUTOR_SETTLED);
            } finally {
                closeSync(receiptFd);
            }
            try {
                const diagFd = openSync(
                    diagnosticFile(ticketId),
                    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
                    0o600
                );
                try {
                    const event = diagnosticSchema.parse({
                        event: "settlement",
                        at: new Date().toISOString(),
                        outcome: "settled",
                        source,
                        ...(reason !== undefined && { reason })
                    });
                    writeAndSyncPrivateRecord(diagFd, JSON.stringify(event) + "\n");
                } finally {
                    closeSync(diagFd);
                }
            } catch {
                // Receipt settlement is authoritative; diagnostics are best-effort.
            }
        };
        return {
            previous,
            readCurrent() {
                if (isClosed) throw new Error(JOURNAL_CLOSED_MESSAGE);
                const current = privateRead(file);
                return current ? decode(current, session, workspace) : null;
            },
            save(checkpoint) {
                if (isClosed) throw new Error(JOURNAL_CLOSED_MESSAGE);
                const encoded = JSON.stringify(checkpoint);
                decode(encoded, session, workspace);
                privateWrite(file, encoded);
            },
            recordTaskNativeCodexOrigin(task, origin) {
                if (isClosed) throw new Error(JOURNAL_CLOSED_MESSAGE);
                // The task's terminal event must already be durably present.
                // The existing worker finalizer subsequently certifies the
                // clean checkpoint; a dirty or lost checkpoint never suffices.
                const current = privateRead(file);
                const checkpoint = current ? decode(current, session, workspace) : null;
                const recorded = checkpoint?.tasks.find((entry) => entry.taskId === task.taskId);
                if (!checkpoint || !recorded || !hasMatchingNativeTaskOrigin(recorded, task, origin)) return;
                const receipt = nativeTaskOriginReceiptSchema.parse({
                    taskId: task.taskId,
                    coordinatorSession: session,
                    workerSession: task.workerSession,
                    workspace: checkpoint.workspaceRoot,
                    provenance: task.provenance,
                    createdAt: task.createdAt,
                    terminalAt: task.updatedAt,
                    origin
                });
                const receiptFd = openSync(
                    nativeTaskOriginFile(journalDirectory, task.taskId),
                    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
                    0o600
                );
                try {
                    writeAndSyncPrivateRecord(receiptFd, JSON.stringify(receipt) + "\n");
                } finally {
                    closeSync(receiptFd);
                }
            },
            createTicket(record) {
                return allocateTicket(record).receipt;
            },
            createAttributedTicket(record, attribution) {
                return allocateTicket(record, attribution);
            },
            ticketsSettled(ids) {
                if (isClosed || new Set(ids).size !== ids.length) return false;
                return ids.every((id) => inspectTicket(id).state === "settled");
            },
            inspectTickets(ids) {
                if (isClosed) throw new Error(JOURNAL_CLOSED_MESSAGE);
                return ids?.map(inspectTicket) ?? null;
            },
            recordAuthoritativeSettlement(ticketId, source, reason) {
                if (isClosed) throw new Error(JOURNAL_CLOSED_MESSAGE);
                const current = inspectTicket(ticketId);
                if (current.state === "settled") return true;
                if (current.state !== "unrecorded") return false;
                writeSettlement(ticketId, source, reason);
                return true;
            },
            discardTickets(ids) {
                if (isClosed) return;
                for (const id of ids) {
                    try {
                        rmSync(ticketFile(id), { force: true });
                        rmSync(diagnosticFile(id), { force: true });
                    } catch {
                        /*
            retained evidence is harmless
            */
                    }
                }
            },
            recordOperatorReconciliation(digest, evidence, receipts, snapshot) {
                if (isClosed) throw new Error(JOURNAL_CLOSED_MESSAGE);
                privateWrite(
                    path.join(journalDirectory, `${OPERATOR_RECONCILIATION_PREFIX}${randomUUID()}.json`),
                    JSON.stringify({
                        coordinatorSession: session,
                        workspaceRoot: resolveExistingPhysicalDirectory(workspace),
                        checkpointDigest: digest,
                        evidence,
                        executorReceipts: receipts,
                        acpExecutors: reconciledAcpExecutors(snapshot, receipts),
                        recordedAt: new Date().toISOString()
                    })
                );
            },
            close() {
                if (isClosed) return;
                isClosed = true;
                closeSync(lease);
            }
        };
    } catch (error) {
        closeSync(lease);
        throw error;
    }
}

/**
The bounded number of lifecycle events a retained task record reports.

The events are the coordinator's own record of the task's transitions, and a
long-running task can accumulate many of them. The list is the tail: the
transitions that explain how the task ended are the ones an operator reads.
*/
const MAX_TASK_LIFECYCLE_EVENTS = 200;

/**
One lifecycle event as the operator's record carries it.

The event's own text is dropped here: it is model output, and the record
carries the transition, its time and the state it moved into, which is what
the evidence needs.
*/
function lifecycleEventOf(event: XacpxTaskEventRecord): TaskLifecycleEvent | null {
    const at = Date.parse(event.at);
    if (!Number.isFinite(at)) return null;
    return {
        seq: event.seq,
        at: new Date(at).toISOString(),
        type: event.type,
        status: event.status ?? null
    };
}

/**
When a task reached a terminal state, and how long it ran.

A task that is still open has no end time and no duration: the absence is the
fact, and a zero would be a measurement nobody took.
*/
function taskEnd(task: XacpxTaskRecord): { readonly endedAt: string | null; readonly durationMs: number | null } {
    if (!TERMINAL_XACPX_TASK_STATES.has(task.status)) return { endedAt: null, durationMs: null };
    const terminalEvent = task.events.findLast((event) => event.status !== undefined && TERMINAL_XACPX_TASK_STATES.has(event.status));
    const endedAt = terminalEvent?.at ?? task.updatedAt;
    const ended = Date.parse(endedAt);
    const started = Date.parse(task.createdAt);
    if (!Number.isFinite(ended) || !Number.isFinite(started)) return { endedAt: null, durationMs: null };
    return { endedAt: new Date(ended).toISOString(), durationMs: Math.max(0, ended - started) };
}

/**
The workspace label a task record reports.

A task record's workspace is a directory, and a directory is not something an
operator-facing record should carry: the Console names workspaces by their
label, never by their path.
*/
function workspaceLabel(workspace: string): string | null {
    const trimmed = workspace.trim();
    if (trimmed.length === 0) return null;
    const label = path.isAbsolute(trimmed) ? path.basename(trimmed) : trimmed;
    return label.length > 0 && label.length <= 128 ? label : null;
}

function toDelegatedTaskEvidence(task: XacpxCoordinatorCheckpoint["tasks"][number], isSharedWorker: boolean): DelegatedTaskEvidence | null {
    const createdAt = retainedTimestamp(task.createdAt);
    const updatedAt = retainedTimestamp(task.updatedAt);
    if (createdAt === null || updatedAt === null) return null;
    const end = taskEnd(task);
    const events = task.events
        .map((event) => lifecycleEventOf(event))
        .filter((event): event is TaskLifecycleEvent => event !== null)
        .slice(-MAX_TASK_LIFECYCLE_EVENTS);
    return {
        taskId: task.taskId,
        agent: task.targetAgent,
        role: task.role,
        status: task.status,
        coordinatorSession: task.coordinatorSession,
        workerSession: task.workerSession,
        workspace: workspaceLabel(task.workspace),
        groupId: task.groupId ?? null,
        goalId: task.provenance?.goal?.id ?? null,
        admittedAt: task.provenance?.admittedAt ?? null,
        createdAt,
        updatedAt,
        endedAt: end.endedAt,
        durationMs: end.durationMs,
        sharedWorker: isSharedWorker,
        failureKind: task.status === "failed" ? (task.failureKind ?? null) : null,
        events
    };
}

function scanCoordinatorTaskRecords(root: string): {
    readonly tasks: readonly XacpxCoordinatorCheckpoint["tasks"][number][];
    readonly workerTaskCounts: ReadonlyMap<string, number>;
} {
    if (!lstatSync(root, { throwIfNoEntry: false })) return { tasks: [], workerTaskCounts: new Map() };
    assertPrivateDirectory(root);
    const entries = readdirSync(root, { withFileTypes: true }).filter(
        (entry) => entry.isDirectory() && JOURNAL_DIRECTORY_NAME_PATTERN.test(entry.name)
    );
    if (entries.length > 1000) throw new Error("Coordinator lookup capacity exceeded.");
    let remainingBytes = 64 * 1024 * 1024;
    const tasks: XacpxCoordinatorCheckpoint["tasks"][number][] = [];
    const workerTaskCounts = new Map<string, number>();
    for (const entry of entries) {
        const journalDirectory = path.join(root, entry.name);
        assertPrivateDirectory(journalDirectory);
        const raw = privateRead(path.join(journalDirectory, CHECKPOINT_FILE_NAME), remainingBytes);
        if (!raw) continue;
        remainingBytes -= Buffer.byteLength(raw);
        const snapshot = snapshotSchema.parse(JSON.parse(raw));
        if (directory(root, snapshot.coordinatorSession) !== journalDirectory) throw new Error("Coordinator identity mismatch.");
        const decoded = validateRetainedTaskCheckpoint(snapshot).tasks;
        for (const candidate of decoded) {
            workerTaskCounts.set(candidate.workerSession, (workerTaskCounts.get(candidate.workerSession) ?? 0) + 1);
            tasks.push(candidate);
        }
    }
    return { tasks, workerTaskCounts };
}

/**
Read retained task metadata from the authoritative coordinator checkpoints.
No recovery, leases, prompts, output, or worker handles are exposed.
An incomplete scan cannot establish a missing or unique identity.
*/
export function lookupCoordinatorTask(root: string, taskId: string): DelegatedTaskLookup {
    const { tasks, workerTaskCounts } = scanCoordinatorTaskRecords(root);
    let match: Extract<DelegatedTaskLookup, { status: "resolved" }> | null = null;
    for (const task of tasks) {
        if (task.taskId !== taskId) continue;
        if (match) return { status: "conflict" };
        const evidence = toDelegatedTaskEvidence(task, (workerTaskCounts.get(task.workerSession) ?? 0) > 1);
        if (!evidence) throw new Error("Coordinator task evidence has invalid timestamps.");
        match = { status: "resolved", task: evidence };
    }
    return match ?? { status: "unresolved" };
}

const nativeTaskOriginReceiptSchema = z.strictObject({
    taskId: z.string().min(1),
    coordinatorSession: z.string().min(1),
    workerSession: z.string().min(1),
    workspace: z.string().min(1),
    provenance: xacpxTaskProvenanceSchema.refine((value) => value.conversation !== null),
    createdAt: z.iso.datetime(),
    terminalAt: z.iso.datetime(),
    origin: nativeCodexOriginSchema
});

function nativeTaskOriginFile(journalDirectory: string, taskId: string): string {
    return path.join(journalDirectory, "task-diagnostic-" + createHash("sha256").update(taskId).digest("hex") + ".json");
}

function hasMatchingNativeTaskOrigin(recorded: XacpxTaskRecord, task: XacpxTaskRecord, origin: NativeCodexOrigin): boolean {
    return (
        recorded.status === "completed" &&
        task.status === "completed" &&
        recorded.ephemeralWorkerSession === true &&
        task.ephemeralWorkerSession === true &&
        !recorded.failureKind &&
        !recorded.cancelRequestedAt &&
        !recorded.cancelCompletedAt &&
        recorded.workerSession === task.workerSession &&
        recorded.coordinatorSession === task.coordinatorSession &&
        recorded.cwd === task.cwd &&
        origin.cwd === task.cwd &&
        recorded.createdAt === task.createdAt &&
        recorded.updatedAt === task.updatedAt &&
        task.provenance?.conversation != null &&
        JSON.stringify(recorded.provenance) === JSON.stringify(task.provenance) &&
        scopedTaskTerminalAt(recorded) === recorded.updatedAt
    );
}

/**
The scope's own checkpoint, and when its current binding admitted a task (null
for any other task). Null when this coordinator has not delegated anything.
*/
function readScopedCoordinatorTasks(root: string, scope: ScopedCoordinatorTaskLookup) {
    const admittedAt = Date.parse(scope.admittedAt);
    if (!scopedTaskEvidenceSchema.safeParse(scope).success || !Number.isFinite(admittedAt)) {
        throw new Error("Scoped task lookup has an invalid binding.");
    }
    const checkpoint = readXacpxCoordinatorCheckpoint(root, scope.coordinatorSession, scope.workspace);
    if (checkpoint === "unavailable") throw new Error("Scoped task evidence is unavailable.");
    if (!checkpoint) return null;
    const ownAdmission = ({ provenance }: XacpxTaskRecord): string | null =>
        provenance?.conversation === scope.conversationDigest && Date.parse(provenance.admittedAt) >= admittedAt ? provenance.admittedAt : null;
    return { checkpoint, ownAdmission };
}

/**
Resolve the exact owner once for both the public lifecycle projection and
internal scoped diagnostic candidates. Never enumerate other journals.
*/
function resolveScopedCoordinatorTask(root: string, scope: ScopedCoordinatorTaskLookup, taskId: string) {
    const scoped = readScopedCoordinatorTasks(root, scope);
    const task = scoped?.checkpoint.tasks.find((candidate) => candidate.taskId === taskId);
    if (!scoped || !task) return null;
    const { checkpoint } = scoped;
    const admittedAt = scoped.ownAdmission(task);
    if (admittedAt === null) return null;
    // Include earlier retained work when detecting worker reuse within this
    // coordinator. This fact is not proof of exclusive transcript ownership:
    // other checkpoints, evicted work and peer turns are outside this lookup.
    const isSharedWorker = checkpoint.tasks.some((candidate) => candidate.taskId !== taskId && candidate.workerSession === task.workerSession);
    return { checkpoint, task, admittedAt, isSharedWorker };
}

type ScopedTaskIntervalUnavailableReason =
    | "workspace_unavailable"
    | "task_not_completed"
    | "worker_not_exclusive"
    | "history_unavailable"
    | "coordinator_unsettled"
    | "invalid_lifecycle"
    | "competing_work";

/**
A journal reservation candidate for further diagnostic attribution. It is
not authorization to read a transcript: the reader must independently prove
its exact worker/pin/file identity and place observations inside the bounds.
This internal receipt may carry physical paths; never publish it as MCP data.
*/
interface ScopedTaskDiagnosticReceipt {
    readonly taskId: string;
    readonly coordinatorSession: string;
    readonly workerSession: string;
    readonly workspace: string;
    readonly cwd: string | null;
    readonly admittedAt: string;
    readonly createdAt: string | null;
    readonly terminalAt: string | null;
    readonly interval:
        | { readonly status: "candidate"; readonly startExclusive: string; readonly endExclusive: string }
        | { readonly status: "unavailable"; readonly reason: ScopedTaskIntervalUnavailableReason };
}

const retainedTimestampSchema = z.iso.datetime();

function retainedTimestamp(value: string | undefined): string | null {
    const parsed = retainedTimestampSchema.safeParse(value);
    if (!parsed.success) return null;
    const at = Date.parse(parsed.data);
    return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function scopedTaskPhysicalCwd(task: XacpxTaskRecord, workspace: string): string | null {
    try {
        const cwd = resolveExistingPhysicalDirectory(task.cwd, { rejectLeafSymlink: true });
        return cwd === task.cwd && isPathWithin(workspace, cwd) ? cwd : null;
    } catch {
        return null;
    }
}

/**
The actual task terminal event, not the lifecycle summary's updatedAt fallback.
*/
function scopedTaskTerminalAt(task: XacpxTaskRecord): string | null {
    const last = task.events.at(-1);
    return last?.type === "status_changed" && last.status === task.status && TERMINAL_XACPX_TASK_STATES.has(task.status)
        ? retainedTimestamp(last.at)
        : null;
}

function hasCompleteTaskLifecycle(task: XacpxTaskRecord, start: string, end: string): boolean {
    const first = task.events[0];
    if (
        first?.type !== "created" ||
        first.status !== "running" ||
        retainedTimestamp(first.at) !== start ||
        retainedTimestamp(task.updatedAt) !== end ||
        task.events.length !== task.eventSeq
    )
        return false;
    let lastTime = start;
    for (const [index, event] of task.events.entries()) {
        const time = retainedTimestamp(event.at);
        if (
            time === null ||
            event.seq !== index + 1 ||
            (index > 0 && event.type === "created") ||
            time < lastTime ||
            time > end ||
            (event.status !== undefined && TERMINAL_XACPX_TASK_STATES.has(event.status) && index !== task.events.length - 1) ||
            event.type === "cancel_requested"
        )
            return false;
        lastTime = time;
    }
    return true;
}

function isCleanDiagnosticCheckpoint(checkpoint: XacpxCoordinatorCheckpoint): boolean {
    return (
        !checkpoint.mayHaveExecuted &&
        checkpoint.recoveryTickets?.length === 0 &&
        Object.keys(checkpoint.ticketMetadata ?? {}).length === 0 &&
        checkpoint.tasks.every((task) => TERMINAL_XACPX_TASK_STATES.has(task.status)) &&
        checkpoint.peers.every((peer) => TERMINAL_XACPX_PEER_STATES.has(peer.status)) &&
        (checkpoint.messages ?? []).every((message) => TERMINAL_XACPX_AGENT_MESSAGE_STATES.has(message.status) && message.status !== "uncertain")
    );
}

/**
No other retained task, peer turn or message may claim the candidate worker.
An unresolved peer alias or an unknown target is not proof of different work.
*/
function hasCompetingWorkerEvidence(checkpoint: XacpxCoordinatorCheckpoint, workerSession: string): boolean {
    const knownWorkers = new Set(checkpoint.tasks.map((task) => task.workerSession));
    return (
        checkpoint.peers.some(
            (peer) =>
                peer.target.alias === workerSession ||
                peer.targetTransportSession === undefined ||
                peer.targetTransportSession === workerSession ||
                !knownWorkers.has(peer.targetTransportSession)
        ) || (checkpoint.messages ?? []).some((message) => message.targetSession === workerSession || !knownWorkers.has(message.targetSession))
    );
}

function unavailableTaskInterval(reason: ScopedTaskIntervalUnavailableReason): ScopedTaskDiagnosticReceipt["interval"] {
    return { status: "unavailable", reason };
}

function resolveDiagnosticTaskInterval(
    resolved: NonNullable<ReturnType<typeof resolveScopedCoordinatorTask>>,
    cwd: string | null,
    start: string | null,
    end: string | null
): ScopedTaskDiagnosticReceipt["interval"] {
    const { checkpoint, task, admittedAt, isSharedWorker } = resolved;
    if (cwd === null) return unavailableTaskInterval("workspace_unavailable");
    if (
        task.status !== "completed" ||
        task.failureKind !== undefined ||
        task.cancelRequestedAt !== undefined ||
        task.cancelCompletedAt !== undefined
    ) {
        return unavailableTaskInterval("task_not_completed");
    }
    // Parallel admission explicitly bypasses reusable workers. An ordinary
    // completed task (even with no other retained task) cannot prove that its
    // worker was fresh. Do not infer history from sharedWorker=false.
    if (isSharedWorker || !task.ephemeralWorkerSession || safeAutoDevelopmentSessionId(task.workerSession) !== task.workerSession) {
        return unavailableTaskInterval("worker_not_exclusive");
    }
    if (checkpoint.messages === undefined || checkpoint.recoveryTickets === undefined) return unavailableTaskInterval("history_unavailable");
    if (!isCleanDiagnosticCheckpoint(checkpoint)) return unavailableTaskInterval("coordinator_unsettled");
    const admitted = retainedTimestamp(admittedAt);
    const created = retainedTimestamp(checkpoint.createdAt);
    if (
        start === null ||
        end === null ||
        admitted === null ||
        created === null ||
        admitted < created ||
        start < admitted ||
        end <= start ||
        !hasCompleteTaskLifecycle(task, start, end)
    ) {
        return unavailableTaskInterval("invalid_lifecycle");
    }
    if (hasCompetingWorkerEvidence(checkpoint, task.workerSession)) return unavailableTaskInterval("competing_work");
    return { status: "candidate", startExclusive: start, endExclusive: end };
}

function diagnosticReceiptFromResolved(resolved: NonNullable<ReturnType<typeof resolveScopedCoordinatorTask>>): ScopedTaskDiagnosticReceipt {
    const { checkpoint, task, admittedAt } = resolved;
    const cwd = scopedTaskPhysicalCwd(task, checkpoint.workspaceRoot);
    const createdAt = retainedTimestamp(task.createdAt);
    const terminalAt = scopedTaskTerminalAt(task);
    return {
        taskId: task.taskId,
        coordinatorSession: task.coordinatorSession,
        workerSession: task.workerSession,
        workspace: checkpoint.workspaceRoot,
        cwd,
        admittedAt,
        createdAt,
        terminalAt,
        interval: resolveDiagnosticTaskInterval(resolved, cwd, createdAt, terminalAt)
    };
}

/**
Read an immutable native origin only for this already-resolved checkpoint's
clean ephemeral interval. Legacy and corrupt/absent sidecars are ordinary
unavailable; no global scan or old pin-ledger inference.
*/
function readNativeOriginFromResolved(
    root: string,
    resolved: NonNullable<ReturnType<typeof resolveScopedCoordinatorTask>>,
    interval: ScopedTaskDiagnosticReceipt
): NativeCodexOrigin | null {
    if (interval.interval.status !== "candidate") return null;
    try {
        const journalDirectory = directory(root, resolved.task.coordinatorSession);
        assertPrivateDirectory(journalDirectory);
        const raw = privateRead(nativeTaskOriginFile(journalDirectory, resolved.task.taskId), 16_384);
        const receipt = nativeTaskOriginReceiptSchema.parse(JSON.parse(raw));
        if (
            receipt.taskId !== resolved.task.taskId ||
            receipt.coordinatorSession !== interval.coordinatorSession ||
            receipt.workerSession !== interval.workerSession ||
            receipt.workspace !== interval.workspace ||
            receipt.createdAt !== interval.createdAt ||
            receipt.terminalAt !== interval.terminalAt ||
            JSON.stringify(receipt.provenance) !== JSON.stringify(resolved.task.provenance) ||
            receipt.origin.cwd !== interval.cwd
        )
            return null;
        return Object.freeze(receipt.origin);
    } catch {
        return null;
    }
}

/**
One exact checkpoint observation owns both lifecycle and optional internal
diagnostic qualification. A turn cannot appear running in the lifecycle
while its numeric evidence comes from a later completed checkpoint.
The caller's existing trusted scope is required even for lifecycle only;
no sidecar is read unless diagnostics were explicitly requested.
*/
export function lookupScopedCoordinatorTaskEvidence(
    root: string,
    scope: ScopedCoordinatorTaskLookup,
    taskId: string,
    shouldIncludeDiagnostics = false
): {
    readonly lifecycle: DelegatedTaskLookup;
    readonly diagnostic: ScopedTaskDiagnosticReceipt | null;
    readonly nativeOrigin: NativeCodexOrigin | null;
} {
    const resolved = resolveScopedCoordinatorTask(root, scope, taskId);
    const task = resolved && toDelegatedTaskEvidence(resolved.task, resolved.isSharedWorker);
    if (!resolved || !task) return { lifecycle: { status: "unresolved" }, diagnostic: null, nativeOrigin: null };
    const lifecycle: DelegatedTaskLookup = { status: "resolved", task };
    if (!shouldIncludeDiagnostics) return { lifecycle, diagnostic: null, nativeOrigin: null };
    const diagnostic = diagnosticReceiptFromResolved(resolved);
    return { lifecycle, diagnostic, nativeOrigin: readNativeOriginFromResolved(root, resolved, diagnostic) };
}

/**
Search retained delegated task metadata across coordinator checkpoints.
No prompts, output, or worker handles are exposed.
*/
export function searchCoordinatorTasks(root: string, query: string, limit: number): readonly DelegatedTaskEvidence[] {
    const { tasks, workerTaskCounts } = scanCoordinatorTaskRecords(root);
    const words = query.trim().toLowerCase().split(QUERY_WHITESPACE_PATTERN).filter(Boolean);
    const matched = tasks.filter((task) => {
        if (words.length === 0) return true;
        const label = workspaceLabel(task.workspace) ?? "";
        const haystack =
            `${task.taskId} ${task.role} ${task.targetAgent} ${task.status} ${label} ${task.workerSession} ${task.provenance?.goal?.id ?? ""}`.toLowerCase();
        return words.every((word) => haystack.includes(word));
    });
    matched.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    return matched.slice(0, limit).map((task) => {
        const evidence = toDelegatedTaskEvidence(task, (workerTaskCounts.get(task.workerSession) ?? 0) > 1);
        if (!evidence) throw new Error("Coordinator task evidence has invalid timestamps.");
        return evidence;
    });
}

function countBy<K extends string>(keys: Iterable<K>): Map<K, number> {
    const counts = new Map<K, number>();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts;
}

/**
List the newest retained tasks with totals over all of them: the scope's own,
or every coordinator's for the operator when `scope` is null.
*/
export function listCoordinatorTasks(root: string, scope: ScopedCoordinatorTaskLookup | null, limit: number): DelegatedTaskList {
    const scoped = scope && readScopedCoordinatorTasks(root, scope);
    const retained = scope ? (scoped?.checkpoint.tasks ?? []) : scanCoordinatorTaskRecords(root).tasks;
    const tasks = scoped ? retained.filter((task) => scoped.ownAdmission(task) !== null) : retained;
    const workerTaskCounts = countBy(retained.map((task) => task.workerSession));
    const evidence = tasks.map((task) => {
        const projected = toDelegatedTaskEvidence(task, (workerTaskCounts.get(task.workerSession) ?? 0) > 1);
        if (!projected) throw new Error("Coordinator task evidence has invalid timestamps.");
        const { events: _events, ...metadata } = projected;
        return metadata;
    });
    return {
        total: evidence.length,
        byStatus: Object.fromEntries(countBy(evidence.map((task) => task.status))),
        tasks: evidence.toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, limit)
    };
}

export interface CoordinatorJournalSummary {
    readonly directoryHash: string;
    readonly coordinatorSession: string;
    readonly workspace: string;
    readonly liveOwner: boolean;
    readonly mayHaveExecuted: boolean;
    readonly terminal: boolean;
    readonly legacyDirty: boolean;
    readonly recoveryState: XacpxRecoveryState;
    readonly blockingScopes: readonly XacpxBlockingScope[];
    readonly recommendedAction: string;
    readonly recoveryTickets: number | null;
    readonly settledTickets: number | null;
    readonly checkpointDigest: string;
}

/**
Enumerate persisted coordinator journals under `root` without modifying state.
Live leased journals are still summarized from their persisted checkpoint when
readable, with `liveOwner: true`.
*/
export function listCoordinatorJournals(root: string): CoordinatorJournalSummary[] {
    const rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat?.isDirectory()) return [];
    const summaries: CoordinatorJournalSummary[] = [];
    const journalEntries = readdirSync(root, { withFileTypes: true });
    for (const entry of journalEntries) {
        if (!entry.isDirectory()) continue;
        const journalDirectory = path.join(root, entry.name);
        let lease: number | null = null;
        try {
            assertPrivateDirectory(journalDirectory);
            const acquired = tryAcquireDirectoryLease(journalDirectory, "shared");
            lease = acquired;
            const isLiveOwner = acquired === null;
            const raw = privateRead(path.join(journalDirectory, CHECKPOINT_FILE_NAME));
            if (!raw) continue;
            const parsed = snapshotSchema.parse(JSON.parse(raw)) as XacpxCoordinatorCheckpoint;
            const receipts = parsed.recoveryTickets?.map((id) => inspectTicketInDirectory(journalDirectory, id)) ?? null;
            const report = inspectCoordinatorCheckpoint(parsed, receipts, isLiveOwner);
            summaries.push({
                directoryHash: entry.name,
                coordinatorSession: report.coordinatorSession,
                workspace: report.workspace,
                liveOwner: isLiveOwner,
                mayHaveExecuted: parsed.mayHaveExecuted,
                terminal: report.terminal,
                legacyDirty: report.legacyDirty,
                recoveryState: report.recoveryState,
                blockingScopes: report.blockingScopes,
                recommendedAction: report.recommendedAction,
                recoveryTickets: report.recoveryTickets,
                settledTickets: report.settledTickets,
                checkpointDigest: report.checkpointDigest
            });
        } catch {
            // Skip unreadable or non-journal directories.
        } finally {
            if (lease !== null) closeSync(lease);
        }
    }
    return summaries.sort((a, b) => COORDINATOR_SESSION_COLLATOR.compare(a.coordinatorSession, b.coordinatorSession));
}

/**
The coordinator journal directories under `root`, yielded one at a time so a
long scan never starves worker startup, readiness probes, or active IPC.
*/
async function* coordinatorJournalDirectories(root: string): AsyncGenerator<string> {
    const entries = readdirSync(root, { withFileTypes: true });
    let scannedCount = 0;
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (scannedCount > 0 && scannedCount % 8 === 0) {
            // eslint-disable-next-line no-await-in-loop -- intentional cooperative event-loop yield
            await new Promise<void>((resolve) => {
                setImmediate(resolve);
            });
        }
        scannedCount += 1;
        yield path.join(root, entry.name);
    }
}

/**
The persisted checkpoint of one journal directory, or null when it is absent,
unreadable, or invalid.
*/
function readCoordinatorSnapshot(journalDirectory: string): XacpxCoordinatorCheckpoint | null {
    try {
        assertPrivateDirectory(journalDirectory);
        const raw = privateRead(path.join(journalDirectory, CHECKPOINT_FILE_NAME));
        if (!raw) return null;
        return snapshotSchema.parse(JSON.parse(raw)) as XacpxCoordinatorCheckpoint;
    } catch {
        return null;
    }
}

interface OpencliSettlementCandidate {
    readonly ticketId: string;
    readonly executionId: string;
    readonly provider?: string;
    readonly model?: string;
}

/**
The recovery tickets whose settlement only the OpenCLI transport can confirm.
*/
function opencliSettlementCandidates(
    journalDirectory: string,
    snapshot: XacpxCoordinatorCheckpoint,
    ticketIds: readonly string[]
): OpencliSettlementCandidate[] {
    const candidates: OpencliSettlementCandidate[] = [];
    for (const ticketId of ticketIds) {
        const receipt = inspectTicketInDirectory(journalDirectory, ticketId);
        if (receipt.state !== "unrecorded") continue;
        const meta = snapshot.ticketMetadata?.[ticketId];
        const admitted = receipt.diagnostics?.find((d) => d.event === "admitted");
        const transport = meta?.transport ?? admitted?.attribution.transport;
        if (transport !== "opencli") continue;
        const provider = meta?.provider ?? admitted?.attribution.provider;
        const model = meta?.model ?? admitted?.attribution.model;
        candidates.push({ ticketId, executionId: meta?.executionId ?? ticketId, ...(provider && { provider }), ...(model && { model }) });
    }
    return candidates;
}

/**
The tickets OpenCLI confirmed as settled. The authority is asked about one
execution at a time, so a journal with many tickets never fans out requests.
*/
async function* opencliSettlementOutcomes(
    reconcileOpencli:
        | ((executionId: string, expected: OpencliSettlementCandidate) => Promise<{ readonly settled: boolean; readonly reason?: string } | null>)
        | undefined,
    candidates: readonly OpencliSettlementCandidate[],
    signal: AbortSignal | undefined,
    index = 0
): AsyncGenerator<{ readonly ticketId: string; readonly reason: string | undefined }> {
    if (!reconcileOpencli || signal?.aborted || index >= candidates.length) return;
    const candidate = candidates[index]!;
    let outcome: { readonly settled: boolean; readonly reason?: string } | null = null;
    try {
        outcome = await reconcileOpencli(candidate.executionId, candidate);
    } catch {
        // An unreachable authority leaves the ticket unreconciled.
    }
    if (outcome?.settled) {
        yield { ticketId: candidate.ticketId, reason: outcome.reason };
    }
    yield* opencliSettlementOutcomes(reconcileOpencli, candidates, signal, index + 1);
}

/**
The tasks of a lost coordinator generation, marked failed once the executor
cleanup is proven.
*/
function failReconciledTasks(tasks: readonly XacpxTaskRecord[], now: string): XacpxTaskRecord[] {
    return tasks.map((task) => {
        if (["completed", "failed", "cancelled"].includes(task.status)) {
            return task;
        }
        const summary = "Previous Router generation lost; executor cleanup verified.";
        return {
            ...task,
            status: "failed" as const,
            failureKind: "generation_lost" as const,
            summary,
            updatedAt: now,
            eventSeq: task.eventSeq + 1,
            events: [
                ...task.events,
                {
                    seq: task.eventSeq + 1,
                    at: now,
                    type: "status_changed" as const,
                    status: "failed" as const,
                    summary
                }
            ]
        };
    });
}

/**
The peers of a lost coordinator generation, marked failed or cancelled once
the executor cleanup is proven.
*/
function failReconciledPeers(peers: readonly XacpxPeerRequestRecord[], now: string): XacpxPeerRequestRecord[] {
    return peers.map((peer) =>
        peer.status === "running"
            ? {
                  ...peer,
                  status: "failed" as const,
                  error: "Previous Router generation lost; executor cleanup verified.",
                  updatedAt: now,
                  completedAt: now
              }
            : peer.status === "needs_confirmation"
              ? {
                    ...peer,
                    status: "cancelled" as const,
                    updatedAt: now,
                    cancelledAt: now
                }
              : peer
    );
}

type JournalReconcileResult =
    | { readonly outcome: "skipped" }
    | { readonly outcome: "reconciled"; readonly coordinatorSession: string }
    | { readonly outcome: "dirty"; readonly coordinatorSession: string };

/**
Reconciles one journal whose exclusive lease is held.
*/
function reconcileJournal(
    journal: ReturnType<typeof openXacpxCoordinatorJournal>,
    snapshot: XacpxCoordinatorCheckpoint,
    verifiedOpencli: Map<string, string | undefined>
): JournalReconcileResult {
    try {
        const current = journal.readCurrent();
        if (!current || !current.mayHaveExecuted) return { outcome: "skipped" };
        const tickets = current.recoveryTickets;
        if (!tickets || tickets.length === 0) {
            return { outcome: "dirty", coordinatorSession: current.coordinatorSession };
        }
        for (const [ticketId, reason] of verifiedOpencli) {
            if (tickets.includes(ticketId)) {
                journal.recordAuthoritativeSettlement(ticketId, "opencli", reason);
            }
        }
        if (!journal.ticketsSettled(tickets)) {
            return { outcome: "dirty", coordinatorSession: current.coordinatorSession };
        }
        const now = new Date().toISOString();
        const updatedTasks = failReconciledTasks(current.tasks, now);
        const updatedPeers = failReconciledPeers(current.peers, now);
        const { ticketMetadata: _discarded, ...rest } = current;
        journal.save({
            ...rest,
            mayHaveExecuted: false,
            recoveryTickets: [],
            tasks: updatedTasks,
            peers: updatedPeers
        });
        journal.discardTickets(tickets);
        return { outcome: "reconciled", coordinatorSession: current.coordinatorSession };
    } catch {
        return { outcome: "dirty", coordinatorSession: snapshot.coordinatorSession };
    }
}

/**
Safely auto-reconcile unleased dirty coordinator journals whose admitted
executors have all produced authoritative settlement proof: ACP `settled=1`
receipts on disk or confirmed settled OpenCLI executions. A receipt with no
holder and best-effort process-root diagnostics cannot establish that detached
descendants are gone or a launch never happened. Never touches leased journals,
legacy dirty checkpoints, failed receipts, or unverified executions.
*/
export async function reconcileUnleasedCoordinatorJournals(
    root: string,
    options: {
        readonly reconcileOpencli?: (
            executionId: string,
            expected: OpencliSettlementCandidate
        ) => Promise<{ readonly settled: boolean; readonly reason?: string } | null>;
        readonly signal?: AbortSignal;
    } = {}
): Promise<{
    readonly inspected: number;
    readonly reconciled: readonly string[];
    readonly remainingDirty: readonly string[];
}> {
    const rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat?.isDirectory()) {
        return { inspected: 0, reconciled: [], remainingDirty: [] };
    }
    let inspected = 0;
    const reconciled: string[] = [];
    const remainingDirty: string[] = [];
    for await (const journalDirectory of coordinatorJournalDirectories(root)) {
        if (options.signal?.aborted) break;
        const snapshot = readCoordinatorSnapshot(journalDirectory);
        if (!snapshot || !snapshot.mayHaveExecuted) continue;
        inspected += 1;
        const preTickets = snapshot.recoveryTickets;
        if (!preTickets || preTickets.length === 0) {
            remainingDirty.push(snapshot.coordinatorSession);
            continue;
        }
        // The authority request may cancel an execution. Acquire exclusive
        // offline ownership before inspecting the current tickets or issuing
        // any request; a live owner must never be cancelled by this sweep.
        let journal: ReturnType<typeof openXacpxCoordinatorJournal>;
        try {
            journal = openXacpxCoordinatorJournal(root, snapshot.coordinatorSession, snapshot.workspaceRoot);
        } catch (error) {
            if (error instanceof XacpxJournalLeaseUnavailable) {
                continue; // Live owner handles its own reconciliation.
            }
            remainingDirty.push(snapshot.coordinatorSession);
            continue;
        }
        let result: JournalReconcileResult;
        try {
            const current = journal.readCurrent();
            if (!current?.mayHaveExecuted) continue;
            const candidates = opencliSettlementCandidates(journalDirectory, current, current.recoveryTickets ?? []);
            const verifiedOpencli = new Map<string, string | undefined>();
            for await (const settled of opencliSettlementOutcomes(options.reconcileOpencli, candidates, options.signal)) {
                verifiedOpencli.set(settled.ticketId, settled.reason);
            }
            result = reconcileJournal(journal, current, verifiedOpencli);
        } finally {
            journal.close();
        }
        if (result.outcome === "reconciled") {
            reconciled.push(result.coordinatorSession);
        } else if (result.outcome === "dirty") {
            remainingDirty.push(result.coordinatorSession);
        }
    }
    return { inspected, reconciled, remainingDirty };
}

/**
Find the owning coordinator session for a persisted peer request ID without
acquiring any directory lease. Used to restore peer-request routing affinity
after an ingress restart clears in-memory routing maps.
*/
export function findCoordinatorForPeerRequest(root: string, requestId: string): string | null {
    const normalizedId = requestId.trim();
    if (!normalizedId) return null;
    const rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat?.isDirectory()) return null;
    let entries;
    try {
        entries = readdirSync(root, { withFileTypes: true });
    } catch {
        return null;
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const journalDirectory = path.join(root, entry.name);
        try {
            assertPrivateDirectory(journalDirectory);
            const raw = privateRead(path.join(journalDirectory, CHECKPOINT_FILE_NAME));
            if (!raw || !raw.includes(normalizedId)) continue;
            const snapshot = snapshotSchema.parse(JSON.parse(raw)) as XacpxCoordinatorCheckpoint;
            if (snapshot.peers.some((peer) => peer.requestId === normalizedId)) {
                return snapshot.coordinatorSession;
            }
        } catch {
            continue;
        }
    }
    return null;
}
