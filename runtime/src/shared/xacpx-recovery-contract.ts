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

export const operatorRecoveryRequestSchema = z.discriminatedUnion("action", [
    z.object({ action: z.literal("inspect"), ...operatorRecoveryScope }).strict(),
    z
        .object({
            action: z.literal("reconcile"),
            ...operatorRecoveryScope,
            checkpointDigest: z.string().regex(/^[a-f0-9]{64}$/u),
            evidence: z.string().trim().min(1).max(4096)
        })
        .strict()
]);

export type XacpxOperatorRecoveryRequest = z.infer<typeof operatorRecoveryRequestSchema>;
