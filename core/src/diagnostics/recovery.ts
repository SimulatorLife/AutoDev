import { z } from "zod";

export const xacpxRecoveryStateSchema = z.enum([
    "none",
    "active_cleanup",
    "recoverable_interruption",
    "provider_failure",
    "missing_evidence",
    "failed_process_observation",
    "legacy_recovery_state",
    "genuinely_unresolved"
]);

export type XacpxRecoveryStateContract = z.infer<typeof xacpxRecoveryStateSchema>;

/**
The worst gap in an executor's process observation: when it was recorded, how
many consecutive observations had failed, and why the last one did. The cause
is null for a record written before causes were kept.
*/
export const executorObservationGapSchema = z
    .object({
        at: z.string(),
        consecutiveFailures: z.number().int().positive(),
        cause: z.string().nullable()
    })
    .readonly();

export type ExecutorObservationGap = z.infer<typeof executorObservationGapSchema>;

export const xacpxBlockingScopeSchema = z
    .object({
        scope: z.enum(["coordinator", "worker_and_path"]),
        ticketId: z.string().optional(),
        executionId: z.string().optional(),
        workerSession: z.string().optional(),
        taskId: z.string().nullable().optional(),
        role: z.string().optional(),
        provider: z.string().optional(),
        model: z.string().optional(),
        transport: z.enum(["acp", "opencli"]).optional(),
        cwd: z.string().optional(),
        readOnly: z.boolean().optional(),
        settlementState: z.string(),
        failureReason: z.string().optional(),
        observationGap: executorObservationGapSchema.optional()
    })
    .readonly();

export type XacpxBlockingScopeContract = z.infer<typeof xacpxBlockingScopeSchema>;

export const coordinatorJournalSummarySchema = z
    .object({
        directoryHash: z.string(),
        coordinatorSession: z.string(),
        workspace: z.string(),
        liveOwner: z.boolean(),
        mayHaveExecuted: z.boolean(),
        terminal: z.boolean(),
        legacyDirty: z.boolean(),
        recoveryState: xacpxRecoveryStateSchema,
        blockingScopes: z.array(xacpxBlockingScopeSchema).readonly(),
        recommendedAction: z.string(),
        recoveryTickets: z.number().int().nonnegative().nullable(),
        settledTickets: z.number().int().nonnegative().nullable(),
        checkpointDigest: z.string()
    })
    .readonly();

export type CoordinatorJournalSummaryContract = z.infer<typeof coordinatorJournalSummarySchema>;

export const commandLeaseProcessEvidenceSchema = z.enum(["active", "unresolved", "not_launched", "settled"]);
export type CommandLeaseProcessEvidence = z.infer<typeof commandLeaseProcessEvidenceSchema>;

export const commandLeaseReportSchema = z
    .object({
        rootIndex: z.number().int().positive().max(2),
        workspaceKey: z.string(),
        processEvidence: commandLeaseProcessEvidenceSchema,
        launchProvenNotStarted: z.boolean(),
        recoveryGuardPresent: z.boolean(),
        state: z.enum(["held", "abandoned", "unverifiable"]),
        supervised: z.boolean(),
        holder: z.number().int().nullable(),
        command: z.number().int().nullable(),
        isHolderAlive: z.boolean(),
        isCommandAlive: z.boolean(),
        settlement: z.enum(["not_started", "settled", "uncertain", "unrecorded", "unreadable"])
    })
    .readonly();

export type CommandLeaseReportContract = z.infer<typeof commandLeaseReportSchema>;

/**
Snapshot-local root index, not a state path or recovery selector.
*/
export const commandLeaseRootReportSchema = z
    .object({
        rootIndex: z.number().int().positive().max(2),
        status: z.enum(["observed", "absent", "unreadable"]),
        active: z.number().int().nonnegative(),
        unresolved: z.number().int().nonnegative(),
        notLaunched: z.number().int().nonnegative(),
        settled: z.number().int().nonnegative()
    })
    .readonly();

export const specializedTurnRecoveryEntrySchema = z
    .object({
        id: z.string().uuid(),
        provider: z.string(),
        model: z.string(),
        supervisorPid: z.number().int().positive().nullable(),
        state: z.enum(["awaiting_registration", "supervisor_active", "worker_active", "settled_pending_reclaim", "unverified"]),
        recommendedAction: z.string()
    })
    .readonly();

export const specializedTurnRecoveryReportSchema = z
    .object({
        status: z.enum(["observed", "not_initialized", "unreadable"]),
        reservations: z.array(specializedTurnRecoveryEntrySchema).readonly()
    })
    .readonly();

export type SpecializedTurnRecoveryReportContract = z.infer<typeof specializedTurnRecoveryReportSchema>;

export const recoveryDiagnosticsReportSchema = z
    .object({
        summary: z
            .object({
                totalCoordinators: z.number().int().nonnegative(),
                blockedCoordinators: z.number().int().nonnegative(),
                totalCommandLeases: z.number().int().nonnegative(),
                blockedCommandLeases: z.number().int().nonnegative()
            })
            .readonly(),
        xacpxCoordinators: z.array(coordinatorJournalSummarySchema).readonly(),
        // Null means the configured root selection itself could not be verified.
        commandLeaseRoots: z.array(commandLeaseRootReportSchema).max(2).readonly().nullable(),
        commandLeases: z.array(commandLeaseReportSchema).readonly(),
        specializedTurns: specializedTurnRecoveryReportSchema
    })
    .readonly();

export type RecoveryDiagnosticsReportContract = z.infer<typeof recoveryDiagnosticsReportSchema>;
