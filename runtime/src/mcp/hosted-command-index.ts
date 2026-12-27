/**
Durable hosted Commands admission and recovery index. One scope's records
are read and changed atomically under the existing private directory lease.
Unknown submissions and uncollected live receipts are not retention victims.
*/
import { closeSync, lstatSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { isTerminal } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import { CallToolResultSchema, type Task } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "../shared/runtime-directory-lease.ts";
import { isRecordedProcessAlive } from "./command-process-tree.ts";
import { commandNotAdmittedResult, type HostedRecovery } from "./command-task-store.ts";
import { commandResultSchema } from "./commands-catalogue.ts";

type JsonRecord = Record<string, unknown>;

/**
How long a terminal result stays readable. The result is the command's
outcome; the submission binding outlives it.
*/
export const HOSTED_TERMINAL_RETENTION_MS = 15 * 60_000;
/**
How long a submission stays bound to its canonical request. The binding is
what makes a repeated submission key recoverable instead of a new run, so it
is retained independently of the result it carried: an expired result must
never become permission to execute the same submission again.
*/
export const HOSTED_SUBMISSION_RETENTION_MS = 24 * 60 * 60_000;
const HOSTED_INDEX_MAX_ENTRIES = 64;
const HOSTED_INDEX_MAX_BYTES = 128 * 1024 * 1024;

const hostedGoalAdmissionSchema = z.strictObject({
    goalId: z.string().uuid(),
    scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u)
});
const hostedCommandEntrySchema = z
    .strictObject({
        key: z.string().regex(/^[a-f0-9]{64}$/u),
        // Older on-disk records predate explicit caller submission keys.
        // Their original key is the request digest and is safely adopted
        // under the directory lease before a replacement can be admitted.
        requestDigest: z
            .string()
            .regex(/^[a-f0-9]{64}$/u)
            .optional(),
        owner: z.string().min(1),
        toolName: z.string().min(1),
        taskId: z.string(),
        submissionId: z.string().uuid().optional(),
        createdAt: z.number(),
        /**
        When the submission binding expires. The binding, not the result,
        is what keeps a repeated submission key from executing again.
        */
        expiresAt: z.number(),
        /**
        When the terminal result stops being retained. A settled entry whose
        result has expired keeps its binding and carries no outcome.
        */
        resultExpiresAt: z.number().optional(),
        status: z.enum(["preparing", "creating", "working", "settled", "cancelled"]),
        preparationOwner: z.strictObject({ pid: z.number().int().positive(), start: z.string().min(1).nullable() }).optional(),
        goalAdmission: hostedGoalAdmissionSchema.optional(),
        settledResult: z.record(z.string(), z.unknown()).optional()
    })
    .refine(
        (entry) =>
            entry.status === "preparing" || entry.status === "creating"
                ? entry.taskId === "" && entry.submissionId !== undefined
                : entry.taskId.length > 0,
        "Invalid hosted submission identity."
    )
    .refine((entry) => entry.status !== "preparing" || entry.preparationOwner !== undefined, "Missing preparation ownership.")
    .refine(
        (entry) => entry.status !== "settled" || entry.settledResult !== undefined || entry.resultExpiresAt !== undefined,
        "Missing hosted settlement result."
    );
const hostedCommandEntriesSchema = z.array(hostedCommandEntrySchema).max(HOSTED_INDEX_MAX_ENTRIES);

export type DurableHostedCommandEntry = Readonly<z.infer<typeof hostedCommandEntrySchema>>;
export type NativeHostedRecovery = Pick<HostedRecovery, "recoverHostedTask" | "acknowledgeHostedTask">;
export type HostedNativeRecoveryOutcome =
    | { readonly status: "unavailable" }
    | { readonly status: "working"; readonly entry: DurableHostedCommandEntry; readonly task: Task }
    | { readonly status: "settled"; readonly entry: DurableHostedCommandEntry };

function isSameSubmission(left: DurableHostedCommandEntry, right: DurableHostedCommandEntry): boolean {
    return (
        left.key === right.key &&
        left.owner === right.owner &&
        left.toolName === right.toolName &&
        left.submissionId === right.submissionId &&
        left.requestDigest === right.requestDigest &&
        left.goalAdmission?.goalId === right.goalAdmission?.goalId &&
        left.goalAdmission?.scopeDigest === right.goalAdmission?.scopeDigest &&
        left.preparationOwner?.pid === right.preparationOwner?.pid &&
        left.preparationOwner?.start === right.preparationOwner?.start
    );
}

function isNoAdmissionResult(value: unknown): boolean {
    const parsed = CallToolResultSchema.safeParse(value);
    return parsed.success && parsed.data.structuredContent?.status === "startup_failure" && parsed.data.structuredContent.cleanupVerified === true;
}

/**
Whether a settled outcome could not be proven. An uncertain settlement is
the fence that keeps an unknown execution from being replayed, so it never
expires with a retention timer.
*/
function isUncertainSettlement(entry: DurableHostedCommandEntry): boolean {
    if (entry.status !== "settled" || entry.settledResult === undefined) return false;
    const envelope = CallToolResultSchema.safeParse(entry.settledResult);
    const result = commandResultSchema.safeParse(envelope.success ? envelope.data.structuredContent : undefined);
    return (
        !result.success ||
        result.data.commandId !== entry.toolName ||
        result.data.cleanupVerified !== true ||
        result.data.status === "running" ||
        result.data.status === "infrastructure_error"
    );
}

/**
Drop a proven terminal result whose own retention window has passed. The
submission binding stays, so a repeated submission key still resolves to
the original submission instead of becoming a new execution.
*/
function pruneExpiredResult(entry: DurableHostedCommandEntry, now: number): DurableHostedCommandEntry {
    if (entry.status !== "settled" || entry.settledResult === undefined || entry.resultExpiresAt === undefined) return entry;
    if (now < entry.resultExpiresAt) return entry;
    // An uncertain outcome is not a result that may expire; it is the
    // evidence that an unknown execution must not be replayed.
    if (isUncertainSettlement(entry)) return entry;
    const { settledResult: _expired, ...binding } = entry;
    return binding;
}

function isRetained(entry: DurableHostedCommandEntry, now: number): boolean {
    if (entry.status === "preparing" || entry.status === "creating" || entry.status === "working" || entry.expiresAt > now) return true;
    // A result that expired with its own window leaves no outcome to keep.
    // The binding it belonged to expired with it, so the submission is free.
    if (entry.settledResult === undefined) return false;
    // A missing or uncertain settlement must not become permission to
    // replay the original submission merely because a retention timer ran.
    return isUncertainSettlement(entry);
}

export class HostedCommandIndex {
    private readonly file: string;

    constructor(file: string) {
        ensurePrivateDirectory(path.dirname(file));
        this.file = file;
    }

    private write(entries: Map<string, DurableHostedCommandEntry>): void {
        const now = Date.now();
        const live = entries
            .values()
            .filter((entry) => isRetained(entry, now))
            .map((entry) => pruneExpiredResult(entry, now))
            .toArray();
        if (live.length > HOSTED_INDEX_MAX_ENTRIES) {
            // A binding whose result already expired carries no recoverable
            // outcome, while a live or uncertain record must not be lost.
            // The oldest such binding yields its place first; the rest of
            // the index still holds every outcome that can be recovered.
            const evictable = live
                .filter((entry) => entry.status === "settled" && entry.settledResult === undefined)
                .sort((left, right) => left.createdAt - right.createdAt);
            for (const entry of evictable) {
                if (live.length <= HOSTED_INDEX_MAX_ENTRIES) break;
                live.splice(live.indexOf(entry), 1);
            }
        }
        if (live.length > HOSTED_INDEX_MAX_ENTRIES) throw new Error("Hosted command recovery retention capacity reached.");
        const content = JSON.stringify(hostedCommandEntriesSchema.parse(live));
        if (Buffer.byteLength(content, "utf8") > HOSTED_INDEX_MAX_BYTES) throw new Error("Hosted command recovery index capacity reached.");
        privateWrite(this.file, content);
    }

    private mutate(didChange: (entries: Map<string, DurableHostedCommandEntry>) => boolean): void {
        const lease = tryAcquireRuntimeDirectoryLease(path.dirname(this.file), "exclusive");
        if (lease === null) throw new Error("Hosted command recovery index is busy; retry the same request.");
        try {
            const entries = this.read();
            if (didChange(entries)) this.write(entries);
        } finally {
            closeSync(lease);
        }
    }

    private acknowledgeSettlement(entry: DurableHostedCommandEntry, recovery: NativeHostedRecovery): void {
        if (entry.status !== "settled" || !entry.submissionId) return;
        // Storage transfer has committed. An acknowledgement failure must
        // neither erase the native receipt nor block delivery of the copy.
        try {
            void recovery.acknowledgeHostedTask(entry.submissionId, entry.toolName).catch(() => {});
        } catch {
            // The native result remains unacknowledged and recoverable.
        }
    }

    private async reconcilePreparation(entry: DurableHostedCommandEntry, recovery: NativeHostedRecovery): Promise<HostedNativeRecoveryOutcome> {
        const { submissionId, preparationOwner } = entry;
        if (!submissionId || !preparationOwner) throw new Error("Invalid hosted preparation ownership.");
        let native: Awaited<ReturnType<NativeHostedRecovery["recoverHostedTask"]>>;
        try {
            native = await recovery.recoverHostedTask(submissionId, entry.toolName);
        } catch {
            return { status: "unavailable" };
        }
        const current = this.read().get(entry.key);
        if (!current || !isSameSubmission(current, entry)) return { status: "unavailable" };
        if (current.status === "settled") return { status: "settled", entry: current };
        if (current.status !== "preparing") return { status: "unavailable" };
        if (!native?.notAdmitted && isRecordedProcessAlive(preparationOwner.pid, preparationOwner.start)) {
            return { status: "unavailable" };
        }
        if (native && (!native.notAdmitted || !isTerminal(native.task.status) || !isNoAdmissionResult(native.result))) {
            throw new Error("Unexpected admitted native task in hosted preparation phase.");
        }
        const settled = this.settlePreparation(entry);
        if (native) this.acknowledgeSettlement(settled, recovery);
        return { status: "settled", entry: settled };
    }

    /**
    Recover a terminal outcome the index no longer retains from the native
    task store, under the same submission identity. Nothing is executed.
    */
    private async recoverExpiredResult(entry: DurableHostedCommandEntry, recovery: NativeHostedRecovery): Promise<DurableHostedCommandEntry | null> {
        if (!entry.submissionId) return null;
        let native: Awaited<ReturnType<NativeHostedRecovery["recoverHostedTask"]>>;
        try {
            native = await recovery.recoverHostedTask(entry.submissionId, entry.toolName);
        } catch {
            return null;
        }
        if (!native?.result || native.notAdmitted || native.admissionPending) return null;
        const nativeResult = CallToolResultSchema.safeParse(native.result);
        if (!nativeResult.success) return null;
        try {
            return this.settle(entry, nativeResult.data);
        } catch {
            return null;
        }
    }

    private async reconcileSettled(entry: DurableHostedCommandEntry, recovery: NativeHostedRecovery): Promise<HostedNativeRecoveryOutcome> {
        // A settled entry whose result outlived its window keeps its
        // binding. The native store may still hold the outcome; recover
        // it under the same submission instead of running anything again.
        if (!entry.settledResult) {
            const recovered = await this.recoverExpiredResult(entry, recovery);
            if (recovered) {
                this.acknowledgeSettlement(recovered, recovery);
                return { status: "settled", entry: recovered };
            }
            const current = this.read().get(entry.key);
            if (!current || !isSameSubmission(current, entry) || current.status !== "settled") return { status: "unavailable" };
            this.acknowledgeSettlement(current, recovery);
            return { status: "settled", entry: current };
        }
        this.acknowledgeSettlement(entry, recovery);
        return { status: "settled", entry };
    }

    read(): Map<string, DurableHostedCommandEntry> {
        const result = new Map<string, DurableHostedCommandEntry>();
        const raw = privateRead(this.file, HOSTED_INDEX_MAX_BYTES);
        if (!raw) {
            if (lstatSync(this.file, { throwIfNoEntry: false })) throw new Error("Hosted command recovery index is empty.");
            return result;
        }
        const entries = hostedCommandEntriesSchema.parse(JSON.parse(raw));
        const seen = new Set<string>();
        const now = Date.now();
        for (const entry of entries) {
            if (seen.has(entry.key)) throw new Error("Duplicate hosted command recovery key.");
            seen.add(entry.key);
            if (isRetained(entry, now)) result.set(entry.key, entry);
        }
        return result;
    }

    /**
    Bind a caller's explicit submission identity to its canonical request.
    A pre-cutover durable receipt must be recovered, not bypassed by a new
    key. Only the protected index lease may migrate that record's key.
    */
    lookupSubmission(key: string, requestDigest: string, owner: string, toolName: string): DurableHostedCommandEntry | undefined {
        const find = (entries: Map<string, DurableHostedCommandEntry>): DurableHostedCommandEntry | undefined => {
            const existing = entries.get(key);
            if (existing && (existing.owner !== owner || existing.toolName !== toolName || existing.requestDigest !== requestDigest)) {
                throw new Error("Command submission key is already bound to a different request.");
            }
            return existing;
        };
        const current = this.read();
        const existing = find(current);
        if (existing) return existing;
        const prior = current.get(requestDigest);
        let recovered: DurableHostedCommandEntry | undefined;
        if (prior && prior.requestDigest === undefined) {
            this.mutate((entries) => {
                recovered = find(entries);
                if (recovered) return false;
                const original = entries.get(requestDigest);
                if (!original || original.requestDigest !== undefined) return false;
                if (original.owner !== owner || original.toolName !== toolName) throw new Error("Command recovery scope mismatch.");
                recovered = { ...original, key, requestDigest };
                entries.delete(requestDigest);
                entries.set(key, recovered);
                return true;
            });
        }
        return recovered;
    }

    upsert(entry: DurableHostedCommandEntry): DurableHostedCommandEntry {
        let retained = entry;
        this.mutate((entries) => {
            const previous = entries.get(entry.key);
            if (previous && previous.requestDigest !== entry.requestDigest) {
                throw new Error("Command submission request identity changed.");
            }
            if (entry.status === "working") {
                if (!previous || !isSameSubmission(previous, entry)) {
                    throw new Error("Hosted command submission identity changed before receipt registration.");
                }
                if (previous.status === "working" || previous.status === "settled") {
                    if (previous.taskId !== entry.taskId || previous.createdAt !== entry.createdAt) {
                        throw new Error("Hosted command submission identity changed before receipt registration.");
                    }
                    // An independent observer may already have registered or
                    // settled the exact native task. Never move its state backwards.
                    retained = previous;
                    return false;
                }
                if (previous.status !== "creating") throw new Error("Hosted command submission identity changed before receipt registration.");
            } else if (
                previous &&
                (entry.status !== "creating" ||
                    previous.status !== "preparing" ||
                    !isSameSubmission(previous, entry) ||
                    previous.createdAt !== entry.createdAt)
            ) {
                throw new Error("Hosted command submission already has a durable recovery record.");
            }
            entries.set(entry.key, entry);
            return true;
        });
        return retained;
    }

    /**
    The preparation phase never authorizes forwarding. Settlement here is
    positive proof of non-admission, not an inference from a missing task.
    */
    settlePreparation(entry: DurableHostedCommandEntry): DurableHostedCommandEntry {
        const submissionId = entry.submissionId;
        if (!submissionId || entry.status !== "preparing") throw new Error("Invalid hosted preparation settlement.");
        const result = commandNotAdmittedResult(entry.toolName, new Date().toISOString());
        let settled: DurableHostedCommandEntry = {
            ...entry,
            taskId: submissionId.replaceAll("-", ""),
            status: "settled",
            expiresAt: Date.now() + HOSTED_SUBMISSION_RETENTION_MS,
            resultExpiresAt: Date.now() + HOSTED_TERMINAL_RETENTION_MS,
            settledResult: result
        };
        this.mutate((entries) => {
            const current = entries.get(entry.key);
            if (!current || !isSameSubmission(current, entry)) throw new Error("Hosted preparation identity changed.");
            if (current.status === "settled" && isNoAdmissionResult(current.settledResult)) {
                settled = current;
                return false;
            }
            if (current.status !== "preparing") throw new Error("Hosted preparation identity changed.");
            entries.set(entry.key, settled);
            return true;
        });
        return settled;
    }

    /**
    Recover the original native execution from the authorized scope, never from absence alone.
    */
    async reconcileNative(expected: DurableHostedCommandEntry, recovery: NativeHostedRecovery): Promise<HostedNativeRecoveryOutcome> {
        const entry = this.read().get(expected.key);
        if (!entry || !isSameSubmission(entry, expected)) return { status: "unavailable" };
        if (entry.status === "preparing") return this.reconcilePreparation(entry, recovery);
        if (entry.status === "settled") return this.reconcileSettled(entry, recovery);
        if (!entry.submissionId || (entry.status !== "creating" && entry.status !== "working")) return { status: "unavailable" };
        let native: Awaited<ReturnType<NativeHostedRecovery["recoverHostedTask"]>>;
        try {
            native = await recovery.recoverHostedTask(entry.submissionId, entry.toolName);
        } catch {
            return { status: "unavailable" };
        }
        const current = this.read().get(entry.key);
        if (!current || !isSameSubmission(current, entry)) return { status: "unavailable" };
        if (current.status === "settled") return { status: "settled", entry: current };
        if (current.status !== "creating" && current.status !== "working") return { status: "unavailable" };
        if (!native || native.admissionPending) return { status: "unavailable" };
        const task = native.task;
        const createdAt = Date.parse(task.createdAt);
        if (!Number.isFinite(createdAt) || task.taskId !== entry.submissionId.replaceAll("-", "")) {
            throw new Error("Hosted native recovery identity mismatch.");
        }
        let recovered = current;
        if (current.status === "creating") {
            recovered = this.upsert({ ...current, taskId: task.taskId, createdAt, status: "working" });
            if (recovered.status === "settled") return { status: "settled", entry: recovered };
        } else if (current.taskId !== task.taskId || current.createdAt !== createdAt) {
            throw new Error("Hosted native recovery receipt changed.");
        }
        if (!isTerminal(task.status)) return { status: "working", entry: recovered, task };
        const nativeResult = CallToolResultSchema.safeParse(native.result);
        if (!nativeResult.success) return { status: "unavailable" };
        const result = nativeResult.data;
        const command = commandResultSchema.safeParse(result.structuredContent);
        if (!command.success || command.data.commandId !== entry.toolName || command.data.status === "running") {
            return { status: "unavailable" };
        }
        const settled = this.settle(recovered, result);
        this.acknowledgeSettlement(settled, recovery);
        return { status: "settled", entry: settled };
    }

    settle(expected: DurableHostedCommandEntry, settledResult: JsonRecord): DurableHostedCommandEntry {
        let settled: DurableHostedCommandEntry | undefined;
        this.mutate((entries) => {
            const current = entries.get(expected.key);
            if (!current || !isSameSubmission(current, expected) || current.taskId !== expected.taskId || current.createdAt !== expected.createdAt) {
                throw new Error("Hosted settlement identity changed.");
            }
            if (current.status === "settled") {
                if (current.settledResult === undefined) {
                    // The retained result expired. A recovered native outcome
                    // restores it under the same submission identity.
                    settled = {
                        ...current,
                        settledResult,
                        expiresAt: Date.now() + HOSTED_SUBMISSION_RETENTION_MS,
                        resultExpiresAt: Date.now() + HOSTED_TERMINAL_RETENTION_MS
                    };
                    entries.set(current.key, settled);
                    return true;
                }
                if (!isDeepStrictEqual(current.settledResult, settledResult)) throw new Error("Hosted settlement result changed.");
                settled = current;
                return false;
            }
            if (current.status !== "working") throw new Error("Hosted settlement has no registered native task.");
            settled = {
                ...current,
                status: "settled",
                expiresAt: Date.now() + HOSTED_SUBMISSION_RETENTION_MS,
                resultExpiresAt: Date.now() + HOSTED_TERMINAL_RETENTION_MS,
                settledResult
            };
            entries.set(current.key, settled);
            return true;
        });
        if (!settled) throw new Error("Hosted settlement was not retained.");
        return settled;
    }
}
