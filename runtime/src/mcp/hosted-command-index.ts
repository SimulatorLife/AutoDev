/**
Durable hosted Commands admission and idempotency-binding index.

One scope's records are read and changed atomically under the existing private
directory lease. The native Tasks store owns live terminal results. This index
keeps an exact prior-release result copy through the native owner's published
expiry (or through binding expiry when no native deadline exists), allowing
rollback and early native eviction to preserve receipts. After a result expires,
uncertain submissions keep a working-state no-replay fence. The prior
64-entry wire records stay readable by either generation. An expanded index
uses the same entry shape; earlier 64-entry readers reject it in full rather
than truncate it or permit a replay on rollback. Do not roll back such an
index by discarding retained bindings.
*/
import { createHash } from "node:crypto";
import { closeSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

import { isTerminal } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import { CallToolResultSchema, RELATED_TASK_META_KEY, type Task } from "@modelcontextprotocol/sdk/types.js";
import { tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { isRecordedProcessAlive } from "./command-process-tree.ts";
import { readBoundCommandResult } from "./command-result-identity.ts";
import { commandNotAdmittedResult, type HostedRecovery } from "./command-task-store.ts";
import { COMMAND_NO_PROCESS_LAUNCH_META, commandResultSchema } from "./commands-catalogue.ts";

type JsonRecord = Record<string, unknown>;

/**
Terminal retention cap shared with native task pins.
*/
export const HOSTED_TERMINAL_RETENTION_MS = 15 * 60_000;
/**
How long a submission stays bound to its canonical request. The binding is
what makes a repeated submission key resolve to the original submission
instead of starting a new run.
*/
const HOSTED_SUBMISSION_RETENTION_MS = 24 * 60 * 60_000;
const HOSTED_INDEX_DIRECTORY = "hosted-command-index";
// Unresolved submissions and durable retained bindings have separate capacity
// budgets. Neither a verified settlement nor an expired no-replay fence may
// crowd out current execution or be evicted early to make space.
const HOSTED_INDEX_MAX_ACTIVE_ENTRIES = 64;
// Each newly admitted submission reserves its eventual durable binding slot.
const HOSTED_INDEX_MAX_BINDINGS = 4096;
const HOSTED_INDEX_MAX_BYTES = 128 * 1024 * 1024;

const hostedGoalAdmissionSchema = z.strictObject({
    goalId: z.string().uuid(),
    scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u)
});
const hostedCommandEntryFields = {
    key: z.string().regex(/^[a-f0-9]{64}$/u),
    requestDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    owner: z.string().min(1),
    toolName: z.string().min(1),
    taskId: z.string(),
    submissionId: z.string().uuid().optional(),
    createdAt: z.number(),
    /**
    When the submission binding expires. The binding keeps a repeated
    submission key from executing again.
    */
    expiresAt: z.number(),
    status: z.enum(["preparing", "creating", "working", "settled", "cancelled"]),
    preparationOwner: z.strictObject({ pid: z.number().int().positive(), start: z.string().min(1).nullable() }).optional(),
    goalAdmission: hostedGoalAdmissionSchema.optional(),
    /**
    The native owner's published deadline for serving this terminal result.
    */
    nativeResultExpiresAt: z.number().optional(),
    /**
    Exact terminal result retained until the native owner's published expiry,
    so a prior Runtime release can still rejoin if native task retention evicts
    the record early.
    */
    settledResult: z.record(z.string(), z.unknown()).optional(),
    /**
    Previous-release field for the native result deadline.
    */
    resultExpiresAt: z.number().optional(),
    /**
    Whether the settled outcome could not be proven. Uncertain fences never
    expire on a timer and are never evicted to make room.
    */
    uncertain: z.literal(true).optional(),
    /**
    Whether settlement proved that native admission never occurred.
    */
    notAdmitted: z.literal(true).optional()
};
function isValidHostedCommandIdentity(entry: {
    readonly status: string;
    readonly taskId: string;
    readonly submissionId?: string | undefined;
    readonly preparationOwner?: unknown | undefined;
}): boolean {
    return entry.status === "preparing" || entry.status === "creating"
        ? entry.taskId === "" && entry.submissionId !== undefined
        : entry.taskId.length > 0;
}

const hostedCommandEntrySchema = z
    .strictObject({
        ...hostedCommandEntryFields,
        legacyDigestKey: z.literal(true).optional()
    })
    .refine(isValidHostedCommandIdentity, "Invalid hosted submission identity.")
    .refine((entry) => entry.status !== "preparing" || entry.preparationOwner !== undefined, "Missing preparation ownership.")
    .refine((entry) => entry.legacyDigestKey !== true || entry.key === entry.requestDigest, "Invalid legacy hosted submission identity.");
const persistedHostedCommandEntrySchema = z
    .strictObject({
        ...hostedCommandEntryFields,
        requestDigest: hostedCommandEntryFields.requestDigest.optional()
    })
    .refine(isValidHostedCommandIdentity, "Invalid hosted submission identity.")
    .refine((entry) => entry.status !== "preparing" || entry.preparationOwner !== undefined, "Missing preparation ownership.")
    .refine(
        (entry) =>
            entry.status !== "settled" ||
            entry.settledResult !== undefined ||
            entry.resultExpiresAt !== undefined ||
            entry.nativeResultExpiresAt !== undefined,
        "Missing previous-release settlement evidence."
    );
const hostedCommandEntriesSchema = z.array(persistedHostedCommandEntrySchema).max(HOSTED_INDEX_MAX_BINDINGS);

export type DurableHostedCommandEntry = Readonly<z.infer<typeof hostedCommandEntrySchema>>;

/**
The binding expiry one pending hosted submission carries.

A pending submission's binding expiry encodes the deadline it was admitted
with plus the submission retention window that keeps its key bound to this
exact request. A settled submission's expiry is a retention window alone.
*/
export function hostedSubmissionBindingExpiresAt(createdAt: number, deadlineMs: number): number {
    return createdAt + deadlineMs + HOSTED_SUBMISSION_RETENTION_MS;
}

/**
The deadline one pending hosted submission was admitted with.

A preparing, creating or working entry still carries its admitted deadline in
its binding expiry. A settled entry no longer does: its expiry is the
submission retention window. The admitted deadline never changes while the
submission runs, even when the workspace's current declarations change.
*/
export function hostedSubmissionDeadlineMs(entry: DurableHostedCommandEntry | undefined): number | undefined {
    const isPending = entry !== undefined && entry.status !== "settled" && entry.status !== "cancelled";
    return isPending ? entry.expiresAt - hostedSubmissionBindingExpiresAt(entry.createdAt, 0) : undefined;
}

/**
A proven settled submission is no longer active work, even after its result
body expires. It remains a no-replay binding for its documented retention.
A working/uncertain submission never gains settlement authority from expiry.
*/
export function isVerifiedHostedCommandSettlement(entry: DurableHostedCommandEntry): boolean {
    return entry.status === "settled" && entry.uncertain !== true;
}

export type NativeHostedRecovery = Pick<HostedRecovery, "recoverHostedTask" | "acknowledgeHostedSettlement">;
export type HostedNativeRecoveryOutcome =
    | { readonly status: "unavailable" }
    | { readonly status: "working"; readonly entry: DurableHostedCommandEntry; readonly task: Task }
    | {
          readonly status: "settled";
          readonly entry: DurableHostedCommandEntry;
          readonly task?: Task;
          readonly result?: JsonRecord;
      }
    | {
          /**
          The native terminal result passed its retention window. The
          result is gone for good and is never served again.
          */
          readonly status: "expired";
          readonly entry: DurableHostedCommandEntry;
          readonly task?: Task;
          readonly expiresAt?: number;
      };

export interface HostedSettlementFlags {
    readonly uncertain?: boolean;
    readonly notAdmitted?: boolean;
    /**
    The exact result observed from the native owner. Its compatibility copy
    is retained only through the owner's published result expiry.
    */
    readonly result?: JsonRecord;
    /**
    The deadline the native owner published for the terminal result this
    settlement carries.
    */
    readonly resultExpiresAt?: number;
}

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

function refreshSettledEntry(
    current: DurableHostedCommandEntry,
    flags: HostedSettlementFlags,
    isUncertain: boolean,
    isNotAdmitted: boolean,
    now: number
): { readonly entry: DurableHostedCommandEntry; readonly changed: boolean } {
    if ((current.uncertain === true) !== isUncertain || (current.notAdmitted === true) !== isNotAdmitted) {
        throw new Error("Hosted settlement disposition changed.");
    }
    if (
        current.nativeResultExpiresAt !== undefined &&
        flags.resultExpiresAt !== undefined &&
        current.nativeResultExpiresAt !== flags.resultExpiresAt
    ) {
        throw new Error("Hosted native result expiry changed.");
    }
    const canAdoptAuthoritativeNoAdmission =
        isNotAdmitted &&
        current.nativeResultExpiresAt === undefined &&
        flags.result !== undefined &&
        current.settledResult !== undefined &&
        isNoAdmissionResult(current.settledResult, current.toolName) &&
        isNoAdmissionResult(flags.result, current.toolName);
    if (
        !canAdoptAuthoritativeNoAdmission &&
        flags.result !== undefined &&
        current.settledResult !== undefined &&
        JSON.stringify(current.settledResult) !== JSON.stringify(flags.result)
    ) {
        throw new Error("Hosted native terminal result changed.");
    }

    const nativeResultExpiresAt = current.nativeResultExpiresAt ?? flags.resultExpiresAt;
    const result = flags.result ?? current.settledResult;
    const retainedResult = result !== undefined && (nativeResultExpiresAt === undefined || nativeResultExpiresAt > now) ? result : undefined;
    const { settledResult: _previousResult, ...currentWithoutResult } = current;
    const refreshed: DurableHostedCommandEntry = {
        ...currentWithoutResult,
        ...(nativeResultExpiresAt !== undefined && { nativeResultExpiresAt }),
        ...(retainedResult !== undefined && { settledResult: retainedResult })
    };
    const isChanged =
        current.nativeResultExpiresAt !== nativeResultExpiresAt || JSON.stringify(current.settledResult) !== JSON.stringify(retainedResult);
    return { entry: isChanged ? refreshed : current, changed: isChanged };
}

function isNoAdmissionResult(value: unknown, toolName?: string): boolean {
    const parsed = CallToolResultSchema.safeParse(value);
    const command = commandResultSchema.safeParse(parsed.success ? parsed.data.structuredContent : undefined);
    return (
        command.success &&
        (toolName === undefined || command.data.commandId === toolName) &&
        command.data.status === "startup_failure" &&
        command.data.cleanupVerified === true
    );
}

/**
Whether a native terminal result could not prove clean settlement. An
uncertain settlement keeps its no-replay fence indefinitely.
*/
function isUncertainCommandResult(toolName: string, value: unknown): boolean {
    const envelope = CallToolResultSchema.safeParse(value);
    const result = commandResultSchema.safeParse(envelope.success ? envelope.data.structuredContent : undefined);
    if (
        !result.success ||
        result.data.commandId !== toolName ||
        result.data.cleanupVerified !== true ||
        result.data.status === "running" ||
        result.data.status === "settled"
    )
        return true;
    const hasNoProcessLaunchProof =
        envelope.success &&
        envelope.data.isError === true &&
        envelope.data._meta?.[COMMAND_NO_PROCESS_LAUNCH_META] === true &&
        result.data.exitCode === null &&
        result.data.workspaceMayHaveChanged === false &&
        result.data.settledAt !== undefined;
    return result.data.status === "infrastructure_error" && !hasNoProcessLaunchProof;
}

function normalizeHostedCommandEntry(entry: z.infer<typeof persistedHostedCommandEntrySchema>): DurableHostedCommandEntry {
    if (entry.nativeResultExpiresAt !== undefined && entry.resultExpiresAt !== undefined && entry.nativeResultExpiresAt !== entry.resultExpiresAt) {
        throw new Error("Hosted command result expiry changed across persisted formats.");
    }
    const resultExpiresAt = entry.nativeResultExpiresAt ?? entry.resultExpiresAt;
    const hasResult = entry.settledResult !== undefined;
    const isBoundResult = hasResult && terminalHostedResult(entry.settledResult, entry.toolName, entry.taskId) !== undefined;
    const isResultUncertain = hasResult && (!isBoundResult || isUncertainCommandResult(entry.toolName, entry.settledResult));
    const isResultNotAdmitted = isBoundResult && isNoAdmissionResult(entry.settledResult, entry.toolName);
    if (!isResultUncertain && entry.settledResult !== undefined && entry.uncertain === true) {
        throw new Error("Hosted command settlement uncertainty changed.");
    }
    if (!isResultNotAdmitted && entry.settledResult !== undefined && entry.notAdmitted === true) {
        throw new Error("Hosted command admission disposition changed.");
    }
    const isWorkingUncertaintyFence = entry.status === "working" && entry.settledResult === undefined && resultExpiresAt !== undefined;
    const { resultExpiresAt: _previousResultExpiresAt, ...currentFields } = entry;
    return hostedCommandEntrySchema.parse({
        ...currentFields,
        requestDigest: entry.requestDigest ?? entry.key,
        ...(entry.requestDigest === undefined && { legacyDigestKey: true }),
        ...(resultExpiresAt !== undefined && { nativeResultExpiresAt: resultExpiresAt }),
        ...((entry.uncertain === true || isResultUncertain || isWorkingUncertaintyFence) && { uncertain: true }),
        ...((entry.notAdmitted === true || isResultNotAdmitted) && { notAdmitted: true })
    });
}

/**
Only a terminal Commands payload belonging to this exact native execution can
be retained, delivered or credited. Older native results omit executionId;
when supplied, it is independently authoritative and must match the binding.
*/
function terminalHostedResult(value: unknown, toolName: string, taskId: string): JsonRecord | undefined {
    const envelope = CallToolResultSchema.safeParse(value);
    const related = envelope.success ? envelope.data._meta?.[RELATED_TASK_META_KEY] : undefined;
    const command = readBoundCommandResult(envelope.success ? envelope.data.structuredContent : undefined, toolName, taskId);
    const hasMatchingRelatedTask = related === undefined || related.taskId === taskId;
    return hasMatchingRelatedTask && command !== null && envelope.success && command.status !== "running" && command.status !== "settled"
        ? (envelope.data as JsonRecord)
        : undefined;
}

function cachedSettledResult(entry: DurableHostedCommandEntry): JsonRecord | undefined {
    return entry.nativeResultExpiresAt !== undefined && entry.nativeResultExpiresAt <= Date.now()
        ? undefined
        : terminalHostedResult(entry.settledResult, entry.toolName, entry.taskId);
}

function persistedHostedCommandEntry(entry: DurableHostedCommandEntry, now: number): z.infer<typeof persistedHostedCommandEntrySchema> {
    const resultExpiresAt = entry.nativeResultExpiresAt ?? entry.resultExpiresAt;
    const settledResult =
        entry.settledResult !== undefined && (resultExpiresAt === undefined || resultExpiresAt > now) && cachedSettledResult(entry) !== undefined
            ? entry.settledResult
            : undefined;
    const status =
        entry.status === "settled" &&
        (entry.uncertain === true ? settledResult === undefined : settledResult === undefined && resultExpiresAt === undefined)
            ? "working"
            : entry.status;
    return persistedHostedCommandEntrySchema.parse({
        key: entry.key,
        ...(entry.legacyDigestKey !== true && { requestDigest: entry.requestDigest }),
        owner: entry.owner,
        toolName: entry.toolName,
        taskId: entry.taskId,
        ...(entry.submissionId !== undefined && { submissionId: entry.submissionId }),
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        status,
        ...(entry.preparationOwner !== undefined && { preparationOwner: entry.preparationOwner }),
        ...(entry.goalAdmission !== undefined && { goalAdmission: entry.goalAdmission }),
        ...(resultExpiresAt !== undefined && { resultExpiresAt }),
        ...(settledResult !== undefined && { settledResult })
    });
}

function isRetained(entry: DurableHostedCommandEntry, now: number): boolean {
    if (entry.status === "preparing" || entry.status === "creating" || entry.status === "working" || entry.expiresAt > now) return true;
    // An uncertain settlement must not become permission to replay the
    // original submission merely because a retention timer ran.
    return entry.uncertain === true;
}

/**
Archived fences are not a claim of successful execution or safe cleanup. They
have an expired native result deadline and expired submission binding, so no
live response is still retained. Keep their exact identity indefinitely, but
count them separately from new admissions. The native Commands workspace
recovery guard independently refuses any physical execution with uncertain
cleanup. A missing native deadline cannot qualify an archive record.
*/
function isArchivedUncertainFence(entry: DurableHostedCommandEntry, now: number): boolean {
    return entry.uncertain === true && entry.expiresAt <= now && entry.nativeResultExpiresAt !== undefined && entry.nativeResultExpiresAt <= now;
}

/**
Where one Commands backend keeps its index.
*/
export function hostedCommandIndexFile(environment: NodeJS.ProcessEnv, backend: string): string {
    const scope = createHash("sha256").update(backend).digest("hex").slice(0, 24);
    return path.join(autodevRunDirectory(environment), HOSTED_INDEX_DIRECTORY, `${scope}.json`);
}

/**
What an index holds against its limits.
*/
export interface HostedCommandIndexUsage {
    /**
    Submissions that have not ended, as far as the index knows.
    */
    readonly inProgress: number;
    /**
    Submissions that ended without a proven outcome and still count.
    */
    readonly uncertain: number;
    /**
    When the first of the uncertain ones stops counting, if that is known.
    */
    readonly uncertainReleasedAt: number | null;
    readonly bindings: number;
    readonly isFull: boolean;
}

function hostedCommandIndexUsage(entries: readonly DurableHostedCommandEntry[], now: number): HostedCommandIndexUsage {
    const unresolved = entries.filter((entry) => !isVerifiedHostedCommandSettlement(entry) && !isArchivedUncertainFence(entry, now));
    const uncertain = unresolved.filter((entry) => entry.uncertain === true);
    const releases = uncertain.flatMap(({ expiresAt, nativeResultExpiresAt }) =>
        nativeResultExpiresAt === undefined ? [] : [Math.max(expiresAt, nativeResultExpiresAt)]
    );
    return {
        inProgress: unresolved.length - uncertain.length,
        uncertain: uncertain.length,
        uncertainReleasedAt: releases.length > 0 ? Math.min(...releases) : null,
        bindings: entries.length,
        isFull: unresolved.length >= HOSTED_INDEX_MAX_ACTIVE_ENTRIES || entries.length >= HOSTED_INDEX_MAX_BINDINGS
    };
}

/**
How full an index is, in words an agent or operator can act on.
*/
export function describeHostedCommandIndexUsage({ inProgress, uncertain, uncertainReleasedAt, bindings }: HostedCommandIndexUsage): string {
    const release = uncertainReleasedAt === null ? "" : `, the first of which stops counting at ${new Date(uncertainReleasedAt).toISOString()}`;
    return (
        `${String(inProgress + uncertain)} of ${String(HOSTED_INDEX_MAX_ACTIVE_ENTRIES)} unresolved submissions ` +
        `(${String(inProgress)} in progress, ${String(uncertain)} with an unknown outcome${release}) and ` +
        `${String(bindings)} of ${String(HOSTED_INDEX_MAX_BINDINGS)} submission keys`
    );
}

function readHostedCommandEntries(file: string): Map<string, DurableHostedCommandEntry> {
    const result = new Map<string, DurableHostedCommandEntry>();
    const raw = privateRead(file, HOSTED_INDEX_MAX_BYTES);
    if (!raw) {
        if (lstatSync(file, { throwIfNoEntry: false })) throw new Error("Hosted command recovery index is empty.");
        return result;
    }
    const entries = hostedCommandEntriesSchema.parse(JSON.parse(raw)).map(normalizeHostedCommandEntry);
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
Every index under these run directories, null for one that cannot be read.
Reading creates and changes nothing.
*/
export function inspectHostedCommandIndexes(runDirectories: readonly string[]): readonly (HostedCommandIndexUsage | null)[] {
    const directories = runDirectories
        .map((directory) => path.join(directory, HOSTED_INDEX_DIRECTORY))
        .filter((directory) => lstatSync(directory, { throwIfNoEntry: false }));
    // Two configured state roots can be the same directory.
    const physical = new Set(directories.map((directory) => realpathSync(directory)));
    return Array.from(physical).flatMap((directory) => {
        assertPrivateDirectory(directory);
        const files = readdirSync(directory).filter((name) => name.endsWith(".json"));
        return files.map((name) => {
            try {
                const entries = readHostedCommandEntries(path.join(directory, name));
                return hostedCommandIndexUsage(entries.values().toArray(), Date.now());
            } catch {
                return null;
            }
        });
    });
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
        const usage = hostedCommandIndexUsage(live, now);
        if (live.length > HOSTED_INDEX_MAX_BINDINGS) {
            throw new Error("Hosted command recovery durable binding capacity reached; operator reconciliation is required. No binding was removed.");
        }
        if (usage.inProgress + usage.uncertain > HOSTED_INDEX_MAX_ACTIVE_ENTRIES) {
            // The refused submission is in these entries, so describe the index without it.
            const held = hostedCommandIndexUsage(readHostedCommandEntries(this.file).values().toArray(), now);
            throw new Error(
                `Hosted command recovery retention capacity reached: ${describeHostedCommandIndexUsage(held)}. ` +
                    "Nothing was started. Collect or cancel a command that is in progress, then submit this one again."
            );
        }
        const content = JSON.stringify(hostedCommandEntriesSchema.parse(live.map((entry) => persistedHostedCommandEntry(entry, now))));
        if (Buffer.byteLength(content, "utf8") > HOSTED_INDEX_MAX_BYTES) throw new Error("Hosted command recovery index capacity reached.");
        privateWrite(this.file, content);
    }

    private mutate(didChange: (entries: Map<string, DurableHostedCommandEntry>) => boolean): void {
        const lease = tryAcquireDirectoryLease(path.dirname(this.file), "exclusive");
        if (lease === null) throw new Error("Hosted command recovery index is busy; retry the same request.");
        try {
            const entries = this.read();
            if (didChange(entries)) this.write(entries);
        } finally {
            closeSync(lease);
        }
    }

    /**
    A settled binding whose native result body cannot currently be read.

    Preserve the durable settlement and its disposition. A missing or
    unreadable body does not prove expiry or permit the same key to run again.
    */
    private settledWithoutResult(entry: DurableHostedCommandEntry): HostedNativeRecoveryOutcome {
        // The durable binding records that a terminal native result was
        // observed. A bounded previous-release copy remains usable only until
        // the deadline published by the native owner.
        const result = cachedSettledResult(entry);
        return { status: "settled", entry, ...(result && { result }) };
    }

    private expiredResultOutcome(
        entry: DurableHostedCommandEntry,
        expiresAt = entry.nativeResultExpiresAt,
        task?: Task
    ): HostedNativeRecoveryOutcome | null {
        if (expiresAt === undefined || expiresAt > Date.now()) return null;
        const settled = this.settle(entry, {
            ...(entry.uncertain && { uncertain: true }),
            ...(entry.notAdmitted && { notAdmitted: true }),
            resultExpiresAt: expiresAt
        });
        return { status: "expired", entry: settled, ...(task && { task }), expiresAt };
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
        if (current.status === "settled") return this.reconcileSettled(current, recovery);
        // Expired native evidence cannot prove that admission never happened.
        if (current.status !== "preparing" || native?.expired) return { status: "unavailable" };
        if (native?.notAdmitted !== true && isRecordedProcessAlive(preparationOwner.pid, preparationOwner.start)) {
            return { status: "unavailable" };
        }
        if (native && (!native.notAdmitted || !isTerminal(native.task.status) || !isNoAdmissionResult(native.result, entry.toolName))) {
            throw new Error("Unexpected admitted native task in hosted preparation phase.");
        }
        if (
            native &&
            (native.task.taskId !== submissionId.replaceAll("-", "") || !terminalHostedResult(native.result, entry.toolName, native.task.taskId))
        ) {
            return { status: "unavailable" };
        }
        const result = native?.result ?? commandNotAdmittedResult(entry.toolName, new Date().toISOString());
        const settled = this.settlePreparation(
            entry,
            typeof native?.expiresAt === "number" ? { result, resultExpiresAt: native.expiresAt } : { result }
        );
        await this.acknowledgeSettlement(settled, recovery);
        return {
            status: "settled",
            entry: settled,
            ...(native?.task && { task: native.task }),
            result
        };
    }

    private async reconcileSettled(entry: DurableHostedCommandEntry, recovery: NativeHostedRecovery): Promise<HostedNativeRecoveryOutcome> {
        const knownExpiry = this.expiredResultOutcome(entry);
        if (knownExpiry) return knownExpiry;
        if (!entry.submissionId) return this.settledWithoutResult(entry);
        let native: Awaited<ReturnType<NativeHostedRecovery["recoverHostedTask"]>>;
        try {
            native = await recovery.recoverHostedTask(entry.submissionId, entry.toolName);
        } catch {
            // A failed read proves nothing about the result. It never becomes
            // an expiry, and the binding stays the fence against a replay.
            return this.expiredResultOutcome(entry) ?? this.settledWithoutResult(entry);
        }
        if (!native) {
            // The native record is gone. Only the deadline the native owner
            // published proves that its terminal result expired; a missing or
            // foreign record proves nothing on its own.
            return this.expiredResultOutcome(entry) ?? this.settledWithoutResult(entry);
        }
        const nativeCreatedAt = Date.parse(native.task.createdAt);
        if (native.task.taskId !== entry.taskId || (entry.notAdmitted === true ? native.notAdmitted !== true : nativeCreatedAt !== entry.createdAt)) {
            throw new Error("Hosted native recovery receipt changed.");
        }
        if (!isTerminal(native.task.status)) return this.settledWithoutResult(entry);
        if (native.expired) {
            const deadline = native.expiresAt ?? entry.nativeResultExpiresAt;
            return this.expiredResultOutcome(entry, deadline, native.task) ?? this.settledWithoutResult(entry);
        }
        if (native.admissionPending) return this.settledWithoutResult(entry);
        const nativeResult = terminalHostedResult(native.result, entry.toolName, entry.taskId);
        if (nativeResult === undefined) return this.expiredResultOutcome(entry) ?? this.settledWithoutResult(entry);
        const settled = this.settle(entry, {
            ...(entry.uncertain && { uncertain: true }),
            ...(entry.notAdmitted && { notAdmitted: true }),
            result: nativeResult,
            ...(native.expiresAt !== undefined && { resultExpiresAt: native.expiresAt })
        });
        await this.acknowledgeSettlement(settled, recovery);
        return {
            status: "settled",
            entry: settled,
            task: native.task,
            result: nativeResult
        };
    }

    /**
    Settle a registered native task and retain its exact terminal payload in
    the previous-release wire format through the native owner's expiry.
    */
    private async reconcileRegisteredTask(
        entry: DurableHostedCommandEntry,
        task: Task,
        native: NonNullable<Awaited<ReturnType<NativeHostedRecovery["recoverHostedTask"]>>>,
        recovery: NativeHostedRecovery
    ): Promise<HostedNativeRecoveryOutcome> {
        if (!isTerminal(task.status)) return { status: "working", entry, task };
        if (native.expired) {
            const expiresAt = native.expiresAt;
            if (expiresAt === undefined || expiresAt > Date.now()) return { status: "unavailable" };
            const settled = this.settle(entry, {
                ...(native.notAdmitted === true ? { notAdmitted: true } : { uncertain: true }),
                resultExpiresAt: expiresAt
            });
            return { status: "expired", entry: settled, task, expiresAt };
        }
        const result = terminalHostedResult(native.result, entry.toolName, entry.taskId);
        if (result === undefined) return { status: "unavailable" };
        const settled = this.settle(entry, {
            uncertain: isUncertainCommandResult(entry.toolName, result),
            ...(native.notAdmitted && { notAdmitted: true }),
            result,
            ...(native.expiresAt !== undefined && { resultExpiresAt: native.expiresAt })
        });
        await this.acknowledgeSettlement(settled, recovery);
        return { status: "settled", entry: settled, task, result };
    }

    read(): Map<string, DurableHostedCommandEntry> {
        return readHostedCommandEntries(this.file);
    }

    /**
    Bind a caller's explicit submission identity to its canonical request.
    The same key may only resolve to this exact request, owner and command.
    */
    lookupSubmission(key: string, requestDigest: string, owner: string, toolName: string): DurableHostedCommandEntry | undefined {
        const entries = this.read();
        const existing = entries.get(key);
        let matched = existing;
        if (existing) {
            if (existing.owner !== owner || existing.toolName !== toolName || existing.requestDigest !== requestDigest) {
                throw new Error("Command submission key is already bound to a different request.");
            }
        } else {
            const legacy = entries.get(requestDigest);
            if (key !== requestDigest && legacy?.legacyDigestKey === true) {
                if (
                    legacy.key !== requestDigest ||
                    legacy.requestDigest !== requestDigest ||
                    legacy.owner !== owner ||
                    legacy.toolName !== toolName
                ) {
                    throw new Error("Legacy command submission digest is bound to a different owner or command.");
                }

                this.mutate((currentEntries) => {
                    const current = currentEntries.get(key);
                    if (current) {
                        if (current.owner !== owner || current.toolName !== toolName || current.requestDigest !== requestDigest) {
                            throw new Error("Command submission key is already bound to a different request.");
                        }
                        matched = current;
                        return false;
                    }

                    const currentLegacy = currentEntries.get(requestDigest);
                    if (!currentLegacy || currentLegacy.legacyDigestKey !== true) return false;
                    if (
                        currentLegacy.key !== requestDigest ||
                        currentLegacy.requestDigest !== requestDigest ||
                        currentLegacy.owner !== owner ||
                        currentLegacy.toolName !== toolName
                    ) {
                        throw new Error("Legacy command submission digest is bound to a different owner or command.");
                    }
                    const { legacyDigestKey: _legacyDigestKey, ...legacyEntry } = currentLegacy;
                    matched = { ...legacyEntry, key, requestDigest };
                    currentEntries.delete(requestDigest);
                    currentEntries.set(key, matched);
                    return true;
                });
            }
        }
        return matched;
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
    settlePreparation(
        entry: DurableHostedCommandEntry,
        flags: Pick<HostedSettlementFlags, "result" | "resultExpiresAt"> = {}
    ): DurableHostedCommandEntry {
        const submissionId = entry.submissionId;
        if (!submissionId || entry.status !== "preparing") throw new Error("Invalid hosted preparation settlement.");
        if (
            flags.result !== undefined &&
            (!isNoAdmissionResult(flags.result, entry.toolName) ||
                !terminalHostedResult(flags.result, entry.toolName, submissionId.replaceAll("-", "")))
        ) {
            throw new Error("Invalid hosted preparation settlement result.");
        }
        const now = Date.now();
        let settled: DurableHostedCommandEntry = {
            ...entry,
            taskId: submissionId.replaceAll("-", ""),
            status: "settled",
            notAdmitted: true,
            expiresAt: now + HOSTED_SUBMISSION_RETENTION_MS,
            settledResult: flags.result ?? commandNotAdmittedResult(entry.toolName, new Date(now).toISOString()),
            ...(flags.resultExpiresAt !== undefined && { nativeResultExpiresAt: flags.resultExpiresAt })
        };
        this.mutate((entries) => {
            const current = entries.get(entry.key);
            if (!current || !isSameSubmission(current, entry)) throw new Error("Hosted preparation identity changed.");
            if (current.status === "settled" && current.notAdmitted === true) {
                const refreshed = refreshSettledEntry(current, flags, false, true, Date.now());
                settled = refreshed.entry;
                if (!refreshed.changed) return false;
                entries.set(current.key, refreshed.entry);
                return true;
            }
            if (current.status !== "preparing") throw new Error("Hosted preparation identity changed.");
            entries.set(entry.key, settled);
            return true;
        });
        return settled;
    }

    /**
    Release the native record of a settlement this index now holds.

    Only an outcome whose exact result the index retained may release its
    native record: an uncertain settlement keeps its native proof. A failed
    acknowledgement never changes the receipt; the next reconciliation
    retries it.
    */
    async acknowledgeSettlement(entry: DurableHostedCommandEntry, recovery: NativeHostedRecovery): Promise<void> {
        if (!entry.submissionId || !isVerifiedHostedCommandSettlement(entry) || cachedSettledResult(entry) === undefined) return;
        try {
            await recovery.acknowledgeHostedSettlement(entry.submissionId, entry.toolName);
        } catch {
            // The acknowledgement is retried by the next reconciliation.
        }
    }

    /**
    Return a valid retained terminal result for this exact settled binding.
    */
    retainedResult(expected: DurableHostedCommandEntry): JsonRecord | undefined {
        const entry = this.read().get(expected.key);
        return entry && isSameSubmission(entry, expected) && entry.status === "settled" ? cachedSettledResult(entry) : undefined;
    }

    /**
    Reconcile a submission binding against its authoritative native task store
    record and retain a prior-release-compatible copy through the native expiry.
    */
    async reconcileNative(expected: DurableHostedCommandEntry, recovery: NativeHostedRecovery): Promise<HostedNativeRecoveryOutcome> {
        const entry = this.read().get(expected.key);
        if (!entry || !isSameSubmission(entry, expected)) return { status: "unavailable" };
        if (entry.status === "preparing") return this.reconcilePreparation(entry, recovery);
        if (entry.status === "settled") return this.reconcileSettled(entry, recovery);
        if (entry.status === "working" && entry.nativeResultExpiresAt !== undefined && entry.nativeResultExpiresAt <= Date.now()) {
            return { status: "expired", entry, expiresAt: entry.nativeResultExpiresAt };
        }
        if (!entry.submissionId || (entry.status !== "creating" && entry.status !== "working")) return { status: "unavailable" };

        let native: Awaited<ReturnType<NativeHostedRecovery["recoverHostedTask"]>>;
        try {
            native = await recovery.recoverHostedTask(entry.submissionId, entry.toolName);
        } catch {
            return { status: "unavailable" };
        }
        const current = this.read().get(entry.key);
        if (!current || !isSameSubmission(current, entry)) return { status: "unavailable" };
        if (current.status === "settled") return this.reconcileSettled(current, recovery);
        if (current.status !== "creating" && current.status !== "working") return { status: "unavailable" };
        if (!native || native.admissionPending) return { status: "unavailable" };

        const task = native.task;
        const createdAt = Date.parse(task.createdAt);
        if (!Number.isFinite(createdAt) || task.taskId !== entry.submissionId.replaceAll("-", "")) {
            throw new Error("Hosted native recovery identity mismatch.");
        }
        if (current.status === "creating") {
            // Match normal native registration: preserve the admitted deadline
            // while expressing its binding expiry relative to the native task clock.
            const expiresAt = current.expiresAt - current.createdAt + createdAt;
            const registered = this.upsert({ ...current, taskId: task.taskId, createdAt, expiresAt, status: "working" });
            if (registered.status === "settled") return this.reconcileSettled(registered, recovery);
            return this.reconcileRegisteredTask(registered, task, native, recovery);
        }
        if (current.taskId !== task.taskId || current.createdAt !== createdAt) {
            throw new Error("Hosted native recovery receipt changed.");
        }
        return this.reconcileRegisteredTask(current, task, native, recovery);
    }
    settle(expected: DurableHostedCommandEntry, flags: HostedSettlementFlags = {}): DurableHostedCommandEntry {
        if (flags.result !== undefined && terminalHostedResult(flags.result, expected.toolName, expected.taskId) === undefined) {
            throw new Error("Hosted terminal result does not match the native execution.");
        }
        const isUncertaintyRequested = flags.uncertain === true;
        const isNotAdmissionRequested = flags.notAdmitted === true;
        let settled: DurableHostedCommandEntry | undefined;
        this.mutate((entries) => {
            const current = entries.get(expected.key);
            if (!current || !isSameSubmission(current, expected) || current.taskId !== expected.taskId || current.createdAt !== expected.createdAt) {
                throw new Error("Hosted settlement identity changed.");
            }
            if (current.status === "settled") {
                const isUncertain = isUncertaintyRequested || (flags.result === undefined && current.uncertain === true);
                const isNotAdmitted = isNotAdmissionRequested || (flags.result === undefined && current.notAdmitted === true);
                const refreshed = refreshSettledEntry(current, flags, isUncertain, isNotAdmitted, Date.now());
                settled = refreshed.entry;
                if (!refreshed.changed) return false;
                entries.set(current.key, refreshed.entry);
                return true;
            }
            if (current.status !== "working") throw new Error("Hosted settlement has no registered native task.");
            if (flags.result === undefined && flags.resultExpiresAt === undefined) {
                throw new Error("Hosted settlement requires a terminal result or published expiry.");
            }
            const isUncertain =
                isUncertaintyRequested || (flags.result === undefined && (current.uncertain === true || current.nativeResultExpiresAt !== undefined));
            const isNotAdmitted = isNotAdmissionRequested || (flags.result === undefined && current.notAdmitted === true);
            settled = {
                ...current,
                status: "settled",
                expiresAt: Date.now() + HOSTED_SUBMISSION_RETENTION_MS,
                ...(isUncertain && { uncertain: true }),
                ...(isNotAdmitted && { notAdmitted: true }),
                ...(flags.result !== undefined && { settledResult: flags.result }),
                ...(flags.resultExpiresAt !== undefined && { nativeResultExpiresAt: flags.resultExpiresAt })
            };
            entries.set(current.key, settled);
            return true;
        });
        if (!settled) throw new Error("Hosted settlement was not retained.");
        return settled;
    }
}
