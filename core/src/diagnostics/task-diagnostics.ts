/**
The delegated-task evidence contract.

A delegated task is a unit of work a coordinator session handed to a worker
session. Its authoritative record is the coordinator journal's, so this module
owns the *shape* of that record and the words the Console uses for it -- the
same split the session diagnostics contract has: `@simulatorlife/autodev-core`
owns the evidence's shape, `@simulatorlife/autodev-runtime` owns where the
record is read from.

The record is deliberately thin. It carries identity, the delegation's
lineage, the lifecycle timestamps and the bounded event list -- and it carries
no prompt, no result text and no free-form summary, because a task's summary
is model output and does not belong in an operator-facing record.
*/

import { z } from "zod";

import { exactTaskId } from "./execution-ids.ts";
import { type ScopedCodexTurnDiagnostics, scopedCodexTurnDiagnosticsSchema } from "./native-transcript.ts";

/**
The states a delegated task can be in.

The set is the coordinator's own, so a state the coordinator never wrote is
never reported as one of these.
*/
export const TASK_STATUSES = ["needs_confirmation", "queued", "running", "blocked", "waiting_for_human", "completed", "failed", "cancelled"] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
The states a task cannot leave.
*/
/**
Why a delegated task failed: its executor never started (`startup`), its
cleanup could not be verified (`cleanup`), the turn ran and did not finish
(`turn`), it was cancelled, or its Router generation was lost. A fixed label,
never provider text.
*/
export const TASK_FAILURE_KINDS = ["startup", "cleanup", "turn", "cancelled", "generation_lost"] as const;

export type TaskFailureKind = (typeof TASK_FAILURE_KINDS)[number];

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["completed", "failed", "cancelled"]);

/**
One observed lifecycle transition of a delegated task.

`at` is the coordinator's own timestamp for the transition and `status` is the
state the task moved into, when the transition carried one. The transition's
own text is deliberately absent: it is model output.
*/
export interface TaskLifecycleEvent {
    readonly seq: number;
    readonly at: string;
    readonly type: "created" | "progress" | "status_changed" | "attention_required" | "cancel_requested";
    readonly status: TaskStatus | null;
}

/**
One delegated task's authoritative record.
*/
export interface DelegatedTaskEvidence {
    readonly taskId: string;
    readonly agent: string;
    readonly role: string;
    readonly status: TaskStatus;
    /**
  The session that delegated the task. This is the task's parent session, and
  it is what the Console links to.
  */
    readonly coordinatorSession: string;
    /**
  The session the task ran in.

  A worker session may be reused by a later task of the same coordinator, so
  the session's own evidence is not automatically this task's evidence; the
  task's window is what separates them.
  */
    readonly workerSession: string;
    readonly workspace: string | null;
    readonly groupId: string | null;
    readonly goalId: string | null;
    /**
  When the delegation was admitted under a verified execution context, when
  the coordinator attested it. `null` for a task that was never attested.
  */
    readonly admittedAt: string | null;
    readonly createdAt: string;
    readonly updatedAt: string;
    /**
  When the task reached a terminal state. `null` while the task is still open.
  */
    readonly endedAt: string | null;
    /**
  How long the task ran, in milliseconds. `null` while the task is still open.
  */
    readonly durationMs: number | null;
    /**
  True when another retained task of the same coordinator ran in the same
  worker session. A shared worker session is why a task's own evidence has to
  be scoped to the task's window rather than read as the whole session.
  */
    readonly sharedWorker: boolean;
    /**
  Why the task failed, as the coordinator classified it. `null` for a task
  that has not failed or whose record predates the classification.
  */
    readonly failureKind: TaskFailureKind | null;
    readonly events: readonly TaskLifecycleEvent[];
}

/**
The policies a `PreToolUse` hook can refuse a tool call under.
*/
export const HOOK_DENIAL_POLICIES = ["read-only", "orchestrator-git-history", "git-publication", "block-ccc-cli", "file-surface"] as const;

export type HookDenialPolicy = (typeof HOOK_DENIAL_POLICIES)[number];

const taskCountSchema = z.number().int().positive();
const policyCountsSchema = z.partialRecord(z.enum(HOOK_DENIAL_POLICIES), taskCountSchema);

/**
How often each policy refused a tool call during one task: counts only, never
the command, the reason or the tool's input. `partial` counts are a lower
bound, and unavailable never means that nothing was refused.
*/
export const taskHookDenialsSchema = z.discriminatedUnion("coverage", [
    z.strictObject({ coverage: z.literal("unavailable"), byPolicy: z.null() }),
    z.strictObject({
        coverage: z.enum(["observed", "partial"]),
        byPolicy: policyCountsSchema
    })
]);

export type TaskHookDenials = z.infer<typeof taskHookDenialsSchema>;

/**
The outcome of a delegated-task lookup.
*/
export type DelegatedTaskLookup =
    | {
          readonly status: "resolved";
          readonly task: DelegatedTaskEvidence;
          readonly diagnostics?: ScopedCodexTurnDiagnostics | undefined;
          readonly hookDenials?: TaskHookDenials | undefined;
      }
    | { readonly status: "unresolved" }
    | { readonly status: "conflict" };

const exactTaskIdSchema = z.string().refine((id) => exactTaskId(id) === id);

const taskStatusSchema = z.enum(TASK_STATUSES);

const taskLifecycleEventSchema = z
    .object({
        seq: z.number().int().positive(),
        at: z.string().datetime(),
        type: z.enum(["created", "progress", "status_changed", "attention_required", "cancel_requested"]),
        status: taskStatusSchema.nullable()
    })
    .strict();

export const delegatedTaskSchema = z
    .object({
        taskId: exactTaskIdSchema,
        agent: z.string(),
        role: z.string(),
        status: taskStatusSchema,
        coordinatorSession: z.string().min(1),
        workerSession: z.string().min(1),
        workspace: z.string().nullable(),
        groupId: z.string().nullable(),
        goalId: z.string().nullable(),
        admittedAt: z.string().datetime().nullable(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
        endedAt: z.string().datetime().nullable(),
        durationMs: z.number().int().nonnegative().nullable(),
        sharedWorker: z.boolean(),
        failureKind: z.enum(TASK_FAILURE_KINDS).nullable(),
        events: z.array(taskLifecycleEventSchema)
    })
    .strict();

const resolvedTaskLookupSchema = z
    .object({
        status: z.literal("resolved"),
        task: delegatedTaskSchema,
        diagnostics: scopedCodexTurnDiagnosticsSchema.optional(),
        hookDenials: taskHookDenialsSchema.optional()
    })
    .strict();

const unresolvedTaskLookupSchema = z.object({ status: z.literal("unresolved") }).strict();
const conflictTaskLookupSchema = z.object({ status: z.literal("conflict") }).strict();

export const delegatedTaskLookupSchema = z.discriminatedUnion("status", [
    resolvedTaskLookupSchema,
    unresolvedTaskLookupSchema,
    conflictTaskLookupSchema
]);

export const DELEGATED_TASK_LIST_LIMIT = 100;

/**
The newest retained tasks a caller may see. The totals count every one of
them, so a cut list never reads as the whole.
*/
export const delegatedTaskListSchema = z.strictObject({
    total: z.number().int().nonnegative(),
    byStatus: z.partialRecord(taskStatusSchema, taskCountSchema),
    tasks: z.array(delegatedTaskSchema.omit({ events: true })).max(DELEGATED_TASK_LIST_LIMIT)
});

export type DelegatedTaskList = z.infer<typeof delegatedTaskListSchema>;

/**
Whether a task has finished, so that its end time is a fact rather than an
absence.
*/
export function isTerminalTaskStatus(status: TaskStatus): boolean {
    return TERMINAL_TASK_STATUSES.has(status);
}
