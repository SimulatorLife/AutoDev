/**
Operator-only contract for one retained turn reservation, shared by the CLI and
the Router ingress that owns the reservation.
*/
import { z } from "zod";

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);

export const turnInspectInputSchema = z.strictObject({ reservationId: z.uuid() });
export const turnSettleInputSchema = turnInspectInputSchema.extend({
    evidenceDigest: digestSchema,
    evidence: z.string().trim().min(1).max(4096)
});
export type TurnSettlement = z.infer<typeof turnSettleInputSchema>;

export const turnRecoveryRequestSchema = z.discriminatedUnion("action", [
    turnInspectInputSchema.extend({ action: z.literal("inspect") }),
    turnSettleInputSchema.extend({ action: z.literal("settle") })
]);
export type TurnRecoveryRequest = z.infer<typeof turnRecoveryRequestSchema>;

const processEvidenceSchema = z.strictObject({ pid: z.number().int().positive(), start: z.string().nullable(), isAlive: z.boolean() });

/**
Everything the ingress holds about one reservation. `evidenceDigest` covers all
of it but the advice, so a settlement can only refer to what was inspected.
*/
export const turnInspectionSchema = z.strictObject({
    reservationId: z.uuid(),
    provider: z.string(),
    model: z.string(),
    role: z.string().nullable(),
    workerSession: z.string(),
    coordinatorSession: z.string(),
    /**
    The coordinator's current journal; null when none can be read.
    */
    coordinator: z.strictObject({ workspace: z.string(), checkpointDigest: z.string() }).nullable(),
    worker: processEvidenceSchema.nullable(),
    turnReceipt: z.enum(["not_started", "authorized", "settled", "uncertain", "failed", "unreadable"]),
    executor: z
        .strictObject({
            id: z.uuid(),
            registrationDigest: digestSchema,
            supervisor: processEvidenceSchema.nullable(),
            receiptDigest: digestSchema.nullable(),
            failure: z.string().nullable()
        })
        .nullable(),
    /**
    Why the operator cannot settle it; empty when they can.
    */
    blockers: z.array(z.string()).readonly(),
    recommendedAction: z.string(),
    evidenceDigest: digestSchema
});
export type TurnInspection = z.infer<typeof turnInspectionSchema>;

export const turnSettledSchema = z.strictObject({ reservationId: z.uuid(), settled: z.literal(true) });
