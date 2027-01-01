/**
Durable turn reservations owned exclusively by the Router ingress.
Specialized launchers require independent supervisor registration before launch.
Ordinary managed turns retain capacity until the owning worker reports settlement.
A disconnected generation is never evidence of settlement. Where cleanup could
not be verified, only an operator attestation covering the exact executor is.
*/
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { type ManagedTurnReservation, type ManagedTurnReservations, type SpecializedTurnRecoveryReportContract } from "@simulatorlife/autodev-core";
import { readPrivateTextFile, tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { isRecordedProcessAlive, readProcessStartIdentitySync } from "../mcp/command-process-tree.ts";
import { type OpencliExecutionLookupResult, verifiedOpencliSettlement } from "../providers/opencli-role.ts";
import { MANAGED_TURN_AUTHORIZED, MANAGED_TURN_SETTLED, MANAGED_TURN_UNCERTAIN } from "../shared/managed-turn-receipt.ts";
import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { type TurnInspection, turnInspectionSchema, turnSettleInputSchema, type TurnSettlement } from "../shared/turn-recovery-contract.ts";
import type { ReconciledAcpExecutorQuery } from "../xacpx/coordinator-journal.ts";
import { ACP_EXECUTOR_FAILURE_REASONS, ACP_EXECUTOR_SETTLED } from "../xacpx/executor-supervisor.ts";

const MAX_RESERVATIONS = 1024;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const uuidSchema = z.uuid();
const boundedIdentity = z.string().min(1).max(512);
const receiptIdentity = z.object({ dev: z.number(), ino: z.number() }).strict();
const workerIdentity = z.strictObject({
    pid: z.number().int().positive(),
    start: boundedIdentity.nullable(),
    transport: z.enum(["opencli", "acp"]).optional()
});
const supervisorIdentity = z.strictObject({ pid: z.number().int().positive(), start: boundedIdentity });
const executorRecordSchema = z.strictObject({
    id: z.string().uuid(),
    owner: boundedIdentity,
    subject: boundedIdentity,
    sessionId: boundedIdentity,
    provider: boundedIdentity,
    model: boundedIdentity,
    worker: workerIdentity,
    receipt: receiptIdentity,
    supervisor: supervisorIdentity.nullable()
});
type ExecutorRecoveryRecord = z.infer<typeof executorRecordSchema>;

const recordSchema = z
    .object({
        reservation: z
            .object({
                id: z.string().uuid(),
                owner: boundedIdentity,
                provider: boundedIdentity,
                model: boundedIdentity,
                reasoningEffort: boundedIdentity.nullable().optional(),
                subject: boundedIdentity,
                sessionId: boundedIdentity,
                role: boundedIdentity.nullable().optional()
            })
            .strict(),
        receipt: receiptIdentity,
        worker: workerIdentity.optional(),
        executorId: z.string().uuid().optional(),
        supervisor: supervisorIdentity.nullable()
    })
    .strict()
    .refine((record) => !record.worker || !record.supervisor, "A turn cannot be owned by both a worker and a dedicated supervisor.");
const recordsSchema = z.array(recordSchema).max(MAX_RESERVATIONS);
type RecoveryRecord = z.infer<typeof recordSchema>;

interface ProcessObservation {
    readStart(pid: number): string | null;
    isAlive(pid: number, start: string | null): boolean;
}

const HOST_PROCESS_OBSERVATION: ProcessObservation = {
    readStart: readProcessStartIdentitySync,
    isAlive: isRecordedProcessAlive
};

export function specializedTurnRecoveryDirectory(stateFile: string): string {
    return path.resolve(stateFile + ".specialized-turns");
}

function readPrivateReceipt(file: string, identity: z.infer<typeof receiptIdentity>): string | null {
    const result = readPrivateTextFile(file, {
        maxBytes: 1024,
        directoryPolicy: "none",
        ownerPolicy: "current-user",
        expectedIdentity: identity
    });
    return result.ok ? result.content : null;
}

function readRecoveryReceipt(directory: string, record: RecoveryRecord): string | null {
    return readPrivateReceipt(path.join(directory, record.reservation.id + ".receipt"), record.receipt);
}

function executorDirectory(directory: string): string {
    return path.join(directory, "executors");
}

function executorReceiptPath(directory: string, id: string): string {
    return path.join(executorDirectory(directory), id + ".receipt");
}

function executorRecordPath(directory: string, id: string): string {
    return path.join(executorDirectory(directory), id + ".json");
}

function readExecutorRecord(directory: string, id: string): ExecutorRecoveryRecord | null {
    if (!uuidSchema.safeParse(id).success) return null;
    try {
        assertPrivateDirectory(executorDirectory(directory));
        const raw = privateRead(executorRecordPath(directory, id), 4096);
        const record = executorRecordSchema.parse(JSON.parse(raw));
        return record.id === id ? record : null;
    } catch {
        return null;
    }
}

const attestationSchema = turnSettleInputSchema.extend({
    recordedAt: z.iso.datetime(),
    inspection: turnInspectionSchema
});

function attestationDirectory(directory: string): string {
    return path.join(directory, "attestations");
}

function attestationPath(directory: string, id: string): string {
    return path.join(attestationDirectory(directory), id + ".json");
}

function readAttestation(directory: string, id: string): z.infer<typeof attestationSchema> | null {
    const file = attestationPath(directory, id);
    if (!lstatSync(file, { throwIfNoEntry: false })) return null;
    try {
        assertPrivateDirectory(attestationDirectory(directory));
        return attestationSchema.parse(JSON.parse(privateRead(file, 64 * 1024)));
    } catch {
        // A record that cannot be read attests nothing.
        return null;
    }
}

function digestOf(value: string): string {
    return createHash("sha256").update(value).digest("hex");
}

function failureReason(evidence: string | null): string | null {
    return ACP_EXECUTOR_FAILURE_REASONS.find((reason) => evidence === `failed=${reason}\n`) ?? null;
}

function describeTurnReceipt(receipt: string | null): TurnInspection["turnReceipt"] {
    if (receipt === null) return "unreadable";
    if (receipt === "") return "not_started";
    if (receipt === MANAGED_TURN_AUTHORIZED) return "authorized";
    if (receipt === MANAGED_TURN_SETTLED || receipt === ACP_EXECUTOR_SETTLED) return "settled";
    if (receipt === MANAGED_TURN_UNCERTAIN) return "uncertain";
    return failureReason(receipt) === null ? "unreadable" : "failed";
}

const TURN_RECEIPT_BLOCKERS: Partial<Record<TurnInspection["turnReceipt"], string>> = {
    unreadable: "The turn's own receipt is missing, replaced or unreadable.",
    settled: "The turn settled; the ingress reclaims it by itself.",
    not_started: "The turn was never authorized to start; the ingress reclaims it when its owner is gone."
};

/**
What still stands between a retained turn and an operator's settlement. The
operator vouches only for a cleanup that a supervisor tried and could not prove.
*/
function settlementBlockers({ worker, turnReceipt, executor }: Pick<TurnInspection, "worker" | "turnReceipt" | "executor">): string[] {
    const receiptBlocker = TURN_RECEIPT_BLOCKERS[turnReceipt];
    const blockers = receiptBlocker ? [receiptBlocker] : [];
    if (turnReceipt === "authorized" && worker?.isAlive) blockers.push("The worker that owns the turn is still running it.");
    if (!executor) return [...blockers, "No executor record matches this turn, so nothing identifies what it started."];
    const { supervisor, failure } = executor;
    if (!supervisor) blockers.push("No supervisor registered for the executor.");
    if (supervisor?.isAlive) blockers.push("The executor's supervisor is still running, or its process cannot be observed.");
    if (failure === null) blockers.push("The executor left no readable failed-cleanup receipt.");
    return blockers;
}

function isExecutorMatchingTurn(executor: ExecutorRecoveryRecord, turn: RecoveryRecord): boolean {
    const { reservation, worker } = turn;
    return (
        worker !== undefined &&
        executor.owner === reservation.owner &&
        executor.subject === reservation.subject &&
        executor.sessionId === reservation.sessionId &&
        executor.provider === reservation.provider &&
        executor.model === reservation.model &&
        executor.worker.pid === worker.pid &&
        executor.worker.start === worker.start &&
        executor.worker.transport === worker.transport
    );
}

/**
Read the same atomic index and receipt identities as the ingress without
acquiring ownership or performing reconciliation. A concurrent removal
may temporarily appear uncertain; inspection never authorizes release.
*/
export function inspectSpecializedTurns(directory: string): SpecializedTurnRecoveryReportContract {
    try {
        if (!lstatSync(directory, { throwIfNoEntry: false })) return { status: "not_initialized", reservations: [] };
        assertPrivateDirectory(directory);
        const raw = privateRead(path.join(directory, "reservations.json"), MAX_RECORD_BYTES);
        const records = recordsSchema.parse(JSON.parse(raw));
        return {
            status: "observed",
            reservations: records.map((record) => {
                const { id, provider, model } = record.reservation;
                const executor = record.executorId ? readExecutorRecord(directory, record.executorId) : null;
                const supervisor = record.supervisor ?? (executor && isExecutorMatchingTurn(executor, record) ? executor.supervisor : null);
                const identity = { id, provider, model, supervisorPid: supervisor?.pid ?? null };
                if (record.worker) {
                    const receipt = readRecoveryReceipt(directory, record);
                    if (receipt === MANAGED_TURN_SETTLED)
                        return {
                            ...identity,
                            state: "settled_pending_reclaim",
                            recommendedAction: "The ingress will reclaim this verified turn settlement."
                        };
                    if ((receipt === "" || receipt === MANAGED_TURN_AUTHORIZED) && isRecordedProcessAlive(record.worker.pid, record.worker.start))
                        return {
                            ...identity,
                            state: "worker_active",
                            recommendedAction: "Wait for the owning worker to acknowledge turn settlement."
                        };
                    return {
                        ...identity,
                        state: "unverified",
                        recommendedAction:
                            record.worker.transport === "opencli"
                                ? "Waiting for durable OpenCLI execution settlement. Do not replay or delete the reservation."
                                : record.worker.transport === "acp"
                                  ? `Waiting for verified executor supervisor settlement. If its cleanup failed, run \`autodev xacpx inspect-turn ${id}\` for the evidence and the exact next step. Do not replay or delete the reservation.`
                                  : "Managed turn settlement has not been acknowledged. Reconcile the original execution evidence; do not replay or delete the reservation."
                    };
                }
                if (!supervisor) {
                    return {
                        ...identity,
                        state: "awaiting_registration",
                        recommendedAction: "The ingress can reclaim this reservation if the launcher disconnects before registration."
                    };
                }
                const receipt = readRecoveryReceipt(directory, record);
                const isAlive = isRecordedProcessAlive(supervisor.pid, supervisor.start);
                if (isAlive && (receipt === "" || receipt === ACP_EXECUTOR_SETTLED)) {
                    return { ...identity, state: "supervisor_active", recommendedAction: "Wait for the registered supervisor to settle and exit." };
                }
                if (!isAlive && receipt === ACP_EXECUTOR_SETTLED) {
                    return {
                        ...identity,
                        state: "settled_pending_reclaim",
                        recommendedAction: "The ingress will reclaim capacity on the next admission or reconciliation."
                    };
                }
                return {
                    ...identity,
                    state: "unverified",
                    recommendedAction: `Run \`autodev xacpx inspect-turn ${id}\` for the evidence and the exact next step. Do not delete or replay the reservation.`
                };
            })
        };
    } catch {
        return { status: "unreadable", reservations: [] };
    }
}

export class SpecializedTurnRecovery {
    private readonly records = new Map<string, RecoveryRecord>();
    private readonly indexFile: string;
    private readonly directory: string;
    private readonly reservations: ManagedTurnReservations;
    private readonly processObservation: ProcessObservation;
    private readonly reconciledAt: (query: ReconciledAcpExecutorQuery) => number | null;
    private readonly coordinatorCheckpoint: (session: string) => TurnInspection["coordinator"];
    private lease: number | null;
    private opencliCursor = 0;
    private isOpencliReconciling = false;

    /**
    `reconciledAt` answers when an operator attested this exact executor and failed receipt.
    */
    constructor(
        directory: string,
        reservations: ManagedTurnReservations,
        processObservation: ProcessObservation = HOST_PROCESS_OBSERVATION,
        reconciledAt: (query: ReconciledAcpExecutorQuery) => number | null = () => null,
        coordinatorCheckpoint: (session: string) => TurnInspection["coordinator"] = () => null
    ) {
        this.directory = directory;
        this.reservations = reservations;
        this.processObservation = processObservation;
        this.reconciledAt = reconciledAt;
        this.coordinatorCheckpoint = coordinatorCheckpoint;
        ensurePrivateDirectory(directory);
        this.indexFile = path.join(directory, "reservations.json");
        this.lease = tryAcquireDirectoryLease(directory, "exclusive");
        if (this.lease === null) throw new Error("Specialized turn recovery already has an owner.");
        try {
            ensurePrivateDirectory(executorDirectory(directory));
            ensurePrivateDirectory(attestationDirectory(directory));
            this.restore();
        } catch (error) {
            this.close();
            throw error;
        }
    }

    private restore(): void {
        const raw = privateRead(this.indexFile, MAX_RECORD_BYTES);
        if (
            !raw &&
            (lstatSync(this.indexFile, { throwIfNoEntry: false }) || readdirSync(this.directory).some((entry) => entry.endsWith(".receipt")))
        ) {
            throw new Error("Specialized turn recovery index is missing or empty; refusing to discard uncertain reservations.");
        }
        const records = raw ? recordsSchema.parse(JSON.parse(raw)) : [];
        if (!raw) this.persist([]);
        for (const record of records) {
            const { reservation } = record;
            if (this.reservations.acquire(reservation, undefined) !== null) {
                throw new Error("Conflicting durable specialized turn reservation.");
            }
            this.records.set(reservation.id, record);
            this.reservations.reportLifecycle(reservation.id, reservation.owner, "unknown");
        }
        // A predecessor that lost its authority socket cannot receive a new
        // launch authorization. Registered executions still need a receipt.
        this.reconcile(() => false);
        for (const entry of readdirSync(this.directory)) {
            if (!entry.endsWith(".receipt")) continue;
            const id = entry.slice(0, -".receipt".length);
            if (uuidSchema.safeParse(id).success && !this.records.has(id)) {
                rmSync(this.receiptPath(id), { force: true });
            }
        }
    }

    private receiptPath(id: string): string {
        return path.join(this.directory, id + ".receipt");
    }

    private assertOwnedDirectory(): void {
        if (this.lease === null) throw new Error("Specialized turn recovery is closed.");
        assertPrivateDirectory(this.directory);
        const held = fstatSync(this.lease);
        const current = lstatSync(this.directory);
        if (held.dev !== current.dev || held.ino !== current.ino) throw new Error("Specialized recovery directory identity changed.");
    }

    private persist(records: readonly RecoveryRecord[]): void {
        this.assertOwnedDirectory();
        privateWrite(this.indexFile, JSON.stringify(recordsSchema.parse(records)));
    }

    private readReceipt(record: RecoveryRecord): string | null {
        this.assertOwnedDirectory();
        return readRecoveryReceipt(this.directory, record);
    }

    private canRelease(record: RecoveryRecord): boolean {
        return this.isSettled(record) || this.isAttestedByOperator(record);
    }

    /**
    Whether an operator's recorded settlement still describes this exact turn.
    The record is written before the release, so a crash between them resumes.
    */
    private isAttestedByOperator(record: RecoveryRecord): boolean {
        const attestation = readAttestation(this.directory, record.reservation.id);
        if (!attestation) return false;
        const current = this.inspectRecord(record);
        return current.blockers.length === 0 && current.evidenceDigest === attestation.evidenceDigest;
    }

    private observe(process: { readonly pid: number; readonly start: string | null } | null | undefined) {
        return process ? { pid: process.pid, start: process.start, isAlive: this.processObservation.isAlive(process.pid, process.start) } : null;
    }

    private inspectExecutor(record: RecoveryRecord, turnReceipt: string | null): TurnInspection["executor"] {
        // A dedicated launch is supervised directly: its reservation is the registration.
        if (!record.worker) {
            const { id } = record.reservation;
            const failure = failureReason(turnReceipt);
            const receiptDigest = turnReceipt === null ? null : digestOf(turnReceipt.trim());
            return { id, registrationDigest: digestOf(JSON.stringify(record)), supervisor: this.observe(record.supervisor), receiptDigest, failure };
        }
        const executor = record.executorId ? readExecutorRecord(this.directory, record.executorId) : null;
        if (!executor || !isExecutorMatchingTurn(executor, record)) return null;
        const evidence = readPrivateReceipt(executorReceiptPath(this.directory, executor.id), executor.receipt);
        return {
            id: executor.id,
            registrationDigest: digestOf(JSON.stringify(executor)),
            supervisor: this.observe(executor.supervisor),
            receiptDigest: evidence === null ? null : digestOf(evidence.trim()),
            failure: failureReason(evidence)
        };
    }

    private inspectRecord(record: RecoveryRecord): TurnInspection {
        const { reservation } = record;
        const receipt = this.readReceipt(record);
        const evidence = {
            reservationId: reservation.id,
            provider: reservation.provider,
            model: reservation.model,
            role: reservation.role ?? null,
            workerSession: reservation.subject,
            coordinatorSession: reservation.sessionId,
            coordinator: this.coordinatorCheckpoint(reservation.sessionId),
            worker: this.observe(record.worker),
            turnReceipt: describeTurnReceipt(receipt),
            executor: this.inspectExecutor(record, receipt)
        };
        const blockers = settlementBlockers(evidence);
        const evidenceDigest = digestOf(JSON.stringify({ ...evidence, owner: reservation.owner }));
        const recommendedAction =
            blockers.length > 0
                ? "Keep the reservation. It cannot be settled by an operator while a blocker remains; inspect it again once that changes."
                : `The supervisor could not prove that everything it started has ended. Verify that no process from this turn is still running${evidence.coordinator ? ` in ${evidence.coordinator.workspace}` : ""}, including detached and remote ones; a supervisor that is gone does not show it. Then run \`autodev xacpx settle-turn ${reservation.id} ${evidenceDigest} "<what you checked>"\`.`;
        return { ...evidence, blockers, recommendedAction, evidenceDigest };
    }

    private isSettled(record: RecoveryRecord): boolean {
        if (record.worker) {
            const receipt = this.readReceipt(record);
            if (receipt === MANAGED_TURN_SETTLED) return true;
            const isWorkerAlive = this.processObservation.isAlive(record.worker.pid, record.worker.start);
            if (record.worker.transport === "acp" && (receipt === MANAGED_TURN_UNCERTAIN || (receipt === MANAGED_TURN_AUTHORIZED && !isWorkerAlive)))
                return this.hasManagedExecutorSettlement(record);
            if (receipt !== "" || isWorkerAlive) return false;
            // Observe death before re-reading the launch marker. The owner
            // might have authorized dispatch between the first read and exit.
            return this.readReceipt(record) === "";
        }
        if (!record.supervisor) return true;
        return this.readReceipt(record) === ACP_EXECUTOR_SETTLED && !this.processObservation.isAlive(record.supervisor.pid, record.supervisor.start);
    }

    private hasManagedExecutorSettlement(record: RecoveryRecord): boolean {
        // Binding and supervisor registration must precede dispatch. An
        // unbound or unregistered turn cannot have launched under this contract.
        if (!record.executorId) return true;
        const executor = readExecutorRecord(this.directory, record.executorId);
        if (!executor || !isExecutorMatchingTurn(executor, record)) return false;
        const evidence = readPrivateReceipt(executorReceiptPath(this.directory, executor.id), executor.receipt);
        if (!executor.supervisor) return evidence === "" || evidence === ACP_EXECUTOR_SETTLED;
        if (evidence === null || this.processObservation.isAlive(executor.supervisor.pid, executor.supervisor.start)) return false;
        return evidence === ACP_EXECUTOR_SETTLED || this.isCleanupAttested(record, executor, evidence);
    }

    /**
    Require the failed receipt that both the executor and the coordinator
    journal observed. The immutable registration and this turn must predate
    the attestation; a later turn on the same persistent executor is not
    implicitly reconciled.
    */
    private isCleanupAttested(record: RecoveryRecord, executor: ExecutorRecoveryRecord, evidence: string): boolean {
        if (failureReason(evidence) === null) return false;
        const attestedAt = this.reconciledAt({
            coordinatorSession: record.reservation.sessionId,
            executorId: executor.id,
            workerSession: executor.subject,
            provider: executor.provider,
            model: executor.model,
            receiptDigest: digestOf(evidence.trim())
        });
        if (attestedAt === null) return false;
        return [
            this.receiptPath(record.reservation.id),
            executorReceiptPath(this.directory, executor.id),
            executorRecordPath(this.directory, executor.id)
        ].every((file) => (lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < attestedAt);
    }

    private remove(record: RecoveryRecord, isSuccessful = false): void {
        const { id, owner } = record.reservation;
        this.persist(
            this.records
                .values()
                .filter((entry) => entry !== record)
                .toArray()
        );
        this.records.delete(id);
        this.reservations.release(id, owner, isSuccessful);
        // A crash here leaves an orphan receipt, never an unrecorded launch.
        try {
            rmSync(this.receiptPath(id), { force: true });
        } catch {
            // The durable index has already settled this reservation.
        }
    }

    private pruneExecutors(): void {
        const directory = executorDirectory(this.directory);
        assertPrivateDirectory(directory);
        const linked = new Set(this.records.values().map((record) => record.executorId));
        for (const file of readdirSync(directory)) {
            if (!file.endsWith(".json")) continue;
            const id = file.slice(0, -5);
            if (linked.has(id)) continue;
            const executor = readExecutorRecord(this.directory, id);
            if (!executor) continue;
            const evidence = readPrivateReceipt(executorReceiptPath(this.directory, id), executor.receipt);
            const supervisor = executor.supervisor;
            // Parked live executors are not capacity holds but their proof must
            // survive so a later turn can bind to the same lifetime.
            if (
                supervisor
                    ? evidence !== ACP_EXECUTOR_SETTLED || this.processObservation.isAlive(supervisor.pid, supervisor.start)
                    : evidence !== "" && evidence !== ACP_EXECUTOR_SETTLED
            )
                continue;
            rmSync(executorRecordPath(this.directory, id), { force: true });
            rmSync(executorReceiptPath(this.directory, id), { force: true });
        }
    }

    private async reconcileOpencliRecord(record: RecoveryRecord, lookup: (id: string) => Promise<OpencliExecutionLookupResult>): Promise<void> {
        let result: OpencliExecutionLookupResult;
        try {
            result = await lookup(record.reservation.id);
        } catch {
            return;
        }
        if (
            this.lease === null ||
            this.records.get(record.reservation.id) !== record ||
            !verifiedOpencliSettlement(result, {
                executionId: record.reservation.id,
                provider: record.reservation.provider,
                model: record.reservation.model
            })
        )
            return;
        this.remove(record);
    }

    /**
    Called only after the canonical capacity registry grants admission.
    */
    reserve(reservation: ManagedTurnReservation, worker?: z.infer<typeof workerIdentity>): string {
        this.assertOwnedDirectory();
        if (this.records.size >= MAX_RESERVATIONS || this.records.has(reservation.id)) {
            throw new Error("Specialized turn recovery capacity exceeded.");
        }
        if (!uuidSchema.safeParse(reservation.id).success) throw new Error("Invalid specialized turn identity.");
        const file = this.receiptPath(reservation.id);
        const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
            const { dev, ino } = fstatSync(fd);
            const record = recordSchema.parse({ reservation, receipt: { dev, ino }, supervisor: null, ...(worker && { worker }) });
            this.persist([...this.records.values(), record]);
            this.records.set(reservation.id, record);
            return file;
        } finally {
            closeSync(fd);
        }
    }

    /**
    Persist an ordinary managed admission before returning it to its worker.
    */
    reserveManaged(reservation: ManagedTurnReservation, pid: number, transport?: "opencli" | "acp"): string {
        let start: string | null = null;
        try {
            start = this.processObservation.readStart(pid);
        } catch {
            // Missing process metadata never permits reclaim of an unsettled turn.
        }
        return this.reserve(reservation, { pid, start, ...(transport && { transport }) });
    }

    /**
    Bind the admitted turn before launching or prompting its ACP executor.
    The executor lifetime record is independent of any one capacity hold;
    reusing a parked session links its original private receipt.
    */
    bindExecutor(id: string, owner: string, existingId?: string): { id: string; receiptPath: string } {
        this.assertOwnedDirectory();
        const turn = this.records.get(id);
        if (
            !turn?.worker ||
            turn.worker.transport !== "acp" ||
            turn.reservation.owner !== owner ||
            turn.executorId ||
            this.readReceipt(turn) !== MANAGED_TURN_AUTHORIZED
        )
            throw new Error("Invalid managed executor binding.");
        const executorId = existingId ?? id;
        if (!uuidSchema.safeParse(executorId).success) throw new Error("Invalid managed executor identity.");
        const file = executorReceiptPath(this.directory, executorId);
        if (existingId) {
            if (turn.worker.transport !== "acp") throw new Error("One-shot executor cannot be reused.");
            const executor = readExecutorRecord(this.directory, existingId);
            if (
                !executor ||
                !isExecutorMatchingTurn(executor, turn) ||
                !executor.supervisor ||
                readPrivateReceipt(file, executor.receipt) !== "" ||
                !this.processObservation.isAlive(executor.supervisor.pid, executor.supervisor.start)
            ) {
                throw new Error("Managed executor reuse identity unavailable.");
            }
        } else {
            assertPrivateDirectory(executorDirectory(this.directory));
            if (readdirSync(executorDirectory(this.directory)).length >= MAX_RESERVATIONS * 2)
                throw new Error("Managed executor recovery capacity exceeded.");
            const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try {
                const { dev, ino } = fstatSync(fd);
                const { subject, sessionId, provider, model } = turn.reservation;
                const executor = executorRecordSchema.parse({
                    id: executorId,
                    owner,
                    subject,
                    sessionId,
                    provider,
                    model,
                    worker: turn.worker,
                    receipt: { dev, ino },
                    supervisor: null
                });
                privateWrite(executorRecordPath(this.directory, executorId), JSON.stringify(executor));
            } finally {
                closeSync(fd);
            }
        }
        const updated = recordSchema.parse({ ...turn, executorId });
        this.persist(
            this.records
                .values()
                .map((entry) => (entry === turn ? updated : entry))
                .toArray()
        );
        this.records.set(id, updated);
        return { id: executorId, receiptPath: file };
    }

    registerExecutor(id: string, owner: string, pid: number): boolean {
        this.assertOwnedDirectory();
        const turn = this.records.get(id);
        if (!turn?.executorId || turn.reservation.owner !== owner || this.readReceipt(turn) !== MANAGED_TURN_AUTHORIZED) return false;
        const executor = readExecutorRecord(this.directory, turn.executorId);
        if (
            !executor ||
            !isExecutorMatchingTurn(executor, turn) ||
            executor.supervisor ||
            executor.id !== id ||
            readPrivateReceipt(executorReceiptPath(this.directory, executor.id), executor.receipt) !== ""
        )
            return false;
        const start = this.processObservation.readStart(pid);
        if (!start) return false;
        privateWrite(
            executorRecordPath(this.directory, executor.id),
            JSON.stringify(executorRecordSchema.parse({ ...executor, supervisor: { pid, start } }))
        );
        return true;
    }

    /** 
    Register the actual supervisor before returning permission to send its
    start message. No registration means no provider could have started.
    */
    authorize(id: string, owner: string, pid: number): boolean {
        const record = this.records.get(id);
        if (!record || record.worker || record.reservation.owner !== owner || record.supervisor) return false;
        const start = this.processObservation.readStart(pid);
        if (!start || this.readReceipt(record) !== "") return false;
        const updated = recordSchema.parse({ ...record, supervisor: { pid, start } });
        this.persist(
            this.records
                .values()
                .map((entry) => (entry === record ? updated : entry))
                .toArray()
        );
        this.records.set(id, updated);
        return true;
    }

    /**
    An owned actual start is accepted independently of current process observation.
    */
    acceptsStartedEvidence(id: string, owner: string): boolean {
        const record = this.records.get(id);
        if (!record || record.reservation.owner !== owner) return false;
        const receipt = this.readReceipt(record);
        if (!record.worker) return receipt === "" && !!record.supervisor;
        if (receipt !== MANAGED_TURN_AUTHORIZED) return false;
        if (record.worker.transport !== "acp") return true;
        const executor = record.executorId ? readExecutorRecord(this.directory, record.executorId) : null;
        return (
            !!executor?.supervisor &&
            isExecutorMatchingTurn(executor, record) &&
            readPrivateReceipt(executorReceiptPath(this.directory, executor.id), executor.receipt) === ""
        );
    }

    /**
    Positive liveness is not the conservative isAlive used to retain
    capacity and handover fences. Unknown is propagated to coverage.
    */
    startedState(id: string): "running" | "starting" | "unknown" {
        const record = this.records.get(id);
        if (!record) return "unknown";
        const isVerified = (process: { pid: number; start: string | null }): boolean => {
            if (process.start === null) throw new Error("Process identity unavailable.");
            return this.processObservation.readStart(process.pid) === process.start;
        };
        try {
            const receipt = this.readReceipt(record);
            if (receipt === null) return "unknown";
            if (record.worker) {
                if (receipt !== MANAGED_TURN_AUTHORIZED || !isVerified(record.worker)) return "starting";
                if (record.worker.transport !== "acp") return "running";
                const executor = record.executorId ? readExecutorRecord(this.directory, record.executorId) : null;
                if (!executor?.supervisor || !isExecutorMatchingTurn(executor, record)) return "unknown";
                const executorReceipt = readPrivateReceipt(executorReceiptPath(this.directory, executor.id), executor.receipt);
                if (executorReceipt === null) return "unknown";
                return executorReceipt === "" && isVerified(executor.supervisor) ? "running" : "starting";
            }
            return receipt === "" && record.supervisor && isVerified(record.supervisor) ? "running" : "starting";
        } catch {
            return "unknown";
        }
    }

    owns(id: string): boolean {
        return this.records.has(id);
    }

    /**
    Drop a worker's reservation that its own admission never completed, such as
    after a lost reply. A turn with a bound executor or a recorded outcome may
    have run, so only its settlement can release it.
    */
    withdraw(id: string, owner: string): boolean {
        const record = this.records.get(id);
        if (!record?.worker || record.reservation.owner !== owner || record.executorId) return false;
        const receipt = this.readReceipt(record);
        if (receipt !== "" && receipt !== MANAGED_TURN_AUTHORIZED) return false;
        this.remove(record);
        return true;
    }

    release(id: string, owner: string, isSuccessful = false): boolean {
        const record = this.records.get(id);
        if (!record || record.reservation.owner !== owner || !this.canRelease(record)) return false;
        // Reconciliation or executor cleanup can release capacity without
        // proving a successful turn. Only the original positive worker receipt
        // can accompany the current owner's successful settlement report.
        this.remove(record, isSuccessful && !!record.worker && this.readReceipt(record) === MANAGED_TURN_SETTLED);
        return true;
    }

    /**
    One reservation's evidence and whether an operator may settle it; null when
    this ingress holds no such reservation.
    */
    inspectTurn(id: string): TurnInspection | null {
        const record = this.records.get(id);
        return record ? this.inspectRecord(record) : null;
    }

    /**
    Release one reservation on an operator's word that its cleanup is complete.
    The evidence is read again here, without yielding, and must be exactly what
    was inspected. The word is recorded first; repeating a settlement whose
    answer was lost succeeds without a second effect.
    */
    settleTurn(settlement: TurnSettlement): void {
        this.assertOwnedDirectory();
        const { reservationId, evidenceDigest } = settlement;
        const record = this.records.get(reservationId);
        if (!record) {
            if (readAttestation(this.directory, reservationId)?.evidenceDigest === evidenceDigest) return;
            throw new Error("No such retained turn reservation; nothing was changed.");
        }
        const inspection = this.inspectRecord(record);
        if (inspection.blockers.length > 0) throw new Error(`This turn cannot be settled: ${inspection.blockers.join(" ")}`);
        if (inspection.evidenceDigest !== evidenceDigest)
            throw new Error("The evidence changed since it was inspected; inspect the turn again. Nothing was changed.");
        const attestation = attestationSchema.parse({ ...settlement, recordedAt: new Date().toISOString(), inspection });
        privateWrite(attestationPath(this.directory, reservationId), JSON.stringify(attestation));
        this.remove(record);
    }

    reconcile(isConnected: (owner: string) => boolean): void {
        this.assertOwnedDirectory();
        for (const record of this.records.values()) {
            if ((record.worker || !isConnected(record.reservation.owner)) && this.canRelease(record)) this.remove(record);
        }
        this.pruneExecutors();
    }

    /**
    The reservations whose owner is gone or has finished with them, so only
    durable evidence can settle them. They are not running agents, and a
    successor ingress inherits them unchanged.
    */
    unsettledIds(): ReadonlySet<string> {
        const unsettled = this.records
            .values()
            .filter((record) => {
                const owner = record.worker ?? record.supervisor;
                if (!owner) return false;
                return (
                    !this.processObservation.isAlive(owner.pid, owner.start) ||
                    (record.worker !== undefined && this.readReceipt(record) === MANAGED_TURN_UNCERTAIN)
                );
            })
            .map(({ reservation }) => reservation.id);
        return new Set(unsettled);
    }

    /**
    Reconcile orphaned or explicitly uncertain browser turns using the
    durable browser owner, never a coordinator's now-prunable ticket.
    A bounded rotating batch avoids starvation when an authority is offline.
    */
    async reconcileOpencli(lookup: (id: string) => Promise<OpencliExecutionLookupResult>): Promise<void> {
        if (this.lease === null || this.isOpencliReconciling) return;
        this.isOpencliReconciling = true;
        try {
            const candidates = this.records
                .values()
                .filter((record) => {
                    if (record.worker?.transport !== "opencli") return false;
                    const receipt = this.readReceipt(record);
                    return (
                        receipt === MANAGED_TURN_UNCERTAIN ||
                        (receipt === MANAGED_TURN_AUTHORIZED && !this.processObservation.isAlive(record.worker.pid, record.worker.start))
                    );
                })
                .toArray();
            const count = Math.min(candidates.length, 8);
            const batch = Array.from({ length: count }, (_, offset) => candidates[(this.opencliCursor + offset) % candidates.length]!);
            // Only these bounded, read-only status requests run concurrently.
            // Wait for every result before allowing another reconciliation pass.
            const results = await Promise.allSettled(batch.map((record) => this.reconcileOpencliRecord(record, lookup)));
            this.opencliCursor = candidates.length > 0 ? (this.opencliCursor + count) % candidates.length : 0;
            const failed = results.find((result) => result.status === "rejected");
            if (failed?.status === "rejected") throw new Error("OpenCLI recovery evidence could not be persisted.", { cause: failed.reason });
        } finally {
            this.isOpencliReconciling = false;
        }
    }

    close(): void {
        if (this.lease === null) return;
        // Close only the in-memory authority, not its durable reservations.
        for (const { reservation } of this.records.values()) this.reservations.release(reservation.id, reservation.owner);
        this.records.clear();
        closeSync(this.lease);
        this.lease = null;
    }
}
