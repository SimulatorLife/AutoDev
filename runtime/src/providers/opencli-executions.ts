/**
Durable execution authority store for OpenCLI role turns.

Records admission, active process identity, cancellation, terminal outcome, and
authoritative settlement in a private SQLite database (using Node's built-in
`node:sqlite` `DatabaseSync`, matching `SessionAffinityHistory`). This allows
Router workers and recovery reconcilers to query or cancel an execution after a
lost HTTP response, transport disconnect, timeout, or service restart without
ever fabricating settlement evidence or replaying an already-admitted turn.
*/

import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, type Stats } from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { z } from "zod";

import { ensurePrivateDirectory } from "../shared/private-service-files.ts";

export const OPENCLI_EXECUTION_STATES = ["admitted", "running", "cancelling", "completed", "failed", "cancelled"] as const;
export type OpencliExecutionState = (typeof OPENCLI_EXECUTION_STATES)[number];

export const OPENCLI_SETTLEMENT_REASONS = [
    "completed",
    "provider_failed",
    "cancelled",
    "rejected_before_start",
    "service_shutdown_settled",
    "cleanup_unverified"
] as const;
export type OpencliSettlementReason = (typeof OPENCLI_SETTLEMENT_REASONS)[number];

export const opencliExecutionResultSchema = z.strictObject({
    outputText: z.string(),
    exitCode: z.literal(0),
    conversationId: z.string().min(1)
});
export type OpencliExecutionResult = z.infer<typeof opencliExecutionResultSchema>;

export const opencliExecutionErrorSchema = z.strictObject({
    message: z.string(),
    code: z.string(),
    exitCode: z.number().int().nullable()
});
export type OpencliExecutionError = z.infer<typeof opencliExecutionErrorSchema>;

export const opencliExecutionRecordSchema = z.strictObject({
    executionId: z.string().uuid(),
    role: z.string().min(1),
    provider: z.string().min(1),
    model: z.string().min(1),
    conversationId: z.string().nullable(),
    state: z.enum(OPENCLI_EXECUTION_STATES),
    settled: z.boolean(),
    settlementReason: z.enum(OPENCLI_SETTLEMENT_REASONS).nullable(),
    result: opencliExecutionResultSchema.nullable(),
    error: opencliExecutionErrorSchema.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    settledAt: z.string().nullable()
});
export type OpencliExecutionRecord = z.infer<typeof opencliExecutionRecordSchema>;

export interface OpencliExecutionAdmission {
    readonly executionId: string;
    readonly role: string;
    readonly provider: string;
    readonly model: string;
    readonly conversationId: string | null;
    readonly requestDigest: string;
}

export type OpencliExecutionAdmitOutcome =
    | { readonly status: "admitted"; readonly record: OpencliExecutionRecord }
    | { readonly status: "existing"; readonly record: OpencliExecutionRecord }
    | { readonly status: "conflict" };

const DEFAULT_MAX_RECORDS = 500;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;

function assertPrivateFile(file: string, stat: Stats): void {
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
        throw new Error("OpenCLI execution store must be a private owned file: " + file);
    }
}

export function opencliRequestDigest(input: {
    readonly role: string;
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string | null | undefined;
    readonly conversationId: string | null;
    readonly mcpApp: string | null;
    readonly prompt: string;
}): string {
    return createHash("sha256")
        .update(
            JSON.stringify([input.role, input.provider, input.model, input.reasoningEffort ?? null, input.conversationId, input.mcpApp, input.prompt])
        )
        .digest("hex");
}

interface RawRow {
    execution_id: string;
    service_instance_id: string;
    role: string;
    provider: string;
    model: string;
    conversation_id: string | null;
    request_digest: string;
    state: OpencliExecutionState;
    settled: number;
    settlement_reason: OpencliSettlementReason | null;
    result_json: string | null;
    error_json: string | null;
    child_pid: number | null;
    child_start: string | null;
    created_at: string;
    updated_at: string;
    settled_at: string | null;
}

function toRecord(row: RawRow): OpencliExecutionRecord {
    return {
        executionId: row.execution_id,
        role: row.role,
        provider: row.provider,
        model: row.model,
        conversationId: row.conversation_id,
        state: row.state,
        settled: row.settled === 1,
        settlementReason: row.settlement_reason,
        result: row.result_json ? (JSON.parse(row.result_json) as OpencliExecutionResult) : null,
        error: row.error_json ? (JSON.parse(row.error_json) as OpencliExecutionError) : null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        settledAt: row.settled_at
    };
}

export class OpencliExecutionStore {
    private readonly database: DatabaseSync;
    private readonly selectById: StatementSync;
    private readonly insertRow: StatementSync;
    private readonly updateRunning: StatementSync;
    private readonly updateCancelling: StatementSync;
    private readonly updateTerminal: StatementSync;
    private readonly pruneSettled: StatementSync;
    readonly serviceInstanceId: string;
    readonly durable: boolean;

    constructor(directory?: string | null, serviceInstanceId: string = randomUUID()) {
        this.serviceInstanceId = serviceInstanceId;
        this.durable = Boolean(directory);
        let target = ":memory:";
        if (directory) {
            ensurePrivateDirectory(directory);
            const file = path.join(directory, "executions.sqlite");
            const descriptor = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
            try {
                assertPrivateFile(file, fstatSync(descriptor));
            } finally {
                closeSync(descriptor);
            }
            for (const suffix of ["-journal", "-wal", "-shm"]) {
                const sidecar = file + suffix;
                const stat = lstatSync(sidecar, { throwIfNoEntry: false });
                if (stat) assertPrivateFile(sidecar, stat);
            }
            target = file;
        }
        this.database = new DatabaseSync(target);
        try {
            this.database.exec(`
        PRAGMA journal_mode = DELETE;
        PRAGMA synchronous = EXTRA;
        CREATE TABLE IF NOT EXISTS opencli_executions (
          execution_id TEXT PRIMARY KEY,
          service_instance_id TEXT NOT NULL,
          role TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          conversation_id TEXT,
          request_digest TEXT NOT NULL,
          state TEXT NOT NULL,
          settled INTEGER NOT NULL CHECK (settled IN (0, 1)),
          settlement_reason TEXT,
          result_json TEXT,
          error_json TEXT,
          child_pid INTEGER,
          child_start TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          settled_at TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_opencli_executions_updated
          ON opencli_executions (settled, updated_at);
      `);
            this.selectById = this.database.prepare("SELECT * FROM opencli_executions WHERE execution_id = ?");
            this.insertRow = this.database.prepare(`
        INSERT INTO opencli_executions (
          execution_id, service_instance_id, role, provider, model,
          conversation_id, request_digest, state, settled, settlement_reason,
          result_json, error_json, child_pid, child_start,
          created_at, updated_at, settled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'admitted', 0, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)
      `);
            this.updateRunning = this.database.prepare(`
        UPDATE opencli_executions
        SET state = CASE WHEN state = 'admitted' THEN 'running' ELSE state END,
            child_pid = COALESCE(?, child_pid),
            child_start = COALESCE(?, child_start),
            updated_at = ?
        WHERE execution_id = ? AND state IN ('admitted', 'running')
      `);
            this.updateCancelling = this.database.prepare(`
        UPDATE opencli_executions
        SET state = 'cancelling', updated_at = ?
        WHERE execution_id = ? AND state IN ('admitted', 'running')
      `);
            this.updateTerminal = this.database.prepare(`
        UPDATE opencli_executions
        SET state = ?,
            settled = ?,
            settlement_reason = ?,
            conversation_id = COALESCE(?, conversation_id),
            result_json = ?,
            error_json = ?,
            updated_at = ?,
            settled_at = CASE WHEN ? = 1 THEN COALESCE(settled_at, ?) ELSE settled_at END
        WHERE execution_id = ?
      `);
            this.pruneSettled = this.database.prepare(`
        DELETE FROM opencli_executions
        WHERE settled = 1
          AND (
            updated_at < ?
            OR execution_id NOT IN (
              SELECT execution_id FROM opencli_executions
              WHERE settled = 1
              ORDER BY updated_at DESC
              LIMIT ?
            )
          )
      `);
            this.reconcilePreviousInstances();
        } catch (error) {
            this.database.close();
            throw error;
        }
    }

    /**
  On startup after a previous OpenCLI service exited or crashed, any record
  from a prior instance that never reached a terminal state is resolved
  truthfully:
  - `admitted` with no spawned child never launched -> `settled = 1`
    (`rejected_before_start`).
  - `running` or `cancelling` (or with a spawned child) -> `settled = 0`
    (`cleanup_unverified`), preserving fail-closed protection because an
    ungraceful service death cannot prove descendant cleanup.
  */
    reconcilePreviousInstances(now = new Date().toISOString()): number {
        const staleRows = this.database
            .prepare(
                `SELECT * FROM opencli_executions
         WHERE service_instance_id != ?
           AND state IN ('admitted', 'running', 'cancelling')`
            )
            .all(this.serviceInstanceId) as unknown as RawRow[];
        for (const row of staleRows) {
            const isNeverStarted = row.state === "admitted" && row.child_pid === null;
            const error: OpencliExecutionError = {
                message: isNeverStarted
                    ? "OpenCLI service restarted before turn launch."
                    : "OpenCLI service restarted while turn was active; cleanup could not be verified.",
                code: "SERVICE_RESTARTED",
                exitCode: null
            };
            this.updateTerminal.run(
                "failed",
                isNeverStarted ? 1 : 0,
                isNeverStarted ? "rejected_before_start" : "cleanup_unverified",
                null,
                null,
                JSON.stringify(error),
                now,
                isNeverStarted ? 1 : 0,
                now,
                row.execution_id
            );
        }
        return staleRows.length;
    }

    admit(input: OpencliExecutionAdmission): OpencliExecutionAdmitOutcome {
        const existing = this.selectById.get(input.executionId) as RawRow | undefined;
        if (existing) {
            if (existing.request_digest !== input.requestDigest) {
                return { status: "conflict" };
            }
            return { status: "existing", record: toRecord(existing) };
        }
        const now = new Date().toISOString();
        this.insertRow.run(
            input.executionId,
            this.serviceInstanceId,
            input.role,
            input.provider,
            input.model,
            input.conversationId,
            input.requestDigest,
            now,
            now
        );
        const created = this.selectById.get(input.executionId) as unknown as RawRow;
        return { status: "admitted", record: toRecord(created) };
    }

    markRunning(executionId: string, childPid: number | null = null, childStart: string | null = null): void {
        this.updateRunning.run(childPid, childStart, new Date().toISOString(), executionId);
    }

    markCancelling(executionId: string): void {
        this.updateCancelling.run(new Date().toISOString(), executionId);
    }

    markTerminal(
        executionId: string,
        update: {
            readonly state: "completed" | "failed" | "cancelled";
            readonly settled: boolean;
            readonly settlementReason: OpencliSettlementReason;
            readonly conversationId?: string | null;
            readonly result?: OpencliExecutionResult | null;
            readonly error?: OpencliExecutionError | null;
        }
    ): OpencliExecutionRecord | null {
        const now = new Date().toISOString();
        const settledBit = update.settled ? 1 : 0;
        this.updateTerminal.run(
            update.state,
            settledBit,
            update.settlementReason,
            update.conversationId ?? null,
            update.result ? JSON.stringify(update.result) : null,
            update.error ? JSON.stringify(update.error) : null,
            now,
            settledBit,
            now,
            executionId
        );
        this.prune();
        return this.get(executionId);
    }

    get(executionId: string): OpencliExecutionRecord | null {
        const row = this.selectById.get(executionId) as RawRow | undefined;
        return row ? toRecord(row) : null;
    }

    prune(maxAgeMs = DEFAULT_RETENTION_MS, maxRecords = DEFAULT_MAX_RECORDS): void {
        const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
        this.pruneSettled.run(cutoff, maxRecords);
    }

    close(): void {
        this.database.close();
    }
}
