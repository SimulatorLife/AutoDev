import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";

import { isChatgptConversationDigest } from "@simulatorlife/autodev-core";
import { z } from "zod";

import {
  assertPrivateDirectory,
  ensurePrivateDirectory,
  privateRead,
  privateWrite
} from "../shared/private-service-files.ts";
import { tryAcquireRuntimeDirectoryLease } from "../shared/runtime-directory-lease.ts";

const MAX_SCOPES = 1024;
const MAX_RECENT_IDEMPOTENCY_KEYS = 128;
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_CHECKPOINTS = 32;
const MAX_VERIFIED_CHECKS = 32;
const MAX_RECENT_DISPATCHES = 16;
export const CONTINUATION_PERMIT_TTL_MS = 15 * 60_000;
const CONTINUATION_SETTLEMENT_WINDOW_MS = 60_000;
const GOAL_RECORD_NAME = /^[0-9a-f]{64}\.json$/u;
const ROLE_PATTERN = /^[a-z0-9-]+$/u;
const SESSION_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/u;
const CHECK_NAME_PATTERN = /^[a-zA-Z0-9_.:/-]{1,80}$/u;
const RECORD_KEY_PATTERN = /^[0-9a-f]{64}$/u;
const LEADING_WHITESPACE_PATTERN = /^\s/u;
const SORT_KEY = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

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
assistant/tool prefixes, generated continuation prompts, and control bytes.
*/
export function parseChatgptGoalCommand(raw: string): ParsedChatgptGoalCommand {
  if (
    typeof raw !== "string" ||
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
  if (trimmed.length > 1000) return { kind: "none" };
  return { kind: "start", objective: trimmed };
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

// Callers cannot self-attest `completed`; only gateway verification can set it.
const goalInputStatusSchema = z.enum([
  "open",
  "paused",
  "blocked",
  "completion_requested",
  "cancelled"
]);
export const goalPersistedStatusSchema = z.enum([
  "open",
  "paused",
  "blocked",
  "completion_requested",
  "completed",
  "cancelled"
]);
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
  "operator_cancelled"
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

const verifiedCheckSchema = z.strictObject({
  id: z.string().min(1).max(128),
  source: z.enum(["gateway_command", "gateway_xacpx_validator"]),
  name: checkNameSchema,
  outcome: z.enum(["passed", "failed"]),
  observedAt: z.iso.datetime(),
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

export const continuationDispatchOutcomeSchema = z.enum([
  "pending",
  "claimed",
  "acknowledged",
  "ambiguous",
  "denied",
  "expired",
  "cancelled"
]);
export type ChatgptGoalDispatchStatus = z.infer<
  typeof continuationDispatchOutcomeSchema
>;

const dispatchAttemptSchema = z.strictObject({
  dispatchId: z.string().uuid(),
  revision: revisionSchema,
  mode: z.enum(["user_confirmed", "automatic"]),
  status: continuationDispatchOutcomeSchema,
  requestedAt: z.iso.datetime(),
  claimedAt: z.iso.datetime().nullable().default(null),
  settledAt: z.iso.datetime().nullable().default(null),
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
  activeElapsedMs: z.number().int().nonnegative().default(0),
  lastResumedAt: z.iso.datetime().nullable().default(null),
  lastProgressFingerprint: z
    .string()
    .regex(/^[0-9a-f]{16}$/u)
    .nullable()
    .default(null),
  lastDispatchAt: z.iso.datetime().nullable().default(null)
});
export type ChatgptGoalObservedUsage = z.infer<typeof observedUsageSchema>;

const defaultObservedUsage = (): ChatgptGoalObservedUsage =>
  observedUsageSchema.parse({});

// Finite persisted limits enforced before every continuation dispatch and resume.
// Immutable for a goal's lifetime so updates cannot silently replenish budgets.
const continuationBudgetSchema = z.strictObject({
  maxContinuations: z.number().int().min(1).max(100).default(20),
  maxWallTimeMinutes: z.number().int().min(1).max(1440).default(120),
  maxNoProgressContinuations: z.number().int().min(1).max(10).default(3)
});
const defaultContinuationBudget = () => continuationBudgetSchema.parse({});

export const chatgptGoalSetInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  idempotencyKey: idempotencyKeySchema,
  title: titleSchema,
  description: boundedTextSchema.default(""),
  // Keep omitted optional fields absent from the mutation digest so existing
  // pre-upgrade set receipts can still be replayed with their original input.
  acceptanceCriteria: checklistSchema.optional(),
  remainingWork: checklistSchema.optional(),
  requiredChecks: requiredChecksSchema.optional(),
  budget: continuationBudgetSchema.optional(),
  rawCommand: boundedTextSchema.optional(),
  workspace: z.string().trim().min(1).max(4096).optional(),
  status: z.literal("open").default("open"),
  progressPercent: z.number().int().min(0).max(100).default(0),
  progressSummary: progressSummarySchema.default(""),
  evidence: z.array(evidenceItemSchema).max(8).default([]),
  continuationRequest: continuationRequestSchema.default("not_requested")
});
export type ChatgptGoalSetInput = z.infer<typeof chatgptGoalSetInputSchema>;

const callerStopCodeSchema = z.enum([
  "user_paused",
  "user_cancelled",
  "provider_quota_or_rate_limit",
  "human_input_or_approval_required",
  "external_blocker",
  "repeated_failures"
]);

export const chatgptGoalUpdateInputSchema = z
  .strictObject({
    expectedRevision: revisionSchema,
    idempotencyKey: idempotencyKeySchema,
    title: titleSchema.optional(),
    description: boundedTextSchema.optional(),
    acceptanceCriteria: checklistSchema.optional(),
    remainingWork: checklistSchema.optional(),
    requiredChecks: requiredChecksSchema.optional(),
    status: goalInputStatusSchema.optional(),
    stopCode: callerStopCodeSchema.optional(),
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
    (input) =>
      Object.keys(input).some(
        (key) => key !== "expectedRevision" && key !== "idempotencyKey"
      ),
    "At least one goal field must be updated."
  )
  .refine(
    (input) =>
      (input.reconcileDispatchId === undefined) ===
      (input.reconcileOutcome === undefined),
    "reconcileDispatchId and reconcileOutcome must be provided together."
  );
export type ChatgptGoalUpdateInput = z.infer<
  typeof chatgptGoalUpdateInputSchema
>;

export const chatgptGoalMutationInputSchema = z.strictObject({
  expectedRevision: revisionSchema,
  idempotencyKey: idempotencyKeySchema
});
export type ChatgptGoalMutationInput = z.infer<
  typeof chatgptGoalMutationInputSchema
>;

const goalSchema = z
  .strictObject({
    id: z.string().uuid(),
    title: titleSchema,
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
    verifiedChecks: z
      .array(verifiedCheckSchema)
      .max(MAX_VERIFIED_CHECKS)
      .default([]),
    lastWorkspaceMutationAt: z.iso.datetime().nullable().default(null),
    checkpoints: z.array(checkpointSchema).max(MAX_CHECKPOINTS).default([]),
    observedUsage: observedUsageSchema.default(defaultObservedUsage),
    stopReason: stopReasonSchema.nullable().default(null),
    inFlightDispatch: dispatchAttemptSchema.nullable().default(null),
    recentDispatches: z
      .array(dispatchAttemptSchema)
      .max(MAX_RECENT_DISPATCHES)
      .default([]),
    continuationRequest: continuationRequestSchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
  })
  .transform((goal) => ({
    ...goal,
    // Normalize legacy records as well as newly written goals.
    continuationRequest:
      goal.status === "open"
        ? goal.continuationRequest
        : ("not_requested" as const)
  }));
export type ChatgptGoal = z.infer<typeof goalSchema>;

export type ChatgptGoalVerificationStatus =
  | "verified"
  | "failed"
  | "stale"
  | "unverified";

export interface ChatgptGoalVerificationSummary {
  readonly status: ChatgptGoalVerificationStatus;
  readonly passedChecks: readonly string[];
  readonly failedChecks: readonly string[];
  readonly staleChecks: readonly string[];
  readonly missingChecks: readonly string[];
}

export interface ChatgptGoalRemainingBudget {
  readonly continuationsRemaining: number;
  readonly activeElapsedMs: number;
  readonly wallTimeMinutesRemaining: number;
  readonly noProgressContinuationsRemaining: number;
}

const mutationResponseSchema = z.strictObject({
  status: z.enum(["set", "updated", "cleared", "already_clear"]),
  revision: revisionSchema,
  goalId: z.string().uuid().nullable(),
  goalStatus: goalPersistedStatusSchema.optional(),
  verificationStatus: z
    .enum(["verified", "failed", "stale", "unverified"])
    .optional(),
  missingChecks: z.array(checkNameSchema).optional(),
  failedChecks: z.array(checkNameSchema).optional(),
  staleChecks: z.array(checkNameSchema).optional(),
  stopReason: stopReasonSchema.nullable().optional()
});

const receiptV1Schema = z.strictObject({
  idempotencyDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  response: mutationResponseSchema,
  expiresAt: z.number().safe()
});

const receiptV2Schema = z.strictObject({
  scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  idempotencyDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  response: mutationResponseSchema,
  expiresAt: z.number().safe()
});

const storedGoalV1Schema = z.strictObject({
  version: z.literal(1),
  scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  revision: revisionSchema,
  goal: goalSchema.nullable(),
  receipts: z.array(receiptV1Schema).max(MAX_RECENT_IDEMPOTENCY_KEYS)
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
    receipts: z.array(receiptV2Schema).max(MAX_RECENT_IDEMPOTENCY_KEYS)
  })
  .refine(
    (record) => (record.goal === null) === (record.ownerScopeDigest === null),
    "Active goals must record an owning binding digest; cleared records must not."
  );

const storedGoalSchema = z.union([storedGoalV1Schema, storedGoalV2Schema]);
type StoredGoalV1 = z.infer<typeof storedGoalV1Schema>;
type StoredGoalV2 = z.infer<typeof storedGoalV2Schema>;
type ReceiptV1 = z.infer<typeof receiptV1Schema>;
type ReceiptV2 = z.infer<typeof receiptV2Schema>;
export type MutationResponse = z.infer<typeof mutationResponseSchema>;

const CROSS_BINDING_GOAL_ERROR =
  "An active goal for this conversation belongs to a different role, workspace, or session binding.";
const UNATTRIBUTED_V1_GOAL_ERROR =
  "An active legacy v1 goal record cannot be attributed to a conversation; its original binding must clear it or operator reconciliation is required.";
const ACTIVE_V1_CLEAR_REQUIRED_ERROR =
  "A legacy v1 goal record is active for this binding; clear it before starting a conversation-scoped goal.";
const IDEMPOTENCY_CONFLICT_ERROR =
  "An idempotency key cannot be reused for a different goal mutation.";
const IDEMPOTENCY_WINDOW_FULL_ERROR =
  "The goal idempotency window is full; retry after existing keys expire.";
const REVISION_LIMIT_ERROR = "Goal revision limit reached.";

export interface ChatgptGoalScope {
  readonly conversationKey: string;
  readonly role: string;
  readonly workspace: string;
  readonly session: string;
}

export interface ChatgptGoalUpdateOptions {
  readonly hasActiveWork?: boolean;
  readonly now?: number;
}

export interface ChatgptGoalContinuationContext {
  readonly mode: "user_confirmed" | "automatic";
  readonly expectedRevision: number;
  readonly transportState:
    | "unqualified"
    | "user_confirmed_only"
    | "qualified"
    | "unavailable";
  readonly hasActiveWork?: boolean;
  readonly activeWorkSummary?: string;
  readonly providerBlockedReason?: string;
  readonly now?: number;
}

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

export type ChatgptGoalOperatorAction =
  | {
      readonly action: "pause" | "resume" | "cancel" | "clear";
      readonly recordKey: string;
      readonly expectedRevision: number;
      readonly reason?: string;
    }
  | {
      readonly action: "reconcile_ambiguous";
      readonly recordKey: string;
      readonly expectedRevision: number;
      readonly dispatchId: string;
      readonly outcome: "acknowledged" | "cancelled";
      readonly reason?: string;
    };

export interface ChatgptGoalStore {
  get(binding: ChatgptGoalScope): {
    readonly status: "set" | "empty";
    readonly revision: number;
    readonly goal: ChatgptGoal | null;
  };
  set(binding: ChatgptGoalScope, input: ChatgptGoalSetInput): MutationResponse;
  update(
    binding: ChatgptGoalScope,
    input: ChatgptGoalUpdateInput,
    options?: ChatgptGoalUpdateOptions
  ): MutationResponse;
  clear(
    binding: ChatgptGoalScope,
    input: ChatgptGoalMutationInput
  ): MutationResponse;
  recordObservedCheck(
    binding: ChatgptGoalScope,
    check: {
      readonly source: "gateway_command" | "gateway_xacpx_validator";
      readonly name: string;
      readonly outcome: "passed" | "failed";
      readonly detail?: string;
      readonly observedAt?: string;
    }
  ): boolean;
  recordWorkspaceMutation(
    binding: ChatgptGoalScope,
    observedAt?: string
  ): boolean;
  beginContinuationDispatch(
    binding: ChatgptGoalScope,
    context: ChatgptGoalContinuationContext
  ): ChatgptGoalContinuationDispatchResult;
  settleContinuationDispatch(
    binding: ChatgptGoalScope,
    settlement: {
      readonly dispatchId: string;
      readonly outcome: Exclude<ChatgptGoalDispatchStatus, "pending">;
      readonly reason?: string;
      readonly now?: number;
    }
  ): { readonly settled: boolean; readonly status: ChatgptGoalDispatchStatus | null };
  listOperatorGoals(
    bindings?: readonly ChatgptGoalBindingReference[],
    now?: number
  ): readonly ChatgptGoalOperatorRecord[];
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

export function goalBindingDigests(binding: ChatgptGoalScope): {
  readonly conversation: string;
  readonly scope: string;
} {
  const { conversationKey, role, workspace, session } = binding;
  if (
    !isChatgptConversationDigest(conversationKey) ||
    !path.isAbsolute(workspace) ||
    !ROLE_PATTERN.test(role) ||
    !SESSION_PATTERN.test(session)
  ) {
    throw new Error(
      "An authenticated conversation and assigned workspace are required."
    );
  }
  return {
    conversation: digest(canonical(["conversation", conversationKey])),
    scope: digest(
      canonical([conversationKey, role, path.resolve(workspace), session])
    )
  };
}

export function computeGoalActiveElapsedMs(
  goal: Pick<ChatgptGoal, "status" | "observedUsage" | "createdAt">,
  now: number = Date.now()
): number {
  let elapsed = goal.observedUsage.activeElapsedMs;
  if (goal.status === "open") {
    const startSource = goal.observedUsage.lastResumedAt ?? goal.createdAt;
    const started = Date.parse(startSource);
    if (Number.isFinite(started) && now > started) {
      elapsed += now - started;
    }
  }
  return Math.max(0, Math.floor(elapsed));
}

export function computeGoalRemainingBudget(
  goal: Pick<ChatgptGoal, "status" | "budget" | "observedUsage" | "createdAt">,
  now: number = Date.now()
): ChatgptGoalRemainingBudget {
  const activeElapsedMs = computeGoalActiveElapsedMs(goal, now);
  const maxWallMs = goal.budget.maxWallTimeMinutes * 60_000;
  return {
    continuationsRemaining: Math.max(
      0,
      goal.budget.maxContinuations - goal.observedUsage.continuationsDispatched
    ),
    activeElapsedMs,
    wallTimeMinutesRemaining: Math.max(
      0,
      Math.ceil((maxWallMs - activeElapsedMs) / 60_000)
    ),
    noProgressContinuationsRemaining: Math.max(
      0,
      goal.budget.maxNoProgressContinuations -
        goal.observedUsage.consecutiveNoProgress
    )
  };
}

/**
Evaluate independent, gateway-observed verification checks on a goal.
Caller-reported `evidence` strings never count as verified checks.
*/
export function evaluateGoalVerification(
  goal: Pick<
    ChatgptGoal,
    "acceptanceCriteria" | "remainingWork" | "requiredChecks" | "verifiedChecks"
  >
): ChatgptGoalVerificationSummary {
  // Latest check per check name governs its current state.
  const latestByName = new Map<string, ChatgptGoalVerifiedCheck>();
  for (const check of goal.verifiedChecks) {
    const prior = latestByName.get(check.name);
    if (
      !prior ||
      Date.parse(check.observedAt) >= Date.parse(prior.observedAt)
    ) {
      latestByName.set(check.name, check);
    }
  }

  const passedChecks: string[] = [];
  const failedChecks: string[] = [];
  const staleChecks: string[] = [];
  for (const [name, check] of latestByName) {
    if (check.stale) {
      staleChecks.push(name);
    } else if (check.outcome === "passed") {
      passedChecks.push(name);
    } else {
      failedChecks.push(name);
    }
  }
  passedChecks.sort(SORT_KEY);
  failedChecks.sort(SORT_KEY);
  staleChecks.sort(SORT_KEY);

  const missingChecks = goal.requiredChecks
    .filter((name) => !latestByName.has(name))
    .sort(SORT_KEY);

  let status: ChatgptGoalVerificationStatus;
  if (failedChecks.length > 0) {
    status = "failed";
  } else if (
    goal.requiredChecks.length > 0 &&
    goal.requiredChecks.some((name) => staleChecks.includes(name))
  ) {
    status = "stale";
  } else if (missingChecks.length > 0) {
    status = "unverified";
  } else if (
    goal.acceptanceCriteria.length > 0 &&
    goal.remainingWork.length === 0 &&
    passedChecks.length > 0 &&
    staleChecks.length === 0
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
    missingChecks
  };
}

function progressFingerprint(
  goal: Pick<
    ChatgptGoal,
    | "acceptanceCriteria"
    | "remainingWork"
    | "progressPercent"
    | "progressSummary"
    | "evidence"
    | "verifiedChecks"
  >
): string {
  return digest(
    canonical({
      acceptanceCriteria: goal.acceptanceCriteria,
      remainingWork: goal.remainingWork,
      progressPercent: goal.progressPercent,
      progressSummary: goal.progressSummary,
      evidence: goal.evidence,
      verifiedChecks: goal.verifiedChecks.map((check) => ({
        name: check.name,
        outcome: check.outcome,
        stale: check.stale,
        observedAt: check.observedAt
      }))
    })
  ).slice(0, 16);
}

function appendCheckpoint(
  goal: ChatgptGoal,
  revision: number,
  recordedAt: string
): ChatgptGoalCheckpoint[] {
  const verifiedCheckCount = goal.verifiedChecks.filter(
    (check) => !check.stale && check.outcome === "passed"
  ).length;
  const entry: ChatgptGoalCheckpoint = {
    revision,
    recordedAt,
    status: goal.status,
    progressPercent: goal.progressPercent,
    progressSummary: goal.progressSummary,
    remainingWorkCount: goal.remainingWork.length,
    verifiedCheckCount,
    fingerprint: progressFingerprint(goal)
  };
  const combined = [...goal.checkpoints, entry];
  return combined.length > MAX_CHECKPOINTS
    ? combined.slice(combined.length - MAX_CHECKPOINTS)
    : combined;
}

function pushRecentDispatch(
  history: readonly ChatgptGoalDispatchAttempt[],
  entry: ChatgptGoalDispatchAttempt
): ChatgptGoalDispatchAttempt[] {
  const next = [...history, entry];
  return next.length > MAX_RECENT_DISPATCHES
    ? next.slice(next.length - MAX_RECENT_DISPATCHES)
    : next;
}

function cancelInFlightDispatch(
  goal: ChatgptGoal,
  nowIso: string,
  reason: string
): Pick<ChatgptGoal, "inFlightDispatch" | "recentDispatches"> {
  if (
    !goal.inFlightDispatch ||
    goal.inFlightDispatch.status === "ambiguous"
  ) {
    return {
      inFlightDispatch: goal.inFlightDispatch,
      recentDispatches: goal.recentDispatches
    };
  }
  if (goal.inFlightDispatch.status === "claimed") {
    return {
      inFlightDispatch: {
        ...goal.inFlightDispatch,
        status: "ambiguous",
        settledAt: nowIso,
        reason
      },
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

function markDispatchAmbiguous(
  goal: ChatgptGoal,
  attempt: ChatgptGoalDispatchAttempt,
  settledAt: string,
  reason: string
): ChatgptGoal {
  return {
    ...goal,
    inFlightDispatch: { ...attempt, status: "ambiguous", settledAt, reason },
    stopReason: {
      code: "transport_ambiguous",
      message: reason,
      recordedAt: settledAt
    }
  };
}

function recoverExpiredDispatch(goal: ChatgptGoal, now: number): ChatgptGoal {
  const attempt = goal.inFlightDispatch;
  if (!attempt || attempt.status === "ambiguous") return goal;
  if (attempt.status === "pending") {
    const expiry = Date.parse(attempt.requestedAt) + CONTINUATION_PERMIT_TTL_MS;
    if (now < expiry) return goal;
    return {
      ...goal,
      ...cancelInFlightDispatch(
        goal,
        new Date(expiry).toISOString(),
        "The continuation permit expired before the gateway recorded a claim."
      )
    };
  }
  if (attempt.status === "claimed") {
    const expiry =
      Date.parse(attempt.claimedAt ?? attempt.requestedAt) +
      CONTINUATION_SETTLEMENT_WINDOW_MS;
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
  if (
    goal.inFlightDispatch?.status === "claimed" ||
    goal.inFlightDispatch?.status === "ambiguous"
  ) {
    throw new Error("Reconcile the continuation dispatch before clearing this goal.");
  }
}

function bankActiveElapsed(
  goal: ChatgptGoal,
  now: number,
  nextStatus: ChatgptGoalStatus,
  nowIso: string
): ChatgptGoalObservedUsage {
  const currentElapsed = computeGoalActiveElapsedMs(goal, now);
  if (nextStatus === "open") {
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

function stopGoalBeforeDispatch(
  goal: ChatgptGoal,
  status: "paused" | "blocked",
  stopReason: ChatgptGoalStopReason,
  now: number,
  revision: number
): ChatgptGoal {
  const stoppedGoal: ChatgptGoal = {
    ...goal,
    ...cancelInFlightDispatch(goal, stopReason.recordedAt, stopReason.message),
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

export function buildGoalContinuationPrompt(
  goal: ChatgptGoal,
  revision: number
): string {
  const remaining =
    goal.remainingWork.length > 0
      ? ` Remaining work: ${goal.remainingWork.slice(0, 4).join("; ")}.`
      : "";
  return `${CONTINUATION_PROMPT_PREFIX} Goal "${goal.title}" (revision ${String(revision)}). Call workspace__get_goal to review the persisted checkpoint, verification status, and remaining work, then continue execution and verify all acceptance criteria before finishing.${remaining}`;
}

function replayReceipt(
  receipt: ReceiptV1 | ReceiptV2 | undefined,
  requestDigest: string
): MutationResponse | null {
  if (!receipt) return null;
  if (receipt.requestDigest !== requestDigest) {
    throw new Error(IDEMPOTENCY_CONFLICT_ERROR);
  }
  return receipt.response;
}

function retainV2Receipts(
  v2: StoredGoalV2 | null,
  ownV1: StoredGoalV1 | null,
  scope: string,
  now: number
): ReceiptV2[] {
  const retained: ReceiptV2[] = (v2?.receipts ?? []).filter(
    (receipt) => receipt.expiresAt > now
  );
  if (!ownV1) return retained;
  const seen = new Set(
    retained.map(
      (receipt) => `${receipt.scopeDigest}:${receipt.idempotencyDigest}`
    )
  );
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
    ownV1.receipts.find(
      (receipt) =>
        receipt.idempotencyDigest === keyDigest && receipt.expiresAt > now
    ),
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

export function createChatgptGoalStore(directory: string): ChatgptGoalStore {
  const root = path.resolve(directory);

  function recordPath(key: string): string {
    return path.join(root, `${key}.json`);
  }

  function readRecordFile(
    expectedKey: string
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
      throw new Error(
        "The scoped goal record is unreadable or exceeds its size limit."
      );
    }
    let parsed: StoredGoalV1 | StoredGoalV2;
    try {
      parsed = storedGoalSchema.parse(JSON.parse(raw));
    } catch (error) {
      throw new Error("The scoped goal record is invalid; refusing access.", {
        cause: error
      });
    }
    const actualKey =
      parsed.version === 2 ? parsed.conversationDigest : parsed.scopeDigest;
    if (actualKey !== expectedKey) {
      throw new Error(
        "The scoped goal record does not match this conversation and workspace."
      );
    }
    return parsed;
  }

  function listAllRecords(): Array<{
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
    for (const entry of readdirSync(root).sort(SORT_KEY)) {
      if (!GOAL_RECORD_NAME.test(entry)) continue;
      const key = entry.slice(0, -5);
      const record = readRecordFile(key);
      if (record) entries.push({ key, record });
    }
    return entries;
  }

  function inspectStore(
    conversation: string,
    scope: string
  ): InspectedStoreState {
    let v2: StoredGoalV2 | null = null;
    let ownV1: StoredGoalV1 | null = null;
    let hasOtherActiveV1 = false;

    for (const { key, record } of listAllRecords()) {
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
    const key =
      record.version === 2 ? record.conversationDigest : record.scopeDigest;
    const file = recordPath(key);
    let isNewScope = false;
    try {
      lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      isNewScope = true;
    }
    if (isNewScope) {
      const scopeCount = readdirSync(root).filter((entry) =>
        GOAL_RECORD_NAME.test(entry)
      ).length;
      if (scopeCount >= MAX_SCOPES) {
        throw new Error(
          "The goal store has reached its conversation-scope limit."
        );
      }
    }
    privateWrite(file, JSON.stringify(record));
  }

  function withWriteLock<T>(operation: () => T): T {
    ensurePrivateDirectory(root);
    // Only a short synchronous atomic file transaction is protected here.
    // Unlike a directory-creation sentinel, the kernel lease is released
    // when the writer exits, including on a crash.
    const lease = tryAcquireRuntimeDirectoryLease(root, "exclusive");
    if (lease === null) {
      throw new Error(
        "The goal store is busy; refresh the revision and retry."
      );
    }
    try {
      assertPrivateDirectory(root);
      // An existing pre-lease sentinel may belong to an older live writer.
      // Never silently discard it or infer settlement from its age.
      if (
        lstatSync(path.join(root, ".write.lock"), { throwIfNoEntry: false })
      ) {
        throw new Error(
          "The prior goal writer lock is unsettled; operator reconciliation is required."
        );
      }
      return operation();
    } finally {
      closeSync(lease);
    }
  }

  function mutate(
    binding: ChatgptGoalScope,
    operation: "set" | "update" | "clear",
    input:
      | ChatgptGoalSetInput
      | ChatgptGoalUpdateInput
      | ChatgptGoalMutationInput,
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
        const clearedV1 = clearActiveV1Record(
          ownV1,
          operation,
          input.expectedRevision,
          keyDigest,
          requestDigest,
          now
        );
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
        v2?.receipts.find(
          (receipt) =>
            receipt.scopeDigest === scope &&
            receipt.idempotencyDigest === keyDigest &&
            receipt.expiresAt > now
        ) ??
          ownV1?.receipts.find(
            (receipt) =>
              receipt.idempotencyDigest === keyDigest && receipt.expiresAt > now
          ),
        requestDigest
      );
      if (replayed) return replayed;

      const effectiveRevision = v2?.goal
        ? v2.revision
        : Math.max(v2?.revision ?? 0, ownV1?.revision ?? 0);
      if (input.expectedRevision !== effectiveRevision) {
        throw new Error(
          `Goal revision changed; expected ${effectiveRevision}.`
        );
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
        goal: v2?.goal ? recoverExpiredDispatch(v2.goal, now) : null,
        receipts: retained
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
          goal: recoverExpiredDispatch(v2.goal, Date.now())
        };
      }
      return {
        status: "empty",
        revision: Math.max(v2?.revision ?? 0, ownV1?.revision ?? 0),
        goal: null
      };
    },

    set(binding, input) {
      if (input.rawCommand !== undefined) {
        const parsedCommand = parseChatgptGoalCommand(input.rawCommand);
        if (parsedCommand.kind !== "start") {
          throw new Error(
            "Goal registration requires an explicit user-submitted `/goal <objective>` command."
          );
        }
      }
      return mutate(binding, "set", input, (current, now, scope) => {
        if (current.goal)
          throw new Error(
            "A goal is already set for this conversation and workspace."
          );
        if (current.revision === Number.MAX_SAFE_INTEGER)
          throw new Error(REVISION_LIMIT_ERROR);
        const timestamp = new Date(now).toISOString();
        const revision = current.revision + 1;
        const baseGoal = goalSchema.parse({
          id: randomUUID(),
          title: input.title,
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
            lastProgressFingerprint: null,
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
          if (!current.goal)
            throw new Error(
              "No goal is set for this conversation and workspace."
            );
          if (current.revision === Number.MAX_SAFE_INTEGER)
            throw new Error(REVISION_LIMIT_ERROR);
          const {
            expectedRevision: _expectedRevision,
            idempotencyKey: _idempotencyKey,
            stopCode,
            stopMessage,
            humanSteering,
            reconcileDispatchId,
            reconcileOutcome,
            ...patch
          } = input;
          if (current.goal.status === "cancelled") {
            throw new Error(
              "A cancelled goal must be cleared before starting new work."
            );
          }
          if (current.goal.status === "completed") {
            throw new Error(
              "A completed goal must be cleared before starting new work."
            );
          }

          const nowIso = new Date(now).toISOString();
          let inFlightDispatch = current.goal.inFlightDispatch;
          let recentDispatches = current.goal.recentDispatches;

          if (reconcileDispatchId && reconcileOutcome) {
            if (
              !inFlightDispatch ||
              inFlightDispatch.dispatchId !== reconcileDispatchId ||
              inFlightDispatch.status !== "ambiguous"
            ) {
              throw new Error(
                "No matching ambiguous continuation dispatch is awaiting reconciliation."
              );
            }
            recentDispatches = pushRecentDispatch(recentDispatches, {
              ...inFlightDispatch,
              status: reconcileOutcome,
              settledAt: nowIso,
              reason:
                stopMessage ?? `Reconciled as ${reconcileOutcome} on update`
            });
            inFlightDispatch = null;
          }

          const requestedStatus = patch.status ?? current.goal.status;
          const isResuming =
            current.goal.status !== "open" && requestedStatus === "open";
          if (isResuming) {
            const remaining = computeGoalRemainingBudget(current.goal, now);
            if (remaining.continuationsRemaining <= 0) {
              throw new Error(
                "Continuation turn budget is exhausted; clear the goal before starting new work."
              );
            }
            if (remaining.wallTimeMinutesRemaining <= 0) {
              throw new Error(
                "Active wall-time budget is exhausted; clear the goal before starting new work."
              );
            }
            if (inFlightDispatch?.status === "ambiguous") {
              throw new Error(
                "An ambiguous continuation dispatch must be reconciled before resuming."
              );
            }
          }

          // Human steering or stopping preempts any pending/claimed dispatch.
          if (
            humanSteering === true ||
            requestedStatus === "paused" ||
            requestedStatus === "cancelled" ||
            requestedStatus === "blocked" ||
            requestedStatus === "completion_requested"
          ) {
            const cancelled = cancelInFlightDispatch(
              { ...current.goal, inFlightDispatch, recentDispatches },
              nowIso,
              humanSteering === true
                ? "Preempted by explicit user steering"
                : `Preempted by status transition to ${requestedStatus}`
            );
            inFlightDispatch = cancelled.inFlightDispatch;
            recentDispatches = cancelled.recentDispatches;
          }

          let nextObservedUsage = bankActiveElapsed(
            current.goal,
            now,
            requestedStatus,
            nowIso
          );
          if (isResuming || humanSteering === true) {
            nextObservedUsage = {
              ...nextObservedUsage,
              consecutiveNoProgress: 0,
              consecutiveFailures: 0
            };
          }

          let nextStopReason: ChatgptGoalStopReason | null =
            current.goal.stopReason;
          if (requestedStatus === "open") {
            nextStopReason = null;
          } else if (stopCode) {
            nextStopReason = {
              code: stopCode,
              message: stopMessage ?? `Goal stopped (${stopCode}).`,
              recordedAt: nowIso
            };
          } else if (requestedStatus === "paused") {
            nextStopReason = {
              code: "user_paused",
              message: stopMessage ?? "Goal paused.",
              recordedAt: nowIso
            };
          } else if (requestedStatus === "cancelled") {
            nextStopReason = {
              code: "user_cancelled",
              message: stopMessage ?? "Goal cancelled.",
              recordedAt: nowIso
            };
          } else if (requestedStatus === "blocked") {
            nextStopReason = {
              code: "external_blocker",
              message:
                stopMessage ??
                (patch.progressSummary ||
                  current.goal.progressSummary ||
                  "Goal blocked."),
              recordedAt: nowIso
            };
          }

          let candidate = goalSchema.parse({
            ...current.goal,
            ...patch,
            status: requestedStatus,
            observedUsage: nextObservedUsage,
            stopReason: nextStopReason,
            inFlightDispatch,
            recentDispatches,
            updatedAt: nowIso
          });

          let verification: ChatgptGoalVerificationSummary | undefined;
          if (candidate.status === "completion_requested") {
            if (
              candidate.acceptanceCriteria.length === 0 ||
              candidate.evidence.length === 0
            ) {
              throw new Error(
                "Completion requests require acceptance criteria and evidence; verification is not yet available."
              );
            }
            if (candidate.remainingWork.length > 0) {
              throw new Error(
                "Completion cannot be requested while remaining work is recorded."
              );
            }
            verification = evaluateGoalVerification(candidate);
            // Promote to verified `completed` ONLY when gateway-observed checks
            // pass without failures/staleness and no active work remains.
            if (
              verification.status === "verified" &&
              inFlightDispatch === null &&
              options.hasActiveWork !== true
            ) {
              candidate = {
                ...candidate,
                status: "completed",
                continuationRequest: "not_requested",
                stopReason: {
                  code: "completed_verified",
                  message: `Verified by gateway checks: ${verification.passedChecks.join(", ")}.`,
                  recordedAt: nowIso
                }
              };
            }
          }

          const revision = current.revision + 1;
          const goal: ChatgptGoal = {
            ...candidate,
            checkpoints: appendCheckpoint(candidate, revision, nowIso)
          };

          const response: MutationResponse = {
            status: "updated",
            revision,
            goalId: goal.id,
            ...(verification !== undefined && {
              goalStatus: goal.status,
              verificationStatus: verification.status,
              missingChecks: [...verification.missingChecks],
              failedChecks: [...verification.failedChecks],
              staleChecks: [...verification.staleChecks]
            })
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
        if (current.goal) assertClearableDispatch(current.goal);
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
        if (current.revision === Number.MAX_SAFE_INTEGER)
          throw new Error(REVISION_LIMIT_ERROR);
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
      return withWriteLock(() => {
        const { v2 } = inspectStore(conversation, scope);
        if (!v2?.goal || v2.ownerScopeDigest !== scope) return false;
        if (v2.goal.status === "cancelled" || v2.goal.status === "completed") {
          return false;
        }
        const observedAt = check.observedAt ?? new Date().toISOString();
        const entry = verifiedCheckSchema.parse({
          id: randomUUID(),
          source: check.source,
          name: parsedName.data,
          outcome: check.outcome,
          observedAt,
          stale: false,
          invalidatedAt: null,
          ...(check.detail ? { detail: check.detail.slice(0, 240) } : {})
        });
        const nextChecks = [...v2.goal.verifiedChecks, entry];
        const boundedChecks =
          nextChecks.length > MAX_VERIFIED_CHECKS
            ? nextChecks.slice(nextChecks.length - MAX_VERIFIED_CHECKS)
            : nextChecks;
        write({
          ...v2,
          goal: {
            ...v2.goal,
            verifiedChecks: boundedChecks,
            observedUsage: {
              ...v2.goal.observedUsage,
              consecutiveFailures:
                check.outcome === "failed"
                  ? v2.goal.observedUsage.consecutiveFailures + 1
                  : 0
            }
          }
        });
        return true;
      });
    },

    recordWorkspaceMutation(binding, observedAt) {
      const { conversation, scope } = goalBindingDigests(binding);
      return withWriteLock(() => {
        const { v2 } = inspectStore(conversation, scope);
        if (!v2?.goal || v2.ownerScopeDigest !== scope) return false;
        if (v2.goal.status === "cancelled" || v2.goal.status === "completed") {
          return false;
        }
        const timestamp = observedAt ?? new Date().toISOString();
        const invalidatedChecks = v2.goal.verifiedChecks.map((check) =>
          check.stale
            ? check
            : { ...check, stale: true, invalidatedAt: timestamp }
        );
        write({
          ...v2,
          goal: {
            ...v2.goal,
            verifiedChecks: invalidatedChecks,
            lastWorkspaceMutationAt: timestamp
          }
        });
        return true;
      });
    },

    beginContinuationDispatch(binding, context) {
      const { conversation, scope } = goalBindingDigests(binding);
      const now = context.now ?? Date.now();
      const nowIso = new Date(now).toISOString();
      return withWriteLock(() => {
        const { v2, ownV1, hasOtherActiveV1 } = inspectStore(
          conversation,
          scope
        );
        if (ownV1?.goal) {
          throw new Error(ACTIVE_V1_CLEAR_REQUIRED_ERROR);
        }
        if (hasOtherActiveV1) {
          throw new Error(UNATTRIBUTED_V1_GOAL_ERROR);
        }
        if (!v2?.goal) {
          throw new Error(
            "No goal is set for this conversation and workspace."
          );
        }
        if (v2.ownerScopeDigest !== scope) {
          throw new Error(CROSS_BINDING_GOAL_ERROR);
        }
        if (context.expectedRevision !== v2.revision) {
          throw new Error(`Goal revision changed; expected ${v2.revision}.`);
        }

        const goal = recoverExpiredDispatch(v2.goal, now);
        if (goal !== v2.goal) write({ ...v2, goal });
        const remainingBudget = computeGoalRemainingBudget(goal, now);

        if (goal.status !== "open") {
          return {
            dispatched: false,
            stopped: true,
            ...(goal.stopReason && { stopReason: goal.stopReason }),
            revision: v2.revision,
            message: `Goal is ${goal.status}; continuation is not eligible.`,
            remainingBudget
          };
        }

        if (goal.inFlightDispatch) {
          if (goal.inFlightDispatch.status === "ambiguous") {
            return {
              dispatched: false,
              stopped: false,
              requiresReconciliation: true,
              stopReason: {
                code: "transport_ambiguous",
                message:
                  "Previous continuation dispatch outcome is ambiguous; reconcile before dispatching another turn.",
                recordedAt: nowIso
              },
              revision: v2.revision,
              message:
                "Previous continuation dispatch outcome is ambiguous; reconcile before dispatching another turn.",
              remainingBudget
            };
          }
          return {
            dispatched: false,
            stopped: false,
            waitReason: "dispatch_in_flight",
            revision: v2.revision,
            message:
              "A continuation dispatch is already in flight for this goal.",
            remainingBudget
          };
        }

        const persistStop = (
          nextStatus: "paused" | "blocked",
          code: ChatgptGoalStopCode,
          message: string
        ): ChatgptGoalContinuationDispatchResult => {
          const stopReason: ChatgptGoalStopReason = {
            code,
            message,
            recordedAt: nowIso
          };
          const revision =
            v2.revision < Number.MAX_SAFE_INTEGER
              ? v2.revision + 1
              : v2.revision;
          const stoppedGoal = stopGoalBeforeDispatch(
            goal,
            nextStatus,
            stopReason,
            now,
            revision
          );
          write({ ...v2, revision, goal: stoppedGoal });
          return {
            dispatched: false,
            stopped: true,
            stopReason,
            revision,
            message,
            remainingBudget: computeGoalRemainingBudget(stoppedGoal, now)
          };
        };

        if (context.providerBlockedReason) {
          return persistStop(
            "blocked",
            "provider_quota_or_rate_limit",
            context.providerBlockedReason
          );
        }

        if (remainingBudget.continuationsRemaining <= 0) {
          return persistStop(
            "paused",
            "budget_continuations_exhausted",
            `Maximum continuation turns (${String(goal.budget.maxContinuations)}) reached.`
          );
        }

        if (remainingBudget.wallTimeMinutesRemaining <= 0) {
          return persistStop(
            "paused",
            "budget_wall_time_exhausted",
            `Maximum active execution time (${String(goal.budget.maxWallTimeMinutes)} minutes) reached.`
          );
        }

        const currentFingerprint = progressFingerprint(goal);
        const isFirstDispatch = goal.observedUsage.continuationsDispatched === 0;
        const madeProgress =
          isFirstDispatch ||
          goal.observedUsage.lastProgressFingerprint === null ||
          goal.observedUsage.lastProgressFingerprint !== currentFingerprint;
        const nextNoProgress = madeProgress
          ? 0
          : goal.observedUsage.consecutiveNoProgress + 1;

        if (nextNoProgress >= goal.budget.maxNoProgressContinuations) {
          const stoppedGoal: ChatgptGoal = {
            ...goal,
            observedUsage: {
              ...goal.observedUsage,
              consecutiveNoProgress: nextNoProgress
            }
          };
          const stopReason: ChatgptGoalStopReason = {
            code: "budget_no_progress_exhausted",
            message: `Maximum consecutive no-progress continuations (${String(goal.budget.maxNoProgressContinuations)}) reached.`,
            recordedAt: nowIso
          };
          const revision =
            v2.revision < Number.MAX_SAFE_INTEGER
              ? v2.revision + 1
              : v2.revision;
          const updated: ChatgptGoal = {
            ...stoppedGoal,
            status: "paused",
            continuationRequest: "not_requested",
            observedUsage: bankActiveElapsed(
              stoppedGoal,
              now,
              "paused",
              nowIso
            ),
            stopReason,
            updatedAt: nowIso
          };
          write({
            ...v2,
            revision,
            goal: {
              ...updated,
              checkpoints: appendCheckpoint(updated, revision, nowIso)
            }
          });
          return {
            dispatched: false,
            stopped: true,
            stopReason,
            revision,
            message: stopReason.message,
            remainingBudget: computeGoalRemainingBudget(updated, now)
          };
        }

        if (context.hasActiveWork) {
          return {
            dispatched: false,
            stopped: false,
            waitReason: "active_work_in_progress",
            revision: v2.revision,
            message:
              context.activeWorkSummary ??
              "Active commands, delegated tasks, or approvals are still in progress; wait before continuing.",
            remainingBudget
          };
        }

        if (
          context.mode === "automatic" &&
          context.transportState !== "qualified"
        ) {
          return {
            dispatched: false,
            stopped: false,
            stopReason: {
              code: "transport_unavailable",
              message:
                "Automatic unattended continuation requires a live-qualified native turn-readiness signal; use user-confirmed continuation instead.",
              recordedAt: nowIso
            },
            revision: v2.revision,
            message:
              "Automatic unattended continuation requires a live-qualified native turn-readiness signal; use user-confirmed continuation instead.",
            remainingBudget
          };
        }

        if (context.transportState === "unavailable") {
          return {
            dispatched: false,
            stopped: false,
            stopReason: {
              code: "transport_unavailable",
              message: "Continuation transport is currently unavailable.",
              recordedAt: nowIso
            },
            revision: v2.revision,
            message: "Continuation transport is currently unavailable.",
            remainingBudget
          };
        }

        const dispatchId = randomUUID();
        const attempt: ChatgptGoalDispatchAttempt = {
          dispatchId,
          revision: v2.revision,
          mode: context.mode,
          status: "pending",
          requestedAt: nowIso,
          claimedAt: null,
          settledAt: null,
          reason: null
        };
        const updatedGoal: ChatgptGoal = {
          ...goal,
          observedUsage: {
            ...bankActiveElapsed(goal, now, "open", nowIso),
            continuationsDispatched:
              goal.observedUsage.continuationsDispatched + 1,
            consecutiveNoProgress: nextNoProgress,
            lastProgressFingerprint: currentFingerprint,
            lastDispatchAt: nowIso
          },
          inFlightDispatch: attempt,
          updatedAt: nowIso
        };
        write({
          ...v2,
          goal: updatedGoal
        });
        return {
          dispatched: true,
          dispatchId,
          revision: v2.revision,
          prompt: buildGoalContinuationPrompt(updatedGoal, v2.revision),
          remainingBudget: computeGoalRemainingBudget(updatedGoal, now)
        };
      });
    },

    settleContinuationDispatch(binding, settlement) {
      const { conversation, scope } = goalBindingDigests(binding);
      const now = settlement.now ?? Date.now();
      const nowIso = new Date(now).toISOString();
      return withWriteLock(() => {
        const { v2 } = inspectStore(conversation, scope);
        if (!v2?.goal || v2.ownerScopeDigest !== scope) {
          return { settled: false, status: null };
        }
        const current = v2.goal.inFlightDispatch;
        if (!current || current.dispatchId !== settlement.dispatchId) {
          return { settled: false, status: null };
        }
        const recovered = recoverExpiredDispatch(v2.goal, now);
        if (recovered !== v2.goal) {
          write({ ...v2, goal: recovered });
          return {
            settled: false,
            status: recovered.inFlightDispatch?.status ?? "cancelled"
          };
        }
        if (
          current.status === "ambiguous" ||
          ((settlement.outcome === "acknowledged" ||
            settlement.outcome === "ambiguous") &&
            current.status !== "claimed")
        ) {
          return { settled: false, status: current.status };
        }
        if (settlement.outcome === "claimed") {
          if (current.status !== "pending") {
            return { settled: false, status: current.status };
          }
          if (
            computeGoalRemainingBudget(v2.goal, now).wallTimeMinutesRemaining ===
            0
          ) {
            const revision = Math.min(v2.revision + 1, Number.MAX_SAFE_INTEGER);
            const stopReason = {
              code: "budget_wall_time_exhausted",
              message: `Maximum active execution time (${String(v2.goal.budget.maxWallTimeMinutes)} minutes) reached.`,
              recordedAt: nowIso
            } as const;
            write({
              ...v2,
              revision,
              goal: stopGoalBeforeDispatch(
                v2.goal,
                "paused",
                stopReason,
                now,
                revision
              )
            });
            return { settled: false, status: "cancelled" };
          }
          const claimed: ChatgptGoalDispatchAttempt = {
            ...current,
            status: "claimed",
            claimedAt: nowIso
          };
          write({
            ...v2,
            goal: { ...v2.goal, inFlightDispatch: claimed }
          });
          return { settled: true, status: "claimed" };
        }

        if (settlement.outcome === "ambiguous") {
          write({
            ...v2,
            goal: markDispatchAmbiguous(
              v2.goal,
              current,
              nowIso,
              settlement.reason?.slice(0, 240) ??
                "Host acknowledgment timed out; delivery is unknown."
            )
          });
          return { settled: true, status: "ambiguous" };
        }

        const settledAttempt: ChatgptGoalDispatchAttempt = {
          ...current,
          status: settlement.outcome,
          settledAt: nowIso,
          reason: settlement.reason?.slice(0, 240) ?? null
        };
        write({
          ...v2,
          goal: {
            ...v2.goal,
            inFlightDispatch: null,
            recentDispatches: pushRecentDispatch(
              v2.goal.recentDispatches,
              settledAttempt
            )
          }
        });
        return { settled: true, status: settlement.outcome };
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
      for (const { key, record } of listAllRecords()) {
        if (!record.goal) continue;
        const goal = recoverExpiredDispatch(record.goal, now);
        const exactBinding =
          record.version === 2
            ? record.ownerScopeDigest
              ? byScope.get(record.ownerScopeDigest)
              : undefined
            : byScope.get(record.scopeDigest);
        const fallbackConversationBinding =
          record.version === 2
            ? byConversation.get(record.conversationDigest)
            : undefined;
        views.push({
          recordKey: key,
          recordVersion: record.version,
          orphaned: exactBinding === undefined,
          conversationKey:
            exactBinding?.conversationKey ??
            fallbackConversationBinding?.conversationKey ??
            null,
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
        const goal = recoverExpiredDispatch(record.goal, now);

        if (action.action === "clear") {
          assertClearableDispatch(goal);
          if (record.version === 1) {
            write({
              ...record,
              revision,
              goal: null
            });
          } else {
            write({
              ...record,
              ownerScopeDigest: null,
              revision,
              goal: null
            });
          }
          return {
            recordKey: action.recordKey,
            revision,
            status: "cleared" as const
          };
        }

        if (record.version === 1) {
          throw new Error(
            "Legacy v1 goal records only support operator clear."
          );
        }

        if (action.action === "reconcile_ambiguous") {
          if (
            !goal.inFlightDispatch ||
            goal.inFlightDispatch.dispatchId !== action.dispatchId ||
            goal.inFlightDispatch.status !== "ambiguous"
          ) {
            throw new Error(
              "No matching ambiguous continuation dispatch is awaiting reconciliation."
            );
          }
          const reconciled: ChatgptGoalDispatchAttempt = {
            ...goal.inFlightDispatch,
            status: action.outcome,
            settledAt: nowIso,
            reason:
              action.reason?.slice(0, 240) ??
              `Operator reconciled as ${action.outcome}`
          };
          const updated: ChatgptGoal = {
            ...goal,
            inFlightDispatch: null,
            recentDispatches: pushRecentDispatch(
              goal.recentDispatches,
              reconciled
            ),
            stopReason:
              goal.stopReason?.code === "transport_ambiguous"
                ? null
                : goal.stopReason,
            updatedAt: nowIso
          };
          write({
            ...record,
            revision,
            goal: {
              ...updated,
              checkpoints: appendCheckpoint(updated, revision, nowIso)
            }
          });
          return {
            recordKey: action.recordKey,
            revision,
            status: updated.status
          };
        }

        if (action.action === "pause") {
          if (goal.status === "cancelled" || goal.status === "completed") {
            throw new Error(`Cannot pause a ${goal.status} goal.`);
          }
          const stopReason: ChatgptGoalStopReason = {
            code: "operator_paused",
            message: action.reason?.slice(0, 300) ?? "Paused by operator.",
            recordedAt: nowIso
          };
          const cancelled = cancelInFlightDispatch(
            goal,
            nowIso,
            stopReason.message
          );
          const updated: ChatgptGoal = {
            ...goal,
            status: "paused",
            continuationRequest: "not_requested",
            observedUsage: bankActiveElapsed(goal, now, "paused", nowIso),
            stopReason,
            inFlightDispatch: cancelled.inFlightDispatch,
            recentDispatches: cancelled.recentDispatches,
            updatedAt: nowIso
          };
          write({
            ...record,
            revision,
            goal: {
              ...updated,
              checkpoints: appendCheckpoint(updated, revision, nowIso)
            }
          });
          return {
            recordKey: action.recordKey,
            revision,
            status: "paused" as const
          };
        }

        if (action.action === "cancel") {
          if (goal.status === "completed") {
            throw new Error("Cannot cancel an already completed goal.");
          }
          const stopReason: ChatgptGoalStopReason = {
            code: "operator_cancelled",
            message: action.reason?.slice(0, 300) ?? "Cancelled by operator.",
            recordedAt: nowIso
          };
          const cancelled = cancelInFlightDispatch(
            goal,
            nowIso,
            stopReason.message
          );
          const updated: ChatgptGoal = {
            ...goal,
            status: "cancelled",
            continuationRequest: "not_requested",
            observedUsage: bankActiveElapsed(goal, now, "cancelled", nowIso),
            stopReason,
            inFlightDispatch: cancelled.inFlightDispatch,
            recentDispatches: cancelled.recentDispatches,
            updatedAt: nowIso
          };
          write({
            ...record,
            revision,
            goal: {
              ...updated,
              checkpoints: appendCheckpoint(updated, revision, nowIso)
            }
          });
          return {
            recordKey: action.recordKey,
            revision,
            status: "cancelled" as const
          };
        }

        // action === "resume"
        if (goal.status !== "paused" && goal.status !== "blocked") {
          throw new Error(`Cannot resume a ${goal.status} goal.`);
        }
        const remaining = computeGoalRemainingBudget(goal, now);
        if (
          remaining.continuationsRemaining <= 0 ||
          remaining.wallTimeMinutesRemaining <= 0
        ) {
          throw new Error(
            "Goal budget is exhausted; clear the goal instead of resuming."
          );
        }
        if (goal.inFlightDispatch?.status === "ambiguous") {
          throw new Error(
            "Reconcile the ambiguous continuation dispatch before resuming."
          );
        }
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
        write({
          ...record,
          revision,
          goal: {
            ...updated,
            checkpoints: appendCheckpoint(updated, revision, nowIso)
          }
        });
        return {
          recordKey: action.recordKey,
          revision,
          status: "open" as const
        };
      });
    }
  };
}
