import path from "node:path";

import { z } from "zod";

/**
The Gateway supplies this only to a backend for an authenticated external binding.
*/
export const SCOPED_TASK_EVIDENCE_ENV = "AUTODEV_MCP_SCOPED_TASK_EVIDENCE";

export const scopedTaskEvidenceSchema = z.strictObject({
    coordinatorSession: z.string().min(1),
    workspace: z.string().refine(path.isAbsolute),
    conversationDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    admittedAt: z.iso.datetime()
});

export type ScopedCoordinatorTaskLookup = z.infer<typeof scopedTaskEvidenceSchema>;

/**
A malformed or mismatched launch scope has no diagnostic authority.
*/
export function readScopedTaskEvidence(environment: NodeJS.ProcessEnv): ScopedCoordinatorTaskLookup | null {
    const raw = environment[SCOPED_TASK_EVIDENCE_ENV];
    if (!raw) return null;
    try {
        const result = scopedTaskEvidenceSchema.safeParse(JSON.parse(raw));
        if (
            result.success &&
            result.data.coordinatorSession === environment.AUTODEV_XACPX_COORDINATOR_SESSION &&
            result.data.workspace === environment.AUTODEV_MCP_WORKSPACE
        ) {
            return result.data;
        }
    } catch {
        // Never disclose serialized launch metadata or parse errors.
    }
    return null;
}
