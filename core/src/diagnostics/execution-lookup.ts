import { z } from "zod";

import { parseChatgptConversationReference } from "../usage/chatgpt-conversation-reference.ts";

export const TASK_LOOKUP_PATH = "/control/diagnostics/tasks/lookup";

const TASK_ID_PATTERN = /^task-[a-z0-9][a-z0-9-]{0,110}$/u;

export function exactTaskId(value: string): string | null {
    const id = value.trim();
    return TASK_ID_PATTERN.test(id) ? id : null;
}

export function exactGoalId(value: string): string | null {
    const reference = parseChatgptConversationReference(value);
    return reference?.kind === "conversation" && reference.source === "uuid" ? reference.uuid : null;
}

export const delegatedTaskLookupSchema = z.discriminatedUnion("status", [
    z.object({
        status: z.literal("resolved"),
        task: z.object({
            taskId: z.string().refine((id) => exactTaskId(id) === id),
            agent: z.string(),
            role: z.string(),
            state: z.enum(["needs_confirmation", "queued", "running", "blocked", "waiting_for_human", "completed", "failed", "cancelled"]),
            createdAt: z.string().datetime(),
            updatedAt: z.string().datetime()
        }).strict()
    }).strict(),
    z.object({ status: z.literal("unresolved") }).strict(),
    z.object({ status: z.literal("conflict") }).strict()
]);

export type DelegatedTaskLookup = z.infer<typeof delegatedTaskLookupSchema>;
