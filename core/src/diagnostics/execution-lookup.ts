import { z } from "zod";

import { exactTaskId } from "./execution-ids.ts";

export const TASK_LOOKUP_PATH = "/control/diagnostics/tasks/lookup";

const exactTaskIdSchema = z.string().refine((id) => exactTaskId(id) === id);

const delegatedTaskSchema = z
    .object({
        taskId: exactTaskIdSchema,
        agent: z.string(),
        role: z.string(),
        state: z.enum(["needs_confirmation", "queued", "running", "blocked", "waiting_for_human", "completed", "failed", "cancelled"]),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime()
    })
    .strict();

const resolvedTaskLookupSchema = z
    .object({
        status: z.literal("resolved"),
        task: delegatedTaskSchema
    })
    .strict();

const unresolvedTaskLookupSchema = z.object({ status: z.literal("unresolved") }).strict();
const conflictTaskLookupSchema = z.object({ status: z.literal("conflict") }).strict();

export const delegatedTaskLookupSchema = z.discriminatedUnion("status", [
    resolvedTaskLookupSchema,
    unresolvedTaskLookupSchema,
    conflictTaskLookupSchema
]);

export type DelegatedTaskLookup = z.infer<typeof delegatedTaskLookupSchema>;
