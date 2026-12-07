import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
    CHATGPT_GOAL_DELIVERY_EVIDENCE,
    CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES,
    CHATGPT_GOAL_PROBE_BRIDGE_OUTCOMES,
    type ChatgptGoalProbeAmbiguity,
    chatgptGoalProbeAmbiguitySchema,
    type ChatgptGoalProbeEvidence,
    isChatgptConversationDigest
} from "@simulatorlife/autodev-core";
import { arePathsOverlapping } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "../shared/runtime-directory-lease.ts";
import type { SettleWorkspaceCommand } from "./command-scheduler.ts";
import {
    type CommandInputObservationFailure,
    commandInputObservationFailureSchema,
    type ExcludedInput,
    excludedInputSchema,
    MAX_EXCLUDED_INPUTS
} from "./commands-catalogue.ts";

const MAX_SCOPES = 1024;
const MAX_RECENT_IDEMPOTENCY_KEYS = 128;
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_RECORD_BYTES = 256 * 1024;
// Leave room for JSON escaping, checkpoints, and receipts within the record cap.
export const MAX_GOAL_COMMAND_LENGTH = 16 * 1024;
const MAX_GOAL_OBJECTIVE_LENGTH = MAX_GOAL_COMMAND_LENGTH - "/goal ".length;
const MAX_CHECKPOINTS = 32;
const MAX_VERIFIED_CHECKS = 32;
const MAX_WORKSPACE_PROGRESS_OPERATIONS = 512;
const MAX_CONSECUTIVE_FAILURES = 3;
const ACTIVE_COMMAND_MESSAGE = "A Commands execution is still active or awaiting workspace recovery.";
const REPEATED_FAILURES_MESSAGE = `Blocked after ${MAX_CONSECUTIVE_FAILURES} consecutive fresh check failures.`;
const MAX_RECENT_DISPATCHES = 16;
export const GOAL_PROBE_PERMIT_TTL_MS = 60_000;
const GOAL_PROBE_BRIDGE_WINDOW_MS = 60_000;
const PROBE_RECEIPT_RETENTION_MS = 10 * 60_000;
const MAX_PROBE_RECEIPTS = 256;
export const CONTINUATION_PERMIT_TTL_MS = 15 * 60_000;
export const CONTINUATION_SETTLEMENT_WINDOW_MS = 60_000;
const GOAL_RECORD_NAME = /^[0-9a-f]{64}\.json$/u;
const ROLE_PATTERN = /^[a-z0-9-]+$/u;
const SESSION_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/u;
const CHECK_NAME_PATTERN = /^[a-zA-Z0-9_.:/-]{1,80}$/u;
const RECORD_KEY_PATTERN = /^[0-9a-f]{64}$/u;
const LEADING_WHITESPACE_PATTERN = /^\s/u;
const SORT_KEY = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
Canonical prefix for app/gateway-generated continuation messages so they are
never misinterpreted as user-submitted `/goal` commands.
*/
export const CONTINUATION_PROMPT_PREFIX = "[AutoDev goal continuation]";

export type ParsedChatgptGoalCommand =
    | { readonly kind: "none" }
    | { readonly kind: "status" }
    | { readonly kind: "pause" }
    | { readonly kind: "resume" }
    | { readonly kind: "clear" }
    | { readonly kind: "start"; readonly objective: string };

/**
Strictly parse an explicitly submitted user `/goal` command.
Rejects leading indentation, quoted/blockquoted/code-fenced examples,
assistant/tool prefixes, generated continuation prompts, and NUL bytes.
*/
export function parseChatgptGoalCommand(raw: string): ParsedChatgptGoalCommand {
    if (
        typeof raw !== "string" ||
        raw.length > MAX_GOAL_COMMAND_LENGTH ||
        raw.includes("\0") ||
        raw.startsWith(CONTINUATION_PROMPT_PREFIX) ||
        !raw.startsWith("/goal")
    ) {
        return { kind: "none" };
    }
    const rest = raw.slice(5);
    if (rest.length === 0) return { kind: "status" };
    // Must be followed by whitespace (never `/goals` or `/goalie`).
    if (!LEADING_WHITESPACE_PATTERN.test(rest)) return { kind: "none" };
    const trimmed = rest.trim();
    if (trimmed.length === 0) return { kind: "status" };
    if (trimmed === "pause") return { kind: "pause" };
    if (trimmed === "resume") return { kind: "resume" };
    if (trimmed === "clear") return { kind: "clear" };
    return { kind: "start", objective: trimmed };
}

export const goalProbeBridgeOutcomeSchema = z.enum(CHATGPT_GOAL_PROBE_BRIDGE_OUTCOMES);
export type GoalProbeBridgeOutcome = z.infer<typeof goalProbeBridgeOutcomeSchema>;

const goalProbeReceiptSchema = z
    .strictObject({
        conversationDigest: z.string().regex(RECORD_KEY_PATTERN),
        role: z.string().max(64).regex(ROLE_PATTERN),
        receiptId: z.string().uuid(),
        issuedAt: z.number().int().nonnegative().safe(),
        claimedAt: z.number().int().nonnegative().safe().nullable(),
        widgetResourceUri: z.string().max(160).optional(),
        reportAuthorizationDigest: z.string().regex(RECORD_KEY_PATTERN).optional(),
        bridgeReport: z
            .strictObject({
                outcome: goalProbeBridgeOutcomeSchema,
                reportedAt: z.number().int().nonnegative().safe(),
                ambiguity: chatgptGoalProbeAmbiguitySchema.optional()
            })
            .refine(({ outcome, ambiguity }) => ambiguity === undefined || outcome === "ambiguous")
            .optional()
    })
    .refine((receipt) => (!receipt.reportAuthorizationDigest && !receipt.bridgeReport && !receipt.widgetResourceUri) || receipt.claimedAt !== null);
const goalProbeHistorySchema = z.strictObject({
    version: z.literal(1),
    receipts: z.array(goalProbeReceiptSchema).max(MAX_PROBE_RECEIPTS)
});

type GoalProbeReceipt = z.infer<typeof goalProbeReceiptSchema>;

function probeReceiptProtectedUntil(receipt: GoalProbeReceipt): number {
    const permitExpiry = receipt.issuedAt + GOAL_PROBE_PERMIT_TTL_MS;
    return receipt.claimedAt === null || receipt.bridgeReport
        ? permitExpiry
        : Math.max(permitExpiry, receipt.claimedAt + GOAL_PROBE_BRIDGE_WINDOW_MS);
}

export function goalProbeReceiptEvidence(receipt: GoalProbeReceipt): Omit<ChatgptGoalProbeEvidence, "role"> {
    return {
        probeId: receipt.receiptId,
        issuedAt: new Date(receipt.issuedAt).toISOString(),
        expiresAt: new Date(receipt.issuedAt + GOAL_PROBE_PERMIT_TTL_MS).toISOString(),
        claimedAt: receipt.claimedAt === null ? null : new Date(receipt.claimedAt).toISOString(),
        ...(receipt.claimedAt !== null && {
            reportExpiresAt: new Date(receipt.claimedAt + GOAL_PROBE_BRIDGE_WINDOW_MS).toISOString()
        }),
        ...(receipt.widgetResourceUri && { widgetResourceUri: receipt.widgetResourceUri }),
        widgetBridgeOutcome: receipt.bridgeReport?.outcome ?? "not_observed",
        ...(receipt.bridgeReport?.ambiguity && { widgetBridgeAmbiguity: receipt.bridgeReport.ambiguity }),
        ...(receipt.bridgeReport && { widgetReportedAt: new Date(receipt.bridgeReport.reportedAt).toISOString() }),
        hostDelivery: "not_observed" as const
    };
}

// A diagnostic can run without an authorized workspace.
export interface GoalProbeScope {
    readonly conversationKey: string;
    readonly role: string;
    readonly workspace: string | null;
    readonly session: string | null;
}

export interface GoalProbeReceiptStore {
    issue(conversationKey: string, role: string, receiptId: string, now: number): void;
    claim(scope: GoalProbeScope, receiptId: string, revision: number | null, widgetResourceUri: string, now: number): string | null;
    report(
        scope: GoalProbeScope,
        token: string,
        revision: number | null,
        outcome: GoalProbeBridgeOutcome,
        now: number,
        ambiguity?: ChatgptGoalProbeAmbiguity
    ): boolean;
    get(conversationKey: string, role: string, now: number): GoalProbeReceipt | null;
    listRecent(now?: number): readonly ChatgptGoalProbeEvidence[];
}

const revisionSchema = z.number().int().nonnegative().safe();
const idempotencyKeySchema = z
    .string()
    .min(16)
    .max(128)
    .regex(/^[A-Za-z0-9._:-]+$/u);
const titleSchema = z
    .string()
    .trim()
    .min(1)
    .max(160)
    .refine((value) => !value.includes("\0"));
const boundedTextSchema = z
    .string()
    .trim()
    .max(1000)
    .refine((value) => !value.includes("\0"));
const progressSummarySchema = z
    .string()
    .trim()
    .max(500)
    .refine((value) => !value.includes("\0"));
const evidenceItemSchema = z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine((value) => !value.includes("\0"));
const checkNameSchema = z.string().trim().regex(CHECK_NAME_PATTERN);
const requiredChecksSchema = z.array(checkNameSchema).max(8);
export const CHATGPT_GOAL_VERIFICATION_COMMANDS = [
    "typecheck",
    "test",
    "lint",
    "build",
    "knip",
    "knip_production",
    "duplicates",
    "duplicates_similar"
] as const;
const declaredChecksSchema = z.array(z.enum(CHATGPT_GOAL_VERIFICATION_COMMANDS)).max(8);

// Callers cannot self-attest `completed`; only gateway verification can set it.
const goalInputStatusSchema = z.enum(["open", "paused", "blocked", "completion_requested", "cancelled"]);
export const goalPersistedStatusSchema = z.enum(["open", "paused", "blocked", "completion_requested", "completed", "cancelled"]);
export type ChatgptGoalStatus = z.infer<typeof goalPersistedStatusSchema>;

const continuationRequestSchema = z.enum(["not_requested", "requested"]);
const checklistSchema = z.array(evidenceItemSchema).max(16);

export const goalStopCodeSchema = z.enum([
    "user_paused",
    "user_cancelled",
    "completed_verified",
    "budget_continuations_exhausted",
    "budget_wall_time_exhausted",
    "budget_no_progress_exhausted",
    "provider_quota_or_rate_limit",
    "human_input_or_approval_required",
    "external_blocker",
    "repeated_failures",
    "transport_unavailable",
    "transport_ambiguous",
    "operator_paused",
    "operator_cancelled",
    "browser_turn_cancelled"
]);
export type ChatgptGoalStopCode = z.infer<typeof goalStopCodeSchema>;

const stopReasonSchema = z.strictObject({
    code: goalStopCodeSchema,
    message: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .refine((value) => !value.includes("\0")),
    recordedAt: z.iso.datetime()
});
export type ChatgptGoalStopReason = z.infer<typeof stopReasonSchema>;

const executionIdSchema = z
    .string()
    .min(1)
    .max(128)
    .regex(/^[\w.:-]+$/u);
/**
An outcome no later observation of the same run can replace: the run's
result has been delivered and classified. `pending`, `blocked`, `unknown`
and `unavailable` record what could be observed so far and give way to it.
*/
const SETTLED_CHECK_OUTCOMES: ReadonlySet<ChatgptGoalVerifiedCheck["outcome"]> = new Set(["passed", "failed", "interrupted"]);
/**
Whether a later observation of one run replaces the check recorded for it.
A settled outcome is final, and a `pending` snapshot never replaces a result.
*/
function canSupersedeRunCheck(recorded: ChatgptGoalVerifiedCheck["outcome"], observed: ChatgptGoalVerifiedCheck["outcome"]): boolean {
    if (SETTLED_CHECK_OUTCOMES.has(recorded)) return false;
    return observed !== "pending" || recorded === "pending";
}
const verifiedCheckSchema = z.strictObject({
    id: z.string().min(1).max(128),
    source: z.enum(["gateway_command", "gateway_xacpx_validator"]),
    name: checkNameSchema,
    outcome: z.enum(["passed", "failed", "pending", "interrupted", "unavailable", "unknown", "blocked"]),
    observedAt: z.iso.datetime(),
    startedAt: z.iso.datetime().optional(),
    /**
  The one run this check observes: the native Commands task the gateway
  created for it. Every observation of that run (a hosted receipt, a status
  poll, a rejoined or repeated result read) updates this one check rather than
  adding another.
  */
    executionId: executionIdSchema.optional(),
    workspaceRevision: z.string().regex(RECORD_KEY_PATTERN).optional(),
    /**
  The workspace entries `workspaceRevision` leaves out. Completion compares
  the check against a fresh observation under exactly these exclusions.
  */
    workspaceExclusions: z.array(excludedInputSchema).max(MAX_EXCLUDED_INPUTS).optional(),
    stale: z.boolean().default(false),
    invalidatedAt: z.iso.datetime().nullable().default(null),
    detail: z
        .string()
        .trim()
        .max(240)
        .refine((value) => !value.includes("\0"))
        .optional()
});
export type ChatgptGoalVerifiedCheck = z.infer<typeof verifiedCheckSchema>;

const checkpointSchema = z.strictObject({
    revision: revisionSchema,
    recordedAt: z.iso.datetime(),
    status: goalPersistedStatusSchema,
    progressPercent: z.number().int().min(0).max(100),
    progressSummary: progressSummarySchema,
    remainingWorkCount: z.number().int().nonnegative(),
    verifiedCheckCount: z.number().int().nonnegative(),
    fingerprint: z.string().regex(/^[0-9a-f]{16}$/u)
});
export type ChatgptGoalCheckpoint = z.infer<typeof checkpointSchema>;

export const continuationDispatchOutcomeSchema = z.enum(["pending", "claimed", "acknowledged", "ambiguous", "denied", "expired", "cancelled"]);
export type ChatgptGoalDispatchStatus = z.infer<typeof continuationDispatchOutcomeSchema>;

const dispatchAttemptSchema = z.strictObject({
    dispatchId: z.string().uuid(),
    revision: revisionSchema,
    mode: z.enum(["user_confirmed", "automatic"]),
    status: continuationDispatchOutcomeSchema,
    progressFingerprint: z
        .string()
        .regex(/^[0-9a-f]{16}$/u)
        .optional(),
    observedProgress: z.number().nonnegative().int().safe().optional(),
    requestedAt: z.iso.datetime(),
    claimedAt: z.iso.datetime().nullable().default(null),
    settledAt: z.iso.datetime().nullable().default(null),
    // How delivery was established: a host or bridge acknowledgment, operator
    // reconciliation, or an independently observed turn in an enrolled tab.
    deliveryEvidence: z.enum(CHATGPT_GOAL_DELIVERY_EVIDENCE).optional(),
    reason: z
        .string()
        .trim()
        .max(240)
        .refine((value) => !value.includes("\0"))
        .nullable()
        .default(null)
});
export type ChatgptGoalDispatchAttempt = z.infer<typeof dispatchAttemptSchema>;

const observedUsageSchema = z.strictObject({
    continuationsDispatched: z.number().int().nonnegative().default(0),
    consecutiveNoProgress: z.number().int().nonnegative().default(0),
    consecutiveFailures: z.number().int().nonnegative().default(0),
    lastDispatchProgress: z.number().nonnegative().int().safe().default(0),
    activeElapsedMs: z.number().int().nonnegative().default(0),
    lastResumedAt: z.iso.datetime().nullable().default(null),
    // Older records retain the last accepted report fingerprint.
    lastProgressFingerprint: z
        .string()
        .regex(/^[0-9a-f]{16}$/u)
        .nullable()
        .optional(),
    lastDispatchAt: z.iso.datetime().nullable().default(null)
});
export type ChatgptGoalObservedUsage = z.infer<typeof observedUsageSchema>;

const defaultObservedUsage = (): ChatgptGoalObservedUsage => observedUsageSchema.parse({});

// Finite persisted limits enforced before every continuation dispatch and resume.
// Immutable for a goal's lifetime so updates cannot silently replenish budgets.
const continuationBudgetSchema = z.strictObject({
    maxContinuations: z.number().int().min(1).max(100).default(20),
    maxWallTimeMinutes: z.number().int().min(1).max(1440).default(120),
    maxNoProgressContinuations: z.number().int().min(1).max(10).default(3)
});
const defaultContinuationBudget = () => continuationBudgetSchema.parse({});

const rawGoalCommandSchema = z.string().max(MAX_GOAL_COMMAND_LENGTH);
const goalObjectiveSchema = z
    .string()
    .trim()
    .min(1)
    .max(MAX_GOAL_OBJECTIVE_LENGTH)
    .refine((value) => !value.includes("\0"));
const goalStartCommandSchema = rawGoalCommandSchema.refine(
    (command) => parseChatgptGoalCommand(command).kind === "start",
    "Expected an exact /goal <objective> command starting at the beginning of the message."
);

export const chatgptGoalSetInputSchema = z.strictObject({
    expectedRevision: revisionSchema,
    idempotencyKey: idempotencyKeySchema,
    title: titleSchema,
    description: boundedTextSchema.default(""),
    // Keep omitted optional fields absent from the mutation digest so existing
    // pre-upgrade set receipts can still be replayed with their original input.
    acceptanceCriteria: checklistSchema.optional(),
    remainingWork: checklistSchema.optional(),
    requiredChecks: declaredChecksSchema.optional(),
    budget: continuationBudgetSchema.optional(),
    rawCommand: goalStartCommandSchema.optional(),
    workspace: z.string().trim().min(1).max(4096).optional(),
    status: z.literal("open").default("open"),
    progressPercent: z.number().int().min(0).max(100).default(0),
    progressSummary: progressSummarySchema.default(""),
    evidence: z.array(evidenceItemSchema).max(8).default([]),
    continuationRequest: continuationRequestSchema.default("not_requested")
});
export type ChatgptGoalSetInput = z.infer<typeof chatgptGoalSetInputSchema>;

export const chatgptGoalStartToolInputSchema = chatgptGoalSetInputSchema.extend({
    rawCommand: goalStartCommandSchema,
    // A normal /goal opts into unattended continuation. A user may explicitly
    // choose the interactive fallback when an enrolled tab is unavailable.
    allowUserConfirmedFallback: z.boolean().default(false)
});

const callerStopCodeSchema = z.enum([
    "user_paused",
    "user_cancelled",
    "provider_quota_or_rate_limit",
    "human_input_or_approval_required",
    "external_blocker",
    "repeated_failures"
]);

// Caller reports are not authoritative verification. Require a concrete
// out-of-scope action before accepting a caller-requested external stop.
const externalBlockerEvidenceSchema = z.strictObject({
    kind: z.enum(["permission_denied", "external_dependency", "human_approval", "unsafe_workspace_conflict", "uncertain_execution"]),
    attemptedRecovery: evidenceItemSchema.max(110),
    requiredAction: evidenceItemSchema.max(110)
});

export const chatgptGoalUpdateInputSchema = z
    .strictObject({
        expectedRevision: revisionSchema,
        idempotencyKey: idempotencyKeySchema,
        title: titleSchema.optional(),
        description: boundedTextSchema.optional(),
        acceptanceCriteria: checklistSchema.optional(),
        remainingWork: checklistSchema.optional(),
        requiredChecks: declaredChecksSchema.optional(),
        status: goalInputStatusSchema.optional(),
        stopCode: callerStopCodeSchema.optional(),
        blockerEvidence: externalBlockerEvidenceSchema.optional(),
        stopMessage: z
            .string()
            .trim()
            .min(1)
            .max(300)
            .refine((value) => !value.includes("\0"))
            .optional(),
        humanSteering: z.boolean().optional(),
        reconcileDispatchId: z.string().uuid().optional(),
        reconcileOutcome: z.enum(["acknowledged", "cancelled"]).optional(),
        progressPercent: z.number().int().min(0).max(100).optional(),
        progressSummary: progressSummarySchema.optional(),
        evidence: z.array(evidenceItemSchema).max(8).optional(),
        continuationRequest: continuationRequestSchema.optional()
    })
    .refine(
        (input) => Object.keys(input).some((key) => key !== "expectedRevision" && key !== "idempotencyKey"),
        "At least one goal field must be updated."
    )
    .refine(
        (input) => (input.reconcileDispatchId === undefined) === (input.reconcileOutcome === undefined),
        "reconcileDispatchId and reconcileOutcome must be provided together."
    );
export type ChatgptGoalUpdateInput = z.infer<typeof chatgptGoalUpdateInputSchema>;

export const chatgptGoalUpdateToolInputSchema = chatgptGoalUpdateInputSchema
    .safeExtend({ rawCommand: rawGoalCommandSchema.optional() })
    .refine(({ rawCommand, status, humanSteering }) => {
        if (rawCommand === undefined) return status !== "paused" || humanSteering === true;
        const command = parseChatgptGoalCommand(rawCommand).kind;
        return (command === "pause" && status === "paused") || (command === "resume" && status === "open");
    }, "Use the exact /goal pause or /goal resume command for the corresponding status.");

export const chatgptGoalMutationInputSchema = z.strictObject({
    expectedRevision: revisionSchema,
    idempotencyKey: idempotencyKeySchema
});
export type ChatgptGoalMutationInput = z.infer<typeof chatgptGoalMutationInputSchema>;

export const chatgptGoalClearToolInputSchema = chatgptGoalMutationInputSchema.extend({
    rawCommand: rawGoalCommandSchema.refine((command) => parseChatgptGoalCommand(command).kind === "clear", "Expected the exact /goal clear command.")
});

const goalDataSchema = z.strictObject({
    id: z.string().uuid(),
    title: titleSchema,
    objective: goalObjectiveSchema.optional(),
    description: boundedTextSchema,
    // Default only for records written before these fields were introduced.
    acceptanceCriteria: checklistSchema.default([]),
    remainingWork: checklistSchema.default([]),
    requiredChecks: requiredChecksSchema.default([]),
    budget: continuationBudgetSchema.default(defaultContinuationBudget),
    status: goalPersistedStatusSchema,
    progressPercent: z.number().int().min(0).max(100),
    progressSummary: progressSummarySchema,
    evidence: z.array(evidenceItemSchema).max(8),
    verifiedChecks: z.array(verifiedCheckSchema).max(MAX_VERIFIED_CHECKS).default([]),
    lastWorkspaceMutationAt: z.iso.datetime().nullable().default(null),
    workspaceRevisionFailure: commandInputObservationFailureSchema.optional(),
    verificationPlanChangedAt: z.iso.datetime().nullable().default(null),
    workspaceProgressOperations: z
        .array(z.string().regex(/^[0-9a-f]{64}$/u))
        .max(MAX_WORKSPACE_PROGRESS_OPERATIONS)
        .default([]),
    validationProgressChecks: z.array(checkNameSchema).max(MAX_VERIFIED_CHECKS).default([]),
    lastProviderBlockerAt: z.iso.datetime().optional(),
    checkpoints: z.array(checkpointSchema).max(MAX_CHECKPOINTS).default([]),
    observedUsage: observedUsageSchema.default(defaultObservedUsage),
    stopReason: stopReasonSchema.nullable().default(null),
    inFlightDispatch: dispatchAttemptSchema.nullable().default(null),
    recentDispatches: z.array(dispatchAttemptSchema).max(MAX_RECENT_DISPATCHES).default([]),
    continuationRequest: continuationRequestSchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
});

const goalSchema = goalDataSchema.transform((goal) => ({
    ...goal,
    progressPercent: goal.status === "completed" ? 100 : Math.min(goal.progressPercent, 99),
    verifiedChecks: goal.verifiedChecks.map((check) => (!check.stale && isGoalCheckStale(check) ? { ...check, stale: true } : check)),
    // Normalize legacy records as well as newly written goals.
    continuationRequest: goal.status === "open" ? goal.continuationRequest : ("not_requested" as const)
}));
export type ChatgptGoal = z.infer<typeof goalSchema>;

const goalVerificationStatusSchema = z.enum(["verified", "failed", "stale", "unverified"]);
export type ChatgptGoalVerificationStatus = z.infer<typeof goalVerificationStatusSchema>;

const checkNamesSchema = z.array(checkNameSchema);
const goalVerificationSchema = z.strictObject({
    status: goalVerificationStatusSchema,
    passedChecks: checkNamesSchema,
    failedChecks: checkNamesSchema,
    staleChecks: checkNamesSchema,
    pendingChecks: checkNamesSchema,
    interruptedChecks: checkNamesSchema,
    unavailableChecks: checkNamesSchema,
    unknownChecks: checkNamesSchema,
    blockedChecks: checkNamesSchema,
    missingChecks: checkNamesSchema,
    remediatedValidatorFailures: checkNamesSchema
});
export type ChatgptGoalVerificationSummary = z.infer<typeof goalVerificationSchema>;

const goalRemainingBudgetSchema = z.strictObject({
    continuationsRemaining: z.number().int().nonnegative(),
    activeElapsedMs: z.number().int().nonnegative(),
    wallTimeMinutesRemaining: z.number().int().nonnegative(),
    noProgressContinuationsRemaining: z.number().int().nonnegative()
});
export type ChatgptGoalRemainingBudget = z.infer<typeof goalRemainingBudgetSchema>;

/**
One-time browser tab enrollment challenge (see chatgpt-browser-enrollments.ts).
*/
export const BROWSER_ENROLLMENT_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{32}$/u;
export const chatgptGoalLookupInputSchema = z.strictObject({
    dispatchId: z.string().uuid().optional(),
    enrollmentChallenge: z.string().regex(BROWSER_ENROLLMENT_CHALLENGE_PATTERN).optional()
});
export const chatgptGoalLookupOutputSchema = z.strictObject({
    status: z.enum(["unbound", "empty", "set"]),
    revision: revisionSchema.optional(),
    goal: goalDataSchema
        .omit({
            workspaceProgressOperations: true,
            validationProgressChecks: true
        })
        .nullable(),
    verification: goalVerificationSchema.optional(),
    remainingBudget: goalRemainingBudgetSchema.optional(),
    continuationTransport: z.enum(["unqualified", "enrolled_browser_tab"]),
    userConfirmedContinuation: z.enum(["configured", "unavailable"]),
    identityVerified: z.boolean().optional(),
    /**
  The conversation's `/goal` request held for browser tab verification, or
  the activation outcome when this call presented the enrollment challenge.
  */
    goalEnrollment: z
        .strictObject({
            state: z.enum(CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES),
            message: z.string().min(1).max(500)
        })
        .optional()
});

export const chatgptGoalMutationOutputSchema = z.strictObject({
    status: z.enum(["set", "updated", "cleared", "already_clear"]),
    revision: revisionSchema,
    goalId: z.string().uuid().nullable(),
    goalStatus: goalPersistedStatusSchema.optional(),
    workspaceRevisionFailure: commandInputObservationFailureSchema.optional(),
    verificationStatus: goalVerificationStatusSchema.optional(),
    missingChecks: checkNamesSchema.optional(),
    failedChecks: checkNamesSchema.optional(),
    staleChecks: checkNamesSchema.optional(),
    pendingChecks: checkNamesSchema.optional(),
    interruptedChecks: checkNamesSchema.optional(),
    unavailableChecks: checkNamesSchema.optional(),
    unknownChecks: checkNamesSchema.optional(),
    blockedChecks: checkNamesSchema.optional(),
    remediatedValidatorFailures: checkNamesSchema.optional(),
    /**
  Why a verified completion request was held open instead of completing.
  */
    completionHeldBy: z.string().min(1).max(500).optional(),
    stopReason: stopReasonSchema.nullable().optional(),
    recoveryRequired: z.string().min(1).max(500).optional()
});

/**
`set_goal` either registers the goal or, for an unenrolled conversation,
holds the validated request while its browser tab is verified.
*/
export const chatgptGoalStartOutputSchema = chatgptGoalMutationOutputSchema.extend({
    status: z.enum(["set", "updated", "cleared", "already_clear", "enrollment_pending"]),
    enrollment: z
        .strictObject({
            enrollmentId: z.string().uuid(),
            state: z.enum(CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES),
            expiresAt: z.iso.datetime(),
            nextStep: z.string().min(1).max(500)
        })
        .optional()
});

const receiptV1Schema = z.strictObject({
    idempotencyDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    requestDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    response: chatgptGoalMutationOutputSchema,
    expiresAt: z.number().safe()
});

const receiptV2Schema = z.strictObject({
    scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    idempotencyDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    requestDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    response: chatgptGoalMutationOutputSchema,
    expiresAt: z.number().safe()
});

const operatorClearReceiptSchema = z.strictObject({
    source: z.literal("operator_attestation"),
    revision: revisionSchema,
    clearedAt: z.iso.datetime(),
    reason: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .refine((value) => !value.includes("\0")),
    goal: goalSchema
});
export type ChatgptGoalOperatorClearReceipt = z.infer<typeof operatorClearReceiptSchema>;

const storedGoalV1Schema = z.strictObject({
    version: z.literal(1),
    scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    revision: revisionSchema,
    goal: goalSchema.nullable(),
    receipts: z.array(receiptV1Schema).max(MAX_RECENT_IDEMPOTENCY_KEYS),
    lastOperatorClear: operatorClearReceiptSchema.optional()
});

const settlementReceiptSchema = z.strictObject({
    digest: z.string().regex(RECORD_KEY_PATTERN),
    expiresAt: z.number().int().nonnegative().safe()
});

const storedGoalV2Schema = z
    .strictObject({
        version: z.literal(2),
        conversationDigest: z.string().regex(/^[0-9a-f]{64}$/u),
        ownerScopeDigest: z
            .string()
            .regex(/^[0-9a-f]{64}$/u)
            .nullable(),
        revision: revisionSchema,
        goal: goalSchema.nullable(),
        receipts: z.array(receiptV2Schema).max(MAX_RECENT_IDEMPOTENCY_KEYS),
        settlementDigest: z
            .string()
            .regex(/^[0-9a-f]{64}$/u)
            .optional(),
        settlementReceipts: z.array(settlementReceiptSchema).max(MAX_RECENT_DISPATCHES).optional(),
        lastOperatorClear: operatorClearReceiptSchema.optional()
    })
    .refine(
        (record) => (record.goal === null) === (record.ownerScopeDigest === null),
        "Active goals must record an owning binding digest; cleared records must not."
    )
    .refine(
        (record) => !record.settlementDigest || record.goal?.inFlightDispatch?.status === "claimed",
        "Settlement authorization requires an active continuation claim."
    );

const storedGoalSchema = z.union([storedGoalV1Schema, storedGoalV2Schema]);
type StoredGoalV1 = z.infer<typeof storedGoalV1Schema>;
type StoredGoalV2 = z.infer<typeof storedGoalV2Schema>;
type ReceiptV1 = z.infer<typeof receiptV1Schema>;
type ReceiptV2 = z.infer<typeof receiptV2Schema>;
export type MutationResponse = z.infer<typeof chatgptGoalMutationOutputSchema>;

const CROSS_BINDING_GOAL_ERROR = "An active goal for this conversation belongs to a different role, workspace, or session binding.";
const UNATTRIBUTED_V1_GOAL_ERROR =
    "An active legacy v1 goal record cannot be attributed to a conversation; its original binding must clear it or operator reconciliation is required.";
const ACTIVE_V1_CLEAR_REQUIRED_ERROR = "A legacy v1 goal record is active for this binding; clear it before starting a conversation-scoped goal.";
const IDEMPOTENCY_CONFLICT_ERROR = "An idempotency key cannot be reused for a different goal mutation.";
const IDEMPOTENCY_WINDOW_FULL_ERROR = "The goal idempotency window is full; retry after existing keys expire.";
const REVISION_LIMIT_ERROR = "Goal revision limit reached.";

export interface ChatgptGoalScope {
    readonly conversationKey: string;
    readonly role: string;
    readonly workspace: string;
    readonly session: string;
}

export interface ChatgptGoalUpdateOptions {
    readonly requiresResumeCommand?: boolean;
    readonly resumeBlockedReason?: string;
    readonly hasActiveWork?: boolean;
    /**
  The gateway's fixed summary of the active work, when there is some.
  */
    readonly activeWorkSummary?: string;
    /**
  Current workspace digests by exclusion key (`workspaceExclusionKey`); null
  where that observation could not be completed.
  */
    readonly workspaceRevisions?: Readonly<Record<string, string | null>>;
    readonly workspaceRevisionFailure?: CommandInputObservationFailure;
    readonly now?: number;
}

/**
The key a check's workspace digest is compared under: its exclusions.
*/
export function workspaceExclusionKey(exclusions: readonly ExcludedInput[] | undefined): string {
    return JSON.stringify((exclusions ?? []).map(({ path: entryPath, kind }) => [entryPath, kind]));
}

export interface ChatgptGoalProviderBlocker {
    /**
  The goal incarnation the failed task was admitted under (its provenance).
  */
    readonly goalId: string;
    readonly startedAt: string;
    readonly observedAt: string;
    readonly limitReached?: true;
}

export interface ChatgptGoalContinuationContext {
    readonly mode: "user_confirmed" | "automatic";
    readonly expectedRevision: number;
    readonly transportState: "unqualified" | "user_confirmed_only" | "qualified" | "unavailable";
    readonly transportUnavailableReason?: string;
    readonly unclaimableDispatchId?: string;
    readonly hasActiveWork?: boolean;
    readonly activeWorkSummary?: string;
    readonly requiresHumanInput?: boolean;
    readonly providerBlockedReason?: string;
    readonly observedProviderBlocker?: ChatgptGoalProviderBlocker;
    /**
  Per-turn readiness evidence an automatic dispatch requires: a verified
  browser tab enrollment for this conversation and a freshly observed,
  completed, settled turn in it. A transport label alone is never enough.
  */
    readonly automaticReadiness?: ChatgptGoalAutomaticReadiness;
    readonly now?: number;
}

export interface ChatgptGoalAutomaticReadiness {
    readonly enrollmentId: string;
    readonly turnKey: string;
    readonly observedAt: number;
}

/**
Automatic readiness older than this is not current-turn evidence.
*/
export const AUTOMATIC_READINESS_MAX_AGE_MS = 15_000;

export type ChatgptGoalContinuationDispatchResult =
    | {
          readonly dispatched: true;
          readonly dispatchId: string;
          readonly revision: number;
          readonly prompt: string;
          readonly remainingBudget: ChatgptGoalRemainingBudget;
      }
    | {
          readonly dispatched: false;
          readonly stopped: boolean;
          readonly waitReason?: string;
          readonly stopReason?: ChatgptGoalStopReason;
          readonly requiresReconciliation?: boolean;
          readonly revision: number;
          readonly message: string;
          readonly remainingBudget: ChatgptGoalRemainingBudget;
      };

export interface ChatgptGoalBindingReference {
    readonly conversationKey: string;
    readonly role: string;
    readonly workspace: string;
    readonly workspaceLabel: string;
    readonly session: string;
}

export interface ChatgptGoalOperatorRecord {
    readonly recordKey: string;
    readonly recordVersion: 1 | 2;
    readonly orphaned: boolean;
    readonly conversationKey: string | null;
    readonly role: string | null;
    readonly workspace: string | null;
    readonly workspaceLabel: string | null;
    readonly revision: number;
    readonly goal: ChatgptGoal;
    readonly verification: ChatgptGoalVerificationSummary;
    readonly remainingBudget: ChatgptGoalRemainingBudget;
}

type GoalOperatorActionTarget = {
    readonly recordKey: string;
    readonly expectedRevision: number;
    readonly reason?: string;
};

export type ChatgptGoalOperatorAction = GoalOperatorActionTarget &
    (
        | { readonly action: "pause" | "resume" | "cancel" }
        | { readonly action: "clear" }
        | {
              readonly action: "reconcile_ambiguous";
              readonly dispatchId: string;
              readonly outcome: "acknowledged" | "cancelled";
          }
    );

const workspaceInvalidationsSchema = z.record(z.string().uuid(), z.iso.datetime());
const commandMutationSchema = z.strictObject({
    id: z.string().uuid(),
    workspace: z.string().refine(path.isAbsolute)
});
const commandMutationsSchema = z.array(commandMutationSchema).max(MAX_SCOPES);
type PendingCommandMutation = z.infer<typeof commandMutationSchema>;

export interface ChatgptGoalStore {
    readonly probeReceipts: GoalProbeReceiptStore;
    assertUnboundRegistration(conversationKey: string, expectedRevision: number): void;
    get(binding: ChatgptGoalScope): {
        readonly status: "set" | "empty";
        readonly revision: number;
        readonly goal: ChatgptGoal | null;
    };
    set(binding: ChatgptGoalScope, input: ChatgptGoalSetInput): MutationResponse;
    update(binding: ChatgptGoalScope, input: ChatgptGoalUpdateInput, options?: ChatgptGoalUpdateOptions): MutationResponse;
    clear(binding: ChatgptGoalScope, input: ChatgptGoalMutationInput): MutationResponse;
    recordObservedCheck(
        binding: ChatgptGoalScope,
        check: {
            readonly source: "gateway_command" | "gateway_xacpx_validator";
            readonly name: string;
            readonly outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
            readonly detail?: string;
            readonly observedAt?: string;
            readonly startedAt?: string;
            readonly expectedGoalId?: string;
            readonly executionId?: string;
            readonly workspaceRevision?: string;
            readonly workspaceExclusions?: readonly ExcludedInput[];
            readonly stale?: boolean;
        }
    ): boolean;
    recordWorkspaceMutation(
        binding: ChatgptGoalScope,
        observation?: {
            readonly observedAt?: string;
            readonly expectedGoalId?: string;
            readonly observedProgress?: string;
        }
    ): boolean;
    recordSharedWorkspaceMutation(workspace: string): void;
    hasActiveGoalForWorkspace(workspace: string): boolean;
    beginWorkspaceCommand(workspace: string): SettleWorkspaceCommand;
    pendingWorkspaceCommands(workspace: string): readonly PendingCommandMutation[];
    recoverWorkspaceCommands(commands: readonly PendingCommandMutation[]): void;
    beginContinuationDispatch(binding: ChatgptGoalScope, context: ChatgptGoalContinuationContext): ChatgptGoalContinuationDispatchResult;
    settleContinuationDispatch(
        binding: ChatgptGoalScope,
        settlement: {
            readonly dispatchId: string;
            readonly outcome: Exclude<ChatgptGoalDispatchStatus, "pending">;
            readonly reason?: string;
            readonly settlementToken?: string;
            readonly observedProviderBlocker?: ChatgptGoalProviderBlocker;
            /**
      Only for `acknowledged`: delivery observed independently of the sender.
      */
            readonly deliveryEvidence?: "observed_turn";
            readonly now?: number;
        }
    ): {
        readonly settled: boolean;
        readonly status: ChatgptGoalDispatchStatus | null;
        readonly settlementToken?: string;
    };
    /**
  Record a definite browser stop or transport loss for an active goal.
  Revision-fenced; never touches an in-flight dispatch (settle it first).
  */
    stopForBrowserEvent(
        binding: ChatgptGoalScope,
        stop: {
            readonly expectedRevision: number;
            readonly code: "browser_turn_cancelled" | "transport_unavailable";
            readonly message: string;
            readonly now?: number;
        }
    ): { readonly stopped: boolean; readonly revision: number };
    listOperatorGoals(bindings?: readonly ChatgptGoalBindingReference[], now?: number): readonly ChatgptGoalOperatorRecord[];
    getLastOperatorClear(recordKey: string): ChatgptGoalOperatorClearReceipt | null;
    applyOperatorAction(
        action: ChatgptGoalOperatorAction,
        now?: number
    ): {
        readonly recordKey: string;
        readonly revision: number;
        readonly status: ChatgptGoalStatus | "cleared";
    };
}

function digest(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex");
}

function canSettleDispatch(status: ChatgptGoalDispatchStatus, settlementDigest: string | undefined, token: string | undefined): boolean {
    if (status !== "claimed") return token === undefined;
    if (!token || !settlementDigest) return false;
    return timingSafeEqual(Buffer.from(digest(token), "hex"), Buffer.from(settlementDigest, "hex"));
}

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;
        return `{${Object.keys(record)
            .sort(SORT_KEY)
            .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
            .join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

function probeConversationDigest(conversationKey: string): string {
    return digest(canonical(["goal-probe", conversationKey]));
}

function probeReportDigest(scope: GoalProbeScope, receiptId: string, revision: number | null, token: string): string {
    return digest(canonical(["goal-probe-report", scope.conversationKey, scope.role, scope.workspace, scope.session, receiptId, revision, token]));
}

function goalConversationDigest(conversationKey: string): string {
    return digest(canonical(["conversation", conversationKey]));
}

export function goalBindingDigests(binding: ChatgptGoalScope): {
    readonly conversation: string;
    readonly scope: string;
} {
    const { conversationKey, role, workspace, session } = binding;
    if (!isChatgptConversationDigest(conversationKey) || !path.isAbsolute(workspace) || !ROLE_PATTERN.test(role) || !SESSION_PATTERN.test(session)) {
        throw new Error("An authenticated conversation and assigned workspace are required.");
    }
    return {
        conversation: goalConversationDigest(conversationKey),
        scope: digest(canonical([conversationKey, role, path.resolve(workspace), session]))
    };
}

function isGoalExecutionActive(status: ChatgptGoalStatus): boolean {
    return status === "open" || status === "completion_requested";
}

export function computeGoalActiveElapsedMs(
    goal: Pick<ChatgptGoal, "status" | "observedUsage" | "createdAt" | "updatedAt">,
    now: number = Date.now()
): number {
    let elapsed = goal.observedUsage.activeElapsedMs;
    if (isGoalExecutionActive(goal.status)) {
        const startSource = goal.observedUsage.lastResumedAt ?? (goal.status === "completion_requested" ? goal.updatedAt : goal.createdAt);
        const started = Date.parse(startSource);
        if (Number.isFinite(started) && now > started) {
            elapsed += now - started;
        }
    }
    return Math.max(0, Math.floor(elapsed));
}

export function computeGoalRemainingBudget(
    goal: Pick<ChatgptGoal, "status" | "budget" | "observedUsage" | "createdAt" | "updatedAt" | "inFlightDispatch">,
    now: number = Date.now()
): ChatgptGoalRemainingBudget {
    const activeElapsedMs = computeGoalActiveElapsedMs(goal, now);
    const maxWallMs = goal.budget.maxWallTimeMinutes * 60_000;
    // Attempts written before acceptance accounting already spent their slot.
    const reserved = goal.inFlightDispatch?.progressFingerprint === undefined ? 0 : 1;
    return {
        continuationsRemaining: Math.max(0, goal.budget.maxContinuations - goal.observedUsage.continuationsDispatched - reserved),
        activeElapsedMs,
        wallTimeMinutesRemaining: Math.max(0, Math.ceil((maxWallMs - activeElapsedMs) / 60_000)),
        noProgressContinuationsRemaining: Math.max(0, goal.budget.maxNoProgressContinuations - goal.observedUsage.consecutiveNoProgress)
    };
}

function compareGoalChecks(left: ChatgptGoalVerifiedCheck, right: ChatgptGoalVerifiedCheck): number {
    const orderTime = (check: ChatgptGoalVerifiedCheck) =>
        Date.parse(check.source === "gateway_command" ? (check.startedAt ?? check.observedAt) : check.observedAt);
    return orderTime(left) - orderTime(right) || Date.parse(left.observedAt) - Date.parse(right.observedAt);
}

function latestGoalChecks(checks: readonly ChatgptGoalVerifiedCheck[]) {
    const latestByName = new Map<string, ChatgptGoalVerifiedCheck>();
    for (const check of checks) {
        const prior = latestByName.get(check.name);
        if (!prior || compareGoalChecks(check, prior) >= 0) {
            latestByName.set(check.name, check);
        }
    }
    return latestByName;
}

function isValidatorFailure(check: ChatgptGoalVerifiedCheck): boolean {
    return check.source === "gateway_xacpx_validator" && check.outcome === "failed";
}

function latestValidatorFailure(checks: readonly ChatgptGoalVerifiedCheck[]): ChatgptGoalVerifiedCheck | null {
    let latest: ChatgptGoalVerifiedCheck | null = null;
    for (const check of checks) {
        if (isValidatorFailure(check) && (!latest || Date.parse(check.observedAt) > Date.parse(latest.observedAt))) {
            latest = check;
        }
    }
    return latest;
}

function isGoalCheckStale(check: ChatgptGoalVerifiedCheck): boolean {
    return check.stale || check.startedAt === undefined || (check.source === "gateway_xacpx_validator" && check.outcome === "passed");
}

function hasNewVerificationRequirements(
    goal: Pick<ChatgptGoal, "acceptanceCriteria" | "requiredChecks">,
    patch: Pick<ChatgptGoalUpdateInput, "acceptanceCriteria" | "requiredChecks">
): boolean {
    const acceptanceCriteria = patch.acceptanceCriteria ?? goal.acceptanceCriteria;
    const requiredChecks: readonly string[] = patch.requiredChecks ?? goal.requiredChecks;
    if (
        goal.acceptanceCriteria.some((criterion) => !acceptanceCriteria.includes(criterion)) ||
        goal.requiredChecks.some((check) => !requiredChecks.includes(check))
    ) {
        throw new Error("Completion requirements already recorded for this goal must be retained.");
    }

    return (
        acceptanceCriteria.some((criterion) => !goal.acceptanceCriteria.includes(criterion)) ||
        requiredChecks.some((check) => !goal.requiredChecks.includes(check))
    );
}

function invalidateGoalChecks(checks: readonly ChatgptGoalVerifiedCheck[], invalidatedAt: string, startedBy = Infinity): ChatgptGoalVerifiedCheck[] {
    return checks.map((check) =>
        check.stale || Date.parse(check.startedAt ?? check.observedAt) > startedBy ? check : { ...check, stale: true, invalidatedAt }
    );
}

/**
Evaluate independent, gateway-observed verification checks on a goal.
Caller-reported `evidence` strings never count as verified checks.
*/
export function evaluateGoalVerification(
    goal: Pick<ChatgptGoal, "acceptanceCriteria" | "remainingWork" | "requiredChecks" | "verifiedChecks" | "workspaceRevisionFailure">
): ChatgptGoalVerificationSummary {
    const latestByName = latestGoalChecks(goal.verifiedChecks);
    const validatorFailure = latestValidatorFailure(goal.verifiedChecks);
    const validatorFailureAt = validatorFailure ? Date.parse(validatorFailure.observedAt) : Infinity;
    const hasValidatorRemediation =
        validatorFailure !== null &&
        goal.requiredChecks.length > 0 &&
        goal.requiredChecks.every((name) => {
            const check = latestByName.get(name);
            return (
                check?.source === "gateway_command" &&
                check.outcome === "passed" &&
                !isGoalCheckStale(check) &&
                Date.parse(check.startedAt ?? "") > validatorFailureAt
            );
        });
    const remediatedValidatorFailures: string[] = [];
    const passedChecks: string[] = [];
    const failedChecks: string[] = [];
    const staleChecks: string[] = [];
    const pendingChecks: string[] = [];
    const interruptedChecks: string[] = [];
    const unavailableChecks: string[] = [];
    const unknownChecks: string[] = [];
    const blockedChecks: string[] = [];
    for (const [name, check] of latestByName) {
        if (hasValidatorRemediation && isValidatorFailure(check)) {
            remediatedValidatorFailures.push(name);
        } else if (isGoalCheckStale(check)) {
            staleChecks.push(name);
        } else if (check.outcome === "passed") {
            passedChecks.push(name);
        } else if (check.outcome === "failed") {
            failedChecks.push(name);
        } else if (check.outcome === "pending") {
            pendingChecks.push(name);
        } else if (check.outcome === "interrupted") {
            interruptedChecks.push(name);
        } else if (check.outcome === "unavailable") {
            unavailableChecks.push(name);
        } else if (check.outcome === "blocked") {
            blockedChecks.push(name);
        } else {
            unknownChecks.push(name);
        }
    }
    passedChecks.sort(SORT_KEY);
    failedChecks.sort(SORT_KEY);
    staleChecks.sort(SORT_KEY);
    pendingChecks.sort(SORT_KEY);
    interruptedChecks.sort(SORT_KEY);
    unavailableChecks.sort(SORT_KEY);
    unknownChecks.sort(SORT_KEY);
    blockedChecks.sort(SORT_KEY);

    const missingChecks = goal.requiredChecks.filter((name) => !latestByName.has(name)).sort(SORT_KEY);

    let status: ChatgptGoalVerificationStatus;
    if (failedChecks.length > 0) {
        status = "failed";
    } else if (goal.requiredChecks.some((name) => staleChecks.includes(name))) {
        status = "stale";
    } else if (missingChecks.length > 0) {
        status = "unverified";
    } else if (
        goal.acceptanceCriteria.length > 0 &&
        goal.remainingWork.length === 0 &&
        goal.requiredChecks.length > 0 &&
        goal.requiredChecks.every((name) => passedChecks.includes(name)) &&
        staleChecks.length === 0 &&
        goal.workspaceRevisionFailure !== "observation_capacity"
    ) {
        status = "verified";
    } else if (passedChecks.length === 0 && staleChecks.length > 0) {
        status = "stale";
    } else {
        status = "unverified";
    }

    return {
        status,
        passedChecks,
        failedChecks,
        staleChecks,
        pendingChecks,
        interruptedChecks,
        unavailableChecks,
        unknownChecks,
        blockedChecks,
        missingChecks,
        remediatedValidatorFailures: remediatedValidatorFailures.sort(SORT_KEY)
    };
}

function checkpointFingerprint(
    goal: Pick<ChatgptGoal, "acceptanceCriteria" | "remainingWork" | "progressPercent" | "progressSummary" | "evidence" | "verifiedChecks">
): string {
    const checks = Array.from(
        latestGoalChecks(goal.verifiedChecks),
        ([name, check]) => [name, { outcome: check.outcome, stale: isGoalCheckStale(check) }] as const
    );
    const verifiedChecks = Object.fromEntries(checks);
    return digest(
        canonical({
            acceptanceCriteria: goal.acceptanceCriteria,
            remainingWork: goal.remainingWork,
            progressPercent: goal.progressPercent,
            progressSummary: goal.progressSummary,
            evidence: goal.evidence,
            verifiedChecks
        })
    ).slice(0, 16);
}

function countObservedProgress(goal: ChatgptGoal): number {
    return goal.workspaceProgressOperations.length + goal.validationProgressChecks.length;
}

function countNoProgressDispatch(usage: ChatgptGoalObservedUsage, observedProgress: number): number {
    if (usage.continuationsDispatched === 0 || observedProgress > usage.lastDispatchProgress) return 0;
    return usage.consecutiveNoProgress + 1;
}

function accountSettledDispatch(usage: ChatgptGoalObservedUsage, attempt: ChatgptGoalDispatchAttempt): ChatgptGoalObservedUsage {
    if (attempt.status !== "acknowledged" || attempt.progressFingerprint === undefined) return usage;
    const observedProgress = attempt.observedProgress ?? usage.lastDispatchProgress;
    return {
        ...usage,
        continuationsDispatched: usage.continuationsDispatched + 1,
        consecutiveNoProgress: countNoProgressDispatch(usage, observedProgress),
        lastDispatchProgress: observedProgress,
        lastDispatchAt: attempt.settledAt ?? attempt.requestedAt
    };
}

function appendCheckpoint(goal: ChatgptGoal, revision: number, recordedAt: string): ChatgptGoalCheckpoint[] {
    const verifiedCheckCount = evaluateGoalVerification(goal).passedChecks.length;
    const entry: ChatgptGoalCheckpoint = {
        revision,
        recordedAt,
        status: goal.status,
        progressPercent: goal.progressPercent,
        progressSummary: goal.progressSummary,
        remainingWorkCount: goal.remainingWork.length,
        verifiedCheckCount,
        fingerprint: checkpointFingerprint(goal)
    };
    const combined = [...goal.checkpoints, entry];
    return combined.length > MAX_CHECKPOINTS ? combined.slice(combined.length - MAX_CHECKPOINTS) : combined;
}

function pushRecentDispatch(history: readonly ChatgptGoalDispatchAttempt[], entry: ChatgptGoalDispatchAttempt): ChatgptGoalDispatchAttempt[] {
    const next = [...history, entry];
    return next.length > MAX_RECENT_DISPATCHES ? next.slice(next.length - MAX_RECENT_DISPATCHES) : next;
}

function cancelUnclaimedDispatch(goal: ChatgptGoal, nowIso: string, reason: string): Pick<ChatgptGoal, "inFlightDispatch" | "recentDispatches"> {
    if (goal.inFlightDispatch?.status !== "pending") {
        return {
            inFlightDispatch: goal.inFlightDispatch,
            recentDispatches: goal.recentDispatches
        };
    }
    const cancelled: ChatgptGoalDispatchAttempt = {
        ...goal.inFlightDispatch,
        status: "cancelled",
        settledAt: nowIso,
        reason
    };
    return {
        inFlightDispatch: null,
        recentDispatches: pushRecentDispatch(goal.recentDispatches, cancelled)
    };
}

function reconcileAmbiguousDispatch(
    goal: ChatgptGoal,
    reconciliation: {
        readonly dispatchId: string;
        readonly outcome: "acknowledged" | "cancelled";
        readonly settledAt: string;
        readonly reason: string;
    }
): ChatgptGoal {
    const attempt = goal.inFlightDispatch;
    if (attempt?.status !== "ambiguous" || attempt.dispatchId !== reconciliation.dispatchId) {
        throw new Error("No matching ambiguous continuation dispatch is awaiting reconciliation.");
    }
    const reconciled: ChatgptGoalDispatchAttempt = {
        ...attempt,
        status: reconciliation.outcome,
        settledAt: reconciliation.settledAt,
        reason: reconciliation.reason,
        ...(reconciliation.outcome === "acknowledged" && { deliveryEvidence: "operator" as const })
    };
    return {
        ...goal,
        inFlightDispatch: null,
        stopReason: goal.stopReason?.code === "transport_ambiguous" ? null : goal.stopReason,
        recentDispatches: pushRecentDispatch(goal.recentDispatches, reconciled),
        observedUsage: accountSettledDispatch(goal.observedUsage, reconciled)
    };
}

function markDispatchAmbiguous(goal: ChatgptGoal, attempt: ChatgptGoalDispatchAttempt, settledAt: string, reason: string): ChatgptGoal {
    return {
        ...goal,
        inFlightDispatch: { ...attempt, status: "ambiguous", settledAt, reason },
        stopReason: goal.stopReason ?? {
            code: "transport_ambiguous",
            message: reason,
            recordedAt: settledAt
        }
    };
}

function recoverInactiveDispatch(goal: ChatgptGoal, revision: number, now: number): ChatgptGoal {
    const attempt = goal.inFlightDispatch;
    if (!attempt || attempt.status === "ambiguous") return goal;
    if (attempt.status === "pending") {
        const expiredAt = Date.parse(attempt.requestedAt) + CONTINUATION_PERMIT_TTL_MS;
        const isSuperseded = attempt.revision !== revision;
        if (!isSuperseded && now < expiredAt) return goal;
        return {
            ...goal,
            ...cancelUnclaimedDispatch(
                goal,
                isSuperseded ? goal.updatedAt : new Date(expiredAt).toISOString(),
                isSuperseded
                    ? "The goal revision changed before the gateway recorded a claim."
                    : "The continuation permit expired before the gateway recorded a claim."
            )
        };
    }
    if (attempt.status === "claimed") {
        const expiry = Date.parse(attempt.claimedAt ?? attempt.requestedAt) + CONTINUATION_SETTLEMENT_WINDOW_MS;
        if (now < expiry) return goal;
        return markDispatchAmbiguous(
            goal,
            attempt,
            new Date(expiry).toISOString(),
            "The gateway did not observe settlement after the claim. Delivery is unknown."
        );
    }
    return goal;
}

function assertClearableDispatch(goal: ChatgptGoal): void {
    if (goal.inFlightDispatch?.status === "claimed" || goal.inFlightDispatch?.status === "ambiguous") {
        throw new Error("Reconcile the continuation dispatch before clearing this goal.");
    }
}

function assertGoalCanReopen(goal: ChatgptGoal, now: number, options: ChatgptGoalUpdateOptions): void {
    if (goal.status === "paused" || goal.status === "blocked") {
        if (options.requiresResumeCommand) {
            throw new Error("Resuming a paused or blocked goal requires the exact /goal resume command.");
        }
        if (options.resumeBlockedReason) throw new Error(options.resumeBlockedReason);
    }
    const remaining = computeGoalRemainingBudget(goal, now);
    if (remaining.continuationsRemaining <= 0) {
        throw new Error("Continuation turn budget is exhausted; clear the goal before starting new work.");
    }
    if (remaining.wallTimeMinutesRemaining <= 0) {
        throw new Error("Active wall-time budget is exhausted; clear the goal before starting new work.");
    }
    assertSettledDispatchBeforeResume(goal);
}

function assertSettledDispatchBeforeResume(goal: ChatgptGoal): void {
    if (goal.inFlightDispatch?.status === "claimed") {
        throw new Error("Wait for the claimed continuation to settle before resuming.");
    }
    if (goal.inFlightDispatch?.status === "ambiguous") {
        throw new Error("Reconcile the ambiguous continuation dispatch before resuming.");
    }
}

const RECOVERY_REQUIRED_MESSAGE =
    "Recoverable or unsubstantiated blocker: investigate failures, coordinate overlapping changes, and rerun stale or failed required checks. Continue within the existing budget; report a concrete external action only if recovery cannot safely proceed.";

function callerBlockNeedsRecovery(goal: ChatgptGoal, input: ChatgptGoalUpdateInput): boolean {
    if (input.status !== "blocked" || !isGoalExecutionActive(goal.status)) return false;
    if (input.stopCode === "repeated_failures") return goal.observedUsage.consecutiveFailures < MAX_CONSECUTIVE_FAILURES;
    // The gateway cannot independently observe the native ChatGPT account quota.
    if (input.stopCode === "provider_quota_or_rate_limit") return !input.stopMessage;
    return (
        (input.stopCode !== "external_blocker" && input.stopCode !== "human_input_or_approval_required") ||
        !input.blockerEvidence ||
        (input.stopCode === "human_input_or_approval_required" && input.blockerEvidence.kind !== "human_approval")
    );
}

function goalUpdateStopReason(
    goal: ChatgptGoal,
    status: ChatgptGoalStatus,
    input: ChatgptGoalUpdateInput,
    recordedAt: string
): ChatgptGoalStopReason | null {
    if (status === "open") return goal.status === "open" ? goal.stopReason : null;
    const { stopCode, stopMessage, progressSummary, reconcileOutcome } = input;
    const isUserPauseAfterBudgetStop = input.status === "paused" && isBudgetPaused(goal);
    if (!isUserPauseAfterBudgetStop && !stopCode && (!stopMessage || reconcileOutcome) && status === goal.status) {
        return goal.stopReason;
    }
    if (status === "blocked" && input.blockerEvidence && (stopCode === "external_blocker" || stopCode === "human_input_or_approval_required")) {
        const { kind, attemptedRecovery, requiredAction } = input.blockerEvidence;
        return { code: stopCode, message: `Reported ${kind}: tried ${attemptedRecovery}; requires ${requiredAction}`, recordedAt };
    }
    if (stopCode) return { code: stopCode, message: stopMessage ?? `Goal stopped (${stopCode}).`, recordedAt };
    switch (status) {
        case "paused": {
            return { code: "user_paused", message: stopMessage ?? "Goal paused.", recordedAt };
        }
        case "cancelled": {
            return { code: "user_cancelled", message: stopMessage ?? "Goal cancelled.", recordedAt };
        }
        case "blocked": {
            return {
                code: "external_blocker",
                message: stopMessage ?? (progressSummary || goal.progressSummary || "Goal blocked."),
                recordedAt
            };
        }
        default: {
            return goal.stopReason;
        }
    }
}

function isBudgetPaused(goal: ChatgptGoal): boolean {
    return (
        goal.status === "paused" &&
        (goal.stopReason?.code === "budget_continuations_exhausted" || goal.stopReason?.code === "budget_wall_time_exhausted")
    );
}

export function canRequestGoalCompletion(goal: ChatgptGoal): boolean {
    return (
        isGoalExecutionActive(goal.status) || isBudgetPaused(goal) || (goal.status === "blocked" && goal.stopReason?.code === "transport_unavailable")
    );
}

/**
Why a verified goal cannot complete yet, or null when nothing holds it.
*/
function goalCompletionHold(goal: ChatgptGoal, options: ChatgptGoalUpdateOptions, hasPendingCommand: () => boolean): string | null {
    if (goal.inFlightDispatch !== null) return "A continuation dispatch for this goal is still in flight.";
    if (options.hasActiveWork !== false) return options.activeWorkSummary ?? "The gateway could not verify that workspace work has settled.";
    if (hasPendingCommand()) return "A workspace command for this goal has not settled.";
    return null;
}

function verifyGoalCompletion(
    candidate: ChatgptGoal,
    previous: ChatgptGoal,
    options: ChatgptGoalUpdateOptions,
    nowIso: string,
    hasPendingCommand: () => boolean
): { readonly goal: ChatgptGoal; readonly verification?: ChatgptGoalVerificationSummary; readonly completionHeldBy?: string } {
    if (candidate.status !== "completion_requested") return { goal: candidate };
    if (!canRequestGoalCompletion(previous)) {
        throw new Error("Resume the paused or blocked goal before requesting completion.");
    }
    if (candidate.acceptanceCriteria.length === 0 || candidate.evidence.length === 0) {
        throw new Error("Completion requests require acceptance criteria and evidence; verification is not yet available.");
    }
    if (candidate.remainingWork.length > 0) {
        throw new Error("Completion cannot be requested while remaining work is recorded.");
    }
    let goal = candidate;
    if (options.workspaceRevisionFailure === "observation_capacity") {
        goal = { ...goal, workspaceRevisionFailure: options.workspaceRevisionFailure };
    } else if (options.workspaceRevisions !== undefined) {
        const revisions = options.workspaceRevisions;
        const isUnobserved = Object.values(revisions).includes(null);
        goal = {
            ...goal,
            workspaceRevisionFailure: options.workspaceRevisionFailure ?? (isUnobserved ? goal.workspaceRevisionFailure : undefined),
            verifiedChecks: goal.verifiedChecks.map((check) =>
                check.source === "gateway_command" &&
                check.outcome === "passed" &&
                !check.stale &&
                check.workspaceRevision !== (revisions[workspaceExclusionKey(check.workspaceExclusions)] ?? null)
                    ? { ...check, stale: true, invalidatedAt: nowIso }
                    : check
            )
        };
    }
    const verification = evaluateGoalVerification(goal);
    const completionHeldBy = verification.status === "verified" ? goalCompletionHold(goal, options, hasPendingCommand) : null;
    if (completionHeldBy === null && verification.status === "verified") {
        return {
            goal: {
                ...goal,
                status: "completed",
                progressPercent: 100,
                observedUsage: { ...goal.observedUsage, lastResumedAt: null },
                continuationRequest: "not_requested",
                stopReason: {
                    code: "completed_verified",
                    message: `Verified by gateway checks: ${verification.passedChecks.join(", ")}.`,
                    recordedAt: nowIso
                }
            },
            verification
        };
    }
    if (!isGoalExecutionActive(previous.status)) {
        goal = {
            ...goal,
            status: previous.status,
            observedUsage: { ...goal.observedUsage, lastResumedAt: null },
            stopReason: previous.stopReason,
            continuationRequest: "not_requested"
        };
    }
    return { goal, verification, ...(completionHeldBy && { completionHeldBy }) };
}

const continuationPreemptingStatuses = new Set<ChatgptGoalStatus>(["paused", "cancelled", "blocked", "completion_requested"]);

function bankActiveElapsed(goal: ChatgptGoal, now: number, nextStatus: ChatgptGoalStatus, nowIso: string): ChatgptGoalObservedUsage {
    const currentElapsed = computeGoalActiveElapsedMs(goal, now);
    if (isGoalExecutionActive(nextStatus)) {
        return {
            ...goal.observedUsage,
            activeElapsedMs: currentElapsed,
            lastResumedAt: nowIso
        };
    }
    return {
        ...goal.observedUsage,
        activeElapsedMs: currentElapsed,
        lastResumedAt: null
    };
}

function prepareGoalForContinuation(
    goal: ChatgptGoal,
    revision: number,
    now: number,
    nowIso: string
): { readonly goal: ChatgptGoal; readonly revision: number } {
    const updated: ChatgptGoal = {
        ...goal,
        observedUsage: bankActiveElapsed(goal, now, "open", nowIso),
        updatedAt: nowIso
    };
    if (goal.status === "open") return { goal: updated, revision };
    if (revision === Number.MAX_SAFE_INTEGER) throw new Error(REVISION_LIMIT_ERROR);

    const reopened: ChatgptGoal = { ...updated, status: "open", stopReason: null };
    const nextRevision = revision + 1;
    return {
        goal: { ...reopened, checkpoints: appendCheckpoint(reopened, nextRevision, nowIso) },
        revision: nextRevision
    };
}

function providerAllocationStop(blocker: ChatgptGoalProviderBlocker): Pick<ChatgptGoalStopReason, "code" | "message"> {
    return blocker.limitReached
        ? {
              code: "provider_quota_or_rate_limit",
              message: "The AutoDev Router could not allocate delegated work because all eligible providers reached a quota or rate limit."
          }
        : {
              code: "external_blocker",
              message: "The AutoDev Router could not allocate an eligible provider for delegated work."
          };
}

function newProviderBlocker(goal: ChatgptGoal, blocker: ChatgptGoalProviderBlocker | undefined, now: number): ChatgptGoalProviderBlocker | null {
    if (!blocker) return null;
    const started = Date.parse(blocker.startedAt);
    const observed = Date.parse(blocker.observedAt);
    const previous = goal.lastProviderBlockerAt ? Date.parse(goal.lastProviderBlockerAt) : -Infinity;
    return blocker.goalId === goal.id && observed >= started && observed <= now && observed > previous ? blocker : null;
}

function stopGoalBeforeDispatch(
    goal: ChatgptGoal,
    status: "paused" | "blocked" | "cancelled",
    stopReason: ChatgptGoalStopReason,
    now: number,
    revision: number
): ChatgptGoal {
    const stoppedGoal: ChatgptGoal = {
        ...goal,
        ...cancelUnclaimedDispatch(goal, stopReason.recordedAt, stopReason.message),
        status,
        continuationRequest: "not_requested",
        observedUsage: bankActiveElapsed(goal, now, status, stopReason.recordedAt),
        stopReason,
        updatedAt: stopReason.recordedAt
    };
    return {
        ...stoppedGoal,
        checkpoints: appendCheckpoint(stoppedGoal, revision, stopReason.recordedAt)
    };
}

function goalWallTimeStopReason(goal: ChatgptGoal, now: number): ChatgptGoalStopReason | null {
    if (!isGoalExecutionActive(goal.status) || computeGoalRemainingBudget(goal, now).wallTimeMinutesRemaining > 0) return null;
    return {
        code: "budget_wall_time_exhausted",
        message: `Maximum active execution time (${String(goal.budget.maxWallTimeMinutes)} minutes) reached.`,
        recordedAt: new Date(now).toISOString()
    };
}

function goalBudgetStopBeforeReservation(
    goal: ChatgptGoal,
    remaining: ChatgptGoalRemainingBudget,
    now: number
): Pick<ChatgptGoalStopReason, "code" | "message"> | null {
    if (!goal.inFlightDispatch && remaining.continuationsRemaining <= 0) {
        return {
            code: "budget_continuations_exhausted",
            message: `Maximum continuation turns (${String(goal.budget.maxContinuations)}) reached.`
        };
    }
    // An already authorized claim can still deliver and must be accounted for.
    return goal.inFlightDispatch?.status === "claimed" ? null : goalWallTimeStopReason(goal, now);
}

function stopGoalAtClaim(goal: ChatgptGoal, blocker: ChatgptGoalProviderBlocker | undefined, now: number, revision: number): ChatgptGoal | null {
    const recordedAt = new Date(now).toISOString();
    const providerBlocker = newProviderBlocker(goal, blocker, now);
    if (providerBlocker) {
        return stopGoalBeforeDispatch(
            { ...goal, lastProviderBlockerAt: providerBlocker.observedAt },
            "blocked",
            { ...providerAllocationStop(providerBlocker), recordedAt },
            now,
            revision
        );
    }
    if (goal.observedUsage.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        return stopGoalBeforeDispatch(goal, "blocked", { code: "repeated_failures", message: REPEATED_FAILURES_MESSAGE, recordedAt }, now, revision);
    }
    const stopReason = goalWallTimeStopReason(goal, now);
    return stopReason ? stopGoalBeforeDispatch(goal, "paused", stopReason, now, revision) : null;
}

function continuationSettlementStop(
    goal: ChatgptGoal,
    now: number,
    didHostDeny: boolean
): { readonly status: "paused" | "blocked"; readonly reason: ChatgptGoalStopReason } | null {
    const budgetStop = goalWallTimeStopReason(goal, now);
    if (budgetStop) return { status: "paused", reason: budgetStop };
    if (!didHostDeny || !isGoalExecutionActive(goal.status)) return null;
    return {
        status: "blocked",
        reason: {
            code: "transport_unavailable",
            message: "The continuation transport did not submit the message. Resolve the host or composer refusal before resuming.",
            recordedAt: new Date(now).toISOString()
        }
    };
}

type ContinuationWaitState = {
    readonly revision: number;
    readonly remainingBudget: ChatgptGoalRemainingBudget;
    readonly nowIso: string;
};

function waitForExistingDispatch(
    attempt: ChatgptGoalDispatchAttempt,
    { revision, remainingBudget, nowIso }: ContinuationWaitState
): ChatgptGoalContinuationDispatchResult {
    if (attempt.status === "ambiguous") {
        const message = "Previous continuation dispatch outcome is ambiguous; reconcile before dispatching another turn.";
        return {
            dispatched: false,
            stopped: false,
            requiresReconciliation: true,
            stopReason: { code: "transport_ambiguous", message, recordedAt: nowIso },
            revision,
            message,
            remainingBudget
        };
    }
    return {
        dispatched: false,
        stopped: false,
        waitReason: "dispatch_in_flight",
        revision,
        message: "A continuation dispatch is already in flight for this goal.",
        remainingBudget
    };
}

function automaticReadinessRefusal(context: ChatgptGoalContinuationContext, now: number): string | null {
    const readiness = context.automaticReadiness;
    if (!readiness || context.transportState !== "qualified") {
        return "Automatic continuation requires a verified enrolled ChatGPT tab and an observed, settled turn. Use user-confirmed continuation where available.";
    }
    const age = now - readiness.observedAt;
    if (!readiness.enrollmentId || !readiness.turnKey || age < 0 || age > AUTOMATIC_READINESS_MAX_AGE_MS) {
        return "The enrolled tab's turn readiness is stale; observe the tab again before continuing.";
    }
    return null;
}

function continuationAvailability(
    context: ChatgptGoalContinuationContext,
    { revision, remainingBudget, nowIso }: ContinuationWaitState,
    hasPendingCommand: () => boolean
): ChatgptGoalContinuationDispatchResult | null {
    // Automatic dispatch needs per-turn evidence from a verified enrolled tab
    // (see chatgpt-browser-continuation.ts); a capability label proves nothing.
    const automaticRefusal = context.mode === "automatic" ? automaticReadinessRefusal(context, Date.parse(nowIso)) : null;
    if (automaticRefusal || context.transportState === "unavailable" || context.transportState === "unqualified") {
        const message = automaticRefusal ?? context.transportUnavailableReason ?? "Continuation transport is currently unavailable.";
        return {
            dispatched: false,
            stopped: false,
            stopReason: { code: "transport_unavailable", message, recordedAt: nowIso },
            revision,
            message,
            remainingBudget
        };
    }
    if (!context.requiresHumanInput && !context.hasActiveWork && !hasPendingCommand()) return null;
    return {
        dispatched: false,
        stopped: false,
        waitReason: context.requiresHumanInput ? "human_input_or_approval_required" : "active_work_in_progress",
        revision,
        message:
            context.activeWorkSummary ??
            (context.requiresHumanInput
                ? "Human input or approval is required before continuing."
                : "Active commands or delegated tasks are still in progress; wait before continuing."),
        remainingBudget
    };
}

function operatorGoalTransition(
    goal: ChatgptGoal,
    action: Exclude<ChatgptGoalOperatorAction, { action: "clear" }>,
    now: number,
    revision: number
): ChatgptGoal {
    const nowIso = new Date(now).toISOString();
    if (action.action === "pause" || action.action === "cancel") {
        const isPause = action.action === "pause";
        if (isPause && (goal.status === "cancelled" || goal.status === "completed")) {
            throw new Error(`Cannot pause a ${goal.status} goal.`);
        }
        if (goal.status === "completed") throw new Error("Cannot cancel an already completed goal.");
        return stopGoalBeforeDispatch(
            goal,
            isPause ? "paused" : "cancelled",
            {
                code: isPause ? "operator_paused" : "operator_cancelled",
                message: action.reason?.slice(0, 300) ?? (isPause ? "Paused by operator." : "Cancelled by operator."),
                recordedAt: nowIso
            },
            now,
            revision
        );
    }
    if (action.action === "reconcile_ambiguous") {
        const reconciled = reconcileAmbiguousDispatch(goal, {
            dispatchId: action.dispatchId,
            outcome: action.outcome,
            settledAt: nowIso,
            reason: action.reason?.slice(0, 240) ?? `Operator reconciled as ${action.outcome}`
        });
        const updated = {
            ...reconciled,
            updatedAt: nowIso
        };
        return { ...updated, checkpoints: appendCheckpoint(updated, revision, nowIso) };
    }

    if (goal.status !== "paused" && goal.status !== "blocked") {
        throw new Error(`Cannot resume a ${goal.status} goal.`);
    }
    const remaining = computeGoalRemainingBudget(goal, now);
    if (remaining.continuationsRemaining <= 0 || remaining.wallTimeMinutesRemaining <= 0) {
        throw new Error("Goal budget is exhausted; clear the goal instead of resuming.");
    }
    assertSettledDispatchBeforeResume(goal);
    const updated: ChatgptGoal = {
        ...goal,
        status: "open",
        stopReason: null,
        observedUsage: {
            ...bankActiveElapsed(goal, now, "open", nowIso),
            consecutiveNoProgress: 0,
            consecutiveFailures: 0
        },
        updatedAt: nowIso
    };
    return { ...updated, checkpoints: appendCheckpoint(updated, revision, nowIso) };
}

function buildGoalContinuationPrompt(dispatchId: string): string {
    return `${CONTINUATION_PROMPT_PREFIX} Call workspace__get_goal with {"dispatchId":"${dispatchId}"}. If that lookup fails, stop this continuation. Otherwise review the returned objective, checkpoint, verification status, and remaining work. Investigate failed checks, rejoin pending commands, coordinate concurrent edits, and rerun stale checks within budget. Do not stop on recoverable failures. Continue until the acceptance criteria are independently verified or a genuine external action is required.`;
}

function replayReceipt(receipt: ReceiptV1 | ReceiptV2 | undefined, requestDigest: string): MutationResponse | null {
    if (!receipt) return null;
    if (receipt.requestDigest !== requestDigest) {
        throw new Error(IDEMPOTENCY_CONFLICT_ERROR);
    }
    return receipt.response;
}

function retainV2Receipts(v2: StoredGoalV2 | null, ownV1: StoredGoalV1 | null, scope: string, now: number): ReceiptV2[] {
    const retained: ReceiptV2[] = (v2?.receipts ?? []).filter((receipt) => receipt.expiresAt > now);
    if (!ownV1) return retained;
    const seen = new Set(retained.map((receipt) => `${receipt.scopeDigest}:${receipt.idempotencyDigest}`));
    for (const receipt of ownV1.receipts) {
        if (receipt.expiresAt <= now) continue;
        const key = `${scope}:${receipt.idempotencyDigest}`;
        if (seen.has(key)) continue;
        seen.add(key);
        retained.push({
            scopeDigest: scope,
            idempotencyDigest: receipt.idempotencyDigest,
            requestDigest: receipt.requestDigest,
            response: receipt.response,
            expiresAt: receipt.expiresAt
        });
    }
    return retained;
}

function clearActiveV1Record(
    ownV1: StoredGoalV1,
    operation: "set" | "update" | "clear",
    expectedRevision: number,
    keyDigest: string,
    requestDigest: string,
    now: number
): {
    readonly record: StoredGoalV1 | null;
    readonly response: MutationResponse;
} {
    const replayed = replayReceipt(
        ownV1.receipts.find((receipt) => receipt.idempotencyDigest === keyDigest && receipt.expiresAt > now),
        requestDigest
    );
    if (replayed) return { record: null, response: replayed };
    if (operation !== "clear") {
        throw new Error(ACTIVE_V1_CLEAR_REQUIRED_ERROR);
    }
    if (expectedRevision !== ownV1.revision) {
        throw new Error(`Goal revision changed; expected ${ownV1.revision}.`);
    }
    if (ownV1.revision === Number.MAX_SAFE_INTEGER) {
        throw new Error(REVISION_LIMIT_ERROR);
    }
    const retained = ownV1.receipts.filter((receipt) => receipt.expiresAt > now);
    if (retained.length >= MAX_RECENT_IDEMPOTENCY_KEYS) {
        throw new Error(IDEMPOTENCY_WINDOW_FULL_ERROR);
    }
    const revision = ownV1.revision + 1;
    const response: MutationResponse = {
        status: "cleared",
        revision,
        goalId: ownV1.goal!.id
    };
    return {
        record: {
            ...ownV1,
            revision,
            goal: null,
            receipts: [
                ...retained,
                {
                    idempotencyDigest: keyDigest,
                    requestDigest,
                    response,
                    expiresAt: now + IDEMPOTENCY_RETENTION_MS
                }
            ]
        },
        response
    };
}

interface InspectedStoreState {
    readonly v2: StoredGoalV2 | null;
    readonly ownV1: StoredGoalV1 | null;
    readonly hasOtherActiveV1: boolean;
}

/**
Run one short synchronous transaction under the goal directory's exclusive
lease. Every writer of a file in that private directory (goal records, probe
receipts, browser tab enrollments) shares this lease. Unlike a
directory-creation sentinel, the kernel lease is released when the writer
exits, including on a crash.
*/
export function withGoalStoreWriteLock<T>(directory: string, operation: () => T): T {
    const root = path.resolve(directory);
    ensurePrivateDirectory(root);
    const lease = tryAcquireRuntimeDirectoryLease(root, "exclusive");
    if (lease === null) {
        throw new Error("The goal store is busy; refresh the revision and retry.");
    }
    try {
        assertPrivateDirectory(root);
        // An existing pre-lease sentinel may belong to an older live writer.
        // Never silently discard it or infer settlement from its age.
        if (lstatSync(path.join(root, ".write.lock"), { throwIfNoEntry: false })) {
            throw new Error("The prior goal writer lock is unsettled; operator reconciliation is required.");
        }
        return operation();
    } finally {
        closeSync(lease);
    }
}

export function createChatgptGoalStore(
    directory: string,
    storeOptions: {
        readonly verifyOperatorWorkSettlement?: (scopeDigest: string | null, action: "clear" | "resume") => readonly PendingCommandMutation[];
        readonly listBindings?: () => readonly ChatgptGoalScope[];
    } = {}
): ChatgptGoalStore {
    const root = path.resolve(directory);
    const workspaceInvalidationsFile = path.join(root, "workspace-invalidations.json");
    const commandMutationsFile = path.join(root, "pending-workspace-commands.json");

    function readCommandMutations(): PendingCommandMutation[] {
        const raw = privateRead(commandMutationsFile);
        if (raw === "" && !lstatSync(commandMutationsFile, { throwIfNoEntry: false })) return [];
        if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) {
            throw new Error("The pending workspace command history exceeds its size limit.");
        }
        return commandMutationsSchema.parse(JSON.parse(raw));
    }

    function hasPendingWorkspaceCommand(workspace: string): boolean {
        return readCommandMutations().some((entry) => arePathsOverlapping(entry.workspace, workspace));
    }

    function writeCommandMutations(commands: readonly PendingCommandMutation[]): void {
        const encoded = JSON.stringify(commands);
        if (commands.length > MAX_SCOPES || Buffer.byteLength(encoded, "utf8") > MAX_RECORD_BYTES) {
            throw new Error("The pending workspace command history is full.");
        }
        privateWrite(commandMutationsFile, encoded);
    }

    function readWorkspaceInvalidations(): Record<string, string> {
        const raw = privateRead(workspaceInvalidationsFile);
        if (raw === "" && !lstatSync(workspaceInvalidationsFile, { throwIfNoEntry: false })) {
            return {};
        }
        if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) {
            throw new Error("The workspace verification history exceeds its size limit.");
        }
        return workspaceInvalidationsSchema.parse(JSON.parse(raw));
    }

    function recordPath(key: string): string {
        return path.join(root, `${key}.json`);
    }

    function readRecordFile(
        expectedKey: string,
        invalidations = readWorkspaceInvalidations(),
        isLegacyOnly = false
    ): StoredGoalV1 | StoredGoalV2 | null {
        const file = recordPath(expectedKey);
        try {
            lstatSync(file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
        }

        const raw = privateRead(file);
        if (!raw || Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) {
            throw new Error("The scoped goal record is unreadable or exceeds its size limit.");
        }
        // The canonical writer puts the version and conversation digest first. A version-one
        // record cannot contain a conversationDigest under its strict schema.
        // Unknown layouts still go through the full parser and ownership check.
        if (isLegacyOnly && raw.startsWith(`{"version":2,"conversationDigest":"${expectedKey}",`)) return null;

        let parsed: StoredGoalV1 | StoredGoalV2;
        try {
            parsed = storedGoalSchema.parse(JSON.parse(raw));
        } catch (error) {
            throw new Error("The scoped goal record is invalid; refusing access.", {
                cause: error
            });
        }
        const actualKey = parsed.version === 2 ? parsed.conversationDigest : parsed.scopeDigest;
        if (actualKey !== expectedKey) {
            throw new Error("The scoped goal record does not match this conversation and workspace.");
        }
        const goal = parsed.goal;
        const invalidatedAt = goal ? invalidations[goal.id] : undefined;
        if (
            goal &&
            invalidatedAt &&
            goal.status !== "completed" &&
            goal.status !== "cancelled" &&
            (!goal.lastWorkspaceMutationAt || goal.lastWorkspaceMutationAt < invalidatedAt)
        ) {
            parsed.goal = {
                ...goal,
                lastWorkspaceMutationAt: invalidatedAt,
                verifiedChecks: invalidateGoalChecks(goal.verifiedChecks, invalidatedAt, Date.parse(invalidatedAt))
            };
        }
        return parsed;
    }

    function listRecords(
        options: {
            readonly invalidations?: Record<string, string>;
            readonly keys?: ReadonlySet<string>;
            readonly includeLegacy?: boolean;
        } = {}
    ): Array<{
        readonly key: string;
        readonly record: StoredGoalV1 | StoredGoalV2;
    }> {
        try {
            assertPrivateDirectory(root);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw new Error("The private goal store failed directory verification.", {
                cause: error
            });
        }
        const entries: Array<{
            readonly key: string;
            readonly record: StoredGoalV1 | StoredGoalV2;
        }> = [];
        const currentInvalidations = options.invalidations ?? readWorkspaceInvalidations();
        const { keys, includeLegacy } = options;
        const filenames = keys && !includeLegacy ? Array.from(keys, (key) => `${key}.json`) : readdirSync(root).sort(SORT_KEY);
        for (const entry of filenames) {
            if (!GOAL_RECORD_NAME.test(entry)) continue;
            const key = entry.slice(0, -5);
            const record = readRecordFile(key, currentInvalidations, keys?.has(key) === false);
            if (record) entries.push({ key, record });
        }
        return entries;
    }

    function inspectStore(conversation: string, scope?: string): InspectedStoreState {
        let v2: StoredGoalV2 | null = null;
        let ownV1: StoredGoalV1 | null = null;
        let hasOtherActiveV1 = false;

        const keys = new Set([conversation]);
        if (scope) keys.add(scope);
        const records = listRecords({ keys, includeLegacy: true });
        for (const { key, record } of records) {
            if (record.version === 2) {
                if (key === conversation) v2 = record;
            } else if (key === scope) {
                ownV1 = record;
            } else if (record.goal !== null) {
                hasOtherActiveV1 = true;
            }
        }

        return { v2, ownV1, hasOtherActiveV1 };
    }

    function write(record: StoredGoalV1 | StoredGoalV2): void {
        ensurePrivateDirectory(root);
        const key = record.version === 2 ? record.conversationDigest : record.scopeDigest;
        const file = recordPath(key);
        let isNewScope = false;
        try {
            lstatSync(file);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            isNewScope = true;
        }
        if (isNewScope) {
            const scopeCount = readdirSync(root).filter((entry) => GOAL_RECORD_NAME.test(entry)).length;
            if (scopeCount >= MAX_SCOPES) {
                throw new Error("The goal store has reached its conversation-scope limit.");
            }
        }
        const serialized = JSON.stringify(
            record.version === 2
                ? {
                      ...record,
                      ...(record.goal?.inFlightDispatch?.status !== "claimed" && { settlementDigest: undefined }),
                      ...(record.goal === null && { settlementReceipts: undefined })
                  }
                : record
        );
        if (Buffer.byteLength(serialized, "utf8") > MAX_RECORD_BYTES) throw new Error("The goal record exceeds its size limit.");
        privateWrite(file, serialized);
    }

    function withWriteLock<T>(operation: () => T): T {
        return withGoalStoreWriteLock(root, operation);
    }

    const probeHistoryFile = path.join(root, "probe-receipts.json");

    function readProbeHistory(now: number): GoalProbeReceipt[] {
        try {
            try {
                assertPrivateDirectory(root);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
                throw error;
            }
            const raw = privateRead(probeHistoryFile);
            if (raw === "" && !lstatSync(probeHistoryFile, { throwIfNoEntry: false })) {
                return [];
            }
            if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) {
                throw new Error("Diagnostic history exceeds its size limit.");
            }
            return goalProbeHistorySchema
                .parse(JSON.parse(raw))
                .receipts.filter((receipt) => receipt.issuedAt + GOAL_PROBE_PERMIT_TTL_MS + PROBE_RECEIPT_RETENTION_MS > now);
        } catch (error) {
            throw new Error("The diagnostic receipt history is unavailable.", { cause: error });
        }
    }

    const probeReceipts: GoalProbeReceiptStore = {
        issue(conversationKey, role, receiptId, now) {
            withWriteLock(() => {
                const conversationDigest = probeConversationDigest(conversationKey);
                const receipts = readProbeHistory(now);
                const previous = receipts.find((entry) => entry.conversationDigest === conversationDigest);
                if (previous && probeReceiptProtectedUntil(previous) > now) {
                    throw new Error("A recent probe already exists. Wait for its claim or bridge report window to close.");
                }
                const retained = receipts.filter((entry) => entry !== previous);
                if (retained.length >= MAX_PROBE_RECEIPTS) {
                    const expired = retained.findIndex((entry) => probeReceiptProtectedUntil(entry) <= now);
                    if (expired === -1) throw new Error("The goal probe permit limit is reached.");
                    retained.splice(expired, 1);
                }
                retained.push(
                    goalProbeReceiptSchema.parse({
                        conversationDigest,
                        role,
                        receiptId,
                        issuedAt: now,
                        claimedAt: null
                    })
                );
                privateWrite(probeHistoryFile, JSON.stringify({ version: 1, receipts: retained }));
            });
        },

        claim(scope, receiptId, revision, widgetResourceUri, now) {
            return withWriteLock(() => {
                const conversationDigest = probeConversationDigest(scope.conversationKey);
                const receipts = readProbeHistory(now);
                const receipt = receipts.find((entry) => entry.conversationDigest === conversationDigest);
                if (
                    !receipt ||
                    receipt.receiptId !== receiptId ||
                    receipt.role !== scope.role ||
                    receipt.claimedAt !== null ||
                    receipt.issuedAt > now ||
                    receipt.issuedAt + GOAL_PROBE_PERMIT_TTL_MS <= now
                )
                    return null;
                const reportToken = randomUUID();
                receipt.claimedAt = now;
                receipt.widgetResourceUri = widgetResourceUri;
                receipt.reportAuthorizationDigest = probeReportDigest(scope, receiptId, revision, reportToken);
                privateWrite(probeHistoryFile, JSON.stringify({ version: 1, receipts }));
                return reportToken;
            });
        },

        report(scope, token, revision, outcome, now, ambiguity) {
            if ((outcome === "ambiguous") !== (ambiguity !== undefined)) return false;
            return withWriteLock(() => {
                const conversationDigest = probeConversationDigest(scope.conversationKey);
                const receipts = readProbeHistory(now);
                const receipt = receipts.find((entry) => entry.conversationDigest === conversationDigest);
                if (
                    !receipt?.reportAuthorizationDigest ||
                    receipt.role !== scope.role ||
                    receipt.claimedAt === null ||
                    now < receipt.claimedAt ||
                    now >= receipt.claimedAt + GOAL_PROBE_BRIDGE_WINDOW_MS
                )
                    return false;
                const presented = probeReportDigest(scope, receipt.receiptId, revision, token);
                if (!timingSafeEqual(Buffer.from(presented, "hex"), Buffer.from(receipt.reportAuthorizationDigest, "hex"))) {
                    return false;
                }
                if (receipt.bridgeReport) {
                    return receipt.bridgeReport.outcome === outcome && isDeepStrictEqual(receipt.bridgeReport.ambiguity, ambiguity);
                }
                receipt.bridgeReport = { outcome, reportedAt: now, ...(ambiguity && { ambiguity }) };
                privateWrite(probeHistoryFile, JSON.stringify({ version: 1, receipts }));
                return true;
            });
        },

        get(conversationKey, role, now) {
            const conversationDigest = probeConversationDigest(conversationKey);
            return readProbeHistory(now).find((entry) => entry.conversationDigest === conversationDigest && entry.role === role) ?? null;
        },

        listRecent(now = Date.now()) {
            return readProbeHistory(now)
                .sort((left, right) => right.issuedAt - left.issuedAt)
                .map((receipt) => ({ role: receipt.role, ...goalProbeReceiptEvidence(receipt) }));
        }
    };

    function pruneWorkspaceInvalidations(invalidations: Record<string, string>): void {
        const active = new Set<string>();
        const records = listRecords({ invalidations: {} });
        for (const { record } of records) {
            const goal = record.goal;
            if (goal && goal.status !== "completed" && goal.status !== "cancelled") active.add(goal.id);
        }
        for (const goalId of Object.keys(invalidations)) {
            if (!active.has(goalId)) delete invalidations[goalId];
        }
    }

    // Callers hold the goal-store lock. Save invalidation before dropping any
    // command intent so a restart can replay an interrupted settlement.
    function invalidateWorkspaces(workspaces: readonly string[]): void {
        const bindings = (storeOptions.listBindings?.() ?? [])
            .filter((binding) => workspaces.some((workspace) => arePathsOverlapping(binding.workspace, workspace)))
            .map(goalBindingDigests);
        if (bindings.length === 0) return;
        const affectedScopes = new Set(bindings.map((binding) => binding.scope));
        const keys = new Set(bindings.flatMap(({ conversation, scope }) => [conversation, scope]));
        const invalidations = readWorkspaceInvalidations();
        const next = { ...invalidations };
        const now = new Date().toISOString();
        const records = listRecords({ invalidations, keys });
        for (const { record } of records) {
            const goal = record.goal;
            if (!goal || goal.status === "completed" || goal.status === "cancelled") continue;
            const scope = record.version === 2 ? record.ownerScopeDigest : record.scopeDigest;
            if (!scope || !affectedScopes.has(scope)) continue;
            const previous = invalidations[goal.id];
            next[goal.id] = previous && previous > now ? previous : now;
        }

        // At most one goal per record can need an invalidation. Compact only
        // when history exceeds the maximum number of records the store can hold.
        if (Object.keys(next).length > MAX_SCOPES) pruneWorkspaceInvalidations(next);
        privateWrite(workspaceInvalidationsFile, JSON.stringify(next));
    }

    function recoverSettledWorkspaceCommands(commands: readonly PendingCommandMutation[]): void {
        const pending = readCommandMutations();
        const settled = new Set(commands.map((command) => command.id));
        const recovered = pending.filter((entry) => settled.has(entry.id));
        if (recovered.length === 0) return;
        invalidateWorkspaces(recovered.map((entry) => entry.workspace));
        writeCommandMutations(pending.filter((entry) => !settled.has(entry.id)));
    }

    function mutate(
        binding: ChatgptGoalScope,
        operation: "set" | "update" | "clear",
        input: ChatgptGoalSetInput | ChatgptGoalUpdateInput | ChatgptGoalMutationInput,
        apply: (
            record: StoredGoalV2,
            now: number,
            scope: string
        ) => {
            readonly record: StoredGoalV2;
            readonly response: MutationResponse;
        },
        nowOverride?: number
    ): MutationResponse {
        const { conversation, scope } = goalBindingDigests(binding);
        const keyDigest = digest(input.idempotencyKey);
        const requestDigest = digest(canonical({ operation, input }));
        return withWriteLock(() => {
            const { v2, ownV1, hasOtherActiveV1 } = inspectStore(conversation, scope);
            const now = nowOverride ?? Date.now();

            if (ownV1?.goal) {
                const clearedV1 = clearActiveV1Record(ownV1, operation, input.expectedRevision, keyDigest, requestDigest, now);
                if (clearedV1.record) write(clearedV1.record);
                return clearedV1.response;
            }

            if (hasOtherActiveV1) {
                throw new Error(UNATTRIBUTED_V1_GOAL_ERROR);
            }

            if (v2?.goal && v2.ownerScopeDigest !== scope) {
                throw new Error(CROSS_BINDING_GOAL_ERROR);
            }

            const replayed = replayReceipt(
                v2?.receipts.find((receipt) => receipt.scopeDigest === scope && receipt.idempotencyDigest === keyDigest && receipt.expiresAt > now) ??
                    ownV1?.receipts.find((receipt) => receipt.idempotencyDigest === keyDigest && receipt.expiresAt > now),
                requestDigest
            );
            if (replayed) return replayed;

            const effectiveRevision = v2?.goal ? v2.revision : Math.max(v2?.revision ?? 0, ownV1?.revision ?? 0);
            if (input.expectedRevision !== effectiveRevision) {
                throw new Error(`Goal revision changed; expected ${effectiveRevision}.`);
            }

            const retained = retainV2Receipts(v2, ownV1, scope, now);
            if (retained.length >= MAX_RECENT_IDEMPOTENCY_KEYS) {
                throw new Error(IDEMPOTENCY_WINDOW_FULL_ERROR);
            }

            const current: StoredGoalV2 = {
                version: 2,
                conversationDigest: conversation,
                ownerScopeDigest: v2?.ownerScopeDigest ?? null,
                revision: effectiveRevision,
                goal: v2?.goal ? recoverInactiveDispatch(v2.goal, v2.revision, now) : null,
                receipts: retained,
                ...(v2?.settlementDigest && { settlementDigest: v2.settlementDigest }),
                ...(v2?.settlementReceipts && { settlementReceipts: v2.settlementReceipts }),
                ...(v2?.lastOperatorClear && { lastOperatorClear: v2.lastOperatorClear })
            };
            const applied = apply(current, now, scope);
            const record: StoredGoalV2 = {
                ...applied.record,
                receipts: [
                    ...retained,
                    {
                        scopeDigest: scope,
                        idempotencyDigest: keyDigest,
                        requestDigest,
                        response: applied.response,
                        expiresAt: now + IDEMPOTENCY_RETENTION_MS
                    }
                ]
            };
            write(record);
            return applied.response;
        });
    }

    return {
        probeReceipts,

        assertUnboundRegistration(conversationKey, expectedRevision) {
            if (!isChatgptConversationDigest(conversationKey)) {
                throw new Error("An authenticated conversation is required to register a goal.");
            }
            const { v2, hasOtherActiveV1 } = inspectStore(goalConversationDigest(conversationKey));
            if (hasOtherActiveV1) throw new Error(UNATTRIBUTED_V1_GOAL_ERROR);
            if (v2?.goal) throw new Error(CROSS_BINDING_GOAL_ERROR);
            const revision = v2?.revision ?? 0;
            if (expectedRevision !== revision) {
                throw new Error(`Goal revision changed; expected ${revision}.`);
            }
        },

        get(binding) {
            const { conversation, scope } = goalBindingDigests(binding);
            const { v2, ownV1, hasOtherActiveV1 } = inspectStore(conversation, scope);
            if (ownV1?.goal) {
                return {
                    status: "set",
                    revision: ownV1.revision,
                    goal: ownV1.goal
                };
            }
            if (hasOtherActiveV1) {
                throw new Error(UNATTRIBUTED_V1_GOAL_ERROR);
            }
            if (v2?.goal) {
                if (v2.ownerScopeDigest !== scope) {
                    throw new Error(CROSS_BINDING_GOAL_ERROR);
                }
                return {
                    status: "set",
                    revision: v2.revision,
                    goal: recoverInactiveDispatch(v2.goal, v2.revision, Date.now())
                };
            }
            return {
                status: "empty",
                revision: Math.max(v2?.revision ?? 0, ownV1?.revision ?? 0),
                goal: null
            };
        },

        set(binding, input) {
            const command = input.rawCommand === undefined ? null : parseChatgptGoalCommand(input.rawCommand);
            if (command && command.kind !== "start") {
                throw new Error("Goal registration requires a /goal <objective> command.");
            }
            return mutate(binding, "set", input, (current, now, scope) => {
                if (current.goal) throw new Error("A goal is already set for this conversation and workspace.");
                if (current.revision === Number.MAX_SAFE_INTEGER) throw new Error(REVISION_LIMIT_ERROR);
                const timestamp = new Date(now).toISOString();
                const revision = current.revision + 1;
                const baseGoal = goalSchema.parse({
                    id: randomUUID(),
                    title: input.title,
                    ...(command?.kind === "start" && { objective: command.objective }),
                    description: input.description,
                    acceptanceCriteria: input.acceptanceCriteria,
                    remainingWork: input.remainingWork,
                    requiredChecks: input.requiredChecks,
                    budget: input.budget,
                    status: input.status,
                    progressPercent: input.progressPercent,
                    progressSummary: input.progressSummary,
                    evidence: input.evidence,
                    observedUsage: {
                        continuationsDispatched: 0,
                        consecutiveNoProgress: 0,
                        consecutiveFailures: 0,
                        activeElapsedMs: 0,
                        lastResumedAt: timestamp,
                        lastDispatchAt: null
                    },
                    continuationRequest: input.continuationRequest,
                    createdAt: timestamp,
                    updatedAt: timestamp
                });
                const goal: ChatgptGoal = {
                    ...baseGoal,
                    checkpoints: appendCheckpoint(baseGoal, revision, timestamp)
                };
                return {
                    record: {
                        ...current,
                        ownerScopeDigest: scope,
                        revision,
                        goal
                    },
                    response: { status: "set", revision, goalId: goal.id }
                };
            });
        },

        update(binding, input, options = {}) {
            return mutate(
                binding,
                "update",
                input,
                (current, now, scope) => {
                    if (!current.goal) throw new Error("No goal is set for this conversation and workspace.");
                    if (current.revision === Number.MAX_SAFE_INTEGER) throw new Error(REVISION_LIMIT_ERROR);
                    const {
                        expectedRevision: _expectedRevision,
                        idempotencyKey: _idempotencyKey,
                        stopCode: _stopCode,
                        blockerEvidence: _blockerEvidence,
                        stopMessage,
                        humanSteering,
                        reconcileDispatchId,
                        reconcileOutcome,
                        ...patch
                    } = input;
                    if (current.goal.status === "cancelled" || current.goal.status === "completed") {
                        throw new Error(`A ${current.goal.status} goal must be cleared before starting new work.`);
                    }

                    const hasNewRequirements = hasNewVerificationRequirements(current.goal, patch);
                    const nowIso = new Date(now).toISOString();
                    const reconciledGoal =
                        reconcileDispatchId && reconcileOutcome
                            ? reconcileAmbiguousDispatch(current.goal, {
                                  dispatchId: reconcileDispatchId,
                                  outcome: reconcileOutcome,
                                  settledAt: nowIso,
                                  reason: stopMessage ?? `Reconciled as ${reconcileOutcome} on update`
                              })
                            : current.goal;
                    const isRecoveryRequired = callerBlockNeedsRecovery(reconciledGoal, input);
                    const requestedStatus = isRecoveryRequired ? "open" : (patch.status ?? current.goal.status);
                    const isStopped = current.goal.status === "paused" || current.goal.status === "blocked";
                    const isReopening = current.goal.status !== "open" && requestedStatus === "open";
                    if (isReopening) {
                        assertGoalCanReopen(reconciledGoal, now, options);
                        if (isStopped && hasPendingWorkspaceCommand(binding.workspace)) {
                            throw new Error(ACTIVE_COMMAND_MESSAGE);
                        }
                    }

                    const shouldPreempt = humanSteering === true || continuationPreemptingStatuses.has(requestedStatus);
                    const dispatchState = shouldPreempt
                        ? cancelUnclaimedDispatch(
                              reconciledGoal,
                              nowIso,
                              humanSteering === true ? "Preempted by explicit user steering" : `Preempted by status transition to ${requestedStatus}`
                          )
                        : reconciledGoal;
                    const nextObservedUsage = bankActiveElapsed(reconciledGoal, now, requestedStatus, nowIso);
                    const candidate = goalSchema.parse({
                        ...current.goal,
                        ...patch,
                        ...(hasNewRequirements && {
                            verificationPlanChangedAt: nowIso,
                            verifiedChecks: invalidateGoalChecks(current.goal.verifiedChecks, nowIso)
                        }),
                        status: requestedStatus,
                        ...(isRecoveryRequired && {
                            continuationRequest: "requested",
                            progressSummary:
                                `Recovery required: ${(patch.progressSummary ?? stopMessage ?? current.goal.progressSummary).replace(/^Recovery required: /u, "")}`.slice(
                                    0,
                                    500
                                )
                        }),
                        observedUsage:
                            isReopening && isStopped ? { ...nextObservedUsage, consecutiveNoProgress: 0, consecutiveFailures: 0 } : nextObservedUsage,
                        stopReason: goalUpdateStopReason(reconciledGoal, requestedStatus, input, nowIso),
                        inFlightDispatch: dispatchState.inFlightDispatch,
                        recentDispatches: dispatchState.recentDispatches,
                        updatedAt: nowIso
                    });

                    const {
                        goal: verifiedGoal,
                        verification,
                        completionHeldBy
                    } = verifyGoalCompletion(candidate, current.goal, options, nowIso, () => hasPendingWorkspaceCommand(binding.workspace));
                    const revision = current.revision + 1;
                    const updatedGoal = recoverInactiveDispatch(verifiedGoal, revision, now);
                    const goal: ChatgptGoal = {
                        ...updatedGoal,
                        checkpoints: appendCheckpoint(updatedGoal, revision, nowIso)
                    };

                    const response: MutationResponse = {
                        status: "updated",
                        revision,
                        goalId: goal.id,
                        ...(verification && {
                            goalStatus: goal.status,
                            verificationStatus: verification.status,
                            ...(goal.workspaceRevisionFailure && { workspaceRevisionFailure: goal.workspaceRevisionFailure }),
                            missingChecks: [...verification.missingChecks],
                            failedChecks: [...verification.failedChecks],
                            staleChecks: [...verification.staleChecks],
                            pendingChecks: [...verification.pendingChecks],
                            interruptedChecks: [...verification.interruptedChecks],
                            unavailableChecks: [...verification.unavailableChecks],
                            unknownChecks: [...verification.unknownChecks],
                            blockedChecks: [...verification.blockedChecks],
                            remediatedValidatorFailures: [...verification.remediatedValidatorFailures]
                        }),
                        ...(completionHeldBy && { completionHeldBy }),
                        ...(input.status === "blocked" && { goalStatus: goal.status, stopReason: goal.stopReason }),
                        ...(isRecoveryRequired && { recoveryRequired: RECOVERY_REQUIRED_MESSAGE })
                    };
                    return {
                        record: {
                            ...current,
                            ownerScopeDigest: scope,
                            revision,
                            goal
                        },
                        response
                    };
                },
                options.now
            );
        },

        clear(binding, input) {
            return mutate(binding, "clear", input, (current) => {
                if (!current.goal) {
                    return {
                        record: current,
                        response: {
                            status: "already_clear",
                            revision: current.revision,
                            goalId: null
                        }
                    };
                }
                assertClearableDispatch(current.goal);
                if (hasPendingWorkspaceCommand(binding.workspace)) throw new Error(ACTIVE_COMMAND_MESSAGE);
                if (current.revision === Number.MAX_SAFE_INTEGER) throw new Error(REVISION_LIMIT_ERROR);
                const revision = current.revision + 1;
                return {
                    record: {
                        ...current,
                        ownerScopeDigest: null,
                        revision,
                        goal: null
                    },
                    response: { status: "cleared", revision, goalId: current.goal.id }
                };
            });
        },

        recordObservedCheck(binding, check) {
            const { conversation, scope } = goalBindingDigests(binding);
            const parsedName = checkNameSchema.safeParse(check.name);
            if (!parsedName.success) return false;
            if (check.executionId !== undefined && !executionIdSchema.safeParse(check.executionId).success) return false;
            return withWriteLock(() => {
                const { v2 } = inspectStore(conversation, scope);
                if (
                    !v2?.goal ||
                    v2.ownerScopeDigest !== scope ||
                    v2.goal.status === "cancelled" ||
                    v2.goal.status === "completed" ||
                    (check.expectedGoalId !== undefined && check.expectedGoalId !== v2.goal.id)
                ) {
                    return false;
                }
                const observedAt = check.observedAt ?? new Date().toISOString();
                // Later observations of one run update its check in place.
                const sameRun =
                    check.executionId === undefined
                        ? undefined
                        : v2.goal.verifiedChecks.find(
                              (prior) => prior.executionId === check.executionId && prior.source === check.source && prior.name === check.name
                          );
                if (sameRun && !canSupersedeRunCheck(sameRun.outcome, check.outcome)) return false;
                const startedAt =
                    sameRun?.startedAt && (!check.startedAt || Date.parse(sameRun.startedAt) < Date.parse(check.startedAt))
                        ? sameRun.startedAt
                        : (check.startedAt ?? observedAt);
                const started = Date.parse(startedAt);
                if (!Number.isFinite(started) || started < Date.parse(v2.goal.createdAt) || started > Date.parse(observedAt)) {
                    return false;
                }
                const isStale =
                    check.stale === true ||
                    (v2.goal.verificationPlanChangedAt !== null && Date.parse(v2.goal.verificationPlanChangedAt) >= started) ||
                    (v2.goal.lastWorkspaceMutationAt !== null && Date.parse(v2.goal.lastWorkspaceMutationAt) >= started);
                if (
                    v2.goal.verifiedChecks.some(
                        (prior) =>
                            prior.name === check.name &&
                            prior.source === check.source &&
                            prior.startedAt === startedAt &&
                            prior.observedAt === observedAt &&
                            prior.workspaceRevision === check.workspaceRevision &&
                            workspaceExclusionKey(prior.workspaceExclusions) === workspaceExclusionKey(check.workspaceExclusions) &&
                            prior.outcome === check.outcome &&
                            prior.stale === isStale
                    )
                )
                    return false;
                const entry = verifiedCheckSchema.parse({
                    id: sameRun?.id ?? randomUUID(),
                    source: check.source,
                    name: parsedName.data,
                    outcome: check.outcome,
                    observedAt,
                    startedAt,
                    ...(check.executionId !== undefined && { executionId: check.executionId }),
                    ...(check.workspaceRevision && {
                        workspaceRevision: check.workspaceRevision,
                        ...(check.workspaceExclusions?.length && { workspaceExclusions: [...check.workspaceExclusions] })
                    }),
                    stale: isStale,
                    invalidatedAt: isStale ? observedAt : null,
                    ...(check.detail && { detail: check.detail.slice(0, 240) })
                });
                const priorChecks = sameRun ? v2.goal.verifiedChecks.filter((prior) => prior !== sameRun) : v2.goal.verifiedChecks;
                const nextChecks = [...priorChecks, entry].sort(compareGoalChecks);
                const boundedChecks = nextChecks.slice(-MAX_VERIFIED_CHECKS);
                const validatorFailure = latestValidatorFailure(nextChecks);
                // Preserve the most recent failure's completion barrier even if many
                // later observations do not independently verify the declared checks.
                if (validatorFailure && !boundedChecks.includes(validatorFailure)) {
                    boundedChecks[0] = validatorFailure;
                }
                const isOlderObservation = priorChecks.some((prior) => !prior.stale && compareGoalChecks(prior, entry) > 0);
                const usage = v2.goal.observedUsage;
                let consecutiveFailures = usage.consecutiveFailures;
                if (!isStale && !isOlderObservation) {
                    if (check.outcome === "failed") consecutiveFailures++;
                    else if (check.outcome === "passed") consecutiveFailures = 0;
                }
                const validationProgress = v2.goal.validationProgressChecks;
                const isNewPass =
                    entry.source === "gateway_command" &&
                    entry.outcome === "passed" &&
                    !isStale &&
                    validationProgress.length < MAX_VERIFIED_CHECKS &&
                    !validationProgress.includes(entry.name);
                const goal: ChatgptGoal = {
                    ...v2.goal,
                    verifiedChecks: boundedChecks,
                    validationProgressChecks: isNewPass ? [...validationProgress, entry.name] : validationProgress,
                    observedUsage: { ...usage, consecutiveFailures }
                };
                if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && isGoalExecutionActive(goal.status)) {
                    const now = Date.now();
                    const revision = Math.min(v2.revision + 1, Number.MAX_SAFE_INTEGER);
                    const stopReason = {
                        code: "repeated_failures",
                        message: REPEATED_FAILURES_MESSAGE,
                        recordedAt: new Date(now).toISOString()
                    } as const;
                    write({
                        ...v2,
                        revision,
                        goal: stopGoalBeforeDispatch(goal, "blocked", stopReason, now, revision)
                    });
                } else {
                    write({ ...v2, goal });
                }
                return true;
            });
        },

        recordWorkspaceMutation(binding, { observedAt, expectedGoalId, observedProgress } = {}) {
            const { conversation, scope } = goalBindingDigests(binding);
            return withWriteLock(() => {
                const { v2 } = inspectStore(conversation, scope);
                if (!v2?.goal || v2.ownerScopeDigest !== scope) return false;
                if (
                    v2.goal.status === "cancelled" ||
                    v2.goal.status === "completed" ||
                    (expectedGoalId !== undefined && expectedGoalId !== v2.goal.id)
                ) {
                    return false;
                }
                const timestamp = observedAt ?? new Date().toISOString();
                if (Date.parse(timestamp) < Date.parse(v2.goal.createdAt)) return false;
                const previousMutation = v2.goal.lastWorkspaceMutationAt;
                const latestMutation = previousMutation && Date.parse(previousMutation) > Date.parse(timestamp) ? previousMutation : timestamp;
                const operations = v2.goal.workspaceProgressOperations;
                const signature = expectedGoalId === undefined ? null : (observedProgress ?? null);
                const isNewOperation = signature !== null && operations.length < MAX_WORKSPACE_PROGRESS_OPERATIONS && !operations.includes(signature);
                const invalidatedChecks = invalidateGoalChecks(v2.goal.verifiedChecks, timestamp, Date.parse(timestamp));
                write({
                    ...v2,
                    goal: {
                        ...v2.goal,
                        verifiedChecks: invalidatedChecks,
                        lastWorkspaceMutationAt: latestMutation,
                        workspaceProgressOperations: signature && isNewOperation ? [...operations, signature] : operations,
                        // A new goal-owned mutation after the last fresh failure
                        // is a remediation attempt, not another identical retry.
                        observedUsage:
                            isNewOperation &&
                            v2.goal.verifiedChecks.every(
                                (check) => !(check.outcome === "failed" && !isGoalCheckStale(check) && check.observedAt >= timestamp)
                            )
                                ? { ...v2.goal.observedUsage, consecutiveFailures: 0 }
                                : v2.goal.observedUsage
                    }
                });
                return true;
            });
        },

        hasActiveGoalForWorkspace(workspace) {
            const bindings = (storeOptions.listBindings?.() ?? [])
                .filter((binding) => binding.workspace === workspace)
                .map((binding) => goalBindingDigests(binding));
            if (bindings.length === 0) return false;
            const scopes = new Set(bindings.map((binding) => binding.scope));
            const keys = new Set(bindings.flatMap(({ conversation, scope }) => [conversation, scope]));
            return listRecords({ keys }).some(({ record }) => {
                const scope = record.version === 2 ? record.ownerScopeDigest : record.scopeDigest;
                return (
                    scope !== null &&
                    scopes.has(scope) &&
                    record.goal !== null &&
                    record.goal.status !== "completed" &&
                    record.goal.status !== "cancelled"
                );
            });
        },

        recordSharedWorkspaceMutation(workspace) {
            if (!storeOptions.listBindings) return;
            withWriteLock(() => invalidateWorkspaces([workspace]));
        },

        beginWorkspaceCommand(workspace) {
            if (!storeOptions.listBindings) return () => {};
            const command = commandMutationSchema.parse({ workspace, id: randomUUID() });
            withWriteLock(() => {
                const pending = readCommandMutations();
                // The scheduler already holds this workspace's command lease. An
                // earlier receipt for the same root belongs to a settled execution.
                if (pending.some((entry) => entry.workspace === workspace)) invalidateWorkspaces([workspace]);
                writeCommandMutations([...pending.filter((entry) => entry.workspace !== workspace), command]);
            });
            return ({ mayHaveChanged, cleanupVerified }) =>
                withWriteLock(() => {
                    const pending = readCommandMutations();
                    if (pending.every((entry) => entry.id !== command.id)) return;
                    if (mayHaveChanged) invalidateWorkspaces([workspace]);
                    if (cleanupVerified) writeCommandMutations(pending.filter((entry) => entry.id !== command.id));
                });
        },

        pendingWorkspaceCommands(workspace) {
            return readCommandMutations().filter((entry) => arePathsOverlapping(entry.workspace, workspace));
        },

        recoverWorkspaceCommands(commands) {
            if (commands.length === 0) return;
            withWriteLock(() => recoverSettledWorkspaceCommands(commands));
        },

        beginContinuationDispatch(binding, context) {
            const { conversation, scope } = goalBindingDigests(binding);
            const now = context.now ?? Date.now();
            const nowIso = new Date(now).toISOString();
            return withWriteLock(() => {
                const { v2, ownV1, hasOtherActiveV1 } = inspectStore(conversation, scope);
                if (ownV1?.goal) {
                    throw new Error(ACTIVE_V1_CLEAR_REQUIRED_ERROR);
                }
                if (hasOtherActiveV1) {
                    throw new Error(UNATTRIBUTED_V1_GOAL_ERROR);
                }
                if (!v2?.goal) {
                    throw new Error("No goal is set for this conversation and workspace.");
                }
                if (v2.ownerScopeDigest !== scope) {
                    throw new Error(CROSS_BINDING_GOAL_ERROR);
                }
                if (context.expectedRevision !== v2.revision) {
                    throw new Error(`Goal revision changed; expected ${v2.revision}.`);
                }

                const recovered = recoverInactiveDispatch(v2.goal, v2.revision, now);
                const attempt = recovered.inFlightDispatch;
                const goal =
                    attempt?.status === "pending" && attempt.dispatchId === context.unclaimableDispatchId
                        ? {
                              ...recovered,
                              ...cancelUnclaimedDispatch(recovered, nowIso, "The current gateway does not hold the unclaimed continuation permit.")
                          }
                        : recovered;
                if (goal !== v2.goal) write({ ...v2, goal });
                const remainingBudget = computeGoalRemainingBudget(goal, now);

                const isRemediation = goal.status === "completion_requested" && evaluateGoalVerification(goal).status !== "verified";
                if (!isRemediation && goal.status !== "open") {
                    return {
                        dispatched: false,
                        stopped: true,
                        ...(goal.stopReason && { stopReason: goal.stopReason }),
                        ...(goal.inFlightDispatch?.status === "ambiguous" && { requiresReconciliation: true }),
                        revision: v2.revision,
                        message: `Goal is ${goal.status}; continuation is not eligible.`,
                        remainingBudget
                    };
                }

                const persistStop = (
                    nextStatus: "paused" | "blocked",
                    code: ChatgptGoalStopCode,
                    message: string,
                    sourceGoal = goal
                ): ChatgptGoalContinuationDispatchResult => {
                    const stopReason: ChatgptGoalStopReason = {
                        code,
                        message,
                        recordedAt: nowIso
                    };
                    const revision = v2.revision < Number.MAX_SAFE_INTEGER ? v2.revision + 1 : v2.revision;
                    const stoppedGoal = stopGoalBeforeDispatch(sourceGoal, nextStatus, stopReason, now, revision);
                    write({ ...v2, revision, goal: stoppedGoal });
                    return {
                        dispatched: false,
                        stopped: true,
                        stopReason,
                        ...(stoppedGoal.inFlightDispatch?.status === "ambiguous" && { requiresReconciliation: true }),
                        revision,
                        message,
                        remainingBudget: computeGoalRemainingBudget(stoppedGoal, now)
                    };
                };

                const providerBlocker = newProviderBlocker(goal, context.observedProviderBlocker, now);
                if (providerBlocker) {
                    const { code, message } = providerAllocationStop(providerBlocker);
                    return persistStop("blocked", code, message, { ...goal, lastProviderBlockerAt: providerBlocker.observedAt });
                }

                if (goal.observedUsage.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                    return persistStop("blocked", "repeated_failures", REPEATED_FAILURES_MESSAGE);
                }

                if (context.providerBlockedReason) {
                    return persistStop("blocked", "provider_quota_or_rate_limit", `Reported provider blocker: ${context.providerBlockedReason}`);
                }

                const budgetStop = goalBudgetStopBeforeReservation(goal, remainingBudget, now);
                if (budgetStop) return persistStop("paused", budgetStop.code, budgetStop.message);

                const waitState = { revision: v2.revision, remainingBudget, nowIso };
                if (goal.inFlightDispatch) {
                    return waitForExistingDispatch(goal.inFlightDispatch, waitState);
                }

                const unavailable = continuationAvailability(context, waitState, () => hasPendingWorkspaceCommand(binding.workspace));
                if (unavailable) return unavailable;

                const observedProgress = countObservedProgress(goal);
                const nextNoProgress = countNoProgressDispatch(goal.observedUsage, observedProgress);

                if (nextNoProgress >= goal.budget.maxNoProgressContinuations) {
                    return persistStop(
                        "paused",
                        "budget_no_progress_exhausted",
                        `Maximum consecutive no-progress continuations (${String(goal.budget.maxNoProgressContinuations)}) reached.`,
                        { ...goal, observedUsage: { ...goal.observedUsage, consecutiveNoProgress: nextNoProgress } }
                    );
                }

                const prepared = prepareGoalForContinuation(goal, v2.revision, now, nowIso);
                const { revision } = prepared;
                const dispatchId = randomUUID();
                const reservation: ChatgptGoalDispatchAttempt = {
                    dispatchId,
                    revision,
                    mode: context.mode,
                    status: "pending",
                    progressFingerprint: checkpointFingerprint(goal),
                    observedProgress,
                    requestedAt: nowIso,
                    claimedAt: null,
                    settledAt: null,
                    reason: null
                };
                const updatedGoal: ChatgptGoal = { ...prepared.goal, inFlightDispatch: reservation };
                write({ ...v2, revision, goal: updatedGoal });
                return {
                    dispatched: true,
                    dispatchId,
                    revision,
                    prompt: buildGoalContinuationPrompt(dispatchId),
                    remainingBudget: computeGoalRemainingBudget(updatedGoal, now)
                };
            });
        },

        settleContinuationDispatch(binding, settlement) {
            const { conversation, scope } = goalBindingDigests(binding);
            const now = settlement.now ?? Date.now();
            const nowIso = new Date(now).toISOString();
            const { dispatchId, outcome, settlementToken, reason } = settlement;
            const receiptDigest =
                settlementToken && outcome !== "claimed"
                    ? digest(canonical([dispatchId, outcome, reason?.slice(0, 240) ?? null, settlementToken]))
                    : undefined;
            return withWriteLock(() => {
                const { v2 } = inspectStore(conversation, scope);
                if (!v2?.goal || v2.ownerScopeDigest !== scope) {
                    return { settled: false, status: null };
                }
                const receipts = v2.settlementReceipts?.filter((receipt) => receipt.expiresAt > now) ?? [];
                if (receipts.some((receipt) => receipt.digest === receiptDigest)) {
                    return { settled: true, status: outcome };
                }
                const current = v2.goal.inFlightDispatch;
                if (!current || current.dispatchId !== dispatchId) {
                    return { settled: false, status: null };
                }
                const persistSettlement = (goal: ChatgptGoal, acceptedDigest?: string, didHostDeny = false) => {
                    const stop = continuationSettlementStop(goal, now, didHostDeny);
                    const revision = stop ? Math.min(v2.revision + 1, Number.MAX_SAFE_INTEGER) : v2.revision;
                    const updated = stop ? stopGoalBeforeDispatch(goal, stop.status, stop.reason, now, revision) : goal;
                    write({
                        ...v2,
                        revision,
                        goal: updated,
                        ...(acceptedDigest && {
                            settlementReceipts: [...receipts, { digest: acceptedDigest, expiresAt: now + IDEMPOTENCY_RETENTION_MS }].slice(
                                -MAX_RECENT_DISPATCHES
                            )
                        })
                    });
                };
                const recovered = recoverInactiveDispatch(v2.goal, v2.revision, now);
                if (recovered !== v2.goal) {
                    persistSettlement(recovered);
                    return {
                        settled: false,
                        status: recovered.inFlightDispatch?.status ?? "cancelled"
                    };
                }
                if (current.status === "ambiguous" || (outcome !== "cancelled" && outcome !== "claimed" && current.status !== "claimed")) {
                    return { settled: false, status: current.status };
                }
                if (settlement.outcome === "claimed") {
                    if (current.status !== "pending") {
                        return { settled: false, status: current.status };
                    }
                    const revision = Math.min(v2.revision + 1, Number.MAX_SAFE_INTEGER);
                    const stoppedGoal = stopGoalAtClaim(v2.goal, settlement.observedProviderBlocker, now, revision);
                    if (stoppedGoal) {
                        write({ ...v2, revision, goal: stoppedGoal });
                        return { settled: false, status: "cancelled" };
                    }
                    if (hasPendingWorkspaceCommand(binding.workspace)) {
                        persistSettlement({
                            ...v2.goal,
                            ...cancelUnclaimedDispatch(v2.goal, nowIso, ACTIVE_COMMAND_MESSAGE)
                        });
                        return { settled: false, status: "cancelled" };
                    }
                    const claimed: ChatgptGoalDispatchAttempt = {
                        ...current,
                        status: "claimed",
                        observedProgress: countObservedProgress(v2.goal),
                        claimedAt: nowIso
                    };
                    const claimToken = randomUUID();
                    write({
                        ...v2,
                        goal: { ...v2.goal, inFlightDispatch: claimed },
                        settlementDigest: digest(claimToken)
                    });
                    return { settled: true, status: "claimed", settlementToken: claimToken };
                }

                if (!canSettleDispatch(current.status, v2.settlementDigest, settlementToken)) {
                    return { settled: false, status: current.status };
                }

                if (settlement.outcome === "ambiguous") {
                    persistSettlement(
                        markDispatchAmbiguous(
                            v2.goal,
                            current,
                            nowIso,
                            reason?.slice(0, 240) ?? "Host acknowledgment timed out; delivery is unknown."
                        ),
                        receiptDigest
                    );
                    return { settled: true, status: "ambiguous" };
                }

                const settledAttempt: ChatgptGoalDispatchAttempt = {
                    ...current,
                    status: settlement.outcome,
                    settledAt: nowIso,
                    reason: reason?.slice(0, 240) ?? null,
                    ...(settlement.outcome === "acknowledged" && {
                        deliveryEvidence: settlement.deliveryEvidence ?? "acknowledgment"
                    })
                };
                persistSettlement(
                    {
                        ...v2.goal,
                        observedUsage: accountSettledDispatch(v2.goal.observedUsage, settledAttempt),
                        inFlightDispatch: null,
                        recentDispatches: pushRecentDispatch(v2.goal.recentDispatches, settledAttempt)
                    },
                    receiptDigest,
                    outcome === "denied"
                );
                return { settled: true, status: settlement.outcome };
            });
        },

        stopForBrowserEvent(binding, { expectedRevision, code, message, now = Date.now() }) {
            const { conversation, scope } = goalBindingDigests(binding);
            return withWriteLock(() => {
                const { v2 } = inspectStore(conversation, scope);
                if (
                    !v2?.goal ||
                    v2.ownerScopeDigest !== scope ||
                    v2.revision !== expectedRevision ||
                    (v2.goal.status !== "open" && v2.goal.status !== "completion_requested") ||
                    v2.goal.inFlightDispatch
                ) {
                    return { stopped: false, revision: v2?.revision ?? 0 };
                }
                const revision = Math.min(v2.revision + 1, Number.MAX_SAFE_INTEGER);
                const stopReason: ChatgptGoalStopReason = {
                    code,
                    message: message.slice(0, 300),
                    recordedAt: new Date(now).toISOString()
                };
                const status = code === "browser_turn_cancelled" ? "paused" : "blocked";
                write({ ...v2, revision, goal: stopGoalBeforeDispatch(v2.goal, status, stopReason, now, revision) });
                return { stopped: true, revision };
            });
        },

        listOperatorGoals(bindings = [], now = Date.now()) {
            const byScope = new Map<string, ChatgptGoalBindingReference>();
            const byConversation = new Map<string, ChatgptGoalBindingReference>();
            for (const binding of bindings) {
                try {
                    const digests = goalBindingDigests(binding);
                    byScope.set(digests.scope, binding);
                    if (!byConversation.has(digests.conversation)) {
                        byConversation.set(digests.conversation, binding);
                    }
                } catch {
                    // Ignore malformed external binding records during cross-reference.
                }
            }

            const views: ChatgptGoalOperatorRecord[] = [];
            for (const { key, record } of listRecords()) {
                if (!record.goal) continue;
                const goal = recoverInactiveDispatch(record.goal, record.revision, now);
                const exactBinding =
                    record.version === 2
                        ? record.ownerScopeDigest
                            ? byScope.get(record.ownerScopeDigest)
                            : undefined
                        : byScope.get(record.scopeDigest);
                const fallbackConversationBinding = record.version === 2 ? byConversation.get(record.conversationDigest) : undefined;
                views.push({
                    recordKey: key,
                    recordVersion: record.version,
                    orphaned: exactBinding === undefined,
                    conversationKey: exactBinding?.conversationKey ?? fallbackConversationBinding?.conversationKey ?? null,
                    role: exactBinding?.role ?? null,
                    workspace: exactBinding?.workspace ?? null,
                    workspaceLabel: exactBinding?.workspaceLabel ?? null,
                    revision: record.revision,
                    goal,
                    verification: evaluateGoalVerification(goal),
                    remainingBudget: computeGoalRemainingBudget(goal, now)
                });
            }
            return views;
        },

        getLastOperatorClear(recordKey) {
            if (!RECORD_KEY_PATTERN.test(recordKey)) {
                throw new Error("Invalid goal record key.");
            }
            return readRecordFile(recordKey)?.lastOperatorClear ?? null;
        },

        applyOperatorAction(action, now = Date.now()) {
            if (!RECORD_KEY_PATTERN.test(action.recordKey)) {
                throw new Error("Invalid goal record key.");
            }
            const nowIso = new Date(now).toISOString();
            return withWriteLock(() => {
                const record = readRecordFile(action.recordKey);
                if (!record || !record.goal) {
                    throw new Error("Active goal record not found.");
                }
                if (record.revision !== action.expectedRevision) {
                    throw new Error(`Goal revision changed; expected ${record.revision}.`);
                }
                if (record.revision === Number.MAX_SAFE_INTEGER) {
                    throw new Error(REVISION_LIMIT_ERROR);
                }
                const revision = record.revision + 1;
                const goal = recoverInactiveDispatch(record.goal, record.revision, now);

                if (action.action === "clear") {
                    assertClearableDispatch(goal);
                    if (!action.reason?.trim()) {
                        throw new Error("Clearing a goal as an operator requires a settlement note.");
                    }
                    const scopeDigest = record.version === 1 ? record.scopeDigest : record.ownerScopeDigest;
                    const settledCommands = storeOptions.verifyOperatorWorkSettlement?.(scopeDigest, "clear");
                    let archivedGoal = goal;
                    if (settledCommands?.length) {
                        recoverSettledWorkspaceCommands(settledCommands);
                        const reconciled = readRecordFile(action.recordKey)?.goal;
                        if (!reconciled) throw new Error("Active goal record not found.");
                        archivedGoal = recoverInactiveDispatch(reconciled, record.revision, now);
                    }
                    const lastOperatorClear = operatorClearReceiptSchema.parse({
                        source: "operator_attestation",
                        revision,
                        clearedAt: nowIso,
                        reason: action.reason,
                        goal: archivedGoal
                    });
                    if (record.version === 1) {
                        write({
                            ...record,
                            revision,
                            goal: null,
                            lastOperatorClear
                        });
                    } else {
                        write({
                            ...record,
                            ownerScopeDigest: null,
                            revision,
                            goal: null,
                            lastOperatorClear
                        });
                    }
                    return {
                        recordKey: action.recordKey,
                        revision,
                        status: "cleared" as const
                    };
                }

                if (record.version === 1) {
                    throw new Error("Legacy v1 goal records only support operator clear.");
                }

                const updated = operatorGoalTransition(goal, action, now, revision);
                if (action.action === "resume") {
                    storeOptions.verifyOperatorWorkSettlement?.(record.ownerScopeDigest, "resume");
                }
                write({ ...record, revision, goal: updated });
                return { recordKey: action.recordKey, revision, status: updated.status };
            });
        }
    };
}
