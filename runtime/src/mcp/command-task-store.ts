/**
The Runtime Commands service's durable native MCP task store.

The SDK's in-memory store loses every task when its process dies. The
independently supervised Runtime Commands service instead keeps task records
in the Runtime's private run directory, scoped by role, workspace and MCP
session. Reconnecting frontends in one service process share the same store
and cancellation owner. After a service restart, a task that was still
running is reconciled as interrupted rather than answered with "not found":

- a task that was still running when its backend ended is reconciled as
  **failed**, with the reason. It is never reported as completed, and its
  command is never replayed;
- a task that had already finished keeps its result, so a client that
  reconnects can still collect it;
- a task is visible only to the session that created it, so one session can
  neither read nor cancel another session's command.

Records are written one file per task and replaced atomically, so a reader
never observes a half-written record, and every record is dropped once its
retention window passes.
*/
import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { type CreateTaskOptions, isTerminal, type TaskStore } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import { type Request, type RequestId, type Result, ResultSchema, type Task, TaskSchema } from "@modelcontextprotocol/sdk/types.js";
import { tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";

import { ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { isRecordedProcessAlive, readProcessStartIdentitySync } from "./command-process-tree.ts";

/**
The most tasks one scope may hold at once.
*/
const MAX_RETAINED_TASKS = 64;
const MAX_TERMINAL_RETENTION_MS = 15 * 60_000;
export const COMMAND_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/u;
/**
How many tasks one listing page returns.
*/
const PAGE_SIZE = 10;
const TASK_ID = /^[a-f0-9]{32}$/u;
export const SUBMISSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const HOSTED_NATIVE_REQUEST_ID_PREFIX = "autodev.commands.hosted:";

export function hostedNativeRequestId(submissionId: string): string {
    if (!SUBMISSION_ID.test(submissionId)) throw new Error("Invalid hosted submission identity.");
    return HOSTED_NATIVE_REQUEST_ID_PREFIX + submissionId;
}

function isHostedNativeRequestNamespace(id: unknown): id is string {
    return typeof id === "string" && id.startsWith(HOSTED_NATIVE_REQUEST_ID_PREFIX);
}

export function isHostedNativeRequestId(id: unknown): id is string {
    return isHostedNativeRequestNamespace(id) && SUBMISSION_ID.test(id.slice(HOSTED_NATIVE_REQUEST_ID_PREFIX.length));
}
const SERVICE_SESSION_ID_PATTERN = /^[a-f0-9]{64}$/u;
const MAX_TASK_RECORD_BYTES = 32 * 1024 * 1024;
/**
The temporary file a backend writes before it renames its record into place.
The capture group holds the writer's process id.
*/
const PENDING_RECORD_FILE = /^[a-f0-9]{32}\.json\.(\d+)\.\d+\.tmp$/u;
/**
The status a task that outlived its backend is reconciled to.
*/
const INTERRUPTED_TASK_STATUS_MESSAGE = "The command's backend process ended before the task completed.";
const HOSTED_PREPARATION_SESSION_KEY = "hosted-preparation";

/**
One task's durable record.
*/
interface TaskRecord {
    readonly task: Task;
    /**
  The session that owns the task. A record is never visible to another
  session, not even one serving the same scope.
  */
    readonly sessionKey: string;
    /**
  The process that created the task. A record whose owner is gone was
  interrupted, and is reconciled as failed rather than left running.
  */
    readonly ownerPid: number;
    readonly ownerStart?: string;
    readonly commandId?: string;
    readonly hostedSubmissionId?: string;
    /**
    Stable authenticated service session owning this private submission.
    */
    readonly hostedRecoveryOwner?: string;
    /**
    Private write-ahead reservation: no native task or subprocess admitted yet.
    */
    readonly admissionPending?: true;
    readonly result?: Result;
    readonly resultDeliveredAt?: number;
    /**
  When the record may be dropped, or null when it never expires.
  */
    readonly expiresAt: number | null;
}

export interface DurableCommandTaskStoreOptions {
    /**
  The private directory this scope's records live in. It is created when
  missing and is never shared with another role or workspace.
  */
    readonly directory: string;
    /**
    Stable native service session; the in-process gateway has no separate session binding.
    */
    readonly hostedRecoverySessionId?: string;
    /**
  Start identity captured by the trusted service owner before listening.
  `null` means observation was unavailable, not that a former owner is gone.
  Standalone stores observe their own process when no capture is supplied.
  */
    readonly ownerStart?: string | null;
    /**
  Re-check the installed catalogue and the session's grant before every
  lifecycle operation.
  */
    readonly authorize: () => void;
    /**
  Abort a running command and wait for it to settle. A cancelled task must
  not be reported as finished while its process is still running, or a
  second command could start against the same workspace.
  */
    readonly cancel?: (taskId: string) => Promise<void>;
    /**
  Notified whenever the store itself transitions a task (for example,
  `interrupt`) so listeners such as the gateway backend pool release pins.
  */
    readonly onStatusChange?: (task: Task) => void;
    /**
  The most tasks this scope may hold at once.
  */
    readonly maxTasks?: number;
}

export function observeCurrentOwnerStart(): string | null {
    try {
        return readProcessStartIdentitySync(process.pid);
    } catch {
        // An unavailable observation cannot establish a different owner.
        return null;
    }
}

function readRecord(value: unknown): TaskRecord | null {
    if (typeof value !== "object" || value === null) return null;
    const record = value as Partial<TaskRecord>;
    if (
        typeof record.sessionKey !== "string" ||
        typeof record.ownerPid !== "number" ||
        !Number.isSafeInteger(record.ownerPid) ||
        record.ownerPid <= 0
    )
        return null;
    const parsedTask = TaskSchema.safeParse(record.task);
    if (!parsedTask.success || !TASK_ID.test(parsedTask.data.taskId)) return null;
    const task = parsedTask.data;
    if (
        record.hostedSubmissionId !== undefined &&
        (!SUBMISSION_ID.test(record.hostedSubmissionId) || record.hostedSubmissionId.replaceAll("-", "") !== task.taskId)
    )
        return null;
    if (
        record.hostedRecoveryOwner !== undefined &&
        (!record.hostedSubmissionId ||
            typeof record.hostedRecoveryOwner !== "string" ||
            !record.hostedRecoveryOwner.startsWith("session:") ||
            !SERVICE_SESSION_ID_PATTERN.test(record.hostedRecoveryOwner.slice("session:".length)) ||
            (record.sessionKey !== HOSTED_PREPARATION_SESSION_KEY && record.sessionKey !== record.hostedRecoveryOwner))
    )
        return null;
    if (record.result !== undefined && !ResultSchema.safeParse(record.result).success) return null;
    if (
        record.admissionPending !== undefined &&
        (record.admissionPending !== true ||
            !record.hostedSubmissionId ||
            !record.commandId ||
            task.status !== "working" ||
            record.result !== undefined ||
            record.resultDeliveredAt !== undefined)
    )
        return null;
    return {
        task,
        sessionKey: record.sessionKey,
        ownerPid: record.ownerPid,
        ...(typeof record.ownerStart === "string" && record.ownerStart.length > 0 && { ownerStart: record.ownerStart }),
        ...(typeof record.commandId === "string" && COMMAND_ID_PATTERN.test(record.commandId) && { commandId: record.commandId }),
        ...(record.hostedSubmissionId !== undefined && { hostedSubmissionId: record.hostedSubmissionId }),
        ...(record.hostedRecoveryOwner !== undefined && { hostedRecoveryOwner: record.hostedRecoveryOwner }),
        ...(record.admissionPending === true && { admissionPending: true }),
        ...(record.result !== undefined && { result: record.result }),
        ...(typeof record.resultDeliveredAt === "number" &&
            Number.isFinite(record.resultDeliveredAt) && { resultDeliveredAt: record.resultDeliveredAt }),
        expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : null
    };
}

/**
The order records are listed in: oldest first.
*/
const TASK_ORDER = new Intl.Collator();

/**
The result an interrupted task reports.

It is an ordinary tool result that says what happened. The command's own
output is not reconstructed: the outcome of an interrupted command is
unknown, and is reported as unknown.
*/
function interruptedResult(taskId: string, commandId?: string): Result {
    const message = `Command task ${taskId} was interrupted before it produced a result; its outcome is unknown and the command was not replayed.`;
    return {
        content: [
            {
                type: "text",
                text: message
            }
        ],
        ...(commandId &&
            COMMAND_ID_PATTERN.test(commandId) && {
                structuredContent: {
                    commandId,
                    status: "infrastructure_error",
                    exitCode: null,
                    durationMs: 0,
                    stdout: "",
                    stderr: message,
                    outputTruncated: false
                }
            }),
        isError: true
    };
}

/**
A reservation was never promoted to a native task. No child could start.
*/
export function commandNotAdmittedResult(commandId: string, observedAt: string): Result {
    const message = "The original command submission ended before native task admission; no command was started.";
    return {
        content: [{ type: "text", text: message }],
        isError: true,
        structuredContent: {
            commandId,
            status: "startup_failure",
            exitCode: null,
            durationMs: 0,
            stdout: "",
            stderr: message,
            outputTruncated: false,
            cleanupVerified: true,
            workspaceMayHaveChanged: false,
            settledAt: observedAt
        }
    };
}

function cancelledResult(commandId: string, task: Task): Result {
    return {
        content: [{ type: "text", text: "The original command subscription was cancelled after verified settlement." }],
        isError: true,
        structuredContent: {
            commandId,
            status: "cancelled",
            exitCode: null,
            durationMs: Math.max(0, Date.parse(task.lastUpdatedAt) - Date.parse(task.createdAt)),
            stdout: "",
            stderr: "",
            outputTruncated: false,
            cleanupVerified: true,
            settledAt: task.lastUpdatedAt
        }
    };
}

function isExpired(record: TaskRecord): boolean {
    return record.expiresAt !== null && record.expiresAt <= Date.now();
}

function terminalExpiry(ttl: number | null): number | null {
    if (ttl === null) return null;
    return Date.now() + Math.min(ttl, MAX_TERMINAL_RETENTION_MS);
}

/**
Run a store operation and report its failure as a rejection.

The store is synchronous on disk. The SDK's contract is a promise, and a
refused or missing task must reject rather than throw at the call site.
*/
function asPromise<T>(operation: () => T): Promise<T> {
    try {
        return Promise.resolve(operation());
    } catch (error) {
        return Promise.reject(error);
    }
}

export class DurableCommandTaskStore implements TaskStore {
    private readonly directory: string;
    private readonly authorize: () => void;
    private readonly cancel: ((taskId: string) => Promise<void>) | undefined;
    private readonly onStatusChange: ((task: Task) => void) | undefined;
    private readonly maxTasks: number;
    private readonly ownerStart: string | null;
    // A sibling backend may read durable records, but only this store's
    // own invocations may publish results or acknowledge cancellation.
    // True means the caller explicitly requested a native task. Implicit
    // SDK tasks used for synchronous calls remain bound to their RPC.
    private readonly ownedTasks = new Map<string, boolean>();
    // Populated only by the trusted in-process gateway, never client metadata.
    private readonly hostedSubmissions = new Map<RequestId, string>();
    private readonly hostedRecoveryOwner: string | undefined;
    private readonly ownedPreparations = new Set<string>();
    private readonly pendingCancellations = new Map<string, Promise<void>>();

    constructor(options: DurableCommandTaskStoreOptions) {
        this.directory = path.resolve(options.directory);
        this.ownerStart = options.ownerStart === undefined ? observeCurrentOwnerStart() : options.ownerStart;
        if (options.hostedRecoverySessionId !== undefined && !SERVICE_SESSION_ID_PATTERN.test(options.hostedRecoverySessionId)) {
            throw new Error("Invalid Commands service recovery session.");
        }
        this.hostedRecoveryOwner = options.hostedRecoverySessionId === undefined ? undefined : this.sessionKey(options.hostedRecoverySessionId);
        this.authorize = options.authorize;
        this.cancel = options.cancel;
        this.onStatusChange = options.onStatusChange;
        this.maxTasks = options.maxTasks ?? MAX_RETAINED_TASKS;
        ensurePrivateDirectory(this.directory);
        this.reconcile();
    }

    private notifyTerminal(task: Task): void {
        try {
            this.onStatusChange?.(task);
        } catch {
            // Notification is best effort; disk state is already durable.
        }
    }

    /**
  The key one session's tasks are bound to.

  A session that presents no identifier gets its own key, so the sole stdio
  session is never confused with a session that happens to be named
  "stdio".
  */
    private sessionKey(sessionId?: string): string {
        return sessionId === undefined ? "stdio" : `session:${sessionId}`;
    }

    private recordPath(taskId: string): string {
        if (!TASK_ID.test(taskId)) throw new Error("Invalid command task ID.");
        return path.join(this.directory, `${taskId}.json`);
    }

    private read(file: string): TaskRecord | null {
        const raw = privateRead(file, MAX_TASK_RECORD_BYTES);
        if (!raw) {
            if (!lstatSync(file, { throwIfNoEntry: false })) return null;
            throw new Error("Command task recovery record is empty.");
        }
        const record = readRecord(JSON.parse(raw));
        if (!record || this.recordPath(record.task.taskId) !== file) throw new Error("Command task recovery record is invalid.");
        return record;
    }

    /**
  Replace a record in one atomic step via the shared Data helper, so a
  concurrent reader sees either the previous record or the new one, never a
  partial write.
  */
    private write(record: TaskRecord): void {
        const file = this.recordPath(record.task.taskId);
        const content = JSON.stringify(record);
        if (Buffer.byteLength(content, "utf8") > MAX_TASK_RECORD_BYTES) throw new Error("Command task record exceeds recovery capacity.");
        privateWrite(file, content);
    }

    /**
  Every live record of this scope, oldest first.

  Expired records are dropped as they are found, so the directory stays
  bounded by the retention limit without a separate sweeper.
  */
    private records(): TaskRecord[] {
        const entries = readdirSync(this.directory);
        const records: TaskRecord[] = [];
        for (const entry of entries) {
            const taskId = entry.slice(0, -5);
            if (!entry.endsWith(".json") || !TASK_ID.test(taskId)) continue;
            const file = this.recordPath(taskId);
            const record = this.read(file);
            if (!record) continue;
            if (isExpired(record)) {
                rmSync(file, { force: true });
                this.ownedTasks.delete(taskId);
                continue;
            }
            const current = this.reconcileRecord(record);
            if (current) records.push(current);
        }
        return records.sort(
            (left, right) => TASK_ORDER.compare(left.task.createdAt, right.task.createdAt) || TASK_ORDER.compare(left.task.taskId, right.task.taskId)
        );
    }

    /**
  The record one session may act on.

  A task belongs to the session that created it. Another session does not
  see it at all, which is what makes a task id a handle rather than a
  credential.
  */
    private find(taskId: string, sessionId?: string): TaskRecord | null {
        if (!TASK_ID.test(taskId)) return null;
        const file = this.recordPath(taskId);
        const record = this.read(file);
        if (!record || record.task.taskId !== taskId) return null;
        if (isExpired(record)) {
            rmSync(file, { force: true });
            this.ownedTasks.delete(taskId);
            return null;
        }
        if (record.admissionPending || record.sessionKey !== this.sessionKey(sessionId)) return null;
        return this.reconcileRecord(record);
    }

    /**
    Identify an expired terminal result for its exact task owner.
    */
    private expiredOwnedResult(taskId: string, sessionId?: string): number | null {
        if (!TASK_ID.test(taskId)) return null;
        const record = this.read(this.recordPath(taskId));
        if (
            !record ||
            record.task.taskId !== taskId ||
            record.admissionPending ||
            record.sessionKey !== this.sessionKey(sessionId) ||
            !isExpired(record) ||
            !isTerminal(record.task.status) ||
            record.result === undefined
        ) {
            return null;
        }
        return record.expiresAt;
    }

    /**
    Reconcile records a backend that is gone left behind without changing
    records owned by live sibling processes.
    */
    private reconcile(): void {
        // A backend that died between writing a record's replacement and
        // renaming it leaves the temporary file behind. It holds a result body,
        // so it is removed once its writer is gone rather than kept forever.
        try {
            for (const entry of readdirSync(this.directory)) {
                const writer = PENDING_RECORD_FILE.exec(entry);
                if (writer && !isRecordedProcessAlive(Number(writer[1]))) {
                    rmSync(path.join(this.directory, entry), { force: true });
                }
            }
        } catch {
            // An unreadable directory has no records to reconcile either.
        }
        this.records();
    }

    /**
    A sibling may exit after this store starts. Reconcile on observation as
    well as startup. Serialize recovery with other readers and re-read after
    the death observation: the owner may have published its result just
    before exiting. A dead backend is not proof of subprocess settlement;
    the independent command recovery guard still owns that decision.
    */
    private reconcileRecord(record: TaskRecord): TaskRecord | null {
        if (isTerminal(record.task.status) || this.isOwnerAlive(record)) return record;
        const file = this.recordPath(record.task.taskId);
        const lease = tryAcquireDirectoryLease(this.directory, "exclusive");
        if (lease === null) return record; // Another observer is reconciling; retry on the next read.
        try {
            const current = this.read(file);
            if (!current || current.task.taskId !== record.task.taskId || isExpired(current)) return null;
            if (isTerminal(current.task.status) || this.isOwnerAlive(current)) return current;
            const task: Task = {
                ...current.task,
                status: "failed",
                statusMessage: INTERRUPTED_TASK_STATUS_MESSAGE,
                lastUpdatedAt: new Date().toISOString()
            };
            const { admissionPending, ...admittedRecord } = current;
            const reconciled: TaskRecord = {
                ...admittedRecord,
                task: admissionPending ? { ...task, statusMessage: "Submission ended before native admission." } : task,
                result:
                    admissionPending && current.commandId
                        ? commandNotAdmittedResult(current.commandId, task.lastUpdatedAt)
                        : interruptedResult(task.taskId, current.commandId),
                expiresAt: terminalExpiry(task.ttl)
            };
            this.write(reconciled);
            return reconciled;
        } finally {
            closeSync(lease);
        }
    }

    private isOwnerAlive(record: TaskRecord): boolean {
        if (record.ownerPid === process.pid && this.ownerStart !== null && record.ownerStart !== undefined) {
            return record.ownerStart === this.ownerStart;
        }
        return isRecordedProcessAlive(record.ownerPid, record.ownerStart ?? null);
    }

    private assertOwner(taskId: string, record: TaskRecord): void {
        if (record.ownerPid !== process.pid || !this.ownedTasks.has(taskId)) throw new Error("Command task belongs to another backend.");
    }

    private ensureCapacity(): void {
        let current = this.records();
        if (current.length >= this.maxTasks) {
            // Evict the oldest already-delivered terminal record so routine short
            // commands (such as repeated git_status calls) do not exhaust task
            // retention capacity, while preserving active and uncollected tasks.
            const evictable = current
                .filter((entry) => isTerminal(entry.task.status) && entry.resultDeliveredAt !== undefined)
                .sort((a, b) => (a.resultDeliveredAt ?? 0) - (b.resultDeliveredAt ?? 0));
            for (const victim of evictable) {
                if (current.length < this.maxTasks) break;
                rmSync(this.recordPath(victim.task.taskId), { force: true });
                this.ownedTasks.delete(victim.task.taskId);
                current = current.filter((entry) => entry.task.taskId !== victim.task.taskId);
            }
        }
        if (current.length >= this.maxTasks) {
            throw new Error("Command task retention limit reached.");
        }
    }

    private resolveNativeTaskIdentity(requestId: RequestId, sessionId?: string) {
        const submissionId = this.hostedSubmissions.get(requestId);
        if (submissionId === undefined && this.hostedRecoveryOwner !== undefined && isHostedNativeRequestNamespace(requestId)) {
            throw new Error("Hosted command has no owned native registration.");
        }
        const taskId = submissionId?.replaceAll("-", "") ?? randomBytes(16).toString("hex");
        const reserved = this.read(this.recordPath(taskId));
        if (submissionId) {
            if (
                !this.ownedPreparations.has(submissionId) ||
                !reserved?.admissionPending ||
                reserved.hostedSubmissionId !== submissionId ||
                reserved.hostedRecoveryOwner !== this.hostedRecoveryOwner ||
                (this.hostedRecoveryOwner !== undefined && this.sessionKey(sessionId) !== this.hostedRecoveryOwner) ||
                reserved.ownerPid !== process.pid ||
                !this.isOwnerAlive(reserved)
            ) {
                throw new Error("Hosted submission has no owned pending reservation.");
            }
        } else {
            if (reserved) throw new Error("Command task identity already registered.");
            this.ensureCapacity();
        }
        return { submissionId, taskId, reserved };
    }

    private async runCancellationCleanup(taskId: string): Promise<void> {
        if (!this.cancel) return;
        const existing = this.pendingCancellations.get(taskId);
        if (existing) {
            await existing;
            return;
        }
        const cleanup = this.cancel(taskId);
        this.pendingCancellations.set(taskId, cleanup);
        try {
            await cleanup;
        } finally {
            if (this.pendingCancellations.get(taskId) === cleanup) {
                this.pendingCancellations.delete(taskId);
            }
        }
    }

    prepareHostedSubmission(submissionId: string, commandId: string): void {
        this.authorize();
        if (!SUBMISSION_ID.test(submissionId) || !COMMAND_ID_PATTERN.test(commandId)) throw new Error("Invalid hosted submission reservation.");
        const taskId = submissionId.replaceAll("-", "");
        if (this.read(this.recordPath(taskId))) throw new Error("Command task identity already registered.");
        this.ensureCapacity();
        const createdAt = new Date().toISOString();
        this.write({
            task: {
                taskId,
                status: "working",
                statusMessage: "Awaiting native task admission.",
                ttl: MAX_TERMINAL_RETENTION_MS,
                createdAt,
                lastUpdatedAt: createdAt
            },
            sessionKey: HOSTED_PREPARATION_SESSION_KEY,
            ownerPid: process.pid,
            ...(this.ownerStart !== null && { ownerStart: this.ownerStart }),
            commandId,
            hostedSubmissionId: submissionId,
            ...(this.hostedRecoveryOwner !== undefined && { hostedRecoveryOwner: this.hostedRecoveryOwner }),
            admissionPending: true,
            expiresAt: null
        });
        this.ownedPreparations.add(submissionId);
    }

    registerHostedSubmission(requestId: RequestId, submissionId: string): void {
        this.authorize();
        if (
            !SUBMISSION_ID.test(submissionId) ||
            (this.hostedRecoveryOwner !== undefined && requestId !== hostedNativeRequestId(submissionId)) ||
            this.hostedSubmissions.has(requestId) ||
            this.hostedSubmissions.values().some((id) => id === submissionId)
        )
            throw new Error("Invalid hosted submission registration.");
        const record = this.read(this.recordPath(submissionId.replaceAll("-", "")));
        if (
            !this.ownedPreparations.has(submissionId) ||
            !record?.admissionPending ||
            record.hostedSubmissionId !== submissionId ||
            record.hostedRecoveryOwner !== this.hostedRecoveryOwner ||
            record.ownerPid !== process.pid ||
            !this.isOwnerAlive(record)
        ) {
            throw new Error("Hosted submission has no owned pending reservation.");
        }
        this.hostedSubmissions.set(requestId, submissionId);
    }

    /**
    Settle only a preparation this execution owner actually holds. Shutdown
    must be able to prove non-admission after a client grant is revoked: the
    private RPC boundary authorizes callers, while this internal cleanup
    authority depends on the durable owner identity, not a live client lease.
    */
    rejectHostedSubmission(submissionId: string): void {
        if (!SUBMISSION_ID.test(submissionId)) throw new Error("Invalid hosted submission identity.");
        const record = this.read(this.recordPath(submissionId.replaceAll("-", "")));
        if (
            !this.ownedPreparations.has(submissionId) ||
            !record?.admissionPending ||
            record.hostedRecoveryOwner !== this.hostedRecoveryOwner ||
            !record.commandId ||
            record.ownerPid !== process.pid ||
            !this.isOwnerAlive(record)
        )
            return;
        const { admissionPending: _pending, ...rest } = record;
        const observedAt = new Date().toISOString();
        try {
            this.write({
                ...rest,
                task: { ...record.task, status: "failed", statusMessage: "Submission rejected before native admission.", lastUpdatedAt: observedAt },
                result: commandNotAdmittedResult(record.commandId, observedAt),
                expiresAt: terminalExpiry(record.task.ttl)
            });
        } finally {
            this.ownedPreparations.delete(submissionId);
            for (const [requestId, registered] of this.hostedSubmissions) {
                if (registered === submissionId) this.hostedSubmissions.delete(requestId);
            }
        }
    }

    rejectPendingHostedSubmissions(): void {
        try {
            for (const submissionId of this.ownedPreparations) this.rejectHostedSubmission(submissionId);
        } finally {
            // Even a failed durable rejection cannot leave a detached frontend's
            // request IDs registered against a future native connection.
            this.ownedPreparations.clear();
            this.hostedSubmissions.clear();
        }
    }

    forgetHostedSubmission(requestId: RequestId): void {
        const submissionId = this.hostedSubmissions.get(requestId);
        this.hostedSubmissions.delete(requestId);
        if (submissionId) this.rejectHostedSubmission(submissionId);
    }

    recoverHostedTask(submissionId: string, commandId: string): HostedNativeTaskReceipt | null {
        this.authorize();
        if (!SUBMISSION_ID.test(submissionId)) throw new Error("Invalid hosted submission identity.");
        const record = this.read(this.recordPath(submissionId.replaceAll("-", "")));
        if (!record || record.hostedRecoveryOwner !== this.hostedRecoveryOwner) return null;
        if (record.hostedSubmissionId !== submissionId || record.commandId !== commandId) throw new Error("Hosted task recovery identity mismatch.");
        // A record past its retention window never serves its terminal output
        // again. The expiry is reported as an observed fact; it is never
        // inferred from a missing, foreign or unreadable record.
        if (isExpired(record)) {
            if (!isTerminal(record.task.status) || record.result === undefined) return null;
            return {
                task: record.task,
                expired: true,
                ...(record.expiresAt !== null && { expiresAt: record.expiresAt }),
                ...(record.sessionKey === HOSTED_PREPARATION_SESSION_KEY && { notAdmitted: true })
            };
        }
        const current = this.reconcileRecord(record);
        return current
            ? {
                  task: current.task,
                  ...(current.result && { result: current.result }),
                  ...(current.admissionPending && { admissionPending: true }),
                  ...(!current.admissionPending && current.sessionKey === HOSTED_PREPARATION_SESSION_KEY && { notAdmitted: true }),
                  // The deadline a retained terminal result stops being served
                  // at. A caller that holds this receipt outliving the record
                  // learns that the result expired instead of guessing.
                  ...(isTerminal(current.task.status) &&
                      current.result !== undefined &&
                      current.expiresAt !== null && { expiresAt: current.expiresAt })
              }
            : null;
    }

    /**
    Release a settled native record once the hosted index durably holds its
    outcome.

    A native record stays on disk until this scope's retention capacity is
    reached. Only a delivered result is evictable, and a hosted settlement
    proves its outcome without delivering it to a client. Once the hosted
    index holds the exact terminal result, the native copy is redundant:
    acknowledging it makes the record evictable without losing the only
    proof of the settlement.

    A missing or expired record is a no-op, because there is nothing left to
    release. A mismatched submission, command or owner is refused: it would
    release a record this caller does not own. The operation is idempotent.
    */
    acknowledgeHostedSettlement(submissionId: string, commandId: string): void {
        this.authorize();
        if (!SUBMISSION_ID.test(submissionId) || !COMMAND_ID_PATTERN.test(commandId)) {
            throw new Error("Invalid hosted settlement acknowledgement.");
        }
        const record = this.read(this.recordPath(submissionId.replaceAll("-", "")));
        if (!record) return;
        if (record.hostedSubmissionId !== submissionId || record.commandId !== commandId) {
            throw new Error("Hosted settlement acknowledgement identity mismatch.");
        }
        if (record.hostedRecoveryOwner !== this.hostedRecoveryOwner) {
            throw new Error("Hosted settlement acknowledgement belongs to another owner.");
        }
        if (isExpired(record)) return;
        if (record.admissionPending || !isTerminal(record.task.status) || record.result === undefined) {
            throw new Error("Hosted settlement acknowledgement requires a settled native record.");
        }
        if (record.resultDeliveredAt !== undefined) return;
        this.write({ ...record, resultDeliveredAt: Date.now() });
    }

    /**
    Whether this session still holds active hosted admission or execution work
    that only a connected owner may settle. Terminal native receipts stay
    durable on disk for their retention window without pinning an idle session.
    */
    hasPendingHostedRecovery(): boolean {
        if (this.hostedRecoveryOwner === undefined) return false;
        return this.records().some(
            (record) =>
                record.hostedRecoveryOwner === this.hostedRecoveryOwner && (record.admissionPending === true || !isTerminal(record.task.status))
        );
    }

    createTask(taskParameters: CreateTaskOptions, requestId: RequestId, request: Request, sessionId?: string): Promise<Task> {
        return asPromise(() => {
            this.authorize();
            const { submissionId, taskId, reserved } = this.resolveNativeTaskIdentity(requestId, sessionId);
            const createdAt = new Date().toISOString();
            const ttl = taskParameters.ttl ?? null;
            const rawName =
                request.params && typeof request.params === "object" && "name" in request.params && typeof request.params.name === "string"
                    ? request.params.name
                    : undefined;
            const commandId = rawName && COMMAND_ID_PATTERN.test(rawName) ? rawName : undefined;
            if (reserved && reserved.commandId !== commandId) throw new Error("Hosted submission command identity mismatch.");
            const task: Task = {
                taskId,
                status: "working",
                ttl,
                createdAt,
                lastUpdatedAt: createdAt,
                pollInterval: taskParameters.pollInterval ?? 150
            };
            this.write({
                task,
                sessionKey: this.sessionKey(sessionId),
                ownerPid: process.pid,
                ...(this.ownerStart !== null && { ownerStart: this.ownerStart }),
                ...(commandId && { commandId }),
                ...(submissionId && { hostedSubmissionId: submissionId }),
                ...(submissionId && this.hostedRecoveryOwner !== undefined && { hostedRecoveryOwner: this.hostedRecoveryOwner }),
                expiresAt: ttl === null ? null : Date.now() + ttl
            });
            this.hostedSubmissions.delete(requestId);
            if (submissionId) this.ownedPreparations.delete(submissionId);
            this.ownedTasks.set(task.taskId, submissionId !== undefined || request.params?.task !== undefined);
            return task;
        });
    }

    isDetachedTask(taskId: string): boolean {
        this.authorize();
        if (!this.ownedTasks.has(taskId)) throw new Error("Command task belongs to another backend.");
        return this.ownedTasks.get(taskId) === true;
    }

    getTask(taskId: string, sessionId?: string): Promise<Task | null> {
        return asPromise(() => {
            this.authorize();
            const record = this.find(taskId, sessionId);
            return record ? { ...record.task } : null;
        });
    }

    getTaskResult(taskId: string, sessionId?: string): Promise<Result> {
        return asPromise(() => {
            this.authorize();
            const expired = this.expiredOwnedResult(taskId, sessionId);
            if (expired !== null) throw new Error(`Task ${taskId} result expired at ${new Date(expired).toISOString()}`);
            const record = this.find(taskId, sessionId);
            if (!record) throw new Error(`Task ${taskId} not found`);
            if (!record.result) throw new Error(`Task ${taskId} has no result stored`);
            if (isTerminal(record.task.status) && record.resultDeliveredAt === undefined) {
                try {
                    this.write({
                        ...record,
                        resultDeliveredAt: Date.now()
                    });
                } catch {
                    // Best-effort delivery mark; never fail result retrieval.
                }
            }
            return record.result;
        });
    }

    storeTaskResult(taskId: string, status: "completed" | "failed", result: Result, sessionId?: string): Promise<void> {
        return asPromise(() => {
            this.authorize();
            const record = this.find(taskId, sessionId);
            if (!record) throw new Error(`Task ${taskId} not found`);
            if (isTerminal(record.task.status)) {
                throw new Error(
                    `Cannot store result for task ${taskId} in terminal status '${record.task.status}'. Task results can only be stored once.`
                );
            }
            this.assertOwner(taskId, record);
            const task: Task = {
                ...record.task,
                status,
                statusMessage: status === "completed" ? "Command completed." : "Command did not succeed.",
                lastUpdatedAt: new Date().toISOString()
            };
            this.write({
                ...record,
                task,
                result,
                expiresAt: terminalExpiry(task.ttl)
            });
            this.ownedTasks.delete(taskId);
            this.notifyTerminal(task);
        });
    }

    /**
    Idempotently cancel a task for its owning session.

    Missing, invalid, expired, pending-admission, and foreign-session IDs are
    indistinguishable and reject as not found. A task that is already terminal
    (including one that reached a terminal state while cleanup was running)
    returns its durable terminal record without rerunning cleanup or
    overwriting its state. An active cancellation awaits cleanup settlement
    before recording or reporting terminal cancellation.
    */
    async cancelTask(taskId: string, sessionId?: string, statusMessage = "Client cancelled task execution."): Promise<Task> {
        this.authorize();
        const record = this.find(taskId, sessionId);
        if (!record) throw new Error(`Task ${taskId} not found`);
        if (isTerminal(record.task.status)) return { ...record.task };
        this.assertOwner(taskId, record);
        await this.runCancellationCleanup(taskId);
        // Cleanup may have interleaved with completion, interruption,
        // concurrent cancellation, expiry, or revocation. Re-check authority
        // and return any observed terminal state without overwriting it.
        this.authorize();
        const current = this.find(taskId, sessionId);
        if (!current) throw new Error(`Task ${taskId} not found`);
        if (isTerminal(current.task.status)) return { ...current.task };
        this.assertOwner(taskId, current);
        const task: Task = {
            ...current.task,
            status: "cancelled",
            ...(statusMessage && { statusMessage }),
            lastUpdatedAt: new Date().toISOString()
        };
        this.write({
            ...current,
            task,
            ...(this.cancel && current.commandId && { result: cancelledResult(current.commandId, task) }),
            expiresAt: terminalExpiry(task.ttl)
        });
        this.ownedTasks.delete(taskId);
        this.notifyTerminal(task);
        return { ...task };
    }

    async updateTaskStatus(taskId: string, status: Task["status"], statusMessage?: string, sessionId?: string): Promise<void> {
        const writableRecord = (): TaskRecord => {
            this.authorize();
            const record = this.find(taskId, sessionId);
            if (!record) throw new Error(`Task ${taskId} not found`);
            if (isTerminal(record.task.status)) {
                throw new Error(
                    `Cannot update task ${taskId} from terminal status '${record.task.status}' to '${status}'. Terminal states (completed, failed, cancelled) cannot transition to other states.`
                );
            }
            this.assertOwner(taskId, record);
            return record;
        };
        let record = writableRecord();
        if (status === "cancelled" && this.cancel) {
            await this.cancel(taskId);
            // Cancellation may have interleaved with a result, interruption,
            // expiry or revocation. Never overwrite the newer record.
            record = writableRecord();
        }
        const task: Task = {
            ...record.task,
            status,
            ...(statusMessage && { statusMessage }),
            lastUpdatedAt: new Date().toISOString()
        };
        this.write({
            ...record,
            task,
            ...(status === "cancelled" && this.cancel && record.commandId && { result: cancelledResult(record.commandId, task) }),
            expiresAt: isTerminal(status) ? terminalExpiry(task.ttl) : task.ttl === null ? null : Date.now() + task.ttl
        });
        if (!isTerminal(status)) return;
        this.ownedTasks.delete(taskId);
        this.notifyTerminal(task);
    }

    /**
  Record that a task's command was interrupted by the backend itself.

  This is the server's own bookkeeping, not a request: it states what the
  server did to the command, so it is not subject to the grant check that
  guards client requests. The task is failed, never completed, and its
  result says the outcome is unknown.
  */
    interrupt(taskId: string, statusMessage: string): void {
        if (!this.ownedTasks.has(taskId)) return;
        const record = this.read(this.recordPath(taskId));
        if (!record || record.task.taskId !== taskId || record.ownerPid !== process.pid || isExpired(record) || isTerminal(record.task.status))
            return;
        const task: Task = {
            ...record.task,
            status: "failed",
            statusMessage,
            lastUpdatedAt: new Date().toISOString()
        };
        this.write({
            ...record,
            task,
            result: interruptedResult(taskId, record.commandId),
            expiresAt: terminalExpiry(task.ttl)
        });
        this.ownedTasks.delete(taskId);
        this.notifyTerminal(task);
    }

    listTasks(cursor?: string, sessionId?: string): Promise<{ tasks: Task[]; nextCursor?: string }> {
        return asPromise(() => {
            this.authorize();
            const owned = this.records().filter((record) => !record.admissionPending && record.sessionKey === this.sessionKey(sessionId));
            let startIndex = 0;
            if (cursor) {
                const cursorIndex = owned.findIndex((record) => record.task.taskId === cursor);
                if (cursorIndex === -1) {
                    throw new Error(`Invalid cursor: ${cursor}`);
                }
                startIndex = cursorIndex + 1;
            }
            const page = owned.slice(startIndex, startIndex + PAGE_SIZE);
            const last = page.at(-1);
            const nextCursor = last && startIndex + PAGE_SIZE < owned.length ? last.task.taskId : undefined;
            return {
                tasks: page.map((record) => ({ ...record.task })),
                ...(nextCursor !== undefined && { nextCursor })
            };
        });
    }
}

/**
One hosted submission's authoritative native receipt.

A retained terminal record carries the moment its result stops being served.
A record past that moment reports the expiry instead of its terminal output,
which is never served again.
*/
export interface HostedNativeTaskReceipt {
    readonly task: Task;
    readonly result?: Result;
    readonly admissionPending?: true;
    readonly notAdmitted?: true;
    readonly expired?: true;
    readonly expiresAt?: number;
}

/**
The gateway's transport-independent private recovery capability. The local
store still owns synchronous atomic mutations; clients await the same contract
whether that owner is local or behind an authenticated service connection.
*/
export interface HostedRecovery {
    prepareHostedSubmission(submissionId: string, commandId: string): Promise<void>;
    rejectHostedSubmission(submissionId: string): Promise<void>;
    registerHostedSubmission(requestId: RequestId, submissionId: string): Promise<void>;
    forgetHostedSubmission(requestId: RequestId): Promise<void>;
    recoverHostedTask(submissionId: string, commandId: string): Promise<ReturnType<DurableCommandTaskStore["recoverHostedTask"]>>;
    /**
    Release the native record of a settlement the hosted index now holds.
    */
    acknowledgeHostedSettlement(submissionId: string, commandId: string): Promise<void>;
}

export function createLocalHostedRecovery(store: DurableCommandTaskStore): HostedRecovery {
    return {
        prepareHostedSubmission: (submissionId, commandId) => asPromise(() => store.prepareHostedSubmission(submissionId, commandId)),
        rejectHostedSubmission: (submissionId) => asPromise(() => store.rejectHostedSubmission(submissionId)),
        registerHostedSubmission: (requestId, submissionId) => asPromise(() => store.registerHostedSubmission(requestId, submissionId)),
        forgetHostedSubmission: (requestId) => asPromise(() => store.forgetHostedSubmission(requestId)),
        recoverHostedTask: (submissionId, commandId) => asPromise(() => store.recoverHostedTask(submissionId, commandId)),
        acknowledgeHostedSettlement: (submissionId, commandId) => asPromise(() => store.acknowledgeHostedSettlement(submissionId, commandId))
    };
}
