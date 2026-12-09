/**
Durable hosted Commands admission and recovery index. One scope's records
are read and changed atomically under the existing private directory lease.
Unknown submissions and uncollected live receipts are not retention victims.
*/
import { closeSync, lstatSync } from "node:fs";
import path from "node:path";

import { isTerminal } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import { CallToolResultSchema, type Task } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "../shared/runtime-directory-lease.ts";
import { isRecordedProcessAlive } from "./command-process-tree.ts";
import { commandNotAdmittedResult, type DurableCommandTaskStore } from "./command-task-store.ts";

type JsonRecord = Record<string, unknown>;

export const HOSTED_TERMINAL_RETENTION_MS = 15 * 60_000;
const HOSTED_INDEX_MAX_ENTRIES = 64;
const HOSTED_INDEX_MAX_BYTES = 128 * 1024 * 1024;

const hostedGoalAdmissionSchema = z.strictObject({
    goalId: z.string().uuid(),
    scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u)
});
const hostedCommandEntrySchema = z
    .strictObject({
        key: z.string().regex(/^[a-f0-9]{64}$/u),
        owner: z.string().min(1),
        toolName: z.string().min(1),
        taskId: z.string(),
        submissionId: z.string().uuid().optional(),
        createdAt: z.number(),
        expiresAt: z.number(),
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
    .refine((entry) => entry.status !== "settled" || entry.settledResult !== undefined, "Missing hosted settlement result.");
const hostedCommandEntriesSchema = z.array(hostedCommandEntrySchema).max(HOSTED_INDEX_MAX_ENTRIES);

export type DurableHostedCommandEntry = Readonly<z.infer<typeof hostedCommandEntrySchema>>;
export type NativeHostedRecovery = Pick<DurableCommandTaskStore, "recoverHostedTask" | "acknowledgeHostedTask">;
export type HostedNativeRecoveryOutcome =
    | { readonly status: "unavailable" }
    | { readonly status: "working"; readonly entry: DurableHostedCommandEntry; readonly task: Task }
    | { readonly status: "settled"; readonly entry: DurableHostedCommandEntry };

function isNoAdmissionResult(value: unknown): boolean {
    const parsed = CallToolResultSchema.safeParse(value);
    return parsed.success && parsed.data.structuredContent?.status === "startup_failure" && parsed.data.structuredContent.cleanupVerified === true;
}

function nativeCancellationResult(toolName: string, createdAt: number): JsonRecord {
    return {
        isError: true,
        content: [{ type: "text", text: "The original command task was cancelled." }],
        structuredContent: {
            commandId: toolName,
            status: "cancelled",
            exitCode: null,
            durationMs: Math.max(0, Date.now() - createdAt),
            stdout: "",
            stderr: "",
            outputTruncated: false
        }
    };
}

function isRetained(entry: DurableHostedCommandEntry, now: number): boolean {
    return entry.status === "preparing" || entry.status === "creating" || entry.status === "working" || entry.expiresAt > now;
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
            .toArray();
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

    private reconcilePreparation(entry: DurableHostedCommandEntry, recovery: NativeHostedRecovery): HostedNativeRecoveryOutcome {
        const { submissionId, preparationOwner } = entry;
        if (!submissionId || !preparationOwner) throw new Error("Invalid hosted preparation ownership.");
        const native = recovery.recoverHostedTask(submissionId, entry.toolName);
        if (!native?.notAdmitted && isRecordedProcessAlive(preparationOwner.pid, preparationOwner.start)) {
            return { status: "unavailable" };
        }
        if (native && (!native.notAdmitted || !isTerminal(native.task.status) || !isNoAdmissionResult(native.result))) {
            throw new Error("Unexpected admitted native task in hosted preparation phase.");
        }
        const settled = this.settlePreparation(entry);
        if (native) recovery.acknowledgeHostedTask(submissionId, entry.toolName);
        return { status: "settled", entry: settled };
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

    upsert(entry: DurableHostedCommandEntry): void {
        this.mutate((entries) => {
            const previous = entries.get(entry.key);
            if (
                previous &&
                (entry.status === "preparing" || entry.status === "creating") &&
                (entry.status !== "creating" ||
                    previous.status !== "preparing" ||
                    previous.submissionId !== entry.submissionId ||
                    previous.owner !== entry.owner ||
                    previous.toolName !== entry.toolName ||
                    previous.createdAt !== entry.createdAt)
            ) {
                throw new Error("Hosted command submission already has a durable recovery record.");
            }
            if (
                entry.status === "working" &&
                (!previous ||
                    previous.status !== "creating" ||
                    previous.owner !== entry.owner ||
                    previous.submissionId !== entry.submissionId ||
                    previous.toolName !== entry.toolName)
            ) {
                throw new Error("Hosted command submission identity changed before receipt registration.");
            }
            entries.set(entry.key, entry);
            return true;
        });
    }

    /**
    The preparation phase never authorizes forwarding. Settlement here is
    positive proof of non-admission, not an inference from a missing task.
    */
    settlePreparation(entry: DurableHostedCommandEntry): DurableHostedCommandEntry {
        const submissionId = entry.submissionId;
        if (!submissionId || entry.status !== "preparing") throw new Error("Invalid hosted preparation settlement.");
        const result = commandNotAdmittedResult(entry.toolName, new Date().toISOString());
        const settled: DurableHostedCommandEntry = {
            ...entry,
            taskId: submissionId.replaceAll("-", ""),
            status: "settled",
            expiresAt: Date.now() + HOSTED_TERMINAL_RETENTION_MS,
            settledResult: result
        };
        this.mutate((entries) => {
            const current = entries.get(entry.key);
            if (current?.status !== "preparing" || current.submissionId !== submissionId || current.owner !== entry.owner) {
                throw new Error("Hosted preparation identity changed.");
            }
            entries.set(entry.key, settled);
            return true;
        });
        return settled;
    }

    /**
    Recover the original native execution from the authorized scope, never from absence alone.
    */
    reconcileNative(entry: DurableHostedCommandEntry, recovery: NativeHostedRecovery): HostedNativeRecoveryOutcome {
        if (entry.status === "preparing") return this.reconcilePreparation(entry, recovery);
        if (entry.status === "settled") return { status: "settled", entry };
        if (!entry.submissionId || (entry.status !== "creating" && entry.status !== "working")) return { status: "unavailable" };
        const native = recovery.recoverHostedTask(entry.submissionId, entry.toolName);
        if (!native || native.admissionPending) return { status: "unavailable" };
        const task = native.task;
        const createdAt = Date.parse(task.createdAt);
        if (!Number.isFinite(createdAt) || task.taskId !== entry.submissionId.replaceAll("-", "")) {
            throw new Error("Hosted native recovery identity mismatch.");
        }
        let recovered = entry;
        if (entry.status === "creating") {
            recovered = { ...entry, taskId: task.taskId, createdAt, status: "working" };
            this.upsert(recovered);
        } else if (entry.taskId !== task.taskId || entry.createdAt !== createdAt) {
            throw new Error("Hosted native recovery receipt changed.");
        }
        if (!isTerminal(task.status)) return { status: "working", entry: recovered, task };
        const nativeResult = CallToolResultSchema.safeParse(native.result);
        if (!nativeResult.success && task.status !== "cancelled") return { status: "unavailable" };
        const result = nativeResult.success ? nativeResult.data : nativeCancellationResult(entry.toolName, createdAt);
        this.settle(task.taskId, result);
        recovery.acknowledgeHostedTask(entry.submissionId, entry.toolName);
        return { status: "settled", entry: { ...recovered, status: "settled", settledResult: result } };
    }

    consume(key: string, expectedTaskId: string, expectedSubmissionId?: string): void {
        this.mutate((entries) => {
            const entry = entries.get(key);
            if (
                !entry ||
                entry.taskId !== expectedTaskId ||
                ((entry.status === "creating" || entry.status === "preparing") && entry.submissionId !== expectedSubmissionId)
            )
                return false;
            return entries.delete(key);
        });
    }

    settle(taskId: string, settledResult: JsonRecord): void {
        this.mutate((entries) => {
            let isChanged = false;
            for (const [key, entry] of entries) {
                if (entry.taskId !== taskId || entry.status !== "working") continue;
                entries.set(key, {
                    ...entry,
                    status: "settled",
                    expiresAt: Date.now() + HOSTED_TERMINAL_RETENTION_MS,
                    settledResult
                });
                isChanged = true;
            }
            return isChanged;
        });
    }
}
