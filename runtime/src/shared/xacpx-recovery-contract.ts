import path from "node:path";

import { z } from "zod";

/**
Operator-only XACPX recovery wire contract shared by the CLI, ingress and
worker. Ownership and reconciliation remain in the coordinator journal.
*/
const operatorRecoveryScope = {
    coordinatorSession: z.string().trim().min(1).max(1024),
    workspace: z
        .string()
        .max(4096)
        .refine((value) => path.isAbsolute(value))
};

export const operatorRecoveryInspectInputSchema = z.object(operatorRecoveryScope).strict();

export const operatorRecoveryReconcileInputSchema = z
    .object({
        ...operatorRecoveryScope,
        checkpointDigest: z.string().regex(/^[a-f0-9]{64}$/u),
        evidence: z.string().trim().min(1).max(4096)
    })
    .strict();

export const operatorRecoveryRequestSchema = z.discriminatedUnion("action", [
    operatorRecoveryInspectInputSchema.extend({ action: z.literal("inspect") }).strict(),
    operatorRecoveryReconcileInputSchema.extend({ action: z.literal("reconcile") }).strict()
]);

export type XacpxOperatorRecoveryRequest = z.infer<typeof operatorRecoveryRequestSchema>;

/**
What replacing its owner now would mean for one coordinator, judged from its
durable record alone:

- `restorable`: nothing is running, unconfirmed or awaiting evidence.
- `inherited`: every execution ended and each unsettled receipt is final. The
  journal keeps the hold until an operator resolves it, whoever owns it.
- `settling`: work, or the evidence that it ended, is still outstanding.
- `unverifiable`: the record cannot show what a replacement would lose.
*/
export type XacpxCheckpointSuccession = "restorable" | "inherited" | "settling" | "unverifiable";
