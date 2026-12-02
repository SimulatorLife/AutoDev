import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, rmSync } from "node:fs";
import path from "node:path";

import { isPathWithin, physicalPath } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { recordLeaseTransition } from "../mcp/command-recovery-record.ts";
import {
  assertPrivateDirectory,
  ensurePrivateDirectory,
  privateRead,
  privateWrite
} from "../shared/private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "../shared/runtime-directory-lease.ts";
import { sameXacpxCoordinatorSession } from "../shared/xacpx-coordinator-session.ts";
import {
  ACP_EXECUTOR_FAILURE_REASONS,
  ACP_EXECUTOR_SETTLED,
  type ExecutorAttribution,
  type ExecutorTicket
} from "./executor-supervisor.ts";
import {
  type XacpxGroupRecord,
  xacpxGroupRecordSchema,
  type XacpxPeerRequestRecord,
  xacpxPeerRequestRecordSchema,
  type XacpxTaskRecord,
  xacpxTaskRecordSchema
} from "./orchestration-contracts.ts";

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
    tasks: z.array(xacpxTaskRecordSchema),
    groups: z.array(xacpxGroupRecordSchema),
    peers: z.array(xacpxPeerRequestRecordSchema)
  })
  .strict();

export interface XacpxCoordinatorCheckpoint {
  version: 1;
  coordinatorSession: string;
  workspaceRoot: string;
  createdAt: string;
  mayHaveExecuted: boolean;
  recoveryTickets?: string[];
  tasks: XacpxTaskRecord[];
  groups: XacpxGroupRecord[];
  peers: XacpxPeerRequestRecord[];
}

export const XACPX_COORDINATOR_JOURNAL_ENV =
  "AUTODEV_XACPX_COORDINATOR_JOURNAL_DIR";

const diagnosticLabel = z.string().min(1).max(1024);
const diagnosticPid = z.number().int().positive();
const diagnosticAt = z.string().datetime();
const diagnosticSchema = z.discriminatedUnion("event", [
  z
    .object({
      event: z.literal("admitted"),
      at: diagnosticAt,
      attribution: z
        .object({
          workerSession: diagnosticLabel,
          taskId: diagnosticLabel.nullable(),
          role: diagnosticLabel,
          provider: diagnosticLabel,
          model: diagnosticLabel,
          transport: z.enum(["acp", "opencli"])
        })
        .strict()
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
      event: z.literal("settlement"),
      at: diagnosticAt,
      outcome: z.enum(["settled", "failed"]),
      reason: z.enum(ACP_EXECUTOR_FAILURE_REASONS).optional()
    })
    .strict()
]);

interface ExecutorReceiptEvidence {
  readonly ticketId: string;
  readonly state:
    "settled" | "unrecorded" | "failed" | "invalid" | "unreadable";
  readonly reason?: string;
  readonly recordDigest?: string;
  readonly diagnostics?: readonly z.infer<typeof diagnosticSchema>[];
  readonly diagnosticsState?: "invalid" | "unreadable";
  readonly diagnosticsDigest?: string;
}

export function inspectCoordinatorCheckpoint(
  snapshot: XacpxCoordinatorCheckpoint,
  receipts: readonly ExecutorReceiptEvidence[] | null = null
) {
  if (
    snapshot.recoveryTickets !== undefined &&
    (receipts === null ||
      receipts.length !== snapshot.recoveryTickets.length ||
      receipts.some(
        (receipt, index) =>
          receipt.ticketId !== snapshot.recoveryTickets?.[index]
      ))
  ) {
    throw new Error(
      "Receipt-aware inspection requires current executor evidence."
    );
  }
  // Preserve legacy digests; receipt-aware attestations bind both the exact
  // checkpoint and the current private receipt observations.
  const digestInput = receipts === null ? snapshot : { snapshot, receipts };
  return {
    coordinatorSession: snapshot.coordinatorSession,
    workspace: snapshot.workspaceRoot,
    checkpointDigest: createHash("sha256")
      .update(JSON.stringify(digestInput))
      .digest("hex"),
    legacyDirty:
      snapshot.mayHaveExecuted && snapshot.recoveryTickets === undefined,
    terminal:
      snapshot.tasks.every((task) =>
        ["completed", "failed", "cancelled"].includes(task.status)
      ) &&
      snapshot.peers.every(
        (peer) => !["running", "needs_confirmation"].includes(peer.status)
      ),
    recoveryTickets: snapshot.recoveryTickets?.length ?? null,
    settledTickets:
      receipts?.filter((receipt) => receipt.state === "settled").length ?? null,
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
  if (!current || JSON.stringify(current) !== JSON.stringify(snapshot))
    throw new Error("Only the exact inspected checkpoint can be reconciled.");
  const receipts = journal.inspectTickets(snapshot.recoveryTickets);
  const report = inspectCoordinatorCheckpoint(snapshot, receipts);
  if (
    !snapshot.mayHaveExecuted ||
    !report.terminal ||
    digest !== report.checkpointDigest ||
    !evidence.trim() ||
    (receipts &&
      (new Set(receipts.map((receipt) => receipt.ticketId)).size !==
        receipts.length ||
        receipts.some(
          (receipt) =>
            receipt.state === "invalid" || receipt.state === "unreadable"
        )))
  )
    throw new Error(
      "Only the exact inspected, terminal, dirty checkpoint with readable receipt evidence can be reconciled by operator attestation."
    );
  // Missing or failed machine evidence is not settlement proof. A trusted
  // operator must independently verify every prior executor and remote turn.
  // Preserve the original receipts and record their observations in the audit;
  // never fabricate a machine settlement receipt or replay prior work.
  journal.recordOperatorReconciliation(digest, evidence, receipts);
  journal.save({ ...snapshot, mayHaveExecuted: false, recoveryTickets: [] });
}

function directory(root: string, session: string): string {
  return path.join(root, createHash("sha256").update(session).digest("hex"));
}

function decode(
  raw: string,
  session: string,
  workspace: string
): XacpxCoordinatorCheckpoint {
  const parsed = snapshotSchema.parse(JSON.parse(raw));
  const root = physicalPath(workspace);
  const ids = new Set<string>();
  if (parsed.coordinatorSession !== session || parsed.workspaceRoot !== root)
    throw new Error(
      "XACPX coordinator checkpoint workspace or identity mismatch."
    );
  for (const task of parsed.tasks) {
    if (
      task.coordinatorSession !== session ||
      task.sourceHandle !== session ||
      !path.isAbsolute(task.cwd) ||
      !isPathWithin(root, physicalPath(task.cwd)) ||
      ids.has(task.taskId)
    )
      throw new Error(
        "XACPX coordinator checkpoint contains invalid task ownership."
      );
    ids.add(task.taskId);
  }
  if (
    parsed.groups.some((group) => group.coordinatorSession !== session) ||
    parsed.peers.some(
      (peer) => !sameXacpxCoordinatorSession(peer.coordinator, session)
    )
  )
    throw new Error(
      "XACPX coordinator checkpoint contains invalid record ownership."
    );
  // All optional fields come from JSON, which cannot contain explicit undefined.
  return parsed as XacpxCoordinatorCheckpoint;
}

/**
Existing journal directories must never be routed to a pre-journal worker.
*/
export function hasXacpxCoordinatorJournal(
  root: string,
  session: string
): boolean {
  return (
    lstatSync(directory(root, session), { throwIfNoEntry: false }) !== undefined
  );
}

/**
Check for recoverable, owner-scoped history without acquiring ownership.
*/
export function hasXacpxCoordinatorCheckpoint(
  root: string,
  session: string,
  workspace: string
): boolean {
  return xacpxCheckpointRequiredVersion(root, session, workspace) !== null;
}

export function xacpxCheckpointRequiredVersion(
  root: string,
  session: string,
  workspace: string
): 1 | 2 | null {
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

/**
Only lease contention is eligible for routing to the live journal owner.
*/
export class XacpxJournalLeaseUnavailable extends Error {
  constructor() {
    super(
      "XACPX coordinator journal still has a live owner or its lease is unavailable."
    );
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
  createAttributedTicket(
    record: (id: string) => void,
    attribution: ExecutorAttribution
  ): ExecutorTicket;
  ticketsSettled(ids: readonly string[]): boolean;
  inspectTickets(
    ids: readonly string[] | undefined
  ): ExecutorReceiptEvidence[] | null;
  discardTickets(ids: readonly string[]): void;
  recordOperatorReconciliation(
    digest: string,
    evidence: string,
    receipts: readonly ExecutorReceiptEvidence[] | null
  ): void;
  close(): void;
} {
  ensurePrivateDirectory(root);
  const dir = directory(root, session);
  ensurePrivateDirectory(dir);
  const lease = tryAcquireRuntimeDirectoryLease(dir, "exclusive");
  if (lease === null) throw new XacpxJournalLeaseUnavailable();
  const file = path.join(dir, "checkpoint.json");
  try {
    const raw = privateRead(file);
    const previous = raw ? decode(raw, session, workspace) : null;
    let isClosed = false;
    const ticketFile = (id: string): string => {
      if (!z.string().uuid().safeParse(id).success)
        throw new Error("Invalid executor ticket.");
      return path.join(dir, `executor-${id}.receipt`);
    };
    const diagnosticFile = (id: string) => ticketFile(id) + ".diagnostics";
    const inspectReceipt = (ticketId: string): ExecutorReceiptEvidence => {
      try {
        const raw = privateRead(ticketFile(ticketId));
        const recordDigest = createHash("sha256").update(raw).digest("hex");
        if (raw === ACP_EXECUTOR_SETTLED.trim())
          return { ticketId, state: "settled", recordDigest };
        if (!raw) return { ticketId, state: "unrecorded", recordDigest };
        const reason = ACP_EXECUTOR_FAILURE_REASONS.find(
          (candidate) => raw === `failed=${candidate}`
        );
        return reason
          ? { ticketId, state: "failed", reason, recordDigest }
          : { ticketId, state: "invalid", recordDigest };
      } catch {
        return { ticketId, state: "unreadable" };
      }
    };
    const inspectTicket = (ticketId: string): ExecutorReceiptEvidence => {
      const receipt = inspectReceipt(ticketId);
      try {
        const raw = privateRead(diagnosticFile(ticketId));
        if (!raw) return receipt; // old receipt, unchanged digest
        const diagnosticsDigest = createHash("sha256")
          .update(raw)
          .digest("hex");
        if (raw.length > 32_768)
          return { ...receipt, diagnosticsDigest, diagnosticsState: "invalid" };
        try {
          const diagnostics = raw
            .split("\n")
            .map((line) => diagnosticSchema.parse(JSON.parse(line)));
          return { ...receipt, diagnosticsDigest, diagnostics };
        } catch {
          return { ...receipt, diagnosticsDigest, diagnosticsState: "invalid" };
        }
      } catch {
        return { ...receipt, diagnosticsState: "unreadable" };
      }
    };
    const allocateTicket = (
      record: (id: string) => void,
      attribution?: ExecutorAttribution
    ): ExecutorTicket => {
      if (isClosed) throw new Error("XACPX coordinator journal is closed.");
      const id = randomUUID();
      const flags =
        constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_APPEND |
        constants.O_NOFOLLOW;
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
          recordLeaseTransition(diagnostics, JSON.stringify(admitted) + "\n");
        }
        record(id); // durable inclusion before the descriptor reaches an executor
        return { receipt, ...(diagnostics !== undefined && { diagnostics }) };
      } catch (error) {
        closeSync(receipt);
        if (diagnostics !== undefined) closeSync(diagnostics);
        throw error;
      }
    };
    return {
      previous,
      readCurrent() {
        if (isClosed) throw new Error("XACPX coordinator journal is closed.");
        const raw = privateRead(file);
        return raw ? decode(raw, session, workspace) : null;
      },
      save(checkpoint) {
        if (isClosed) throw new Error("XACPX coordinator journal is closed.");
        const encoded = JSON.stringify(checkpoint);
        decode(encoded, session, workspace);
        privateWrite(file, encoded);
      },
      createTicket(record) {
        return allocateTicket(record).receipt;
      },
      createAttributedTicket(record, attribution) {
        return allocateTicket(record, attribution);
      },
      ticketsSettled(ids) {
        if (isClosed || new Set(ids).size !== ids.length) return false;
        return ids.every((id) => inspectReceipt(id).state === "settled");
      },
      inspectTickets(ids) {
        if (isClosed) throw new Error("XACPX coordinator journal is closed.");
        return ids?.map(inspectTicket) ?? null;
      },
      discardTickets(ids) {
        if (isClosed) return;
        for (const id of ids) {
          try {
            rmSync(ticketFile(id), { force: true });
            rmSync(diagnosticFile(id), { force: true });
          } catch {
            /* retained evidence is harmless */
          }
        }
      },
      recordOperatorReconciliation(digest, evidence, receipts) {
        if (isClosed) throw new Error("XACPX coordinator journal is closed.");
        privateWrite(
          path.join(dir, `operator-reconciliation-${randomUUID()}.json`),
          JSON.stringify({
            coordinatorSession: session,
            workspaceRoot: physicalPath(workspace),
            checkpointDigest: digest,
            evidence,
            executorReceipts: receipts,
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
