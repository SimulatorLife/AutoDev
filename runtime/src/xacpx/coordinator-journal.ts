import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, rmSync } from "node:fs";
import path from "node:path";

import { physicalPath } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "../shared/runtime-directory-lease.ts";
import { sameXacpxCoordinatorSession } from "../shared/xacpx-coordinator-session.ts";
import type { XacpxTaskRecord } from "./orchestration-ipc.ts";
import type { XacpxPeerRequestRecord } from "./peer-delegation.ts";

const eventSchema = z.object({
  seq: z.number().int().positive(), at: z.string(), type: z.enum(["created", "progress", "status_changed", "attention_required", "cancel_requested"]),
  status: z.enum(["needs_confirmation", "queued", "running", "blocked", "waiting_for_human", "completed", "failed", "cancelled"]).optional(),
  summary: z.string().optional(), message: z.string().optional()
}).strict();
const taskSchema = z.object({
  taskId: z.string().min(1), sourceHandle: z.string(), sourceKind: z.literal("coordinator"),
  coordinatorSession: z.string(), workerSession: z.string(), workspace: z.string(), cwd: z.string(),
  targetAgent: z.string(), role: z.string(), task: z.string(),
  status: z.enum(["needs_confirmation", "queued", "running", "blocked", "waiting_for_human", "completed", "failed", "cancelled"]),
  summary: z.string(), resultText: z.string(), createdAt: z.string(), updatedAt: z.string(),
  cancelRequestedAt: z.string().optional(), cancelCompletedAt: z.string().optional(),
  groupId: z.string().optional(), ephemeralWorkerSession: z.boolean().optional(),
  eventSeq: z.number().int().positive(), events: z.array(eventSchema)
}).strict();
const groupSchema = z.object({
  groupId: z.string().min(1), coordinatorSession: z.string(), title: z.string(),
  createdAt: z.string(), updatedAt: z.string()
}).strict();
const peerSchema = z.object({
  requestId: z.string().min(1), originator: z.object({ alias: z.string(), workspace: z.string().optional() }).strict(),
  target: z.object({ alias: z.string(), workspace: z.string() }).strict(),
  coordinator: z.string(), task: z.string(), status: z.enum(["needs_confirmation", "running", "completed", "failed", "delivered", "cancelled"]),
  createdAt: z.string(), updatedAt: z.string(), approvedAt: z.string().optional(), approvedBy: z.string().optional(),
  startedAt: z.string().optional(), completedAt: z.string().optional(), deliveredAt: z.string().optional(),
  cancelledAt: z.string().optional(), targetTransportSession: z.string().optional(),
  result: z.string().optional(), resultTruncated: z.boolean().optional(), error: z.string().optional()
}).strict();
const snapshotSchema = z.object({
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
  tasks: z.array(taskSchema),
  groups: z.array(groupSchema),
  peers: z.array(peerSchema)
}).strict();

export type XacpxJournalGroup = z.infer<typeof groupSchema>;
export interface XacpxCoordinatorCheckpoint {
  version: 1;
  coordinatorSession: string;
  workspaceRoot: string;
  createdAt: string;
  mayHaveExecuted: boolean;
  recoveryTickets?: string[];
  tasks: XacpxTaskRecord[];
  groups: XacpxJournalGroup[];
  peers: XacpxPeerRequestRecord[];
}

export const XACPX_COORDINATOR_JOURNAL_ENV = "AUTODEV_XACPX_COORDINATOR_JOURNAL_DIR";

const operatorRecoveryScope = {
  coordinatorSession: z.string().trim().min(1).max(1024),
  workspace: z.string().max(4096).refine((value) => path.isAbsolute(value))
};
export const operatorRecoveryRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("inspect"), ...operatorRecoveryScope }).strict(),
  z.object({
    action: z.literal("reconcile"), ...operatorRecoveryScope,
    checkpointDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    evidence: z.string().trim().min(1).max(4096)
  }).strict()
]);
export type XacpxOperatorRecoveryRequest = z.infer<typeof operatorRecoveryRequestSchema>;

export function inspectCoordinatorCheckpoint(snapshot: XacpxCoordinatorCheckpoint) {
  return {
    coordinatorSession: snapshot.coordinatorSession,
    workspace: snapshot.workspaceRoot,
    checkpointDigest: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
    legacyDirty: snapshot.mayHaveExecuted && snapshot.recoveryTickets === undefined,
    terminal: snapshot.tasks.every((task) => ["completed", "failed", "cancelled"].includes(task.status)) &&
      snapshot.peers.every((peer) => !["running", "needs_confirmation"].includes(peer.status)),
    recoveryTickets: snapshot.recoveryTickets?.length ?? null,
    tasks: snapshot.tasks.map(({ taskId, status, workerSession }) => ({ taskId, status, workerSession }))
  };
}

/** Only the current exclusive journal owner can publish an attestation. */
export function reconcileLegacyCoordinatorCheckpoint(
  journal: ReturnType<typeof openXacpxCoordinatorJournal>,
  snapshot: XacpxCoordinatorCheckpoint,
  digest: string,
  evidence: string
): void {
  const report = inspectCoordinatorCheckpoint(snapshot);
  if (!report.legacyDirty || !report.terminal || digest !== report.checkpointDigest || !evidence.trim())
    throw new Error("Only the exact inspected, terminal, legacy dirty checkpoint can be reconciled by operator attestation.");
  // Terminal task records are not cleanup proof. This records independent
  // operator verification, never fabricates a machine settlement receipt.
  journal.recordOperatorReconciliation(digest, evidence);
  journal.save({ ...snapshot, mayHaveExecuted: false, recoveryTickets: [] });
}

function directory(root: string, session: string): string {
  return path.join(root, createHash("sha256").update(session).digest("hex"));
}

function decode(raw: string, session: string, workspace: string): XacpxCoordinatorCheckpoint {
  const parsed = snapshotSchema.parse(JSON.parse(raw));
  const root = physicalPath(workspace);
  const ids = new Set<string>();
  if (parsed.coordinatorSession !== session || parsed.workspaceRoot !== root)
    throw new Error("XACPX coordinator checkpoint workspace or identity mismatch.");
  for (const task of parsed.tasks) {
    const relative = path.relative(root, physicalPath(task.cwd));
    if (task.coordinatorSession !== session || task.sourceHandle !== session ||
        !path.isAbsolute(task.cwd) || relative === ".." || relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative) || ids.has(task.taskId))
      throw new Error("XACPX coordinator checkpoint contains invalid task ownership.");
    ids.add(task.taskId);
  }
  if (parsed.groups.some((group) => group.coordinatorSession !== session) ||
      parsed.peers.some((peer) => !sameXacpxCoordinatorSession(peer.coordinator, session)))
    throw new Error("XACPX coordinator checkpoint contains invalid record ownership.");
  // All optional fields come from JSON, which cannot contain explicit undefined.
  return parsed as XacpxCoordinatorCheckpoint;
}

/** Existing journal directories must never be routed to a pre-journal worker. */
export function hasXacpxCoordinatorJournal(root: string, session: string): boolean {
  return lstatSync(directory(root, session), { throwIfNoEntry: false }) !== undefined;
}

/** Check for recoverable, owner-scoped history without acquiring ownership. */
export function hasXacpxCoordinatorCheckpoint(root: string, session: string, workspace: string): boolean {
  return xacpxCheckpointRequiredVersion(root, session, workspace) !== null;
}

export function xacpxCheckpointRequiredVersion(root: string, session: string, workspace: string): 1 | 2 | null {
  if (!path.isAbsolute(workspace)) return null;
  const dir = directory(root, session);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return null;
  assertPrivateDirectory(dir);
  const lease = tryAcquireRuntimeDirectoryLease(dir, "shared");
  if (lease === null) return null; // a predecessor still owns the journal
  try {
    const raw = privateRead(path.join(dir, "checkpoint.json"));
    if (!raw) return null;
    const checkpoint = decode(raw, session, workspace);
    return checkpoint.recoveryTickets === undefined ? 1 : 2;
  } catch {
    return null;
  } finally {
    closeSync(lease);
  }
}

/** The Router worker owns this exclusive lease until its coordinator retires. */
export function openXacpxCoordinatorJournal(root: string, session: string, workspace: string): {
  readonly previous: XacpxCoordinatorCheckpoint | null;
  readCurrent(): XacpxCoordinatorCheckpoint | null;
  save(checkpoint: XacpxCoordinatorCheckpoint): void;
  createTicket(record: (id: string) => void): number;
  ticketsSettled(ids: readonly string[]): boolean;
  discardTickets(ids: readonly string[]): void;
  recordOperatorReconciliation(digest: string, evidence: string): void;
  close(): void;
} {
  ensurePrivateDirectory(root);
  const dir = directory(root, session);
  ensurePrivateDirectory(dir);
  const lease = tryAcquireRuntimeDirectoryLease(dir, "exclusive");
  if (lease === null) throw new Error("XACPX coordinator journal still has a live owner.");
  const file = path.join(dir, "checkpoint.json");
  try {
    const raw = privateRead(file);
    const previous = raw ? decode(raw, session, workspace) : null;
    let closed = false;
    const ticketFile = (id: string): string => {
      if (!z.string().uuid().safeParse(id).success) throw new Error("Invalid executor ticket.");
      return path.join(dir, `executor-${id}.receipt`);
    };
    return {
      previous,
      readCurrent() {
        if (closed) throw new Error("XACPX coordinator journal is closed.");
        const raw = privateRead(file);
        return raw ? decode(raw, session, workspace) : null;
      },
      save(checkpoint) {
        if (closed) throw new Error("XACPX coordinator journal is closed.");
        const encoded = JSON.stringify(checkpoint);
        decode(encoded, session, workspace);
        privateWrite(file, encoded);
      },
      createTicket(record) {
        if (closed) throw new Error("XACPX coordinator journal is closed.");
        const id = randomUUID();
        const descriptor = openSync(ticketFile(id), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
        try {
          record(id); // durable inclusion before the descriptor reaches an executor
          return descriptor;
        } catch (error) {
          closeSync(descriptor);
          throw error;
        }
      },
      ticketsSettled(ids) {
        if (closed || new Set(ids).size !== ids.length) return false;
        try {
          return ids.every((id) => privateRead(ticketFile(id)) === "settled=1");
        } catch {
          return false;
        }
      },
      discardTickets(ids) {
        if (closed) return;
        for (const id of ids) {
          try { rmSync(ticketFile(id), { force: true }); } catch { /* retained evidence is harmless */ }
        }
      },
      recordOperatorReconciliation(digest, evidence) {
        if (closed) throw new Error("XACPX coordinator journal is closed.");
        privateWrite(path.join(dir, `operator-reconciliation-${randomUUID()}.json`), JSON.stringify({
          coordinatorSession: session, workspaceRoot: physicalPath(workspace),
          checkpointDigest: digest, evidence, recordedAt: new Date().toISOString()
        }));
      },
      close() {
        if (closed) return;
        closed = true;
        closeSync(lease);
      }
    };
  } catch (error) {
    closeSync(lease);
    throw error;
  }
}
