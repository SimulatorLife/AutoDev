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

const receiptSchema = z.strictObject({
  idempotencyDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  response: mutationResponseSchema,
  expiresAt: z.number().safe()
});

const storedGoalSchema = z.strictObject({
  version: z.literal(1),
  scopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  revision: revisionSchema,
  goal: goalSchema.nullable(),
  receipts: z.array(receiptSchema).max(MAX_RECENT_IDEMPOTENCY_KEYS)
});
type StoredGoal = z.infer<typeof storedGoalSchema>;
type MutationResponse = z.infer<typeof mutationResponseSchema>;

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

function scopeDigest(binding: ChatgptGoalScope): string {
  const { conversationKey, role, workspace, session } = binding;
  if (
    !isChatgptConversationDigest(conversationKey) ||
    !path.isAbsolute(workspace) ||
    !/^[a-z0-9-]+$/u.test(role) ||
    !/^[A-Za-z0-9_.:-]{8,128}$/u.test(session)
  ) {
    throw new Error(
      "An authenticated conversation and assigned workspace are required."
    );
  }
  return digest(
    canonical([conversationKey, role, path.resolve(workspace), session])
  );
}

function emptyRecord(scope: string): StoredGoal {
  return {
    version: 1,
    scopeDigest: scope,
    revision: 0,
    goal: null,
    receipts: []
  };
}

export function createChatgptGoalStore(directory: string): ChatgptGoalStore {
  const root = path.resolve(directory);

  function recordPath(scope: string): string {
    return path.join(root, `${scope}.json`);
  }

  function read(scope: string): StoredGoal {
    try {
      assertPrivateDirectory(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return emptyRecord(scope);
      throw new Error("The private goal store failed directory verification.", {
        cause: error
      });
    }

    const file = recordPath(scope);
    try {
      lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return emptyRecord(scope);
      throw error;
    }

    const raw = privateRead(file);
    if (!raw || Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) {
      throw new Error(
        "The scoped goal record is unreadable or exceeds its size limit."
      );
    }
    let parsed: StoredGoal;
    try {
      parsed = storedGoalSchema.parse(JSON.parse(raw));
    } catch (error) {
      throw new Error("The scoped goal record is invalid; refusing access.", {
        cause: error
      });
    }
    if (parsed.scopeDigest !== scope) {
      throw new Error(
        "The scoped goal record does not match this conversation and workspace."
      );
    }
    return parsed;
  }

  function write(record: StoredGoal): void {
    ensurePrivateDirectory(root);
    const file = recordPath(record.scopeDigest);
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
      ChatgptGoalSetInput | ChatgptGoalUpdateInput | ChatgptGoalMutationInput,
    apply: (
      record: StoredGoal,
      now: number
    ) => {
      readonly record: StoredGoal;
      readonly response: MutationResponse;
    }
  ): MutationResponse {
    const scope = scopeDigest(binding);
    const keyDigest = digest(input.idempotencyKey);
    const requestDigest = digest(canonical({ operation, input }));
    return withWriteLock(() => {
      const current = read(scope);
      const now = Date.now();
      const previous = current.receipts.find(
        (receipt) =>
          receipt.idempotencyDigest === keyDigest && receipt.expiresAt > now
      );
      if (previous) {
        if (previous.requestDigest !== requestDigest) {
          throw new Error(
            "An idempotency key cannot be reused for a different goal mutation."
          );
        }
        return previous.response;
      }
      if (input.expectedRevision !== current.revision) {
        throw new Error(`Goal revision changed; expected ${current.revision}.`);
      }
      const retained = current.receipts.filter(
        (receipt) => receipt.expiresAt > now
      );
      if (retained.length >= MAX_RECENT_IDEMPOTENCY_KEYS) {
        throw new Error(
          "The goal idempotency window is full; retry after existing keys expire."
        );
      }
      const applied = apply(current, now);
      const record: StoredGoal = {
        ...applied.record,
        receipts: [
          ...retained,
          {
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
      const current = read(scopeDigest(binding));
      return {
        status: current.goal ? "set" : "empty",
        revision: current.revision,
        goal: current.goal
      };
    },
    set(binding, input) {
      return mutate(binding, "set", input, (current, now) => {
        if (current.goal)
          throw new Error(
            "A goal is already set for this conversation and workspace."
          );
        if (current.revision === Number.MAX_SAFE_INTEGER)
          throw new Error("Goal revision limit reached.");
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
          record: { ...current, revision, goal },
          response: { status: "set", revision, goalId: goal.id }
        };
      });
    },
    update(binding, input) {
      return mutate(binding, "update", input, (current, now) => {
        if (!current.goal)
          throw new Error(
            "No goal is set for this conversation and workspace."
          );
        if (current.revision === Number.MAX_SAFE_INTEGER)
          throw new Error("Goal revision limit reached.");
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
          record: { ...current, revision, goal },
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
          throw new Error("Goal revision limit reached.");
        const revision = current.revision + 1;
        return {
          record: { ...current, revision, goal: null },
          response: { status: "cleared", revision, goalId: current.goal.id }
        };
      });
    }
  };
}
