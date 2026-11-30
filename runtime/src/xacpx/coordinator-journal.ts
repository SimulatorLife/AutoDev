import { createHash } from "node:crypto";
import { closeSync, lstatSync } from "node:fs";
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
  tasks: XacpxTaskRecord[];
  groups: XacpxJournalGroup[];
  peers: XacpxPeerRequestRecord[];
}

export const XACPX_COORDINATOR_JOURNAL_ENV = "AUTODEV_XACPX_COORDINATOR_JOURNAL_DIR";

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
  if (!path.isAbsolute(workspace)) return false;
  const dir = directory(root, session);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return false;
  assertPrivateDirectory(dir);
  const lease = tryAcquireRuntimeDirectoryLease(dir, "shared");
  if (lease === null) return false; // a predecessor still owns the journal
  try {
    const raw = privateRead(path.join(dir, "checkpoint.json"));
    return raw.length > 0 && decode(raw, session, workspace).coordinatorSession === session;
  } catch {
    return false;
  } finally {
    closeSync(lease);
  }
}

/** The Router worker owns this exclusive lease until its coordinator retires. */
export function openXacpxCoordinatorJournal(root: string, session: string, workspace: string): {
  readonly previous: XacpxCoordinatorCheckpoint | null;
  save(checkpoint: XacpxCoordinatorCheckpoint): void;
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
    return {
      previous,
      save(checkpoint) {
        if (closed) throw new Error("XACPX coordinator journal is closed.");
        const encoded = JSON.stringify(checkpoint);
        decode(encoded, session, workspace);
        privateWrite(file, encoded);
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
