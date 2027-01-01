import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
    CHATGPT_GOAL_DELIVERY_EVIDENCE,
    CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES,
    CHATGPT_GOAL_PROBE_BRIDGE_OUTCOMES,
    chatgptGoalConversationDigest,
    type ChatgptGoalProbeAmbiguity,
    chatgptGoalProbeAmbiguitySchema,
    type ChatgptGoalProbeEvidence,
    chatgptGoalProgressEvaluationSchema,
    compareStrings,
    isChatgptConversationDigest,
    isRecord
} from "@simulatorlife/autodev-core";
import { arePathsOverlapping, tryAcquireDirectoryLease } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { isSha256DigestMatch, sha256Hex } from "../shared/secure-digest.ts";
import { MOUNTED_GET_GOAL_TOOL } from "../shared/tool-names.ts";
import type { SettleWorkspaceCommand } from "./command-scheduler.ts";
import {
    canPathReachCoverage,
    type CommandInputCoverage,
    commandInputCoverageKey,
    commandInputCoverageSchema,
    type CommandInputObservationFailure,
    commandInputObservationFailureSchema,
    commandInputProofKey,
    generatedOutputPathSchema
} from "./commands-catalogue.ts";

const MAX_SCOPES = 1024;
const MAX_RECENT_IDEMPOTENCY_KEYS = 128;
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_RECORD_BYTES = 256 * 1024;
// Leave room for JSON escaping, checkpoints, and receipts within the record cap.
const MAX_GOAL_COMMAND_LENGTH = 16 * 1024;
const MAX_GOAL_OBJECTIVE_LENGTH = MAX_GOAL_COMMAND_LENGTH - "/goal ".length;
const MAX_CHECKPOINTS = 32;
const MAX_OBSERVED_CHECKS = 64;
const MAX_CRITERIA = 16;
const MAX_WORKSPACE_PROGRESS_OPERATIONS = 512;
const ACTIVE_COMMAND_MESSAGE = "A Commands execution is still active or awaiting workspace recovery.";
const MAX_RECENT_DISPATCHES = 16;
export const GOAL_PROBE_PERMIT_TTL_MS = 60_000;
const GOAL_PROBE_BRIDGE_WINDOW_MS = 60_000;
const PROBE_RECEIPT_RETENTION_MS = 10 * 60_000;
const MAX_PROBE_RECEIPTS = 256;
const CONTINUATION_PERMIT_TTL_MS = 15 * 60_000;
export const CONTINUATION_SETTLEMENT_WINDOW_MS = 60_000;
export const GOAL_CONTINUATION_PERMIT_LIMIT = "The goal continuation permit limit is reached.";
const MAX_CONTINUATION_PERMITS = 256;
const GOAL_RECORD_NAME = /^[0-9a-f]{64}\.json$/u;
const ROLE_PATTERN = /^[a-z0-9-]+$/u;
const SESSION_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/u;
const CHECK_NAME_PATTERN = /^[a-zA-Z0-9_.:/-]{1,80}$/u;
const RECORD_KEY_PATTERN = /^[0-9a-f]{64}$/u;
const LEADING_WHITESPACE_PATTERN = /^\s/u;

/**
Canonical prefix for app/gateway-generated continuation messages so they are
never misinterpreted as user-submitted `/goal` commands.
*/
const CONTINUATION_PROMPT_PREFIX = "[AutoDev goal continuation]";

type ParsedChatgptGoalCommand =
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
function parseChatgptGoalCommand(raw: string): ParsedChatgptGoalCommand {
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
/**
The normalized scope one observed execution covered (selected workspaces,
paths and options), compact and bounded; absent for a whole-workspace run.
*/
const checkScopeSchema = z
    .string()
    .min(1)
    .max(300)
    .refine((value) => !value.includes("\0"));
const observationIdSchema = z.string().uuid();

// `completion_requested` is a request, never a persisted state: the gateway
// either completes the goal or leaves it open with the reason it held it.
const goalInputStatusSchema = z.enum(["open", "paused", "blocked", "completion_requested", "cancelled"]);
export const goalPersistedStatusSchema = z.enum(["open", "paused", "blocked", "completed", "cancelled"]);
type ChatgptGoalStatus = z.infer<typeof goalPersistedStatusSchema>;

const continuationRequestSchema = z.enum(["not_requested", "requested"]);
const checklistSchema = z.array(evidenceItemSchema).max(MAX_CRITERIA);

const goalStopCodeSchema = z.enum([
    "user_paused",
    "user_cancelled",
    "completed_verified",
    "budget_continuations_exhausted",
    "budget_wall_time_exhausted",
    "budget_no_progress_exhausted",
    "provider_quota_or_rate_limit",
    "human_input_or_approval_required",
    "external_blocker",
    "transport_unavailable",
    "transport_ambiguous",
    "operator_paused",
    "operator_cancelled",
    "browser_turn_cancelled"
]);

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
type ChatgptGoalStopReason = z.infer<typeof stopReasonSchema>;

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
const SETTLED_CHECK_OUTCOMES: ReadonlySet<ChatgptGoalObservedCheck["outcome"]> = new Set(["passed", "failed", "interrupted"]);
/**
Whether a later observation of one run replaces the check recorded for it.
A settled outcome is final, and a `pending` snapshot never replaces a result.
*/
function canSupersedeRunCheck(recorded: ChatgptGoalObservedCheck["outcome"], observed: ChatgptGoalObservedCheck["outcome"]): boolean {
    if (SETTLED_CHECK_OUTCOMES.has(recorded)) return false;
    return observed !== "pending" || recorded === "pending";
}
/**
One execution the gateway itself observed for a goal: a Commands run or an
XACPX validator task. These are independent observations, never agent
assertions; an agent's own claims live in `evidence` and the completion
report and are labelled as such.
*/
const observedCheckSchema = z.strictObject({
    id: z.string().min(1).max(128),
    source: z.enum(["gateway_command", "gateway_xacpx_validator"]),
    name: checkNameSchema,
    scope: checkScopeSchema.optional(),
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
    /**
  The revision of the inputs this check's run covered.
  */
    inputRevision: z.string().regex(RECORD_KEY_PATTERN).optional(),
    /**
  The inputs `inputRevision` was measured under. Completion compares the
  check against a fresh observation of exactly this coverage.
  */
    inputCoverage: commandInputCoverageSchema.optional(),
    stale: z.boolean().default(false),
    /**
  A verified pass invalidated by a covered workspace mutation after its
  start, regardless of receipt order. It remains stale until an independent
  observation proves the same input revision. Explicitly stale or measured-
  changed runs never get this flag.
  */
    reobservationRequired: z.literal(true).optional(),
    invalidatedAt: z.iso.datetime().nullable().default(null),
    detail: z
        .string()
        .trim()
        .max(240)
        .refine((value) => !value.includes("\0"))
        .optional()
});
export type ChatgptGoalObservedCheck = z.infer<typeof observedCheckSchema>;

/**
Whether an observation's inputs are known current: `fresh` when its input
revision was verified and nothing has changed the workspace since, `stale`
when something has, `unverified` when its inputs could not be verified.
*/
const observationFreshnessSchema = z.enum(["fresh", "stale", "unverified"]);
const observationReferenceSchema = z.strictObject({
    id: z.string().min(1).max(128),
    source: observedCheckSchema.shape.source,
    name: checkNameSchema,
    scope: checkScopeSchema.optional(),
    outcome: observedCheckSchema.shape.outcome,
    freshness: observationFreshnessSchema,
    executionId: executionIdSchema.optional()
});
type ChatgptGoalObservationReference = z.infer<typeof observationReferenceSchema>;

/**
The latest gateway observation of each distinct check (source, name and
scope), split by what completion must do with it: `passed` may back a
criterion, `pending` must settle, `outstanding` (failed, interrupted,
blocked, unavailable or unknown) must be explained -- never concealed.
*/
const goalEvidenceSummarySchema = z.strictObject({
    passed: z.array(observationReferenceSchema).max(MAX_OBSERVED_CHECKS),
    pending: z.array(observationReferenceSchema).max(MAX_OBSERVED_CHECKS),
    outstanding: z.array(observationReferenceSchema).max(MAX_OBSERVED_CHECKS)
});
export type ChatgptGoalEvidenceSummary = z.infer<typeof goalEvidenceSummarySchema>;

const reportedCriterionSchema = z.strictObject({
    criterion: evidenceItemSchema,
    status: z.enum(["met", "not_applicable"]),
    evidence: evidenceItemSchema,
    observations: z.array(observationIdSchema).max(8).optional()
});
const reportedFailureSchema = z.strictObject({ observation: observationIdSchema, explanation: evidenceItemSchema });

/**
The agent's account of a completed goal. It is an assertion: the gateway
checks it against what it observed, and records which parts are backed by
its own observations.
*/
const completionReportSchema = z.strictObject({
    summary: boundedTextSchema.pipe(z.string().min(1)),
    /**
  One assessment per recorded acceptance criterion and user requirement.
  `observations` cites passing gateway observations that back it.
  */
    criteria: z
        .array(reportedCriterionSchema)
        .min(1)
        .max(MAX_CRITERIA * 2),
    /**
  An explanation for every outstanding observation: why it does not affect
  the goal (unrelated, pre-existing, superseded by another check) or what
  it leaves unverified.
  */
    failures: z.array(reportedFailureSchema).max(MAX_OBSERVED_CHECKS).default([]),
    limitations: z.array(evidenceItemSchema).max(8).default([])
});
type ChatgptGoalCompletionReport = z.infer<typeof completionReportSchema>;

const recordedCriterionSchema = z.strictObject({
    criterion: evidenceItemSchema,
    origin: z.enum(["user", "agent"]),
    status: z.enum(["met", "not_applicable"]),
    evidence: evidenceItemSchema,
    basis: z.enum(["observed", "asserted"]),
    observations: z.array(observationReferenceSchema).max(8)
});
const recordedFailureSchema = z.strictObject({ observation: observationReferenceSchema, explanation: evidenceItemSchema });

/**
The completed goal's record: the agent's report together with the gateway's
own observations at completion, so assertions and observed results stay
distinguishable.
*/
const completionRecordSchema = z.strictObject({
    recordedAt: z.iso.datetime(),
    summary: boundedTextSchema,
    criteria: z.array(recordedCriterionSchema).max(MAX_CRITERIA * 2),
    failures: z.array(recordedFailureSchema).max(MAX_OBSERVED_CHECKS),
    limitations: z.array(evidenceItemSchema).max(8),
    observations: goalEvidenceSummarySchema
});
type ChatgptGoalCompletionRecord = z.infer<typeof completionRecordSchema>;

const checkpointSchema = z.strictObject({
    revision: revisionSchema,
    recordedAt: z.iso.datetime(),
    status: goalPersistedStatusSchema,
    progressPercent: z.number().int().min(0).max(100),
    progressSummary: progressSummarySchema,
    remainingWorkCount: z.number().int().nonnegative(),
    passedCheckCount: z.number().int().nonnegative(),
    fingerprint: z.string().regex(/^[0-9a-f]{16}$/u)
});
type ChatgptGoalCheckpoint = z.infer<typeof checkpointSchema>;

const continuationDispatchOutcomeSchema = z.enum(["pending", "claimed", "acknowledged", "ambiguous", "denied", "expired", "cancelled"]);
type ChatgptGoalDispatchStatus = z.infer<typeof continuationDispatchOutcomeSchema>;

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
    lateReceiptEligible: z.literal(true).optional(),
    reason: z
        .string()
        .trim()
        .max(240)
        .refine((value) => !value.includes("\0"))
        .nullable()
        .default(null)
});
export type ChatgptGoalDispatchAttempt = z.infer<typeof dispatchAttemptSchema>;

const MAX_PROGRESS_EVALUATIONS = 16;
/**
The prefix a recovery progress summary already carries.
*/
const RECOVERY_PROGRESS_PREFIX = /^Recovery required: /u;
const MAX_PREREQUISITE_IDS = 16;

const progressBreakdownSchema = z.strictObject({
    workspaceMutations: z.number().int().nonnegative(),
    delegatedDeliverables: z.number().int().nonnegative(),
    validationChecks: z.number().int().nonnegative()
});
type ProgressBreakdown = z.infer<typeof progressBreakdownSchema>;

const progressEvaluationSchema = chatgptGoalProgressEvaluationSchema.strict();
type ChatgptGoalProgressEvaluation = z.infer<typeof progressEvaluationSchema>;

const providerWaitSchema = z.strictObject({
    role: z.string().regex(ROLE_PATTERN).max(80),
    requestedAt: z.iso.datetime(),
    lastCheckedAt: z.iso.datetime().nullable(),
    nextCheckAt: z.iso.datetime().nullable(),
    state: z.enum(["pending", "waiting", "available", "unobservable"])
});
type GoalProviderWait = z.infer<typeof providerWaitSchema>;
const PROVIDER_WAIT_RECHECK_MS = 30_000;

function nextProviderWait(
    previous: GoalProviderWait | null,
    role: string | null | undefined,
    nowIso: string,
    options: { readonly shouldClear: boolean; readonly shouldRecheck: boolean }
): GoalProviderWait | null {
    if (role === null || options.shouldClear) return null;
    if (role === undefined || role === previous?.role) {
        return previous && options.shouldRecheck ? { ...previous, lastCheckedAt: null, nextCheckAt: null, state: "pending" } : previous;
    }
    return { role, requestedAt: nowIso, lastCheckedAt: null, nextCheckAt: null, state: "pending" };
}

function isProviderWaitReady(wait: GoalProviderWait | null, now: number): boolean {
    if (!wait) return true;
    const checked = wait.lastCheckedAt ? Date.parse(wait.lastCheckedAt) : -Infinity;
    return wait.state === "available" && checked <= now && now - checked <= AUTOMATIC_READINESS_MAX_AGE_MS;
}

const continuationLivenessSchema = z.strictObject({
    pendingTurnKey: z.string().min(1).max(400).nullable().default(null),
    pendingEnrollmentId: z.string().uuid().nullable().default(null),
    pendingSince: z.iso.datetime().nullable().default(null),
    prerequisiteIds: z.array(z.string().min(1).max(128)).max(MAX_PREREQUISITE_IDS).default([]),
    waitReason: z.string().trim().min(1).max(80).nullable().default(null),
    waitDetail: z.string().trim().min(1).max(240).nullable().default(null),
    lastObservedAt: z.iso.datetime().nullable().default(null),
    lastSettlementAt: z.iso.datetime().nullable().default(null),
    lastSettlementSummary: z.string().trim().min(1).max(240).nullable().default(null),
    nextRecoveryAction: z.string().trim().min(1).max(80).nullable().default(null),
    overdue: z.boolean().default(false)
});
type ChatgptGoalContinuationLiveness = z.infer<typeof continuationLivenessSchema>;

const observedUsageSchema = z.strictObject({
    continuationsDispatched: z.number().int().nonnegative().default(0),
    consecutiveNoProgress: z.number().int().nonnegative().default(0),
    lastDispatchProgress: z.number().nonnegative().int().safe().default(0),
    lastDispatchBreakdown: progressBreakdownSchema.optional(),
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
type ChatgptGoalObservedUsage = z.infer<typeof observedUsageSchema>;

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
    userRequirements: checklistSchema.optional(),
    remainingWork: checklistSchema.optional(),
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
    "external_blocker"
]);

// Caller reports are not authoritative verification. Require a concrete
// out-of-scope action before accepting a caller-requested external stop.
const externalBlockerEvidenceSchema = z.strictObject({
    kind: z.enum(["permission_denied", "external_dependency", "human_approval", "unsafe_workspace_conflict", "uncertain_execution"]),
    attemptedRecovery: evidenceItemSchema.max(110),
    requiredAction: evidenceItemSchema.max(110)
});

const chatgptGoalUpdateInputSchema = z
    .strictObject({
        expectedRevision: revisionSchema,
        idempotencyKey: idempotencyKeySchema,
        title: titleSchema.optional(),
        description: boundedTextSchema.optional(),
        acceptanceCriteria: checklistSchema.optional(),
        userRequirements: checklistSchema.optional(),
        remainingWork: checklistSchema.optional(),
        status: goalInputStatusSchema.optional(),
        completionReport: completionReportSchema.optional(),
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
        continuationRequest: continuationRequestSchema.optional(),
        // Explicitly wait for a prerequisite role only when independent parent
        // work cannot proceed. Null releases the requirement; readiness itself
        // is never supplied by the model.
        providerWaitRole: z
            .string()
            .regex(ROLE_PATTERN)
            .max(80)
            .nullable()
            .optional()
            .describe(
                "Required delegated role temporarily unavailable, including unavailable Router generation. Keep goal open; server checks fresh readiness. Null releases the wait."
            )
    })
    .refine(
        (input) => Object.keys(input).some((key) => key !== "expectedRevision" && key !== "idempotencyKey"),
        "At least one goal field must be updated."
    )
    .refine(
        (input) => (input.reconcileDispatchId === undefined) === (input.reconcileOutcome === undefined),
        "reconcileDispatchId and reconcileOutcome must be provided together."
    )
    .refine(
        (input) => (input.status === "completion_requested") === (input.completionReport !== undefined),
        "Request completion with status completion_requested and a completionReport together."
    );
type ChatgptGoalUpdateInput = z.infer<typeof chatgptGoalUpdateInputSchema>;

export const chatgptGoalUpdateToolInputSchema = chatgptGoalUpdateInputSchema
    .safeExtend({ rawCommand: rawGoalCommandSchema.optional() })
    .refine(({ rawCommand, status, humanSteering }) => {
        if (rawCommand === undefined) return status !== "paused" || humanSteering === true;
        const command = parseChatgptGoalCommand(rawCommand).kind;
        return (command === "pause" && status === "paused") || (command === "resume" && status === "open");
    }, "Use the exact /goal pause or /goal resume command for the corresponding status.");

const chatgptGoalMutationInputSchema = z.strictObject({
    expectedRevision: revisionSchema,
    idempotencyKey: idempotencyKeySchema
});
type ChatgptGoalMutationInput = z.infer<typeof chatgptGoalMutationInputSchema>;

export const chatgptGoalClearToolInputSchema = chatgptGoalMutationInputSchema.extend({
    enrollmentId: z.string().uuid().optional(),
    rawCommand: rawGoalCommandSchema.refine((command) => parseChatgptGoalCommand(command).kind === "clear", "Expected the exact /goal clear command.")
});

/**
A coverage-specific settlement can preserve exactly one verified input
proof. Only two timestamps are needed: the latest possible mutation, and
the latest mutation not known to preserve that proof.
*/
const preservedInputFenceSchema = z.strictObject({
    proofKey: z.string().regex(RECORD_KEY_PATTERN),
    priorMutationAt: z.iso.datetime().nullable()
});
/**
The workspace-relative paths a mutation is proven to have touched. A
mutation whose effect could not be confined to resolved paths inside the
workspace carries none and stays broad.
*/
const MAX_MUTATION_AFFECTED_PATHS = 64;
// Latest exact mutation time per known path, plus a conservative watermark
// for broad or compacted older mutations. Unlike the newest display scope,
// this summary cannot forget an earlier covered write on a receipt replay.
const workspacePathMutationEntrySchema = z.strictObject({ path: generatedOutputPathSchema, at: z.iso.datetime() });
const workspacePathMutationHistorySchema = z.strictObject({
    broadAt: z.iso.datetime().nullable(),
    paths: z.array(workspacePathMutationEntrySchema).max(MAX_MUTATION_AFFECTED_PATHS)
});
type WorkspacePathMutationHistory = z.infer<typeof workspacePathMutationHistorySchema>;
const workspaceMutationFenceSchema = z.union([
    z.iso.datetime(),
    z.strictObject({
        at: z.iso.datetime(),
        preservedInput: preservedInputFenceSchema.optional(),
        affectedPaths: z.array(generatedOutputPathSchema).max(MAX_MUTATION_AFFECTED_PATHS).optional(),
        pathHistory: workspacePathMutationHistorySchema.optional()
    })
]);
type WorkspaceMutationFence = z.infer<typeof workspaceMutationFenceSchema>;

const goalDataSchema = z.strictObject({
    // Persisted IDs are RFC UUIDs generated by randomUUID and checked at this boundary.
    id: z.uuid(),
    title: titleSchema,
    objective: goalObjectiveSchema.optional(),
    description: boundedTextSchema,
    // Default only for records written before these fields were introduced.
    acceptanceCriteria: checklistSchema.default([]),
    /**
  Requirements the user stated explicitly. Recorded ones are never removed
  or reworded, and completion must report each one met.
  */
    userRequirements: checklistSchema.default([]),
    remainingWork: checklistSchema.default([]),
    budget: continuationBudgetSchema.default(defaultContinuationBudget),
    status: goalPersistedStatusSchema,
    progressPercent: z.number().int().min(0).max(100),
    progressSummary: progressSummarySchema,
    evidence: z.array(evidenceItemSchema).max(8),
    observedChecks: z.array(observedCheckSchema).max(MAX_OBSERVED_CHECKS).default([]),
    lastWorkspaceMutationAt: z.iso.datetime().nullable().default(null),
    preservedInputFence: preservedInputFenceSchema.optional(),
    /**
  The workspace-relative paths the last recorded mutation actually touched,
  when its effect was proven to be confined to them. A mutation without them
  is broad and invalidates every check it precedes.
  */
    lastWorkspaceMutationPaths: z.array(generatedOutputPathSchema).max(MAX_MUTATION_AFFECTED_PATHS).optional(),
    workspaceMutationPathHistory: workspacePathMutationHistorySchema.optional(),
    inputRevisionFailure: commandInputObservationFailureSchema.optional(),
    workspaceProgressOperations: z
        .array(z.string().regex(/^[0-9a-f]{64}$/u))
        .max(MAX_WORKSPACE_PROGRESS_OPERATIONS)
        .default([]),
    // Digests of distinct goal-attributed completed delegated deliverables: observed progress.
    delegatedProgressDeliverables: z
        .array(z.string().regex(/^[0-9a-f]{64}$/u))
        .max(MAX_WORKSPACE_PROGRESS_OPERATIONS)
        .default([]),
    // Digests of the distinct checks that have newly passed: observed progress.
    validationProgressChecks: z
        .array(z.string().regex(/^[0-9a-f]{16}$/u))
        .max(MAX_OBSERVED_CHECKS)
        .default([]),
    progressEvaluations: z.array(progressEvaluationSchema).max(MAX_PROGRESS_EVALUATIONS).default([]),
    liveness: continuationLivenessSchema.nullable().default(null),
    providerWait: providerWaitSchema.nullable().default(null),
    lastProviderBlockerAt: z.iso.datetime().optional(),
    checkpoints: z.array(checkpointSchema).max(MAX_CHECKPOINTS).default([]),
    observedUsage: observedUsageSchema.default(defaultObservedUsage),
    stopReason: stopReasonSchema.nullable().default(null),
    inFlightDispatch: dispatchAttemptSchema.nullable().default(null),
    recentDispatches: z.array(dispatchAttemptSchema).max(MAX_RECENT_DISPATCHES).default([]),
    continuationRequest: continuationRequestSchema,
    completion: completionRecordSchema.nullable().default(null),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
});

const goalSchema = goalDataSchema.transform((goal) => ({
    ...goal,
    progressPercent: goal.status === "completed" ? 100 : Math.min(goal.progressPercent, 99),
    providerWait: goal.status === "completed" || goal.status === "cancelled" ? null : goal.providerWait,
    observedChecks: goal.observedChecks.map((check) => (!check.stale && isGoalCheckStale(check) ? { ...check, stale: true } : check)),
    // Normalize legacy records as well as newly written goals.
    continuationRequest: goal.status === "open" ? goal.continuationRequest : ("not_requested" as const)
}));
export type ChatgptGoal = z.infer<typeof goalSchema>;

const goalRemainingBudgetSchema = z.strictObject({
    continuationsRemaining: z.number().int().nonnegative(),
    activeElapsedMs: z
        .number()
        .int()
        .nonnegative()
        .describe(
            "Wall time spent up to this read. It runs for as long as the goal is open, with or without a turn; observedUsage.activeElapsedMs is only the part banked at the last stop or continuation."
        ),
    wallTimeMinutesRemaining: z.number().int().nonnegative(),
    noProgressContinuationsRemaining: z.number().int().nonnegative(),
    exhausted: z
        .strictObject({ code: goalStopCodeSchema, message: z.string().min(1), recovery: z.string().min(1) })
        .nullable()
        .describe("Why no further continuation can start, even while the goal still reads open. Null while budget remains.")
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

export const requestContinuationInputSchema = z.strictObject({
    expectedRevision: z.number().int().nonnegative().safe(),
    mode: z.enum(["user_confirmed", "automatic"]).default("user_confirmed"),
    providerBlockedReason: z
        .string()
        .trim()
        .min(1)
        .max(240)
        .refine((value) => !value.includes("\0"))
        .describe("Report a known provider blocker to stop this goal. The gateway cannot observe ChatGPT account quota.")
        .optional()
});

export const requestContinuationOutputSchema = z.strictObject({
    continuationReady: z.boolean(),
    continuationTransport: z.enum(["unqualified", "user_confirmed_only", "qualified", "unavailable"]),
    expectedRevision: z.number().int().nonnegative().safe(),
    continuationsRemaining: z.number().int().nonnegative(),
    dispatchId: z.string().uuid().optional(),
    continuationPermit: z.string().uuid().optional(),
    goalTitle: z.string().optional(),
    remainingWorkCount: z.number().int().nonnegative().optional(),
    stopped: z.boolean().optional(),
    waitReason: z.string().optional(),
    requiresReconciliation: z.boolean().optional(),
    stopCode: z.string().optional(),
    message: z.string().optional()
});
const pendingEnrollmentOutputSchema = z.strictObject({
    enrollmentId: z.string().uuid(),
    state: z.enum(CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES),
    expiresAt: z.iso.datetime(),
    nextStep: z.string().min(1).max(500)
});
export const chatgptGoalLookupOutputSchema = z.strictObject({
    status: z.enum(["unbound", "empty", "set"]),
    revision: revisionSchema.optional(),
    goal: goalDataSchema
        .omit({
            workspaceProgressOperations: true,
            delegatedProgressDeliverables: true,
            validationProgressChecks: true,
            workspaceMutationPathHistory: true
        })
        .nullable(),
    evidence: goalEvidenceSummarySchema.optional(),
    remainingBudget: goalRemainingBudgetSchema.nullable().optional(),
    continuationTransport: z.enum(["unqualified", "enrolled_browser_tab"]),
    userConfirmedContinuation: z.enum(["configured", "unavailable"]),
    identityVerified: z.boolean().optional(),
    enrollment: pendingEnrollmentOutputSchema.optional(),
    /**
  The conversation's `/goal` request held for browser tab verification, or
  the activation outcome when this call presented the enrollment challenge.
  */
    goalEnrollment: z
        .strictObject({
            state: z.enum(CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES),
            enrollmentId: z.string().uuid().optional(),
            expectedRevision: revisionSchema.optional(),
            message: z.string().min(1).max(500)
        })
        .optional()
});

export const chatgptGoalMutationOutputSchema = z.strictObject({
    status: z.enum(["set", "updated", "cleared", "already_clear"]),
    revision: revisionSchema,
    goalId: z.string().uuid().nullable(),
    goalStatus: goalPersistedStatusSchema.optional(),
    inputRevisionFailure: commandInputObservationFailureSchema.optional(),
    /**
  The gateway's observed evidence, on a completion request.
  */
    evidence: goalEvidenceSummarySchema.optional(),
    /**
  Why a valid completion request was held open instead of completing.
  */
    completionHeldBy: z.string().min(1).max(500).optional(),
    stopReason: stopReasonSchema.nullable().optional(),
    recoveryRequired: z.string().min(1).max(500).optional()
});

/**
`set_goal` registers the goal immediately and may attach a separate pending
browser enrollment for automatic continuation.
*/
export const chatgptGoalStartOutputSchema = chatgptGoalMutationOutputSchema.extend({
    enrollment: pendingEnrollmentOutputSchema.optional(),
    enrollmentError: z.string().min(1).max(500).optional()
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

export const chatgptGoalOperatorClearReceiptSchema = z.strictObject({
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
type ChatgptGoalOperatorClearReceipt = z.infer<typeof chatgptGoalOperatorClearReceiptSchema>;

const storedGoalV1Schema = z.strictObject({
    version: z.literal(1),
    scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    revision: revisionSchema,
    goal: goalSchema.nullable(),
    receipts: z.array(receiptV1Schema).max(MAX_RECENT_IDEMPOTENCY_KEYS),
    lastOperatorClear: chatgptGoalOperatorClearReceiptSchema.optional()
});

const settlementReceiptSchema = z.strictObject({
    digest: z.string().regex(RECORD_KEY_PATTERN),
    expiresAt: z.number().int().nonnegative().safe()
});

const continuationPermitSchema = z.strictObject({
    dispatchId: z.string().uuid(),
    revision: revisionSchema,
    tokenDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    prompt: z.string().max(MAX_RECORD_BYTES),
    expiresAt: z.number().int().nonnegative().safe()
});

const goalContinuationPermitEntrySchema = z.strictObject({
    conversation: z.string().regex(RECORD_KEY_PATTERN),
    expiresAt: z.number().int().nonnegative().safe()
});

/**
The continuation permits that are live in the goal store, indexed by the
conversation that holds them.

The permit itself lives on the goal record. This index counts the live
permits without reading every record, so a store that holds many
conversations does not pay for a full scan on every continuation request.
*/
const goalContinuationPermitLedgerSchema = z.strictObject({
    version: z.literal(1),
    permits: z.array(goalContinuationPermitEntrySchema).max(MAX_SCOPES)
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
        continuationPermit: continuationPermitSchema.optional(),
        lastOperatorClear: chatgptGoalOperatorClearReceiptSchema.optional()
    })
    .refine(
        (record) => (record.goal === null) === (record.ownerScopeDigest === null),
        "Active goals must record an owning binding digest; cleared records must not."
    )
    .refine(
        (record) =>
            !record.settlementDigest ||
            record.goal?.inFlightDispatch?.status === "claimed" ||
            record.goal?.inFlightDispatch?.lateReceiptEligible === true,
        "Settlement authorization requires an active continuation claim."
    );

/**
Rewrites a goal record written under the fixed verification plan into the
model-directed form, before the strict schema reads it. Required checks
become acceptance criteria the agent can refine; verified checks keep every
observation as observed checks; a pending completion request reopens, since
completion is now judged when requested; the removed repeated-failure stop
keeps the goal blocked as an external blocker.
*/
type JsonObject = Record<string, unknown>;

function requiredCheckCriteria(checks: readonly string[]): string[] {
    return checks.map((name) => `The ${name} check passes`);
}

/**
Folds a `requiredChecks` list from a goal or held request into its
acceptance criteria, keeping every check named within the criteria bound.
*/
export function foldRequiredChecks(input: JsonObject): JsonObject {
    const { requiredChecks, ...rest } = input;
    if (!Array.isArray(requiredChecks) || requiredChecks.length === 0) return rest;
    const names = requiredChecks.filter((name): name is string => typeof name === "string");
    const criteria = Array.isArray(rest.acceptanceCriteria)
        ? rest.acceptanceCriteria.filter((entry): entry is string => typeof entry === "string")
        : [];
    const folded = requiredCheckCriteria(names).filter((criterion) => !criteria.includes(criterion));
    const room = MAX_CRITERIA - criteria.length;
    const added =
        folded.length <= room
            ? folded
            : [...folded.slice(0, Math.max(0, room - 1)), `These checks pass: ${names.slice(Math.max(0, room - 1)).join(", ")}`.slice(0, 300)];
    return { ...rest, acceptanceCriteria: [...criteria, ...added].slice(0, MAX_CRITERIA) };
}

/**
A migrated progress-check entry: the first 16 hex digits of its key digest.
*/
const CHECK_DIGEST_PATTERN = /^[0-9a-f]{16}$/u;

/**
Retain the historical process outcome during the persisted revision-format
cutover. A workspace-only digest cannot be compared with a coverage digest;
discard that proof rather than silently relabeling it or losing the goal.
*/
function migrateObservedInputEvidence(check: unknown): unknown {
    if (!isRecord(check)) return check;
    const { workspaceRevision, workspaceExclusions, ...rest } = check;
    if (workspaceRevision === undefined && workspaceExclusions === undefined) return check;
    const { reobservationRequired: _required, ...outcome } = rest;
    return {
        ...outcome,
        stale: true,
        invalidatedAt: outcome.invalidatedAt ?? outcome.observedAt
    };
}

function migrateGoalData(goal: unknown): unknown {
    if (!isRecord(goal)) return goal;
    const {
        verifiedChecks,
        verificationPlanChangedAt: _plan,
        validationProgressChecks,
        workspaceRevisionFailure: _obsoleteRevisionFailure,
        ...rest
    } = foldRequiredChecks(goal);
    const observedChecks = verifiedChecks ?? rest.observedChecks;
    const usage = isRecord(rest.observedUsage) ? (({ consecutiveFailures: _failures, ...kept }) => kept)(rest.observedUsage) : rest.observedUsage;
    const stopReason =
        isRecord(rest.stopReason) && rest.stopReason.code === "repeated_failures"
            ? { ...rest.stopReason, code: "external_blocker" }
            : rest.stopReason;
    const checkpoints = Array.isArray(rest.checkpoints)
        ? rest.checkpoints.map((checkpoint: unknown) => {
              if (!isRecord(checkpoint)) return checkpoint;
              const { verifiedCheckCount, ...kept } = checkpoint;
              return {
                  ...kept,
                  status: kept.status === "completion_requested" ? "open" : kept.status,
                  passedCheckCount: verifiedCheckCount ?? kept.passedCheckCount
              };
          })
        : rest.checkpoints;
    const progress = Array.isArray(validationProgressChecks)
        ? validationProgressChecks
              .filter((name): name is string => typeof name === "string")
              .map((name) => (CHECK_DIGEST_PATTERN.test(name) ? name : sha256Hex(goalCheckKey({ source: "gateway_command", name })).slice(0, 16)))
        : validationProgressChecks;
    return {
        ...rest,
        status: rest.status === "completion_requested" ? "open" : rest.status,
        ...(Array.isArray(observedChecks) && { observedChecks: observedChecks.map(migrateObservedInputEvidence) }),
        ...(progress !== undefined && { validationProgressChecks: progress }),
        observedUsage: usage,
        stopReason,
        checkpoints
    };
}

const REMOVED_RESPONSE_FIELDS = [
    "verificationStatus",
    "missingChecks",
    "failedChecks",
    "staleChecks",
    "pendingChecks",
    "interruptedChecks",
    "unavailableChecks",
    "unknownChecks",
    "blockedChecks",
    "remediatedValidatorFailures"
] as const;

function migrateReceipt(receipt: unknown): unknown {
    if (!isRecord(receipt) || !isRecord(receipt.response)) return receipt;
    const response: JsonObject = { ...receipt.response };
    for (const field of REMOVED_RESPONSE_FIELDS) delete response[field];
    if (response.goalStatus === "completion_requested") response.goalStatus = "open";
    if (Object.hasOwn(response, "workspaceRevisionFailure")) {
        response.inputRevisionFailure ??= response.workspaceRevisionFailure;
        delete response.workspaceRevisionFailure;
    }
    return { ...receipt, response };
}

function migrateStoredGoalRecord(record: unknown): unknown {
    if (!isRecord(record)) return record;
    const clear = isRecord(record.lastOperatorClear)
        ? { ...record.lastOperatorClear, goal: migrateGoalData(record.lastOperatorClear.goal) }
        : record.lastOperatorClear;
    return {
        ...record,
        goal: migrateGoalData(record.goal),
        ...(Array.isArray(record.receipts) && { receipts: record.receipts.map(migrateReceipt) }),
        ...(clear !== undefined && { lastOperatorClear: clear })
    };
}

const storedGoalSchema = z.union([storedGoalV1Schema, storedGoalV2Schema]);
type StoredGoalV1 = z.infer<typeof storedGoalV1Schema>;
type StoredGoalV2 = z.infer<typeof storedGoalV2Schema>;
type ReceiptV1 = z.infer<typeof receiptV1Schema>;
type ReceiptV2 = z.infer<typeof receiptV2Schema>;

/**
The permit a record keeps when it is written, or undefined when the record
does not hold a live permit.

A permit is live while the goal is open, the record names its owning
binding, and the pending dispatch it was issued for is still the one the
record holds. Any other record keeps no permit at all.
*/
function liveContinuationPermit(record: StoredGoalV2): { readonly expiresAt: number } | undefined {
    const permit = record.continuationPermit;
    const isLive =
        permit !== undefined &&
        record.goal?.status === "open" &&
        record.ownerScopeDigest !== null &&
        record.revision === permit.revision &&
        record.goal.inFlightDispatch?.status === "pending" &&
        record.goal.inFlightDispatch.dispatchId === permit.dispatchId &&
        record.goal.inFlightDispatch.revision === permit.revision;
    return isLive && permit !== undefined ? permit : undefined;
}
type MutationResponse = z.infer<typeof chatgptGoalMutationOutputSchema>;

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
  Current workspace digests by exclusion key (`checkInputCoverageKey`); null
  where that observation could not be completed.
  */
    readonly inputRevisions?: Readonly<Record<string, string | null>>;
    /**
  Trusted evidence snapshot captured before completion-time observations.
  Changes to the goal's validation evidence or mutation fence require a new observation.
  */
    readonly inputRevisionSnapshot?: string;
    readonly inputRevisionFailure?: CommandInputObservationFailure;
    readonly now?: number;
}

/**
The key a check's input revision is compared under: the coverage it was
measured with. Checks without a coverage have no comparable revision.
*/
export function checkInputCoverageKey(coverage: CommandInputCoverage | undefined): string {
    return coverage ? commandInputCoverageKey(coverage) : "";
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

/**
The enrolled browser remains the sole continuation owner during recovery.
*/
export interface ChatgptGoalBrowserOwnership {
    readonly transportState: "qualified" | "unavailable";
    readonly message: string;
}

interface ChatgptGoalContinuationContext {
    readonly mode: "user_confirmed" | "automatic";
    readonly expectedRevision: number;
    readonly transportState: "unqualified" | "user_confirmed_only" | "qualified" | "unavailable";
    readonly transportUnavailableReason?: string;
    /**
    MCP advisory only: never reserve a dispatch beside the browser owner.
    */
    readonly browserOwnership?: ChatgptGoalBrowserOwnership;
    readonly unclaimableDispatchId?: string;
    readonly hasActiveWork?: boolean;
    /**
    Current scope inspection, when available, identified a provider wait rather than active work.
    */
    readonly isProviderResourceWait?: boolean;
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

interface ChatgptGoalAutomaticReadiness {
    readonly enrollmentId: string;
    readonly turnKey: string;
    readonly observedAt: number;
}

/**
Automatic readiness older than this is not current-turn evidence.
*/
export const AUTOMATIC_READINESS_MAX_AGE_MS = 15_000;

type ChatgptGoalContinuationDispatchResult =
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

interface ChatgptGoalBindingReference {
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
    readonly evidence: ChatgptGoalEvidenceSummary;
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

const workspaceInvalidationsSchema = z.record(z.string().uuid(), workspaceMutationFenceSchema);
const commandMutationSchema = z.strictObject({
    id: z.string().uuid(),
    workspace: z.string().refine(path.isAbsolute)
});
const commandMutationsSchema = z.array(commandMutationSchema).max(MAX_SCOPES);
type PendingCommandMutation = z.infer<typeof commandMutationSchema>;

interface ChatgptGoalContinuationPermitStore {
    hasCapacity(binding: ChatgptGoalScope, now?: number): boolean;
    hasUnclaimed(binding: ChatgptGoalScope, dispatchId: string, revision: number, now?: number): boolean;
    issue(binding: ChatgptGoalScope, dispatchId: string, revision: number, prompt: string, now?: number): string;
    claim(binding: ChatgptGoalScope, dispatchId: string, token: string, revision: number, now?: number): { readonly prompt: string } | null;
    invalidate(binding: ChatgptGoalScope, attempt: { readonly dispatchId: string } | { readonly revision: number }): void;
}

type GoalCheckObservation = {
    readonly source: "gateway_command" | "gateway_xacpx_validator";
    readonly name: string;
    /**
    The normalized scope the run covered (`formatCheckScope`); absent for a
    whole-workspace run.
    */
    readonly scope?: string;
    readonly outcome: "passed" | "failed" | "pending" | "interrupted" | "unavailable" | "unknown" | "blocked";
    readonly detail?: string;
    readonly observedAt?: string;
    readonly startedAt?: string;
    readonly expectedGoalId?: string;
    readonly executionId?: string;
    readonly inputRevision?: string;
    readonly inputCoverage?: CommandInputCoverage;
    readonly stale?: boolean;
};

export interface ChatgptGoalStore {
    readonly probeReceipts: GoalProbeReceiptStore;
    readonly continuationPermits: ChatgptGoalContinuationPermitStore;
    assertUnboundRegistration(conversationKey: string, expectedRevision: number): void;
    /**
    Generation rollback projection. Activated-format writers are fenced under
    the same store lease. The caller must exclude any older ungated writers
    and any concurrent installer before permitting a prior reader to start.
    */
    compactMutationHistoryForLegacyReaders(): { readonly records: number; readonly fences: number };
    /**
    Activate the richer wire format only after all installed readers and writers are compatible.
    */
    activateMutationHistory(): void;
    get(binding: ChatgptGoalScope): {
        readonly status: "set" | "empty";
        readonly revision: number;
        readonly goal: ChatgptGoal | null;
    };
    set(binding: ChatgptGoalScope, input: ChatgptGoalSetInput): MutationResponse;
    update(binding: ChatgptGoalScope, input: ChatgptGoalUpdateInput, options?: ChatgptGoalUpdateOptions): MutationResponse;
    clear(binding: ChatgptGoalScope, input: ChatgptGoalMutationInput): MutationResponse;
    recordObservedCheck(binding: ChatgptGoalScope, check: GoalCheckObservation): boolean;
    recordObservedChecks(binding: ChatgptGoalScope, checks: readonly GoalCheckObservation[]): boolean;
    recordWorkspaceMutation(
        binding: ChatgptGoalScope,
        observation?: {
            readonly observedAt?: string;
            readonly expectedGoalId?: string;
            readonly observedProgress?: string;
            readonly unchangedInputProofKey?: string;
            /**
      The workspace-relative paths the mutation is proven to have touched.
      Without them the mutation is broad and invalidates every check.
      */
            readonly affectedPaths?: readonly string[];
        }
    ): boolean;
    recordLiveness(
        binding: ChatgptGoalScope,
        update: {
            readonly expectedGoalId?: string;
            readonly pendingTurnKey?: string | null;
            readonly pendingEnrollmentId?: string | null;
            readonly pendingSince?: string | null;
            readonly prerequisiteIds?: readonly string[];
            readonly waitReason?: string | null;
            readonly waitDetail?: string | null;
            readonly lastObservedAt?: string | null;
            readonly lastSettlementAt?: string | null;
            readonly lastSettlementSummary?: string | null;
            readonly nextRecoveryAction?: string | null;
            readonly overdue?: boolean;
        }
    ): boolean;
    recordProviderWaitObservation(
        binding: ChatgptGoalScope,
        observation: {
            readonly expectedGoalId: string;
            readonly expectedRevision: number;
            readonly role: string;
            readonly state: "waiting" | "available" | "unobservable";
            readonly now?: number;
        }
    ): boolean;
    recordSharedWorkspaceMutation(workspace: string, affectedPaths?: readonly string[]): void;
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
            readonly deliveryEvidence?: "observed_turn" | "authenticated_lookup";
            readonly allowLateAuthenticatedReceipt?: true;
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

function canSettleDispatch(status: ChatgptGoalDispatchStatus, settlementDigest: string | undefined, token: string | undefined): boolean {
    if (status !== "claimed") return token === undefined;
    if (!token || !settlementDigest) return false;
    return isSha256DigestMatch(settlementDigest, token);
}

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const record = value as Record<string, unknown>;
        return `{${Object.keys(record)
            .sort(compareStrings)
            .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
            .join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

function probeConversationDigest(conversationKey: string): string {
    return sha256Hex(canonical(["goal-probe", conversationKey]));
}

function probeReportPayload(scope: GoalProbeScope, receiptId: string, revision: number | null, token: string): string {
    return canonical(["goal-probe-report", scope.conversationKey, scope.role, scope.workspace, scope.session, receiptId, revision, token]);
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
        conversation: chatgptGoalConversationDigest(conversationKey),
        scope: sha256Hex(canonical([conversationKey, role, path.resolve(workspace), session]))
    };
}

function isGoalExecutionActive(status: ChatgptGoalStatus | "completion_requested"): boolean {
    return status === "open" || status === "completion_requested";
}

function computeGoalActiveElapsedMs(
    goal: Pick<ChatgptGoal, "status" | "observedUsage" | "createdAt" | "updatedAt">,
    now: number = Date.now()
): number {
    let elapsed = goal.observedUsage.activeElapsedMs;
    if (isGoalExecutionActive(goal.status)) {
        const startSource = goal.observedUsage.lastResumedAt ?? goal.createdAt;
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
    const continuationsRemaining = Math.max(0, goal.budget.maxContinuations - goal.observedUsage.continuationsDispatched - reserved);
    const wallTimeMinutesRemaining = Math.max(0, Math.ceil((maxWallMs - activeElapsedMs) / 60_000));
    return {
        continuationsRemaining,
        activeElapsedMs,
        wallTimeMinutesRemaining,
        noProgressContinuationsRemaining: Math.max(0, goal.budget.maxNoProgressContinuations - goal.observedUsage.consecutiveNoProgress),
        exhausted: goalBudgetExhaustion(goal, continuationsRemaining, wallTimeMinutesRemaining)
    };
}

const EXHAUSTED_GOAL_RECOVERY =
    "Report completion if the acceptance criteria are met; otherwise clear this goal and start a new one. The budget is not extended automatically.";

/**
The budget limit that stops the next continuation. A read, the scheduler and
the Console all take it from here, so an open goal whose time has run out says
so before anything tries to continue it.
*/
function goalBudgetExhaustion(
    goal: Pick<ChatgptGoal, "status" | "budget" | "inFlightDispatch">,
    continuationsRemaining: number,
    wallTimeMinutesRemaining: number
): ChatgptGoalRemainingBudget["exhausted"] {
    if (goal.status === "completed" || goal.status === "cancelled") return null;
    if (!goal.inFlightDispatch && continuationsRemaining <= 0) {
        return {
            code: "budget_continuations_exhausted",
            message: `Maximum continuation turns (${String(goal.budget.maxContinuations)}) reached.`,
            recovery: EXHAUSTED_GOAL_RECOVERY
        };
    }
    if (wallTimeMinutesRemaining > 0) return null;
    return {
        code: "budget_wall_time_exhausted",
        message: `Maximum active execution time (${String(goal.budget.maxWallTimeMinutes)} minutes) reached.`,
        recovery: EXHAUSTED_GOAL_RECOVERY
    };
}

function compareGoalChecks(left: ChatgptGoalObservedCheck, right: ChatgptGoalObservedCheck): number {
    const orderTime = (check: ChatgptGoalObservedCheck) =>
        Date.parse(check.source === "gateway_command" ? (check.startedAt ?? check.observedAt) : check.observedAt);
    return orderTime(left) - orderTime(right) || Date.parse(left.observedAt) - Date.parse(right.observedAt);
}

/**
What makes two observations runs of the same check: the source, command or
task name and the normalized scope it covered. A scoped run never stands in
for a differently scoped one.
*/
function goalCheckKey(check: Pick<ChatgptGoalObservedCheck, "source" | "name" | "scope">): string {
    return JSON.stringify([check.source, check.name, check.scope ?? null]);
}

function latestGoalChecks(checks: readonly ChatgptGoalObservedCheck[]): Map<string, ChatgptGoalObservedCheck> {
    const latest = new Map<string, ChatgptGoalObservedCheck>();
    for (const check of checks) {
        const key = goalCheckKey(check);
        const prior = latest.get(key);
        if (!prior || compareGoalChecks(check, prior) >= 0) latest.set(key, check);
    }
    return latest;
}

/**
Only current or independently reobservable passing runs with verified
workspace inputs need a completion observation. Superseded runs never
trigger additional filesystem scans.
*/
export function goalChecksRequiringRevision(goal: Pick<ChatgptGoal, "observedChecks">): ChatgptGoalObservedCheck[] {
    return latestGoalChecks(goal.observedChecks)
        .values()
        .filter((check) => hasVerifiedInputRevision(check) && (!isGoalCheckStale(check) || check.reobservationRequired === true))
        .toArray();
}

/**
Bind asynchronous revision observations to the exact latest evidence and
mutation fence they were collected against. The store recomputes this
under its writer lock, not from an agent-supplied completion report.
*/
export function goalRevisionObservationSnapshot(
    goal: Pick<
        ChatgptGoal,
        "id" | "lastWorkspaceMutationAt" | "preservedInputFence" | "lastWorkspaceMutationPaths" | "workspaceMutationPathHistory" | "observedChecks"
    >
): string {
    const checks = latestGoalChecks(goal.observedChecks);
    const ordered = Array.from(checks.values()).sort(compareGoalChecks);
    return sha256Hex(
        canonical([
            goal.id,
            goal.lastWorkspaceMutationAt,
            goal.preservedInputFence ?? null,
            goal.lastWorkspaceMutationPaths ?? null,
            goal.workspaceMutationPathHistory ?? null,
            ordered
        ])
    );
}

function hasVerifiedInputRevision(check: ChatgptGoalObservedCheck): boolean {
    return (
        check.source === "gateway_command" &&
        check.outcome === "passed" &&
        check.startedAt !== undefined &&
        check.inputRevision !== undefined &&
        check.inputCoverage !== undefined
    );
}

function isGoalCheckStale(check: ChatgptGoalObservedCheck): boolean {
    return check.stale || check.startedAt === undefined;
}

function observationFreshness(check: ChatgptGoalObservedCheck): z.infer<typeof observationFreshnessSchema> {
    if (isGoalCheckStale(check)) return "stale";
    return check.inputRevision && check.inputCoverage ? "fresh" : "unverified";
}

function observationReference(check: ChatgptGoalObservedCheck): ChatgptGoalObservationReference {
    return {
        id: check.id,
        source: check.source,
        name: check.name,
        ...(check.scope !== undefined && { scope: check.scope }),
        outcome: check.outcome,
        freshness: observationFreshness(check),
        ...(check.executionId !== undefined && { executionId: check.executionId })
    };
}

/**
The compact, canonical form of a Commands execution's normalized selection
recorded on its observation, or undefined for a whole-workspace run. Long
selections keep a readable prefix and a digest of the whole.
*/
export function formatCheckScope(
    selection:
        | {
              readonly workspaces?: readonly string[] | undefined;
              readonly paths?: readonly string[] | undefined;
              readonly options?: Readonly<Record<string, string | boolean>> | undefined;
          }
        | undefined
): string | undefined {
    if (!selection) return formatScopeParts([]);
    return formatScopeParts([
        ...(selection.workspaces?.length ? [`workspaces=${selection.workspaces.join(",")}`] : []),
        ...(selection.paths?.length ? [`paths=${selection.paths.join(",")}`] : []),
        ...Object.entries(selection.options ?? {})
            .sort(([left], [right]) => compareStrings(left, right))
            .map(([name, value]) => `${name}=${String(value)}`)
    ]);
}

/**
Joins scope parts into the bounded scope text; no parts means no scope.
*/
function formatScopeParts(parts: readonly string[]): string | undefined {
    const text = parts.join(";").replaceAll("\0", "");
    const bounded = text.length <= 300 ? text : `${text.slice(0, 280)}…#${sha256Hex(text).slice(0, 16)}`;
    return text.length > 0 ? bounded : undefined;
}

/**
Requirements the user stated are kept as recorded: a revision may add to
them but never drop or reword one.
*/
function assertRetainedUserRequirements(goal: Pick<ChatgptGoal, "userRequirements">, next: readonly string[] | undefined): void {
    if (next !== undefined && goal.userRequirements.some((requirement) => !next.includes(requirement))) {
        throw new Error("Requirements the user stated must be retained; add to userRequirements rather than removing or rewording them.");
    }
}

type GoalMutationState = Pick<
    ChatgptGoal,
    "lastWorkspaceMutationAt" | "preservedInputFence" | "lastWorkspaceMutationPaths" | "workspaceMutationPathHistory" | "observedChecks"
>;

function mutationFenceAt(fence: WorkspaceMutationFence): string {
    return typeof fence === "string" ? fence : fence.at;
}

function mutationFenceForProof(fence: WorkspaceMutationFence | null | undefined, proofKey: string | undefined): string | null {
    if (!fence) return null;
    const preserved = typeof fence === "string" ? undefined : fence.preservedInput;
    if (preserved && proofKey !== undefined && preserved.proofKey === proofKey) return preserved.priorMutationAt;
    return mutationFenceAt(fence);
}

function laterMutationAt(left: string | null, right: string | null): string | null {
    if (left === null) return right;
    if (right === null) return left;
    return Date.parse(left) >= Date.parse(right) ? left : right;
}

/**
Project richer scope evidence conservatively into the prior broad-fence wire format.
*/
function broadenMutationFence(fence: WorkspaceMutationFence): WorkspaceMutationFence {
    if (typeof fence === "string") return fence;
    return fence.preservedInput ? { at: fence.at, preservedInput: fence.preservedInput } : fence.at;
}

function pathMutationHistory(fence: WorkspaceMutationFence): WorkspacePathMutationHistory {
    if (typeof fence === "string") return { broadAt: fence, paths: [] };
    if (fence.pathHistory) return fence.pathHistory;
    return fence.affectedPaths?.length
        ? { broadAt: null, paths: fence.affectedPaths.map((entry) => ({ path: entry, at: fence.at })) }
        : { broadAt: fence.at, paths: [] };
}

function mergePathMutationHistory(left: WorkspaceMutationFence, right: WorkspaceMutationFence): WorkspacePathMutationHistory {
    const first = pathMutationHistory(left);
    const second = pathMutationHistory(right);
    let broadAt = laterMutationAt(first.broadAt, second.broadAt);
    const byPath = new Map<string, string>();
    for (const entry of [...first.paths, ...second.paths]) {
        byPath.set(entry.path, laterMutationAt(byPath.get(entry.path) ?? null, entry.at)!);
    }
    const ordered = Array.from(byPath, ([entry, at]) => ({ path: entry, at })).sort(
        (a, b) => Date.parse(a.at) - Date.parse(b.at) || compareStrings(a.path, b.path)
    );
    // Compact the oldest exact scopes to a broad timestamp rather than
    // dropping them. This is conservative and keeps storage bounded.
    if (ordered.length > MAX_MUTATION_AFFECTED_PATHS) {
        broadAt = laterMutationAt(broadAt, ordered[ordered.length - MAX_MUTATION_AFFECTED_PATHS - 1]!.at);
    }
    const paths = ordered
        .filter((entry) => broadAt === null || Date.parse(entry.at) > Date.parse(broadAt))
        .sort((a, b) => compareStrings(a.path, b.path));
    return { broadAt, paths };
}

/**
Merge independently delivered mutation fences without keeping an unbounded
event history. A tie between different proofs (or a broad mutation) is
conservative. The earlier fence still applies to late-arriving checks.
*/
function mergeMutationFences(
    left: WorkspaceMutationFence | null | undefined,
    right: WorkspaceMutationFence,
    canRetainHistory = true
): WorkspaceMutationFence {
    const compatible = (fence: WorkspaceMutationFence): WorkspaceMutationFence =>
        canRetainHistory || typeof fence === "string" || fence.pathHistory === undefined ? fence : broadenMutationFence(fence);
    if (!left) return compatible(right);
    const leftAt = mutationFenceAt(left);
    const rightAt = mutationFenceAt(right);
    const newest = Date.parse(leftAt) > Date.parse(rightAt) ? left : right;
    const at = mutationFenceAt(newest);
    const history = mergePathMutationHistory(left, right);
    const latestPaths = history.paths.filter((entry) => entry.at === at).map((entry) => entry.path);
    const affectedPaths = latestPaths.length > 0 ? latestPaths : undefined;
    const hasPriorPathHistory = history.paths.length > latestPaths.length || (history.broadAt !== null && history.broadAt !== at);
    const key = typeof newest === "string" ? undefined : newest.preservedInput?.proofKey;
    const priorMutationAt = key === undefined ? null : laterMutationAt(mutationFenceForProof(left, key), mutationFenceForProof(right, key));
    const preservedInput =
        key && (priorMutationAt === null || Date.parse(priorMutationAt) < Date.parse(at)) ? { proofKey: key, priorMutationAt } : undefined;
    return compatible(
        affectedPaths || preservedInput || history.paths.length > 0
            ? {
                  at,
                  ...(affectedPaths && { affectedPaths }),
                  ...(preservedInput && { preservedInput }),
                  ...(hasPriorPathHistory && { pathHistory: history })
              }
            : at
    );
}

/**
The fence one recorded mutation establishes. `affectedPaths` names the
workspace-relative paths the mutation is proven to have touched; without them
the mutation is broad.
*/
function workspaceMutationFence(at: string, proofKey?: string, affectedPaths?: readonly string[] | null): WorkspaceMutationFence {
    const preservedInput = proofKey && RECORD_KEY_PATTERN.test(proofKey) ? { proofKey, priorMutationAt: null } : undefined;
    const paths = affectedPaths && affectedPaths.length > 0 ? [...affectedPaths] : undefined;
    if (!preservedInput && !paths) return at;
    return {
        at,
        ...(preservedInput && { preservedInput }),
        ...(paths && { affectedPaths: paths })
    };
}

/**
The paths a recorded mutation actually touched, when every one of them is a
safe workspace-relative path. A mutation that names anything else stays
broad, because its effect cannot be shown to be confined.
*/
function mutationAffectedPaths(paths: readonly string[] | undefined): string[] | null {
    if (!paths || paths.length === 0 || paths.length > MAX_MUTATION_AFFECTED_PATHS) return null;
    const unique = [...new Set(paths)];
    return unique.every((entry) => generatedOutputPathSchema.safeParse(entry).success) ? unique : null;
}

function goalMutationFence(
    goal: Pick<GoalMutationState, "lastWorkspaceMutationAt" | "preservedInputFence" | "lastWorkspaceMutationPaths" | "workspaceMutationPathHistory">
): WorkspaceMutationFence | null {
    const at = goal.lastWorkspaceMutationAt;
    if (at === null) return null;
    const paths = goal.lastWorkspaceMutationPaths;
    const affectedPaths = paths && paths.length > 0 ? paths : null;
    const pathHistory = goal.workspaceMutationPathHistory;
    const preservedInput = goal.preservedInputFence;
    return affectedPaths || preservedInput || pathHistory
        ? { at, ...(affectedPaths && { affectedPaths }), ...(preservedInput && { preservedInput }), ...(pathHistory && { pathHistory }) }
        : at;
}

/**
The time at which this fence invalidates one check, or null when it does
not reach it.
*/
function fenceInvalidatesCheck(
    fence: WorkspaceMutationFence | null | undefined,
    check: { readonly inputCoverage?: CommandInputCoverage | undefined; readonly inputRevision?: string | undefined }
): string | null {
    if (!fence) return null;
    if (typeof fence !== "string" && fence.preservedInput && fence.preservedInput.proofKey === checkMutationProofKey(check)) {
        return fence.preservedInput.priorMutationAt;
    }
    if (typeof fence !== "string" && fence.pathHistory) {
        let invalidatedAt = fence.pathHistory.broadAt;
        for (const entry of fence.pathHistory.paths) {
            if (canPathReachCoverage(check.inputCoverage, entry.path)) invalidatedAt = laterMutationAt(invalidatedAt, entry.at);
        }
        return invalidatedAt;
    }
    if (typeof fence !== "string" && fence.affectedPaths) {
        return fence.affectedPaths.some((affectedPath) => canPathReachCoverage(check.inputCoverage, affectedPath)) ? fence.at : null;
    }
    return mutationFenceAt(fence);
}

function checkMutationProofKey(check: {
    readonly inputCoverage?: CommandInputCoverage | undefined;
    readonly inputRevision?: string | undefined;
}): string | undefined {
    return check.inputCoverage && check.inputRevision ? commandInputProofKey(check.inputCoverage, check.inputRevision) : undefined;
}

/**
Invalidate evidence that reached a covered mutation, regardless of whether
the check receipt or the mutation arrived first. Explicitly stale observations
remain stale without granting a fresh input proof.
*/
function invalidateObservedCheck(check: ChatgptGoalObservedCheck, invalidatedAt: string): ChatgptGoalObservedCheck {
    if (check.stale) return check;
    return {
        ...check,
        stale: true,
        invalidatedAt,
        ...(hasVerifiedInputRevision(check) && { reobservationRequired: true as const })
    };
}

function applyMutationFence(goal: ChatgptGoal, mutation: WorkspaceMutationFence, canRetainHistory = true): ChatgptGoal {
    const previous = goalMutationFence(goal);
    const fence = mergeMutationFences(previous, mutation, canRetainHistory);
    if (isDeepStrictEqual(previous, fence)) return goal;
    return {
        ...goal,
        lastWorkspaceMutationAt: mutationFenceAt(fence),
        preservedInputFence: typeof fence === "string" ? undefined : fence.preservedInput,
        lastWorkspaceMutationPaths: typeof fence === "string" ? undefined : fence.affectedPaths,
        workspaceMutationPathHistory: typeof fence === "string" ? undefined : fence.pathHistory,
        observedChecks: goal.observedChecks.map((check) => {
            if (check.stale) return check;
            const invalidatedAt = fenceInvalidatesCheck(fence, check);
            const previousAt = fenceInvalidatesCheck(previous, check);
            if (
                invalidatedAt === null ||
                invalidatedAt === previousAt ||
                Date.parse(check.startedAt ?? check.observedAt) > Date.parse(invalidatedAt)
            ) {
                return check;
            }
            return invalidateObservedCheck(check, invalidatedAt);
        })
    };
}

/**
When a valid active record cannot hold its exact mutation history, retain a
conservative fence instead of losing a physically observed write. Never
change historical outcomes or discard the check's input proof.
*/
function compactGoalMutationRecord<T extends StoredGoalV1 | StoredGoalV2>(record: T): T {
    const goal = record.goal;
    if (goal === null || goal.status === "completed" || goal.status === "cancelled") return record;
    const fence = goalMutationFence(goal);
    if (fence === null || typeof fence === "string" || (!fence.affectedPaths && !fence.pathHistory)) return record;
    return { ...record, goal: applyMutationFence(goal, broadenMutationFence(fence)) };
}

/**
Historical goal receipts must be readable by the previous generation, but must not change their recorded outcome.
*/
function legacyMutationGoal(goal: ChatgptGoal, isHistorical = false): ChatgptGoal {
    if (goal.workspaceMutationPathHistory === undefined) return goal;
    if (isHistorical || goal.status === "completed" || goal.status === "cancelled") {
        return { ...goal, lastWorkspaceMutationPaths: undefined, workspaceMutationPathHistory: undefined };
    }
    const fence = goalMutationFence(goal);
    return fence === null ? goal : applyMutationFence(goal, broadenMutationFence(fence));
}

function legacyMutationRecord(record: StoredGoalV1 | StoredGoalV2, fence: WorkspaceMutationFence | undefined): StoredGoalV1 | StoredGoalV2 {
    const original = record.goal;
    const clear = record.lastOperatorClear;
    const hasSharedHistory = typeof fence !== "string" && fence?.pathHistory !== undefined;
    if (!hasSharedHistory && original?.workspaceMutationPathHistory === undefined && clear?.goal.workspaceMutationPathHistory === undefined)
        return record;
    // Materialize shared history on the record before replacing the ledger.
    const isActive = original !== null && original.status !== "completed" && original.status !== "cancelled";
    const observed = isActive && fence !== undefined ? applyMutationFence(original, fence) : original;
    const goal = observed === null ? null : legacyMutationGoal(observed);
    const clearedGoal = clear === undefined ? undefined : legacyMutationGoal(clear.goal, true);
    if (goal === original && clearedGoal === clear?.goal) return record;
    return { ...record, goal, ...(clear !== undefined && { lastOperatorClear: { ...clear, goal: clearedGoal! } }) };
}

/**
Summarize the gateway's own observations of a goal: the latest run of each
distinct check, split into passed, pending and outstanding. Agent-reported
`evidence` never appears here.
*/
export function summarizeGoalEvidence(goal: Pick<ChatgptGoal, "observedChecks">): ChatgptGoalEvidenceSummary {
    const passed: ChatgptGoalObservationReference[] = [];
    const pending: ChatgptGoalObservationReference[] = [];
    const outstanding: ChatgptGoalObservationReference[] = [];
    const latest = latestGoalChecks(goal.observedChecks).values().toArray().sort(compareGoalChecks);
    for (const check of latest) {
        const reference = observationReference(check);
        if (check.outcome === "passed") passed.push(reference);
        else if (check.outcome === "pending") pending.push(reference);
        else outstanding.push(reference);
    }
    return { passed, pending, outstanding };
}

/**
Keep the newest observations within the bound without concealing a
failure: superseded runs go first, then the oldest latest passes; the
latest run of a check that did not pass is kept while room allows.
*/
function boundObservedChecks(checks: readonly ChatgptGoalObservedCheck[]): ChatgptGoalObservedCheck[] {
    if (checks.length <= MAX_OBSERVED_CHECKS) return [...checks];
    const latest = new Set(latestGoalChecks(checks).values());
    const evictionOrder = [
        ...checks.filter((check) => !latest.has(check)),
        ...checks.filter((check) => latest.has(check) && check.outcome === "passed"),
        ...checks.filter((check) => latest.has(check) && check.outcome !== "passed")
    ];
    const evicted = new Set(evictionOrder.slice(0, checks.length - MAX_OBSERVED_CHECKS));
    return checks.filter((check) => !evicted.has(check));
}

type ResolvedGoalCheckObservation = GoalCheckObservation & { readonly startedAt: string; readonly observedAt: string; readonly stale: boolean };

function buildObservedCheck(check: ResolvedGoalCheckObservation, priorId?: string): ChatgptGoalObservedCheck {
    return observedCheckSchema.parse({
        id: priorId ?? randomUUID(),
        source: check.source,
        name: check.name,
        ...(check.scope !== undefined && { scope: check.scope }),
        outcome: check.outcome,
        observedAt: check.observedAt,
        startedAt: check.startedAt,
        ...(check.executionId !== undefined && { executionId: check.executionId }),
        ...(check.inputRevision &&
            check.inputCoverage && {
                inputRevision: check.inputRevision,
                inputCoverage: check.inputCoverage
            }),
        stale: check.stale,
        invalidatedAt: check.stale ? check.observedAt : null,
        ...(check.detail && { detail: check.detail.slice(0, 240) })
    });
}

function isReobservedCheck(prior: ChatgptGoalObservedCheck, check: ChatgptGoalObservedCheck): boolean {
    return (
        goalCheckKey(prior) === goalCheckKey(check) &&
        prior.startedAt === check.startedAt &&
        prior.observedAt === check.observedAt &&
        prior.inputRevision === check.inputRevision &&
        checkInputCoverageKey(prior.inputCoverage) === checkInputCoverageKey(check.inputCoverage) &&
        prior.outcome === check.outcome &&
        prior.stale === check.stale
    );
}

/**
Apply one observation; retention is performed once at the transaction boundary.
*/
function applyObservedCheck(goal: ChatgptGoal, check: GoalCheckObservation): ChatgptGoal | null {
    const parsedName = checkNameSchema.safeParse(check.name);
    if (!parsedName.success) return null;
    if (check.executionId !== undefined && !executionIdSchema.safeParse(check.executionId).success) return null;
    if (check.scope !== undefined && !checkScopeSchema.safeParse(check.scope).success) return null;
    if (check.expectedGoalId !== undefined && check.expectedGoalId !== goal.id) return null;
    const observedAt = check.observedAt ?? new Date().toISOString();
    // Later observations of one run update its check in place.
    const sameRun =
        check.executionId === undefined
            ? undefined
            : goal.observedChecks.find(
                  (prior) => prior.executionId === check.executionId && prior.source === check.source && prior.name === check.name
              );
    if (sameRun && !canSupersedeRunCheck(sameRun.outcome, check.outcome)) return null;
    const startedAt =
        sameRun?.startedAt && (!check.startedAt || Date.parse(sameRun.startedAt) < Date.parse(check.startedAt))
            ? sameRun.startedAt
            : (check.startedAt ?? observedAt);
    const started = Date.parse(startedAt);
    if (!Number.isFinite(started) || started < Date.parse(goal.createdAt) || started > Date.parse(observedAt)) {
        return null;
    }
    const observed = buildObservedCheck({ ...check, name: parsedName.data, startedAt, observedAt, stale: check.stale === true }, sameRun?.id);
    // Use the same covered fence for delayed and already-recorded receipts.
    // A coverage without comparable input evidence was not retained by the
    // observation schema, so it still receives the conservative broad check.
    const relevantMutationAt = fenceInvalidatesCheck(goalMutationFence(goal), observed);
    const entry =
        relevantMutationAt !== null && Date.parse(relevantMutationAt) >= started ? invalidateObservedCheck(observed, relevantMutationAt) : observed;
    if (goal.observedChecks.some((prior) => isReobservedCheck(prior, entry))) return null;
    const priorChecks = sameRun ? goal.observedChecks.filter((prior) => prior !== sameRun) : goal.observedChecks;
    const validationProgress = goal.validationProgressChecks;
    const progressKey = sha256Hex(goalCheckKey(entry)).slice(0, 16);
    const isNewPass =
        entry.source === "gateway_command" &&
        check.expectedGoalId === goal.id &&
        entry.outcome === "passed" &&
        entry.inputRevision !== undefined &&
        !entry.stale &&
        validationProgress.length < MAX_OBSERVED_CHECKS &&
        !validationProgress.includes(progressKey);
    return {
        ...goal,
        observedChecks: [...priorChecks, entry],
        validationProgressChecks: isNewPass ? [...validationProgress, progressKey] : validationProgress
    };
}

function checkpointFingerprint(
    goal: Pick<ChatgptGoal, "acceptanceCriteria" | "remainingWork" | "progressPercent" | "progressSummary" | "evidence" | "observedChecks">
): string {
    const checks = Array.from(
        latestGoalChecks(goal.observedChecks),
        ([key, check]) => [key, { outcome: check.outcome, stale: isGoalCheckStale(check) }] as const
    );
    return sha256Hex(
        canonical({
            acceptanceCriteria: goal.acceptanceCriteria,
            remainingWork: goal.remainingWork,
            progressPercent: goal.progressPercent,
            progressSummary: goal.progressSummary,
            evidence: goal.evidence,
            verifiedChecks: Object.fromEntries(checks)
        })
    ).slice(0, 16);
}

function progressBreakdown(goal: ChatgptGoal): ProgressBreakdown {
    return {
        workspaceMutations: goal.workspaceProgressOperations.length,
        delegatedDeliverables: goal.delegatedProgressDeliverables.length,
        validationChecks: goal.validationProgressChecks.length
    };
}

function countObservedProgress(goal: ChatgptGoal): number {
    const counts = progressBreakdown(goal);
    return counts.workspaceMutations + counts.delegatedDeliverables + counts.validationChecks;
}

export function summarizeGoalProgressEvidence(goal: ChatgptGoal) {
    const counts = progressBreakdown(goal);
    return {
        ...counts,
        lastEvaluation: goal.progressEvaluations.at(-1) ?? null
    };
}

function countNoProgressDispatch(usage: ChatgptGoalObservedUsage, observedProgress: number): number {
    if (usage.continuationsDispatched === 0 || observedProgress > usage.lastDispatchProgress) return 0;
    return usage.consecutiveNoProgress + 1;
}

function buildProgressEvaluation(
    goal: ChatgptGoal,
    revision: number,
    dispatchId: string | null,
    observedProgress: number,
    recordedAt: string
): ChatgptGoalProgressEvaluation {
    const usage = goal.observedUsage;
    const previousProgress = usage.lastDispatchProgress;
    const nextNoProgress = countNoProgressDispatch(usage, observedProgress);
    const current = progressBreakdown(goal);
    const prior = usage.lastDispatchBreakdown ?? { workspaceMutations: 0, delegatedDeliverables: 0, validationChecks: 0 };
    type ProgressEvidenceKind = ChatgptGoalProgressEvaluation["evidenceKinds"][number];
    const evidenceKinds: ProgressEvidenceKind[] = [];
    if (current.workspaceMutations > prior.workspaceMutations) evidenceKinds.push("workspace_mutation");
    if (current.delegatedDeliverables > prior.delegatedDeliverables) evidenceKinds.push("delegated_deliverable");
    if (current.validationChecks > prior.validationChecks) evidenceKinds.push("validation_check");

    if (usage.continuationsDispatched === 0) {
        return {
            recordedAt,
            revision,
            dispatchId,
            outcome: "initial",
            observedProgress,
            previousProgress,
            consecutiveNoProgress: 0,
            reason:
                evidenceKinds.length > 0
                    ? `Initial continuation with observed evidence (${evidenceKinds.join(", ")}).`
                    : "Initial continuation baseline established.",
            evidenceKinds
        };
    }
    if (observedProgress > previousProgress) {
        return {
            recordedAt,
            revision,
            dispatchId,
            outcome: "advanced",
            observedProgress,
            previousProgress,
            consecutiveNoProgress: 0,
            reason: `Reset no-progress streak after observing new evidence (${evidenceKinds.join(", ") || "goal_evidence"}).`,
            evidenceKinds
        };
    }
    return {
        recordedAt,
        revision,
        dispatchId,
        outcome: "no_progress",
        observedProgress,
        previousProgress,
        consecutiveNoProgress: nextNoProgress,
        reason: "No new verified workspace mutations, settled delegated deliverables, or passing checks observed since the previous continuation.",
        evidenceKinds: []
    };
}

function appendProgressEvaluation(
    history: readonly ChatgptGoalProgressEvaluation[],
    entry: ChatgptGoalProgressEvaluation
): ChatgptGoalProgressEvaluation[] {
    const next = [...history, entry];
    return next.length > MAX_PROGRESS_EVALUATIONS ? next.slice(next.length - MAX_PROGRESS_EVALUATIONS) : next;
}

function clearPendingLiveness(liveness: ChatgptGoalContinuationLiveness): ChatgptGoalContinuationLiveness;
function clearPendingLiveness(liveness: ChatgptGoalContinuationLiveness | null): ChatgptGoalContinuationLiveness | null;
function clearPendingLiveness(liveness: ChatgptGoalContinuationLiveness | null): ChatgptGoalContinuationLiveness | null {
    if (!liveness) return null;
    return {
        ...liveness,
        pendingTurnKey: null,
        pendingEnrollmentId: null,
        pendingSince: null,
        prerequisiteIds: [],
        overdue: false
    };
}

function accountSettledDispatch(
    goal: ChatgptGoal,
    attempt: ChatgptGoalDispatchAttempt
): Pick<ChatgptGoal, "observedUsage" | "progressEvaluations" | "liveness"> {
    const usage = goal.observedUsage;
    if (attempt.status !== "acknowledged" || attempt.progressFingerprint === undefined) {
        return {
            observedUsage: usage,
            progressEvaluations: goal.progressEvaluations,
            liveness: goal.liveness
        };
    }
    const observedProgress = attempt.observedProgress ?? usage.lastDispatchProgress;
    const recordedAt = attempt.settledAt ?? attempt.requestedAt;
    const evaluation = buildProgressEvaluation(goal, attempt.revision, attempt.dispatchId, observedProgress, recordedAt);
    return {
        observedUsage: {
            ...usage,
            continuationsDispatched: usage.continuationsDispatched + 1,
            consecutiveNoProgress: evaluation.consecutiveNoProgress,
            lastDispatchProgress: observedProgress,
            lastDispatchBreakdown: progressBreakdown(goal),
            lastDispatchAt: recordedAt
        },
        progressEvaluations: appendProgressEvaluation(goal.progressEvaluations, evaluation),
        // A settled continuation is liveness evidence whichever path dispatched
        // it, so it is recorded even on a goal whose liveness the browser
        // coordinator never tracked.
        liveness: {
            ...clearPendingLiveness(goal.liveness ?? continuationLivenessSchema.parse({})),
            lastSettlementAt: recordedAt,
            lastSettlementSummary: `Continuation ${attempt.dispatchId} acknowledged at revision ${String(attempt.revision)}.`
        }
    };
}

function appendCheckpoint(goal: ChatgptGoal, revision: number, recordedAt: string): ChatgptGoalCheckpoint[] {
    const passedCheckCount = summarizeGoalEvidence(goal).passed.length;
    const entry: ChatgptGoalCheckpoint = {
        revision,
        recordedAt,
        status: goal.status,
        progressPercent: goal.progressPercent,
        progressSummary: goal.progressSummary,
        remainingWorkCount: goal.remainingWork.length,
        passedCheckCount,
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
        ...(reconciled.status === "acknowledged" && { providerWait: null }),
        ...accountSettledDispatch(goal, reconciled)
    };
}

function markDispatchAmbiguous(
    goal: ChatgptGoal,
    attempt: ChatgptGoalDispatchAttempt,
    settledAt: string,
    reason: string,
    canAcceptLateAuthenticatedReceipt = false
): ChatgptGoal {
    return {
        ...goal,
        inFlightDispatch: {
            ...attempt,
            status: "ambiguous",
            settledAt,
            reason,
            ...(canAcceptLateAuthenticatedReceipt && attempt.mode === "automatic" && { lateReceiptEligible: true as const })
        },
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
            "The gateway did not observe settlement after the claim. Delivery is unknown.",
            true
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
    "Recoverable or unsubstantiated blocker: investigate failures, determine whether they relate to this goal, remediate regressions, coordinate overlapping changes and rerun or choose the relevant checks. Continue within the existing budget; report a concrete external action only if recovery cannot safely proceed.";

/**
The reopen guard a goal update applies before it reopens a stopped goal.
*/
function assertGoalUpdateCanReopen(input: {
    readonly goal: ChatgptGoal;
    readonly now: number;
    readonly options: ChatgptGoalUpdateOptions;
    readonly isStopped: boolean;
    readonly hasPendingCommand: () => boolean;
}): void {
    assertGoalCanReopen(input.goal, input.now, input.options);
    if (input.isStopped && input.hasPendingCommand()) {
        throw new Error(ACTIVE_COMMAND_MESSAGE);
    }
}

/**
The dispatch state a goal update leaves behind.

An update that preempts the goal cancels the dispatch it has not claimed yet,
so the preempted work cannot land after the update.
*/
function goalUpdateDispatchState(input: {
    readonly goal: ChatgptGoal;
    readonly nowIso: string;
    readonly requestedStatus: ChatgptGoalStatus | "completion_requested";
    readonly humanSteering: boolean;
}): ChatgptGoal | Pick<ChatgptGoal, "inFlightDispatch" | "recentDispatches"> {
    const shouldPreempt = input.humanSteering || continuationPreemptingStatuses.has(input.requestedStatus);
    if (!shouldPreempt) return input.goal;
    return cancelUnclaimedDispatch(
        input.goal,
        input.nowIso,
        input.humanSteering ? "Preempted by explicit user steering" : `Preempted by status transition to ${input.requestedStatus}`
    );
}

function doesCallerBlockNeedRecovery(goal: ChatgptGoal, input: ChatgptGoalUpdateInput): boolean {
    if (input.status !== "blocked" || !isGoalExecutionActive(goal.status)) return false;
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
Why a goal with a valid completion report cannot complete yet, or null when
nothing holds it: completion waits for every continuation, delegated task,
command and observed check of the goal to settle.
*/
function goalCompletionHold(
    goal: ChatgptGoal,
    evidence: ChatgptGoalEvidenceSummary,
    options: ChatgptGoalUpdateOptions,
    hasPendingCommand: () => boolean
): string | null {
    if (goal.inFlightDispatch !== null) return "A continuation dispatch for this goal is still in flight.";
    if (options.hasActiveWork !== false) return options.activeWorkSummary ?? "The gateway could not verify that workspace work has settled.";
    if (hasPendingCommand()) return "A workspace command for this goal has not settled.";
    if (evidence.pending.length > 0) return `Observed checks have not settled: ${evidence.pending.map((check) => check.id).join(", ")}.`;
    if (goal.inputRevisionFailure === "observation_capacity") return "The gateway could not observe the workspace's current revision; retry.";
    return null;
}

/**
Mark passing command observations stale when the workspace no longer has
the input revision they were measured against.
*/
function refreshObservationFreshness(goal: ChatgptGoal, options: ChatgptGoalUpdateOptions, nowIso: string): ChatgptGoal {
    const revisions = options.inputRevisions;
    const isCapacityLimited = options.inputRevisionFailure === "observation_capacity";
    if (revisions === undefined) {
        return isCapacityLimited ? { ...goal, inputRevisionFailure: options.inputRevisionFailure } : goal;
    }
    if (options.inputRevisionSnapshot !== undefined && options.inputRevisionSnapshot !== goalRevisionObservationSnapshot(goal)) {
        throw new Error("Goal validation evidence changed during input observation; retry completion against the current evidence.");
    }
    const observedChecks = new Set(goalChecksRequiringRevision(goal).map((check) => check.id));
    const isUnobserved = Object.values(revisions).includes(null);
    return {
        ...goal,
        inputRevisionFailure: options.inputRevisionFailure ?? (isUnobserved ? goal.inputRevisionFailure : undefined),
        observedChecks: goal.observedChecks.map((check) => {
            if (!observedChecks.has(check.id)) return check;
            const key = checkInputCoverageKey(check.inputCoverage);
            // A capacity-limited pass may have proved some coverage sets
            // before reaching the limit. Preserve its measured results,
            // leave unmeasured sets pending reobservation, and hold completion.
            if (isCapacityLimited && !Object.hasOwn(revisions, key)) return check;
            const revision = revisions[key] ?? null;
            if (revision === check.inputRevision) {
                // Only the trusted, fenced completion path may restore
                // previously invalidated evidence.
                if (check.reobservationRequired && options.inputRevisionSnapshot !== undefined) {
                    const { reobservationRequired: _required, ...observed } = check;
                    return { ...observed, stale: false, invalidatedAt: null };
                }
                return check;
            }
            if (revision === null && check.reobservationRequired) return check;
            const { reobservationRequired: _required, ...observed } = check;
            return { ...observed, stale: true, invalidatedAt: nowIso };
        })
    };
}

/**
Check an agent's completion report against the goal and the gateway's own
observations, and build the completion record. Throws with the specific
correction when the report would misstate what was observed or leave a
recorded requirement, a failure or remaining work unaccounted for.

The report may assess each criterion freely and explain any failure as
unrelated or pre-existing; it may not cite an observation that did not pass
or is not current, waive a requirement the user stated, or ignore an
outstanding failure.
*/
function buildCompletionRecord(
    goal: ChatgptGoal,
    report: ChatgptGoalCompletionReport,
    evidence: ChatgptGoalEvidenceSummary,
    nowIso: string
): ChatgptGoalCompletionRecord {
    if (goal.remainingWork.length > 0) throw new Error("Completion cannot be requested while remaining work is recorded.");
    const recorded = [
        ...goal.userRequirements.map((criterion) => ({ criterion, origin: "user" as const })),
        ...goal.acceptanceCriteria
            .filter((criterion) => !goal.userRequirements.includes(criterion))
            .map((criterion) => ({ criterion, origin: "agent" as const }))
    ];
    if (recorded.length === 0) throw new Error("Record the acceptance criteria this goal is complete against before requesting completion.");
    const assessed = new Map(report.criteria.map((entry) => [entry.criterion, entry]));
    if (assessed.size !== report.criteria.length) throw new Error("Assess each acceptance criterion once in the completion report.");
    const unassessed = recorded.filter(({ criterion }) => !assessed.has(criterion));
    const unknown = report.criteria.filter(({ criterion }) => recorded.every((entry) => entry.criterion !== criterion));
    if (unassessed.length > 0 || unknown.length > 0) {
        throw new Error(
            "The completion report must assess exactly the recorded acceptance criteria and user requirements; update acceptanceCriteria first to refine them."
        );
    }
    const latestById = new Map(
        [...evidence.passed, ...evidence.pending, ...evidence.outstanding].map((reference) => [reference.id, reference] as const)
    );
    const criteria = recorded.map(({ criterion, origin }) => {
        const entry = assessed.get(criterion)!;
        if (origin === "user" && entry.status !== "met") {
            throw new Error("A requirement the user stated cannot be waived; meet it, or stop with the human input it needs.");
        }
        const observations = (entry.observations ?? []).map((id) => {
            const reference = latestById.get(id);
            if (!reference) throw new Error("A criterion cites an observation that is not this goal's latest run of that check.");
            if (reference.outcome !== "passed" || reference.freshness === "stale") {
                const unobserved =
                    reference.freshness === "stale" && goal.inputRevisionFailure
                        ? ` (the workspace's current revision could not be observed: ${goal.inputRevisionFailure})`
                        : "";
                throw new Error(
                    `A criterion cites observation ${id}, which is ${reference.freshness === "stale" ? "stale" : reference.outcome}${unobserved}; rerun the check or cite current passing evidence.`
                );
            }
            return reference;
        });
        // Only current passing evidence makes a criterion observed. A cited
        // pass whose inputs the gateway could not verify (or an XACPX
        // validator's pass, which carries no workspace revision) stays on the
        // record, but the criterion remains the agent's assertion.
        const isObserved = observations.length > 0 && observations.every((reference) => reference.freshness === "fresh");
        return {
            criterion,
            origin,
            status: entry.status,
            evidence: entry.evidence,
            basis: isObserved ? ("observed" as const) : ("asserted" as const),
            observations
        };
    });
    const explanations = new Map(report.failures.map((entry) => [entry.observation, entry.explanation]));
    const unexplained = evidence.outstanding.filter((reference) => !explanations.has(reference.id));
    if (unexplained.length > 0) {
        throw new Error(
            `Explain every outstanding observed failure in completionReport.failures: ${unexplained.map((reference) => `${reference.id} (${reference.name} ${reference.outcome})`).join(", ")}.`
        );
    }
    const failures = report.failures.map(({ observation, explanation }) => {
        const reference = evidence.outstanding.find((entry) => entry.id === observation);
        if (!reference) throw new Error("completionReport.failures may only explain this goal's outstanding observations.");
        return { observation: reference, explanation };
    });
    return { recordedAt: nowIso, summary: report.summary, criteria, failures, limitations: report.limitations, observations: evidence };
}

function completionStopMessage(record: ChatgptGoalCompletionRecord): string {
    const observed = record.criteria.filter((entry) => entry.basis === "observed").length;
    const passed = record.observations.passed.length;
    return `Completed: ${record.criteria.length} criteria assessed (${observed} backed by gateway observations); ${passed} observed checks passed; ${record.failures.length} observed failures explained.`.slice(
        0,
        300
    );
}

/**
Apply a completion request: validate the report, then complete the goal or
keep it open with the reason completion is held.
*/
function verifyGoalCompletion(
    candidate: ChatgptGoal,
    previous: ChatgptGoal,
    request: {
        readonly report: ChatgptGoalCompletionReport | undefined;
        readonly options: ChatgptGoalUpdateOptions;
        readonly nowIso: string;
        readonly hasPendingCommand: () => boolean;
    }
): { readonly goal: ChatgptGoal; readonly evidence?: ChatgptGoalEvidenceSummary; readonly completionHeldBy?: string } {
    if (request.report === undefined) return { goal: candidate };
    if (!canRequestGoalCompletion(previous)) {
        throw new Error("Resume the paused or blocked goal before requesting completion.");
    }
    const { nowIso } = request;
    const goal = refreshObservationFreshness(candidate, request.options, nowIso);
    const evidence = summarizeGoalEvidence(goal);
    const record = buildCompletionRecord(goal, request.report, evidence, nowIso);
    const completionHeldBy = goalCompletionHold(goal, evidence, request.options, request.hasPendingCommand);
    if (completionHeldBy === null) {
        return {
            goal: {
                ...goal,
                status: "completed",
                progressPercent: 100,
                completion: record,
                observedUsage: { ...goal.observedUsage, lastResumedAt: null },
                continuationRequest: "not_requested",
                liveness: clearPendingLiveness(goal.liveness),
                stopReason: { code: "completed_verified", message: completionStopMessage(record), recordedAt: nowIso }
            },
            evidence
        };
    }
    const isActive = isGoalExecutionActive(previous.status);
    return {
        goal: {
            ...goal,
            status: isActive ? "open" : previous.status,
            stopReason: isActive ? goal.stopReason : previous.stopReason,
            ...(!isActive && { observedUsage: { ...goal.observedUsage, lastResumedAt: null }, continuationRequest: "not_requested" as const })
        },
        evidence,
        completionHeldBy
    };
}

const continuationPreemptingStatuses = new Set<ChatgptGoalStatus | "completion_requested">([
    "paused",
    "cancelled",
    "blocked",
    "completion_requested"
]);

function bankActiveElapsed(
    goal: ChatgptGoal,
    now: number,
    nextStatus: ChatgptGoalStatus | "completion_requested",
    nowIso: string
): ChatgptGoalObservedUsage {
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

// A failed delegated allocation is historical, goal-scoped evidence, not
// proof that the native parent cannot make progress or that the Router is
// still unavailable. Preserve it without stopping an eligible parent turn.
function recordProviderAllocationFailure(goal: ChatgptGoal, blocker: ChatgptGoalProviderBlocker | undefined, now: number): ChatgptGoal {
    const observed = newProviderBlocker(goal, blocker, now);
    return observed ? { ...goal, lastProviderBlockerAt: observed.observedAt } : goal;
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
        liveness: clearPendingLiveness(goal.liveness),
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
    if (!isGoalExecutionActive(goal.status)) return null;
    const { wallTimeMinutesRemaining } = computeGoalRemainingBudget(goal, now);
    // Only time stops a goal here: its last turn may still be settling.
    const exhausted = goalBudgetExhaustion(goal, 1, wallTimeMinutesRemaining);
    return exhausted && { code: exhausted.code, message: exhausted.message, recordedAt: new Date(now).toISOString() };
}

function goalBudgetStopBeforeReservation(
    goal: ChatgptGoal,
    remaining: ChatgptGoalRemainingBudget
): Pick<ChatgptGoalStopReason, "code" | "message"> | null {
    // An already authorized claim can still deliver and must be accounted for.
    return goal.inFlightDispatch?.status === "claimed" ? null : remaining.exhausted;
}

function stopGoalAtClaim(goal: ChatgptGoal, blocker: ChatgptGoalProviderBlocker | undefined, now: number, revision: number): ChatgptGoal | null {
    const stopReason = goalWallTimeStopReason(goal, now);
    return stopReason ? stopGoalBeforeDispatch(recordProviderAllocationFailure(goal, blocker, now), "paused", stopReason, now, revision) : null;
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
    // A caller in a browser-owned conversation may only ask for an advisory.
    // The canonical preflight has already checked the goal, revision, budget,
    // reported provider blockers and unsettled delivery. Only the coordinator
    // observing the actual tab can reserve an automatic dispatch.
    const browser = context.browserOwnership;
    if (browser?.transportState === "qualified") {
        return {
            dispatched: false,
            stopped: false,
            waitReason: "automatic_browser_continuation",
            revision,
            remainingBudget,
            message: browser.message
        };
    }
    // Automatic dispatch needs per-turn evidence from a verified enrolled tab
    // (see chatgpt-browser-continuation.ts); a capability label proves nothing.
    const automaticRefusal = !browser && context.mode === "automatic" ? automaticReadinessRefusal(context, Date.parse(nowIso)) : null;
    if (
        automaticRefusal ||
        browser?.transportState === "unavailable" ||
        context.transportState === "unavailable" ||
        context.transportState === "unqualified"
    ) {
        const message =
            browser?.message ?? automaticRefusal ?? context.transportUnavailableReason ?? "Continuation transport is currently unavailable.";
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
            consecutiveNoProgress: 0
        },
        updatedAt: nowIso
    };
    return { ...updated, checkpoints: appendCheckpoint(updated, revision, nowIso) };
}

function buildGoalContinuationPrompt(dispatchId: string): string {
    return `${CONTINUATION_PROMPT_PREFIX} Call ${MOUNTED_GET_GOAL_TOOL} with {"dispatchId":"${dispatchId}"}. If that lookup fails, stop this continuation. Otherwise review the returned objective, checkpoint, remaining work and observed evidence, then continue the work. Rejoin pending commands, investigate failures and decide whether they relate to this goal, remediate regressions, and run the checks the actual changes need. Do not stop on recoverable failures. If delegated allocation failed, work directly when possible; do not repeatedly delegate to unavailable providers. Continue until every acceptance criterion is met and reported, or a genuine external action is required.`;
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
    const lease = tryAcquireDirectoryLease(root, "exclusive");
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
        readonly requireMutationHistoryActivation?: boolean;
    } = {}
): ChatgptGoalStore {
    const root = path.resolve(directory);
    const workspaceInvalidationsFile = path.join(root, "workspace-invalidations.json");
    const commandMutationsFile = path.join(root, "pending-workspace-commands.json");
    const continuationPermitLedgerFile = path.join(root, "continuation-permits.json");
    const mutationFormatFile = path.join(root, "mutation-format.json");

    function canRetainMutationHistory(): boolean {
        if (!storeOptions.requireMutationHistoryActivation) return true;
        const raw = privateRead(mutationFormatFile, 128);
        if (raw === "" && !lstatSync(mutationFormatFile, { throwIfNoEntry: false })) return false;
        if (raw === '"legacy"') return false;
        if (raw === '"path-history-v1"') return true;
        throw new Error("The goal mutation format marker is invalid.");
    }

    function activateMutationHistory(): void {
        withWriteLock(() => {
            if (storeOptions.requireMutationHistoryActivation && !canRetainMutationHistory()) {
                privateWrite(mutationFormatFile, '"path-history-v1"');
            }
        });
    }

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

    type WorkspaceInvalidations = z.infer<typeof workspaceInvalidationsSchema>;

    function readWorkspaceInvalidations(): WorkspaceInvalidations {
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
        isLegacyOnly = false,
        canRetainHistory = canRetainMutationHistory()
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
            parsed = storedGoalSchema.parse(migrateStoredGoalRecord(JSON.parse(raw)));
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
        if (goal && invalidatedAt && goal.status !== "completed" && goal.status !== "cancelled") {
            parsed.goal = applyMutationFence(goal, invalidatedAt, canRetainHistory);
            if (
                parsed.goal !== goal &&
                (parsed.goal.lastWorkspaceMutationPaths || parsed.goal.workspaceMutationPathHistory) &&
                Buffer.byteLength(JSON.stringify(parsed), "utf8") > MAX_RECORD_BYTES
            ) {
                parsed = compactGoalMutationRecord(parsed);
            }
        }
        return canRetainHistory ? parsed : legacyMutationRecord(parsed, undefined);
    }

    function listRecords(
        options: {
            readonly invalidations?: WorkspaceInvalidations;
            readonly keys?: ReadonlySet<string>;
            readonly includeLegacy?: boolean;
            readonly canRetainHistory?: boolean;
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
        const { keys, includeLegacy, canRetainHistory = canRetainMutationHistory() } = options;
        const filenames = keys && !includeLegacy ? Array.from(keys, (key) => `${key}.json`) : readdirSync(root).sort(compareStrings);
        for (const entry of filenames) {
            if (!GOAL_RECORD_NAME.test(entry)) continue;
            const key = entry.slice(0, -5);
            const record = readRecordFile(key, currentInvalidations, keys?.has(key) === false, canRetainHistory);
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

    function write(record: StoredGoalV1 | StoredGoalV2, options: { readonly compactMutationHistory?: boolean } = {}): void {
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
        const livePermit = record.version === 2 ? liveContinuationPermit(record) : undefined;
        const serialize = (candidate: StoredGoalV1 | StoredGoalV2): string =>
            JSON.stringify(
                candidate.version === 2
                    ? {
                          ...candidate,
                          ...(candidate.goal?.inFlightDispatch?.status !== "claimed" &&
                              candidate.goal?.inFlightDispatch?.lateReceiptEligible !== true && { settlementDigest: undefined }),
                          ...(candidate.goal === null && { settlementReceipts: undefined }),
                          ...(livePermit === undefined && { continuationPermit: undefined })
                      }
                    : candidate
            );
        const compatible = canRetainMutationHistory() ? record : legacyMutationRecord(record, undefined);
        let serialized = serialize(compatible);
        if (options.compactMutationHistory && Buffer.byteLength(serialized, "utf8") > MAX_RECORD_BYTES) {
            serialized = serialize(compactGoalMutationRecord(compatible));
        }
        if (Buffer.byteLength(serialized, "utf8") > MAX_RECORD_BYTES) throw new Error("The goal record exceeds its size limit.");
        if (record.version !== 2) {
            privateWrite(file, serialized);
            return;
        }
        const now = Date.now();
        if (livePermit) {
            // The index is written before the record. An index that counts a permit the
            // record does not hold blocks one slot until the permit expires, while an
            // index that misses one would let the pool exceed its limit.
            const ledger = readContinuationPermitLedger(now);
            ledger.set(record.conversationDigest, livePermit.expiresAt);
            writeContinuationPermitLedger(ledger, now);
            privateWrite(file, serialized);
            return;
        }
        privateWrite(file, serialized);
        // The record no longer holds a live permit, so the index drops it after the
        // record is written: an index that still counts it blocks one slot until it
        // expires.
        const ledger = readContinuationPermitLedger(now);
        if (ledger.delete(record.conversationDigest)) writeContinuationPermitLedger(ledger, now);
    }

    /**
    The live continuation permits, indexed by the conversation that holds them.

    The index follows the records: a record that holds a live permit has an
    entry here, and the entry is dropped as soon as the record drops its
    permit. The goal store directory is private to this module, so the index
    cannot fall behind the records it indexes.
    */
    function readContinuationPermitLedger(now: number): Map<string, number> {
        const raw = privateRead(continuationPermitLedgerFile);
        if (raw !== "") {
            try {
                const parsed = goalContinuationPermitLedgerSchema.parse(JSON.parse(raw));
                const live = new Map<string, number>();
                for (const permit of parsed.permits) {
                    if (permit.expiresAt > now) live.set(permit.conversation, permit.expiresAt);
                }
                return live;
            } catch {
                // The index is derived from the records, so an index that cannot be read
                // is rebuilt from them instead of being trusted or refused.
            }
        }
        return rebuildContinuationPermitLedger(now);
    }

    /**
    Index the live continuation permits from the records that hold them.

    A store that was written before the index existed, or one whose index was
    lost, is indexed from its records once and keeps the index from then on.
    */
    function rebuildContinuationPermitLedger(now: number): Map<string, number> {
        const live = new Map<string, number>();
        const records = listRecords({ includeLegacy: false });
        for (const { key, record } of records) {
            const expiresAt = record.version === 2 ? (record.continuationPermit?.expiresAt ?? 0) : 0;
            if (expiresAt > now) live.set(key, expiresAt);
        }
        writeContinuationPermitLedger(live, now);
        return live;
    }

    function writeContinuationPermitLedger(ledger: ReadonlyMap<string, number>, now: number): void {
        const permits = Array.from(ledger, ([conversation, expiresAt]) => ({ conversation, expiresAt }))
            .filter((permit) => permit.expiresAt > now)
            .sort((left, right) => compareStrings(left.conversation, right.conversation));
        privateWrite(continuationPermitLedgerFile, JSON.stringify({ version: 1, permits }));
    }

    function withWriteLock<T>(operation: () => T): T {
        return withGoalStoreWriteLock(root, operation);
    }

    function recordCheckBatch(
        binding: ChatgptGoalScope,
        checks: readonly GoalCheckObservation[]
    ): { readonly accepted: boolean; readonly changed: boolean } {
        const unchanged = { accepted: false, changed: false };
        if (checks.length === 0) return unchanged;
        const { conversation, scope } = goalBindingDigests(binding);
        return withWriteLock(() => {
            const { v2 } = inspectStore(conversation, scope);
            if (!v2?.goal || v2.ownerScopeDigest !== scope || v2.goal.status === "cancelled" || v2.goal.status === "completed") return unchanged;
            let goal = v2.goal;
            let isAccepted = false;
            for (const check of checks) {
                const next = applyObservedCheck(goal, check);
                if (!next) continue;
                isAccepted = true;
                goal = next;
            }
            if (!isAccepted) return unchanged;
            const retained = boundObservedChecks([...goal.observedChecks].sort(compareGoalChecks));
            // Re-observing evicted old tasks must not change retained identities
            // or write the same bounded record on every activity inspection.
            if (
                canonical(retained) === canonical(v2.goal.observedChecks) &&
                canonical(goal.validationProgressChecks) === canonical(v2.goal.validationProgressChecks)
            ) {
                return { accepted: true, changed: false };
            }
            write({ ...v2, goal: { ...goal, observedChecks: retained } });
            return { accepted: true, changed: true };
        });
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
                receipt.reportAuthorizationDigest = sha256Hex(probeReportPayload(scope, receiptId, revision, reportToken));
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
                    now >= receipt.claimedAt + GOAL_PROBE_BRIDGE_WINDOW_MS ||
                    !isSha256DigestMatch(receipt.reportAuthorizationDigest, probeReportPayload(scope, receipt.receiptId, revision, token))
                ) {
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

    function pruneWorkspaceInvalidations(invalidations: WorkspaceInvalidations): void {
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

    function compactWorkspaceInvalidations(next: WorkspaceInvalidations, encoded: string): string {
        let bytes = Buffer.byteLength(encoded, "utf8");
        if (bytes <= MAX_RECORD_BYTES) return encoded;
        const candidates: Array<{ id: string; compacted: WorkspaceMutationFence; saved: number }> = [];
        for (const [id, fence] of Object.entries(next)) {
            if (typeof fence === "string" || (!fence.affectedPaths && !fence.pathHistory)) continue;
            const compacted = broadenMutationFence(fence);
            const saved = Buffer.byteLength(JSON.stringify(fence), "utf8") - Buffer.byteLength(JSON.stringify(compacted), "utf8");
            candidates.push({ id, compacted, saved });
        }
        candidates.sort((a, b) => b.saved - a.saved || compareStrings(a.id, b.id));
        for (const { id, compacted, saved } of candidates) {
            if (bytes <= MAX_RECORD_BYTES) break;
            next[id] = compacted;
            bytes -= saved;
        }
        return JSON.stringify(next);
    }

    // Callers hold the goal-store lock. Save invalidation before dropping any
    // command intent so a restart can replay an interrupted settlement.
    function invalidateWorkspaces(
        workspaces: readonly string[],
        unchangedInputProofKey?: string,
        settledAt = new Date().toISOString(),
        affectedPaths?: readonly string[]
    ): void {
        const affectedBindings = (storeOptions.listBindings?.() ?? []).filter((binding) =>
            workspaces.some((workspace) => arePathsOverlapping(binding.workspace, workspace))
        );
        const bindings = affectedBindings.map(goalBindingDigests);
        if (bindings.length === 0) return;
        // The same relative coverage descriptor is comparable only for the
        // identical workspace root, never an overlapping parent or child.
        const exactScopes = new Set(
            affectedBindings
                .filter((binding) => workspaces.length === 1 && binding.workspace === workspaces[0])
                .map((binding) => goalBindingDigests(binding).scope)
        );
        const affectedScopes = new Set(bindings.map((binding) => binding.scope));
        const keys = new Set(bindings.flatMap(({ conversation, scope }) => [conversation, scope]));
        const invalidations = readWorkspaceInvalidations();
        const next = { ...invalidations };
        const records = listRecords({ invalidations, keys });
        const canRetainHistory = canRetainMutationHistory();
        for (const { record } of records) {
            const goal = record.goal;
            if (!goal || goal.status === "completed" || goal.status === "cancelled") continue;
            const scope = record.version === 2 ? record.ownerScopeDigest : record.scopeDigest;
            if (!scope || !affectedScopes.has(scope)) continue;
            const isExactRoot = exactScopes.has(scope);
            const mutation = workspaceMutationFence(
                settledAt,
                isExactRoot ? unchangedInputProofKey : undefined,
                isExactRoot ? mutationAffectedPaths(affectedPaths) : undefined
            );
            next[goal.id] = mergeMutationFences(invalidations[goal.id], mutation, canRetainHistory);
        }

        // The shared ledger must remain readable even when many goals have
        // exact path histories. Reclaim inactive entries first. Under byte
        // pressure, degrade large histories to broad fences at the same
        // timestamp, retaining any exact input-preservation proof.
        let encoded = JSON.stringify(next);
        if (Object.keys(next).length > MAX_SCOPES || Buffer.byteLength(encoded, "utf8") > MAX_RECORD_BYTES) {
            pruneWorkspaceInvalidations(next);
            encoded = JSON.stringify(next);
        }
        encoded = compactWorkspaceInvalidations(next, encoded);
        if (Buffer.byteLength(encoded, "utf8") > MAX_RECORD_BYTES) throw new Error("The workspace verification history exceeds its size limit.");
        privateWrite(workspaceInvalidationsFile, encoded);
    }

    function compactMutationHistoryForLegacyReaders(): { readonly records: number; readonly fences: number } {
        return withWriteLock(() => {
            // Validate all state before replacing anything. Native command intents
            // stay retained until their authoritative owner settles them.
            if (readCommandMutations().length > 0)
                throw new Error("Cannot downgrade goal verification history while workspace commands are unsettled.");
            const invalidations = readWorkspaceInvalidations();
            const compacted = { ...invalidations };
            let fences = 0;
            for (const [id, fence] of Object.entries(invalidations)) {
                if (typeof fence === "string" || fence.pathHistory === undefined) continue;
                compacted[id] = broadenMutationFence(fence);
                fences += 1;
            }
            const writes = [];
            const records = listRecords({ invalidations: {}, canRetainHistory: true });
            for (const { key, record } of records) {
                // If interrupted the current reader still sees richer shared history or the broadened record.
                const fence = record.goal === null ? undefined : invalidations[record.goal.id];
                const next = legacyMutationRecord(record, fence);
                if (next === record) continue;
                const encoded = JSON.stringify(next);
                if (Buffer.byteLength(encoded, "utf8") > MAX_RECORD_BYTES) throw new Error("The goal record exceeds its size limit.");
                writes.push({ file: recordPath(key), encoded });
            }
            // Fence later current-generation writers before the first projected file.
            // A crash can leave rich records for this generation to read, but retrying
            // the projection cannot resurrect history while the prior reader is restored.
            if (storeOptions.requireMutationHistoryActivation) privateWrite(mutationFormatFile, '"legacy"');
            for (const { file, encoded } of writes) privateWrite(file, encoded);
            if (fences > 0) privateWrite(workspaceInvalidationsFile, JSON.stringify(compacted));
            return { records: writes.length, fences };
        });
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
        const keyDigest = sha256Hex(input.idempotencyKey);
        const requestDigest = sha256Hex(canonical({ operation, input }));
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
        compactMutationHistoryForLegacyReaders,
        activateMutationHistory,
        continuationPermits: {
            hasCapacity(binding, now = Date.now()) {
                const { conversation, scope } = goalBindingDigests(binding);
                return withWriteLock(() => {
                    const own = readRecordFile(conversation);
                    if (own?.version === 2 && own.ownerScopeDigest === scope && (own.continuationPermit?.expiresAt ?? 0) > now) {
                        return true;
                    }
                    return readContinuationPermitLedger(now).size < MAX_CONTINUATION_PERMITS;
                });
            },

            hasUnclaimed(binding, dispatchId, revision, now = Date.now()) {
                const { conversation, scope } = goalBindingDigests(binding);
                return withWriteLock(() => {
                    const record = readRecordFile(conversation);
                    return (
                        record?.version === 2 &&
                        record.ownerScopeDigest === scope &&
                        record.goal?.status === "open" &&
                        record.revision === revision &&
                        record.goal.inFlightDispatch?.status === "pending" &&
                        record.goal.inFlightDispatch.dispatchId === dispatchId &&
                        record.goal.inFlightDispatch.revision === revision &&
                        record.continuationPermit?.dispatchId === dispatchId &&
                        record.continuationPermit.revision === revision &&
                        record.continuationPermit.expiresAt > now
                    );
                });
            },

            issue(binding, dispatchId, revision, prompt, now = Date.now()) {
                const { conversation, scope } = goalBindingDigests(binding);
                return withWriteLock(() => {
                    const record = readRecordFile(conversation);
                    if (
                        record?.version !== 2 ||
                        !record.goal ||
                        record.ownerScopeDigest !== scope ||
                        record.goal.status !== "open" ||
                        record.revision !== revision ||
                        record.goal.inFlightDispatch?.status !== "pending" ||
                        record.goal.inFlightDispatch.dispatchId !== dispatchId ||
                        record.goal.inFlightDispatch.revision !== revision
                    ) {
                        throw new Error("Continuation permit is no longer valid for the active goal revision.");
                    }
                    const isExistingPermitIsCurrent = (record.continuationPermit?.expiresAt ?? 0) > now;
                    const activePermits = readContinuationPermitLedger(now).size;
                    if (!isExistingPermitIsCurrent && activePermits >= MAX_CONTINUATION_PERMITS) {
                        throw new Error(GOAL_CONTINUATION_PERMIT_LIMIT);
                    }
                    const token = randomUUID();
                    write({
                        ...record,
                        continuationPermit: {
                            dispatchId,
                            revision,
                            tokenDigest: sha256Hex(token),
                            prompt,
                            expiresAt: now + CONTINUATION_PERMIT_TTL_MS
                        }
                    });
                    return token;
                });
            },

            claim(binding, dispatchId, token, revision, now = Date.now()) {
                const { conversation, scope } = goalBindingDigests(binding);
                return withWriteLock(() => {
                    const record = readRecordFile(conversation);
                    const permit = record?.version === 2 ? record.continuationPermit : undefined;
                    if (
                        record?.version !== 2 ||
                        record.ownerScopeDigest !== scope ||
                        record.goal?.status !== "open" ||
                        record.revision !== revision ||
                        record.goal.inFlightDispatch?.status !== "pending" ||
                        record.goal.inFlightDispatch.dispatchId !== dispatchId ||
                        record.goal.inFlightDispatch.revision !== revision ||
                        permit?.dispatchId !== dispatchId ||
                        permit.revision !== revision ||
                        permit.expiresAt <= now ||
                        !isSha256DigestMatch(permit.tokenDigest, token)
                    ) {
                        return null;
                    }
                    write({ ...record, continuationPermit: undefined });
                    return { prompt: permit.prompt };
                });
            },

            invalidate(binding, attempt) {
                const { conversation, scope } = goalBindingDigests(binding);
                withWriteLock(() => {
                    const record = readRecordFile(conversation);
                    const permit = record?.version === 2 ? record.continuationPermit : undefined;
                    if (
                        !permit ||
                        record?.version !== 2 ||
                        record.ownerScopeDigest !== scope ||
                        !("dispatchId" in attempt ? permit.dispatchId === attempt.dispatchId : permit.revision === attempt.revision)
                    ) {
                        return;
                    }
                    write({ ...record, continuationPermit: undefined });
                });
            }
        },

        assertUnboundRegistration(conversationKey, expectedRevision) {
            if (!isChatgptConversationDigest(conversationKey)) {
                throw new Error("An authenticated conversation is required to register a goal.");
            }
            const { v2, hasOtherActiveV1 } = inspectStore(chatgptGoalConversationDigest(conversationKey));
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
                    userRequirements: input.userRequirements,
                    remainingWork: input.remainingWork,
                    budget: input.budget,
                    status: input.status,
                    progressPercent: input.progressPercent,
                    progressSummary: input.progressSummary,
                    evidence: input.evidence,
                    observedUsage: {
                        continuationsDispatched: 0,
                        consecutiveNoProgress: 0,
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
                        completionReport,
                        providerWaitRole,
                        ...patch
                    } = input;
                    if (current.goal.status === "cancelled" || current.goal.status === "completed") {
                        throw new Error(`A ${current.goal.status} goal must be cleared before starting new work.`);
                    }

                    assertRetainedUserRequirements(current.goal, patch.userRequirements);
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
                    const isRecoveryRequired = doesCallerBlockNeedRecovery(reconciledGoal, input);
                    const requestedStatus = isRecoveryRequired ? "open" : (patch.status ?? current.goal.status);
                    const isStopped = current.goal.status === "paused" || current.goal.status === "blocked";
                    const isReopening = current.goal.status !== "open" && requestedStatus === "open";
                    if (isReopening) {
                        assertGoalUpdateCanReopen({
                            goal: reconciledGoal,
                            now,
                            options,
                            isStopped,
                            hasPendingCommand: () => hasPendingWorkspaceCommand(binding.workspace)
                        });
                    }

                    const dispatchState = goalUpdateDispatchState({
                        goal: reconciledGoal,
                        nowIso,
                        requestedStatus,
                        humanSteering: humanSteering === true
                    });
                    const nextObservedUsage = bankActiveElapsed(reconciledGoal, now, requestedStatus, nowIso);
                    const candidate = goalSchema.parse({
                        ...current.goal,
                        ...patch,
                        providerWait: nextProviderWait(reconciledGoal.providerWait, providerWaitRole, nowIso, {
                            shouldClear: humanSteering === true || requestedStatus === "cancelled",
                            shouldRecheck: isReopening
                        }),
                        status: requestedStatus === "completion_requested" ? "open" : requestedStatus,
                        ...(isRecoveryRequired && {
                            continuationRequest: "requested",
                            progressSummary:
                                `Recovery required: ${(patch.progressSummary ?? stopMessage ?? current.goal.progressSummary).replace(RECOVERY_PROGRESS_PREFIX, "")}`.slice(
                                    0,
                                    500
                                )
                        }),
                        observedUsage: isReopening && isStopped ? { ...nextObservedUsage, consecutiveNoProgress: 0 } : nextObservedUsage,
                        stopReason: goalUpdateStopReason(
                            reconciledGoal,
                            requestedStatus === "completion_requested" ? "open" : requestedStatus,
                            input,
                            nowIso
                        ),
                        inFlightDispatch: dispatchState.inFlightDispatch,
                        recentDispatches: dispatchState.recentDispatches,
                        updatedAt: nowIso
                    });

                    const {
                        goal: verifiedGoal,
                        evidence,
                        completionHeldBy
                    } = verifyGoalCompletion(candidate, current.goal, {
                        report: completionReport,
                        options,
                        nowIso,
                        hasPendingCommand: () => hasPendingWorkspaceCommand(binding.workspace)
                    });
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
                        ...(evidence && {
                            goalStatus: goal.status,
                            ...(goal.inputRevisionFailure && { inputRevisionFailure: goal.inputRevisionFailure }),
                            evidence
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
            return recordCheckBatch(binding, [check]).accepted;
        },

        recordObservedChecks(binding, checks) {
            return recordCheckBatch(binding, checks).changed;
        },

        recordWorkspaceMutation(
            binding,
            {
                observedAt,
                expectedGoalId,
                observedProgress,
                unchangedInputProofKey,
                affectedPaths
            }: {
                readonly observedAt?: string;
                readonly expectedGoalId?: string;
                readonly observedProgress?: string;
                readonly unchangedInputProofKey?: string;
                readonly affectedPaths?: readonly string[];
            } = {}
        ) {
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
                const at = Date.parse(timestamp);
                if (!Number.isFinite(at) || at < Date.parse(v2.goal.createdAt)) return false;
                const operations = v2.goal.workspaceProgressOperations;
                const signature = expectedGoalId === undefined ? null : (observedProgress ?? null);
                // A replay cannot move the mutation timestamp or invalidate
                // validation that ran after the original admitted operation.
                if (signature !== null && operations.includes(signature)) return false;
                const mutated = applyMutationFence(
                    v2.goal,
                    workspaceMutationFence(timestamp, unchangedInputProofKey, mutationAffectedPaths(affectedPaths)),
                    canRetainMutationHistory()
                );
                const isNewOperation = signature !== null && operations.length < MAX_WORKSPACE_PROGRESS_OPERATIONS;
                if (!isNewOperation && mutated === v2.goal) return true;
                write(
                    {
                        ...v2,
                        goal: {
                            ...mutated,
                            workspaceProgressOperations: signature && isNewOperation ? [...operations, signature] : operations
                        }
                    },
                    { compactMutationHistory: true }
                );
                return true;
            });
        },

        recordLiveness(binding, update) {
            const { conversation, scope } = goalBindingDigests(binding);
            return withWriteLock(() => {
                const { v2 } = inspectStore(conversation, scope);
                if (!v2?.goal || v2.ownerScopeDigest !== scope) return false;
                if (update.expectedGoalId !== undefined && v2.goal.id !== update.expectedGoalId) return false;
                const previous = v2.goal.liveness ?? continuationLivenessSchema.parse({});
                const next = continuationLivenessSchema.parse({
                    pendingTurnKey: update.pendingTurnKey === undefined ? previous.pendingTurnKey : update.pendingTurnKey,
                    pendingEnrollmentId: update.pendingEnrollmentId === undefined ? previous.pendingEnrollmentId : update.pendingEnrollmentId,
                    pendingSince: update.pendingSince === undefined ? previous.pendingSince : update.pendingSince,
                    prerequisiteIds:
                        update.prerequisiteIds === undefined
                            ? previous.prerequisiteIds
                            : [...new Set(update.prerequisiteIds)].slice(0, MAX_PREREQUISITE_IDS),
                    waitReason: update.waitReason === undefined ? previous.waitReason : (update.waitReason?.slice(0, 80) ?? null),
                    waitDetail: update.waitDetail === undefined ? previous.waitDetail : (update.waitDetail?.slice(0, 240) ?? null),
                    lastObservedAt: update.lastObservedAt === undefined ? previous.lastObservedAt : update.lastObservedAt,
                    lastSettlementAt: update.lastSettlementAt === undefined ? previous.lastSettlementAt : update.lastSettlementAt,
                    lastSettlementSummary:
                        update.lastSettlementSummary === undefined
                            ? previous.lastSettlementSummary
                            : (update.lastSettlementSummary?.slice(0, 240) ?? null),
                    nextRecoveryAction:
                        update.nextRecoveryAction === undefined ? previous.nextRecoveryAction : (update.nextRecoveryAction?.slice(0, 80) ?? null),
                    overdue: update.overdue === undefined ? previous.overdue : update.overdue
                });
                if (v2.goal.liveness && canonical(v2.goal.liveness) === canonical(next)) return false;
                write({
                    ...v2,
                    goal: {
                        ...v2.goal,
                        liveness: next
                    }
                });
                return true;
            });
        },

        recordProviderWaitObservation(binding, observation) {
            const { conversation, scope } = goalBindingDigests(binding);
            const now = observation.now ?? Date.now();
            return withWriteLock(() => {
                const { v2 } = inspectStore(conversation, scope);
                const goal = v2?.goal;
                if (
                    !v2 ||
                    !goal ||
                    v2.ownerScopeDigest !== scope ||
                    goal.status !== "open" ||
                    goal.id !== observation.expectedGoalId ||
                    v2.revision !== observation.expectedRevision ||
                    goal.providerWait?.role !== observation.role
                )
                    return false;
                const wait = goal.providerWait;
                if (now < Date.parse(wait.requestedAt)) return false;
                const lastChecked = wait.lastCheckedAt ? Date.parse(wait.lastCheckedAt) : null;
                if (lastChecked !== null) {
                    if (now < lastChecked) return false;
                    if (now === lastChecked) return wait.state === observation.state;
                }
                const checkedAt = new Date(now).toISOString();
                const nextCheckAt = observation.state === "available" ? null : new Date(now + PROVIDER_WAIT_RECHECK_MS).toISOString();
                write({
                    ...v2,
                    goal: {
                        ...goal,
                        providerWait: { ...goal.providerWait, state: observation.state, lastCheckedAt: checkedAt, nextCheckAt }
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

        recordSharedWorkspaceMutation(workspace, affectedPaths) {
            if (!storeOptions.listBindings) return;
            withWriteLock(() => invalidateWorkspaces([workspace], undefined, undefined, affectedPaths));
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
            return ({ mayHaveChanged, cleanupVerified, unchangedInputProofKey, settledAt }) =>
                withWriteLock(() => {
                    const pending = readCommandMutations();
                    if (pending.every((entry) => entry.id !== command.id)) return;
                    if (mayHaveChanged || !cleanupVerified) {
                        invalidateWorkspaces([workspace], cleanupVerified ? unchangedInputProofKey : undefined, settledAt);
                    }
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

                if (goal.status !== "open") {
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

                type StopCode = z.infer<typeof goalStopCodeSchema>;
                const persistStop = (
                    nextStatus: "paused" | "blocked",
                    code: StopCode,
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

                if (context.providerBlockedReason) {
                    return persistStop("blocked", "provider_quota_or_rate_limit", `Reported provider blocker: ${context.providerBlockedReason}`);
                }

                const budgetStop = goalBudgetStopBeforeReservation(goal, remainingBudget);
                if (budgetStop) return persistStop("paused", budgetStop.code, budgetStop.message);

                const waitState = { revision: v2.revision, remainingBudget, nowIso };
                if (goal.inFlightDispatch) {
                    return waitForExistingDispatch(goal.inFlightDispatch, waitState);
                }

                // Actual work/approval that entered during a provider readiness
                // observation takes precedence over the parked resource wait.
                // A current negative resource observation is itself a fence.
                const isProviderWaiting = context.isProviderResourceWait === true || !isProviderWaitReady(goal.providerWait, now);
                const hasObservedWork = context.isProviderResourceWait === false && (context.hasActiveWork || context.requiresHumanInput);
                if (isProviderWaiting && !hasObservedWork) {
                    return {
                        dispatched: false,
                        stopped: false,
                        waitReason: "provider_resource_wait",
                        revision: v2.revision,
                        remainingBudget,
                        message: `Waiting for an authoritative eligible provider for role ${goal.providerWait?.role ?? "unknown"}.`
                    };
                }
                const unavailable = continuationAvailability(context, waitState, () => hasPendingWorkspaceCommand(binding.workspace));
                if (unavailable) return unavailable;

                const observedProgress = countObservedProgress(goal);
                const nextNoProgress = countNoProgressDispatch(goal.observedUsage, observedProgress);

                if (nextNoProgress >= goal.budget.maxNoProgressContinuations) {
                    const evaluation = buildProgressEvaluation(goal, v2.revision, null, observedProgress, nowIso);
                    return persistStop(
                        "paused",
                        "budget_no_progress_exhausted",
                        `Maximum consecutive no-progress continuations (${String(goal.budget.maxNoProgressContinuations)}) reached.`,
                        {
                            ...goal,
                            observedUsage: { ...goal.observedUsage, consecutiveNoProgress: nextNoProgress },
                            progressEvaluations: appendProgressEvaluation(goal.progressEvaluations, evaluation)
                        }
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
                const updatedGoal: ChatgptGoal = {
                    ...recordProviderAllocationFailure(prepared.goal, context.observedProviderBlocker, now),
                    inFlightDispatch: reservation
                };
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
                    ? sha256Hex(canonical([dispatchId, outcome, reason?.slice(0, 240) ?? null, settlementToken]))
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
                const late = recovered.inFlightDispatch;
                if (
                    outcome === "acknowledged" &&
                    settlement.deliveryEvidence === "authenticated_lookup" &&
                    late?.status === "ambiguous" &&
                    late.lateReceiptEligible === true &&
                    late.mode === "automatic" &&
                    recovered.status === "open" &&
                    recovered.stopReason?.code === "transport_ambiguous" &&
                    late.revision === v2.revision &&
                    canSettleDispatch("claimed", v2.settlementDigest, settlementToken)
                ) {
                    const { lateReceiptEligible: _eligible, ...attempt } = late;
                    const settled: ChatgptGoalDispatchAttempt = {
                        ...attempt,
                        status: "acknowledged",
                        settledAt: nowIso,
                        deliveryEvidence: "authenticated_lookup",
                        reason: "The exact authenticated continuation lookup arrived after the observation deadline."
                    };
                    persistSettlement(
                        {
                            ...recovered,
                            ...accountSettledDispatch(recovered, settled),
                            providerWait: null,
                            inFlightDispatch: null,
                            stopReason: null,
                            recentDispatches: pushRecentDispatch(recovered.recentDispatches, settled)
                        },
                        receiptDigest
                    );
                    return { settled: true, status: "acknowledged" };
                }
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
                    if (!isProviderWaitReady(v2.goal.providerWait, now) || hasPendingWorkspaceCommand(binding.workspace)) {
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
                        goal: { ...recordProviderAllocationFailure(v2.goal, settlement.observedProviderBlocker, now), inFlightDispatch: claimed },
                        settlementDigest: sha256Hex(claimToken)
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
                            reason?.slice(0, 240) ?? "Host acknowledgment timed out; delivery is unknown.",
                            settlement.allowLateAuthenticatedReceipt === true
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
                        ...accountSettledDispatch(v2.goal, settledAttempt),
                        ...(settledAttempt.status === "acknowledged" && { providerWait: null }),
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
                    v2.goal.status !== "open" ||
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
                    evidence: summarizeGoalEvidence(goal),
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
                    const lastOperatorClear = chatgptGoalOperatorClearReceiptSchema.parse({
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
