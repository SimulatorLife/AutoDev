/**
Canonical XACPX orchestration record and IPC contracts.

Three owners produce the same shapes: the orchestration IPC server creates task,
event, and group records, the peer-delegation controller owns peer request
records, and the coordinator journal persists all of them. Each of those owners
used to declare the shapes independently, so the persisted journal format and
the live server types could drift apart.

These zod schemas are the single owner. The runtime types are inferred from
them, and the coordinator journal validates every persisted checkpoint against
them, so a producer that violates the contract fails at the persistence
boundary instead of silently writing an unreadable journal.
*/

import { providerRoutingIntentSchema, TASK_FAILURE_KINDS, type TaskFailureKind } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { xacpxTaskProvenanceSchema } from "../shared/execution-context.ts";

export const xacpxTaskStatusSchema = z.enum([
    "needs_confirmation",
    "queued",
    "running",
    "blocked",
    "waiting_for_human",
    "completed",
    "failed",
    "cancelled"
]);
export type XacpxTaskStatus = z.infer<typeof xacpxTaskStatusSchema>;

export const TERMINAL_XACPX_TASK_STATES: ReadonlySet<XacpxTaskStatus> = new Set(["completed", "failed", "cancelled"]);

/**
Why a delegated task ended the way it did.

A task's status is the execution's outcome, never a verdict the worker
reached: a delegated agent reports its conclusion in its result, and a
failed delegation delivered none. The kind names the execution reason, so
a reader can tell a delegation that never started from one whose outcome
was left uncertain and from one that was cancelled.

- `startup`: the session never opened, or the executor refused the
  configuration, before any work was submitted.
- `cleanup`: the work finished or failed and its session cleanup could
  not be verified, so the outcome is uncertain.
- `turn`: the work started and the turn did not finish.
- `cancelled`: the delegation was cancelled.
- `generation_lost`: the Router generation that owned the task was lost;
  the outcome is uncertain and was not replayed.
*/
const xacpxTaskFailureKindSchema = z.enum(TASK_FAILURE_KINDS);
export type XacpxTaskFailureKind = TaskFailureKind;

const XACPX_VALIDATOR_VERDICTS = ["passed", "failed", "inconclusive"] as const;
const xacpxValidatorVerdictSchema = z.enum(XACPX_VALIDATOR_VERDICTS);
export type XacpxValidatorVerdict = z.infer<typeof xacpxValidatorVerdictSchema>;

const LINE_BREAK_PATTERN = /\r?\n/u;
const VALIDATOR_VERDICT_LINE_PREFIX = "AUTODEV_VALIDATOR_VERDICT: ";

/**
Parse the structured verdict marker from a completed validator task's final
non-empty line. Never infers from prose, task title, or non-final lines.
*/
export function parseValidatorVerdict(resultText: string): XacpxValidatorVerdict | null {
    const lines = resultText.split(LINE_BREAK_PATTERN);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        if (line === undefined || line.trim().length === 0) continue;
        if (!line.startsWith(VALIDATOR_VERDICT_LINE_PREFIX)) return null;
        const verdict = xacpxValidatorVerdictSchema.safeParse(line.slice(VALIDATOR_VERDICT_LINE_PREFIX.length));
        return verdict.success ? verdict.data : null;
    }
    return null;
}

const xacpxTaskEventTypeSchema = z.enum(["created", "progress", "status_changed", "attention_required", "cancel_requested"]);

const xacpxTaskEventSchema = z
    .object({
        seq: z.number().int().positive(),
        at: z.string(),
        type: xacpxTaskEventTypeSchema,
        status: xacpxTaskStatusSchema.optional(),
        summary: z.string().optional(),
        message: z.string().optional()
    })
    .strict();
export type XacpxTaskEventRecord = Readonly<z.infer<typeof xacpxTaskEventSchema>>;

const taskOutcomeFields = {
    taskId: z.string().min(1),
    sourceHandle: z.string(),
    sourceKind: z.literal("coordinator"),
    coordinatorSession: z.string(),
    workerSession: z.string(),
    workspace: z.string(),
    cwd: z.string(),
    targetAgent: z.string(),
    role: z.string(),
    routingConstraint: providerRoutingIntentSchema.optional(),
    status: xacpxTaskStatusSchema,
    /**
    The execution reason a failed or cancelled task ended. Absent: the
    task did not fail, or the record predates this field.
    */
    failureKind: xacpxTaskFailureKindSchema.optional(),
    /**
    The structured verdict reported by a completed validator task on its final
    non-empty line. Never attached to a non-validator or non-completed task.
    */
    verdict: xacpxValidatorVerdictSchema.optional(),
    allocationUnavailable: z.literal(true).optional(),
    allocationLimited: z.literal(true).optional(),
    summary: z.string(),
    resultText: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    lastProgressAt: z.string().optional(),
    lastProgressSummary: z.string().optional(),
    /**
    The distinct tool calls the agent reported, and when it last reported on
    one. Progress newer than that is reasoning or output, not tool work.
    Absent: no tool activity was reported.
    */
    toolCalls: z.number().int().nonnegative().optional(),
    lastToolActivityAt: z.string().optional(),
    cancelRequestedAt: z.string().optional(),
    cancelCompletedAt: z.string().optional(),
    groupId: z.string().optional(),
    // Gateway-attested admission context (`shared/execution-context.ts`).
    // Absent: never attested -- a legacy record or a caller without a
    // gateway context -- and reported as unattributed, never inferred.
    provenance: xacpxTaskProvenanceSchema.optional(),
    ephemeralWorkerSession: z.boolean().optional(),
    eventSeq: z.number().int().positive()
};

/**
Only a completed validator task can carry a verdict.
*/
function hasPermittedVerdict(record: { readonly verdict?: unknown; readonly role: string; readonly status: string }): boolean {
    return record.verdict === undefined || (record.role === "validator" && record.status === "completed");
}
const VERDICT_ISSUE = { path: ["verdict"], message: "A validator verdict may only be recorded on a completed validator task." };

export const xacpxTaskRecordSchema = z
    .strictObject({ ...taskOutcomeFields, task: z.string(), events: z.array(xacpxTaskEventSchema) })
    .refine(hasPermittedVerdict, VERDICT_ISSUE);

/**
A task without its prompt and event history. A watch reports this on every
round: the caller wrote the prompt, and the reply lists the new events itself.
A full record reads as one too.
*/
export const xacpxTaskOutcomeSchema = z.object(taskOutcomeFields).refine(hasPermittedVerdict, VERDICT_ISSUE);
export type XacpxTaskOutcome = z.infer<typeof xacpxTaskOutcomeSchema>;
export type XacpxTaskRecord = z.infer<typeof xacpxTaskRecordSchema>;

export const xacpxGroupRecordSchema = z
    .object({
        groupId: z.string().min(1),
        coordinatorSession: z.string(),
        title: z.string(),
        createdAt: z.string(),
        updatedAt: z.string()
    })
    .strict();
export type XacpxGroupRecord = Readonly<z.infer<typeof xacpxGroupRecordSchema>>;

export const xacpxScopeActivitySchema = z.enum(["idle", "busy", "approval_required", "unavailable"]);
export const xacpxScopeProviderReadinessSchema = z
    .strictObject({
        activity: xacpxScopeActivitySchema,
        providerReady: z.boolean()
    })
    .refine(({ activity, providerReady }) => activity === "idle" || !providerReady, "Provider readiness requires idle workspace activity.");

/**
The lifecycle of one peer message (`agent.send`). A message is admitted
(`queued`) before it is delivered (`delivering`) and settles in one terminal
state. The admission state is durable, so an ambiguous admission still names a
message whose outcome the coordinator can observe later.
*/
const xacpxAgentMessageStatusSchema = z.enum(["queued", "delivering", "completed", "failed", "cancelled", "uncertain"]);
export type XacpxAgentMessageStatus = z.infer<typeof xacpxAgentMessageStatusSchema>;
export const TERMINAL_XACPX_AGENT_MESSAGE_STATES: ReadonlySet<XacpxAgentMessageStatus> = new Set(["completed", "failed", "cancelled", "uncertain"]);

/**
The delivery mode one admitted message carries. `queue` never cancels the
target's current turn; `interrupt` reserves the message as the target's next
turn after requesting cancellation of the turn it interrupts.
*/
const xacpxAgentMessageModeSchema = z.enum(["queue", "interrupt"]);
export type XacpxAgentMessageMode = z.infer<typeof xacpxAgentMessageModeSchema>;

/**
The mode the coordinator asked for. `auto` and `steer` never cancel the
target's turn.
*/
const xacpxAgentMessageRequestedModeSchema = z.enum(["auto", "steer", "queue", "interrupt"]);
export type XacpxAgentMessageRequestedMode = z.infer<typeof xacpxAgentMessageRequestedModeSchema>;

/**
The completion signal the coordinator asked for. `none` asks for no
completion signal, `notify` for the terminal state alone and `result` for
the terminal state and the peer's bounded final result.
*/
const xacpxAgentMessageCompletionSchema = z.enum(["none", "notify", "result"]);
export type XacpxAgentMessageCompletion = z.infer<typeof xacpxAgentMessageCompletionSchema>;

export const xacpxAgentMessageRecordSchema = z
    .object({
        messageId: z.string().min(1).max(128),
        coordinatorSession: z.string().min(1),
        sourceHandle: z.string().min(1),
        targetSession: z.string().min(1),
        targetRole: z.string().min(1),
        targetWorkspace: z.string().min(1),
        targetIntentHash: z
            .string()
            .regex(/^[a-f0-9]{64}$/u)
            .optional(),
        targetStateAtAdmission: z.enum(["idle", "busy"]).optional(),
        contentHash: z.string().min(1),
        contentLength: z.number().int().nonnegative(),
        requestedMode: xacpxAgentMessageRequestedModeSchema,
        mode: xacpxAgentMessageModeSchema,
        completion: xacpxAgentMessageCompletionSchema,
        replyTo: z.string().min(1).max(128).optional(),
        status: xacpxAgentMessageStatusSchema,
        createdAt: z.string(),
        updatedAt: z.string(),
        deliveredAt: z.string().optional(),
        interruptOutcome: z.enum(["requested", "not_active"]).optional(),
        completedAt: z.string().optional(),
        resultText: z.string().optional(),
        resultTruncated: z.boolean().optional(),
        error: z.string().optional()
    })
    .strict();
export type XacpxAgentMessageRecord = Readonly<z.infer<typeof xacpxAgentMessageRecordSchema>>;

/**
The admission receipt one peer message returns. It names the admitted message
and the state it was admitted in; it never carries the worker's outcome,
because admission is answered before the worker turn runs.
*/
export type XacpxAgentMessageReceipt = Readonly<{
    messageId: string;
    status: XacpxAgentMessageStatus;
    modeUsed: XacpxAgentMessageMode;
    route: "local";
    targetState: "idle" | "busy" | "unknown";
    completion: XacpxAgentMessageCompletion;
    admittedAt: string;
    deduplicated?: boolean;
}>;

export const xacpxPeerRequestStatusSchema = z.enum(["needs_confirmation", "running", "completed", "failed", "delivered", "cancelled"]);
export type XacpxPeerRequestStatus = z.infer<typeof xacpxPeerRequestStatusSchema>;
export const TERMINAL_XACPX_PEER_STATES: ReadonlySet<XacpxPeerRequestStatus> = new Set(["completed", "failed", "delivered", "cancelled"]);

const xacpxPeerEndpointReferenceSchema = z
    .object({
        alias: z.string(),
        workspace: z.string().optional()
    })
    .strict();

const xacpxPeerTargetSchema = z
    .object({
        alias: z.string(),
        workspace: z.string()
    })
    .strict();

export const xacpxPeerRequestRecordSchema = z
    .object({
        requestId: z.string().min(1),
        originator: xacpxPeerEndpointReferenceSchema,
        target: xacpxPeerTargetSchema,
        coordinator: z.string(),
        task: z.string(),
        status: xacpxPeerRequestStatusSchema,
        createdAt: z.string(),
        updatedAt: z.string(),
        approvedAt: z.string().optional(),
        approvedBy: z.string().optional(),
        startedAt: z.string().optional(),
        completedAt: z.string().optional(),
        deliveredAt: z.string().optional(),
        cancelledAt: z.string().optional(),
        targetTransportSession: z.string().optional(),
        result: z.string().optional(),
        resultTruncated: z.boolean().optional(),
        error: z.string().optional(),
        provenance: xacpxTaskProvenanceSchema.optional()
    })
    .strict();
export type XacpxPeerRequestRecord = Readonly<z.infer<typeof xacpxPeerRequestRecordSchema>>;

/**
The outcome of watching one delegated peer request: the request record as it
stood when the watch settled, and whether it settled terminal or timed out.

The shape is stated as a type because nothing parses it at runtime -- the
watch builds the record in process and hands it to the caller -- so a
validator here would never run.
*/
export type XacpxPeerWatchResult = Readonly<{
    status: "terminal" | "timeout";
    request: XacpxPeerRequestRecord;
}>;

/**
The Unix-domain-socket JSON-lines envelope. Unknown envelope keys are ignored
and a non-object `params` degrades to an empty object, which is the leniency
the official `xacpx mcp-stdio` frontend relies on.
*/
const xacpxRpcParametersSchema = z.preprocess(
    (value) => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : {}),
    z.record(z.string(), z.unknown())
);

export const xacpxRpcRequestSchema = z.object({
    id: z.string(),
    method: z.string(),
    params: xacpxRpcParametersSchema
});
const xacpxRpcErrorSchema = z
    .object({
        code: z.string(),
        message: z.string()
    })
    .strict();

export const xacpxRpcResponseSchema = z.discriminatedUnion("ok", [
    z.object({ id: z.string(), ok: z.literal(true), result: z.unknown() }),
    z.object({
        id: z.string(),
        ok: z.literal(false),
        error: xacpxRpcErrorSchema
    })
]);
export type XacpxRpcResponse = z.infer<typeof xacpxRpcResponseSchema>;
