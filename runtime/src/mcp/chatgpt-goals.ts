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
const GOAL_RECORD_NAME = /^[0-9a-f]{64}\.json$/u;
const ROLE_PATTERN = /^[a-z0-9-]+$/u;
const SESSION_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/u;
const SORT_KEY = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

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
const goalStatusSchema = z.enum([
  "open",
  "paused",
  "blocked",
  "completion_requested",
  "cancelled"
]);
const continuationRequestSchema = z.enum(["not_requested", "requested"]);
const checklistSchema = z.array(evidenceItemSchema).max(16);

// These are limits for a future qualified dispatcher, not observed usage.
// Keep them persisted and immutable for a goal; do not let progress updates
// silently replenish a budget or claim that native turns occurred.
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
  // Keep omitted new fields absent from the mutation digest so existing
  // pre-upgrade set receipts can still be replayed with their original input.
  acceptanceCriteria: checklistSchema.optional(),
  remainingWork: checklistSchema.optional(),
  budget: continuationBudgetSchema.optional(),
  status: z.literal("open").default("open"),
  progressPercent: z.number().int().min(0).max(100).default(0),
  progressSummary: progressSummarySchema.default(""),
  evidence: z.array(evidenceItemSchema).max(8).default([]),
  continuationRequest: continuationRequestSchema.default("not_requested")
});
export type ChatgptGoalSetInput = z.infer<typeof chatgptGoalSetInputSchema>;

export const chatgptGoalUpdateInputSchema = z
  .strictObject({
    expectedRevision: revisionSchema,
    idempotencyKey: idempotencyKeySchema,
    title: titleSchema.optional(),
    description: boundedTextSchema.optional(),
    acceptanceCriteria: checklistSchema.optional(),
    remainingWork: checklistSchema.optional(),
    status: goalStatusSchema.optional(),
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

const goalSchema = z.strictObject({
  id: z.string().uuid(),
  title: titleSchema,
  description: boundedTextSchema,
  // Default only for records written before these fields were introduced.
  acceptanceCriteria: checklistSchema.default([]),
  remainingWork: checklistSchema.default([]),
  budget: continuationBudgetSchema.default(defaultContinuationBudget),
  status: goalStatusSchema,
  progressPercent: z.number().int().min(0).max(100),
  progressSummary: progressSummarySchema,
  evidence: z.array(evidenceItemSchema).max(8),
  continuationRequest: continuationRequestSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime()
}).transform((goal) => ({
  ...goal,
  // Normalize legacy records as well as newly written goals.
  continuationRequest: goal.status === "open"
    ? goal.continuationRequest
    : "not_requested" as const
}));

const mutationResponseSchema = z.strictObject({
  status: z.enum(["set", "updated", "cleared", "already_clear"]),
  revision: revisionSchema,
  goalId: z.string().uuid().nullable()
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
type MutationResponse = z.infer<typeof mutationResponseSchema>;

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

export interface ChatgptGoalStore {
  get(binding: ChatgptGoalScope): {
    readonly status: "set" | "empty";
    readonly revision: number;
    readonly goal: z.infer<typeof goalSchema> | null;
  };
  set(binding: ChatgptGoalScope, input: ChatgptGoalSetInput): MutationResponse;
  update(
    binding: ChatgptGoalScope,
    input: ChatgptGoalUpdateInput
  ): MutationResponse;
  clear(
    binding: ChatgptGoalScope,
    input: ChatgptGoalMutationInput
  ): MutationResponse;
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

function bindingDigests(binding: ChatgptGoalScope): {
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

  function readRecordFile(expectedKey: string): StoredGoalV1 | StoredGoalV2 | null {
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

  function inspectStore(
    conversation: string,
    scope: string
  ): InspectedStoreState {
    try {
      assertPrivateDirectory(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { v2: null, ownV1: null, hasOtherActiveV1: false };
      }
      throw new Error("The private goal store failed directory verification.", {
        cause: error
      });
    }

    let v2: StoredGoalV2 | null = null;
    let ownV1: StoredGoalV1 | null = null;
    let hasOtherActiveV1 = false;

    for (const entry of readdirSync(root)) {
      if (!GOAL_RECORD_NAME.test(entry)) continue;
      const key = entry.slice(0, -5);
      const record = readRecordFile(key);
      if (!record) continue;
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
    }
  ): MutationResponse {
    const { conversation, scope } = bindingDigests(binding);
    const keyDigest = digest(input.idempotencyKey);
    const requestDigest = digest(canonical({ operation, input }));
    return withWriteLock(() => {
      const { v2, ownV1, hasOtherActiveV1 } = inspectStore(conversation, scope);
      const now = Date.now();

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
        goal: v2?.goal ?? null,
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
      const { conversation, scope } = bindingDigests(binding);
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
          goal: v2.goal
        };
      }
      return {
        status: "empty",
        revision: Math.max(v2?.revision ?? 0, ownV1?.revision ?? 0),
        goal: null
      };
    },
    set(binding, input) {
      return mutate(binding, "set", input, (current, now, scope) => {
        if (current.goal)
          throw new Error(
            "A goal is already set for this conversation and workspace."
          );
        if (current.revision === Number.MAX_SAFE_INTEGER)
          throw new Error(REVISION_LIMIT_ERROR);
        const timestamp = new Date(now).toISOString();
        const goal = goalSchema.parse({
          id: randomUUID(),
          title: input.title,
          description: input.description,
          acceptanceCriteria: input.acceptanceCriteria,
          remainingWork: input.remainingWork,
          budget: input.budget,
          status: input.status,
          progressPercent: input.progressPercent,
          progressSummary: input.progressSummary,
          evidence: input.evidence,
          continuationRequest: input.continuationRequest,
          createdAt: timestamp,
          updatedAt: timestamp
        });
        const revision = current.revision + 1;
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
    update(binding, input) {
      return mutate(binding, "update", input, (current, now, scope) => {
        if (!current.goal)
          throw new Error(
            "No goal is set for this conversation and workspace."
          );
        if (current.revision === Number.MAX_SAFE_INTEGER)
          throw new Error(REVISION_LIMIT_ERROR);
        const {
          expectedRevision: _expectedRevision,
          idempotencyKey: _idempotencyKey,
          ...patch
        } = input;
        if (current.goal.status === "cancelled") {
          throw new Error(
            "A cancelled goal must be cleared before starting new work."
          );
        }
        const goal = goalSchema.parse({
          ...current.goal,
          ...patch,
          updatedAt: new Date(now).toISOString()
        });
        if (goal.status === "completion_requested") {
          if (
            goal.acceptanceCriteria.length === 0 ||
            goal.evidence.length === 0
          ) {
            throw new Error(
              "Completion requests require acceptance criteria and evidence; verification is not yet available."
            );
          }
          if (goal.remainingWork.length > 0) {
            throw new Error(
              "Completion cannot be requested while remaining work is recorded."
            );
          }
        }
        const revision = current.revision + 1;
        return {
          record: {
            ...current,
            ownerScopeDigest: scope,
            revision,
            goal
          },
          response: { status: "updated", revision, goalId: goal.id }
        };
      });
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
    }
  };
}
