/**
Durable, verified bindings between an operator-enrolled ChatGPT browser tab and
the authenticated MCP conversation it hosts.

The browser conversation UUID and anonymized `openai/session` identity
are never assumed equal. An explicit operator enrollment selects a saved
conversation before issuing its one-time challenge. Automatic `/goal`
admission persists the request before browser discovery; an identity resolver
must prove its page before a challenge can be sent. Only the requesting
authenticated conversation may confirm that challenge. A verified operator
enrollment can also satisfy an outstanding request for the same exact identity.
Read-only diagnostics aliases and revoked bindings do not authorize mutation.

Records live in the gateway's private goal directory and share its write
lease. They also carry the in-flight automatic dispatch (including its
settlement token) and any pending goal activation, so a gateway restart
neither forgets nor repeats a submission or an activation.
*/
import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";

import {
    CHATGPT_GOAL_BROWSER_DECISIONS,
    CHATGPT_GOAL_BROWSER_LIFECYCLES,
    CHATGPT_GOAL_BROWSER_RECOVERY_STATES,
    CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES,
    type ChatgptGoalBrowserTabView,
    type ChatgptGoalsStatus
} from "@simulatorlife/autodev-core";
import { z } from "zod";

import { privateRead, privateWrite } from "../shared/private-service-files.ts";
import { isSha256DigestMatch, sha256Hex } from "../shared/secure-digest.ts";
import { type ChatgptTurnState, UNVERIFIED_BROWSER_PROFILE_REASON } from "./chatgpt-browser-turns.ts";
import {
    BROWSER_ENROLLMENT_CHALLENGE_PATTERN,
    type ChatgptGoalBrowserOwnership,
    type ChatgptGoalScope,
    chatgptGoalSetInputSchema,
    type ChatgptGoalStore,
    foldRequiredChecks,
    withGoalStoreWriteLock
} from "./chatgpt-goals.ts";

export const BROWSER_ENROLLMENT_CHALLENGE_TTL_MS = 10 * 60_000;
/**
How long a `/goal` request waits for its candidate tab to finish the turn,
receive the challenge and present it. Past this the request fails closed.
*/
export const GOAL_ENROLLMENT_ACTIVATION_TTL_MS = 15 * 60_000;
const MAX_ENROLLMENTS = 64;
const MAX_PENDING_ACTIVATIONS = 8;
const FAILED_REQUEST_RETENTION_MS = 24 * 60 * 60_000;
const MAX_ACTIVATION_BYTES = 192 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const FILE_NAME = "browser-tabs.json";

const isoSchema = z.iso.datetime();
const reasonSchema = z.string().trim().min(1).max(240);

export type BrowserContinuationDecision = (typeof CHATGPT_GOAL_BROWSER_DECISIONS)[number];

const inFlightSchema = z.strictObject({
    dispatchId: z.string().uuid(),
    revision: z.number().int().positive(),
    settlementToken: z.string().uuid(),
    baselinePromptId: z.string().max(128).nullable(),
    baselineJournal: z.string().uuid(),
    claimedAt: isoSchema,
    sentAt: isoSchema.nullable(),
    sendResult: z.enum(["pending", "acknowledged", "not_sent", "error"])
});
export type BrowserInFlightDispatch = z.infer<typeof inFlightSchema>;

const observationSchema = z.strictObject({
    lifecycle: z.enum(CHATGPT_GOAL_BROWSER_LIFECYCLES).nullable(),
    reason: reasonSchema,
    decision: z.enum(CHATGPT_GOAL_BROWSER_DECISIONS),
    observedAt: isoSchema
});

const recoverySchema = z.strictObject({
    state: z.enum(CHATGPT_GOAL_BROWSER_RECOVERY_STATES),
    reason: reasonSchema,
    since: isoSchema,
    attempts: z.number().int().nonnegative(),
    nextAttemptAt: isoSchema.nullable(),
    lastError: reasonSchema.nullable(),
    confirmedClosedAt: isoSchema.optional()
});

// The challenge itself is an extra native turn. Link it to the exact goal
// and previously completed turn before sending, and retain that link when
// authenticated confirmation clears the transport recovery status.
const recoveryTurnSchema = z.strictObject({
    goalId: z.string().uuid(),
    pendingTurnKey: z.string().min(1).max(400),
    baselinePromptId: z.string().min(1).max(128),
    baselineJournal: z.string().uuid(),
    baselineUserUnitCount: z.number().int().nonnegative(),
    issuedAt: isoSchema,
    confirmedPromptId: z.string().min(1).max(128).nullable()
});
type RecoveryTurn = z.infer<typeof recoveryTurnSchema>;

/**
A registered goal waiting for its conversation's browser tab to be verified.
The goal identity is recorded so enrollment can only attach to that goal.
*/
const activationSchema = z.strictObject({
    conversationKey: z.string().min(1).max(128),
    role: z.string().regex(/^[a-z0-9-]+$/u),
    conversationIdentity: z.string().min(1).max(512),
    input: chatgptGoalSetInputSchema,
    registeredGoalId: z.string().uuid().optional(),
    registeredWorkspace: z.string().min(1).max(4096).optional(),
    requestedAt: isoSchema,
    expiresAt: isoSchema,
    state: z.enum(CHATGPT_GOAL_ENROLLMENT_ACTIVATION_STATES),
    challengeSubmittedAt: isoSchema.nullable(),
    settledAt: isoSchema.nullable(),
    outcome: reasonSchema.nullable()
});
type GoalEnrollmentActivation = z.infer<typeof activationSchema>;

const proofTargetSchema = z.strictObject({
    contextId: z.string().min(1).max(128),
    extensionId: z.string().regex(/^[a-p]{32}$/u)
});
export type BrowserEnrollmentProofTarget = z.infer<typeof proofTargetSchema>;

const pendingIdentitySchema = z.strictObject({
    id: z.string().uuid(),
    // Private, per-request proof delivered only to the host-rendered component.
    // The browser bridge receives its digest, never the secret itself.
    proofToken: z
        .string()
        .regex(/^[0-9a-f]{64}$/u)
        .nullable()
        .default(null),
    proofTarget: proofTargetSchema.nullable().default(null),
    activation: activationSchema.refine(
        (activation) => activation.state === "awaiting_identity" || activation.state === "failed",
        "An unbound activation cannot be challenged or activated."
    )
});
type PendingIdentity = z.infer<typeof pendingIdentitySchema>;
type HeldGoalEnrollment = Pick<BrowserTabEnrollment, "id" | "activation"> & { readonly identityWaitDetail?: string };
export interface HeldGoalEnrollmentResult {
    readonly enrollment: HeldGoalEnrollment;
    readonly reused: boolean;
    readonly proofToken?: string;
    readonly proofTarget?: BrowserEnrollmentProofTarget;
}

export function browserEnrollmentProofDigest(token: string): string {
    return sha256Hex(token);
}

function isRetainedFailure(activation: GoalEnrollmentActivation | null, now: number): boolean {
    return activation?.state === "failed" && activation.settledAt !== null && Date.parse(activation.settledAt) + FAILED_REQUEST_RETENTION_MS > now;
}

function assertNotFailedRequest(
    entries: readonly HeldGoalEnrollment[],
    conversationKey: string,
    role: string,
    idempotencyKey: string,
    now: number
): void {
    if (
        entries.some(
            ({ activation }) =>
                isRetainedFailure(activation, now) &&
                activation?.conversationKey === conversationKey &&
                activation.role === role &&
                activation.input.idempotencyKey === idempotencyKey
        )
    ) {
        throw new Error(
            "This /goal enrollment request was already cancelled or failed; an explicit new request with a new idempotency key is required."
        );
    }
}

function isSameActivationRequest(existing: GoalEnrollmentActivation | null, request: GoalEnrollmentActivation): boolean {
    return (
        existing !== null &&
        existing.conversationKey === request.conversationKey &&
        existing.role === request.role &&
        existing.conversationIdentity === request.conversationIdentity &&
        existing.registeredGoalId === request.registeredGoalId &&
        existing.registeredWorkspace === request.registeredWorkspace &&
        JSON.stringify(existing.input) === JSON.stringify(request.input)
    );
}

/**
A request held before goals dropped their fixed verification plan names its
checks in `requiredChecks`; they become acceptance criteria, as they do for
stored goals.
*/
function migrateHeldGoalRequests(file: Record<string, unknown>): Record<string, unknown> {
    if (!Array.isArray(file.enrollments)) return file;
    return {
        ...file,
        enrollments: file.enrollments.map((enrollment: unknown) => {
            if (typeof enrollment !== "object" || enrollment === null) return enrollment;
            const activation = (enrollment as { readonly activation?: unknown }).activation;
            if (typeof activation !== "object" || activation === null) return enrollment;
            const input = (activation as { readonly input?: unknown }).input;
            if (typeof input !== "object" || input === null || Array.isArray(input)) return enrollment;
            return { ...enrollment, activation: { ...activation, input: foldRequiredChecks(input as Record<string, unknown>) } };
        })
    };
}

/**
The authenticated conversation and exact registered goal a browser enrollment associates.
*/
export interface GoalEnrollmentRequest {
    readonly conversationKey: string;
    readonly role: string;
    readonly conversationIdentity: string;
    readonly input: z.input<typeof chatgptGoalSetInputSchema>;
    readonly registeredGoalId: string;
    readonly registeredWorkspace: string;
}

const enrollmentFields = {
    id: z.string().uuid(),
    browserConversationId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
    openCliSession: z.string().regex(/^autodev-goal-[a-f0-9]{12}$/u),
    contextId: z.string().max(128).nullable(),
    createdAt: isoSchema,
    challengeDigest: z
        .string()
        .regex(/^[0-9a-f]{64}$/u)
        .nullable(),
    challengeExpiresAt: isoSchema.nullable(),
    conversationKey: z.string().max(128).nullable(),
    role: z
        .string()
        .regex(/^[a-z0-9-]+$/u)
        .nullable(),
    conversationIdentity: z.string().max(512).nullable(),
    verifiedAt: isoSchema.nullable(),
    revokedAt: isoSchema.nullable(),
    revokedReason: reasonSchema.nullable(),
    lastContinuedTurnKey: z.string().max(400).nullable(),
    inFlight: inFlightSchema.nullable(),
    observation: observationSchema.nullable(),
    activation: activationSchema.nullable().default(null),
    // A candidate's browser identity must be established before sending a challenge.
    identityProven: z.boolean().default(false),
    recovery: recoverySchema.nullable().default(null),
    recoveryTurn: recoveryTurnSchema.nullable().optional(),
    recoveryPreviousBinding: z
        .strictObject({
            openCliSession: z.string().regex(/^autodev-goal-[a-f0-9]{12}$/u),
            contextId: z.string().max(128).nullable(),
            pageId: z.string().min(1).max(128)
        })
        .nullable()
        .optional()
};

const pageIdSchema = z.string().min(1).max(128);
const liveEnrollmentSchema = z.strictObject({
    ...enrollmentFields,
    pageId: pageIdSchema,
    status: z.enum(["challenging", "verified"])
});
const revokedEnrollmentSchema = z.strictObject({
    ...enrollmentFields,
    pageId: pageIdSchema.nullable(),
    status: z.literal("revoked")
});
const enrollmentSchema = z.discriminatedUnion("status", [liveEnrollmentSchema, revokedEnrollmentSchema]);
export type BrowserTabEnrollment = z.infer<typeof enrollmentSchema>;

/**
Verified identity does not imply usable transport while the tab is recovering.
*/
export function browserGoalContinuationOwnership(enrollment: BrowserTabEnrollment | null): ChatgptGoalBrowserOwnership | null {
    if (enrollment?.status !== "verified") return null;
    if (!enrollment.contextId) return { transportState: "unavailable", message: UNVERIFIED_BROWSER_PROFILE_REASON };
    if (enrollment.recovery) {
        const action = enrollment.recovery.state === "suspended" ? "suspended" : "recovering";
        return {
            transportState: "unavailable",
            message: `The enrolled browser continuation is ${action}: ${enrollment.recovery.reason}. No competing confirmation widget is available.`
        };
    }
    return {
        transportState: "qualified",
        message:
            "AutoDev continues this goal automatically through the enrolled browser tab once this turn finishes and work settles. End this turn; do not request a confirmation widget."
    };
}

type LiveBrowserTabEnrollment = z.infer<typeof liveEnrollmentSchema>;

const fileSchema = z.strictObject({
    version: z.literal(2),
    enrollments: z.array(enrollmentSchema).max(MAX_ENROLLMENTS),
    pendingIdentity: z.array(pendingIdentitySchema).max(MAX_ENROLLMENTS).default([])
});
const versionOneEnrollmentSchema = z.strictObject({
    ...enrollmentFields,
    tabPage: z.unknown().optional(),
    status: z.enum(["challenging", "verified", "revoked"])
});
const versionOneFileSchema = z.strictObject({
    version: z.literal(1),
    enrollments: z.array(versionOneEnrollmentSchema).max(MAX_ENROLLMENTS)
});

function isActivationPending(activation: GoalEnrollmentActivation | null): activation is GoalEnrollmentActivation {
    return activation !== null && (activation.state === "awaiting_turn_end" || activation.state === "challenge_submitted");
}

function settledActivation(
    activation: GoalEnrollmentActivation | null,
    state: "activated" | "failed",
    reason: string,
    nowIso: string
): GoalEnrollmentActivation | null {
    if (!isActivationPending(activation)) return activation;
    return { ...activation, state, settledAt: nowIso, outcome: reason.slice(0, 240) };
}

function revokedEnrollment(entry: BrowserTabEnrollment, reason: string, nowIso: string): BrowserTabEnrollment {
    if (entry.status === "revoked") return entry;
    return {
        ...entry,
        status: "revoked",
        challengeDigest: null,
        challengeExpiresAt: null,
        revokedAt: nowIso,
        revokedReason: reason.slice(0, 240),
        // A revoked candidate can never activate its goal request.
        activation: settledActivation(entry.activation, "failed", reason, nowIso),
        recovery: entry.recovery ? { ...entry.recovery, state: "suspended", reason: reason.slice(0, 240), nextAttemptAt: null } : null
    };
}

/**
A foreign authenticated conversation presented the challenge. The candidate
must never authorize the original goal request or the foreign conversation.
*/
export class BrowserEnrollmentIdentityMismatchError extends Error {
    constructor() {
        super(
            "This conversation is not the one that requested the AutoDev goal enrollment; the challenge reached the wrong tab. " +
                "Do not start or change any work here. The original /goal request failed closed; authenticated browser identity is required."
        );
        this.name = "BrowserEnrollmentIdentityMismatchError";
    }
}

export const IDENTITY_MISMATCH_REASON = "The challenge was presented by a different authenticated conversation than the /goal request.";

/**
Settle an automatic dispatch only from its exact authenticated conversation
lookup. The random dispatch identity is carried in the continuation prompt;
the browser's generic new-prompt observation cannot establish attribution.
The enrollment retains its persisted claim until the coordinator observes
the settlement, so a crash cannot reopen the submission fence.
*/
export function didAcknowledgeBrowserContinuation(
    enrollments: BrowserEnrollmentStore,
    goals: ChatgptGoalStore,
    scope: ChatgptGoalScope,
    dispatchId: string,
    now = Date.now()
): boolean {
    const enrollment = enrollments.verifiedFor(scope.conversationKey, scope.role);
    const inFlight = enrollment?.inFlight;
    if (!inFlight || inFlight.dispatchId !== dispatchId || inFlight.sentAt === null || inFlight.sendResult === "not_sent") return false;
    const { goal, revision } = goals.get(scope);
    const attempt = goal?.inFlightDispatch;
    if (
        goal?.status !== "open" ||
        attempt?.mode !== "automatic" ||
        (attempt.status !== "claimed" && (attempt.status !== "ambiguous" || attempt.lateReceiptEligible !== true)) ||
        attempt.dispatchId !== dispatchId ||
        attempt.revision !== revision ||
        inFlight.revision !== revision
    )
        return false;
    return goals.settleContinuationDispatch(scope, {
        dispatchId,
        outcome: "acknowledged",
        settlementToken: inFlight.settlementToken,
        deliveryEvidence: "authenticated_lookup",
        reason: "The authenticated enrolled conversation retrieved this exact continuation.",
        now
    }).settled;
}

function recoveryChallengePromptId(target: BrowserTabEnrollment, state: ChatgptTurnState | undefined, now: number): string | null {
    const link = target.recoveryTurn;
    if (!link || !state || state.host !== "chatgpt.com" || state.conversationId !== target.browserConversationId) return null;
    const issuedAt = Date.parse(link.issuedAt);
    const { journal } = state;
    if (
        state.observedAt < issuedAt ||
        now - state.observedAt > 15_000 ||
        state.observedAt > now ||
        journal.instanceId !== link.baselineJournal ||
        state.userUnitCount !== link.baselineUserUnitCount + 1 ||
        state.lastUserPromptId === null ||
        state.lastUserPromptId === link.baselinePromptId ||
        journal.generationStartedAt === null ||
        journal.generationStartedAt < issuedAt ||
        (journal.humanSubmitAt !== null && journal.humanSubmitAt >= issuedAt)
    )
        return null;
    // The authenticated one-use challenge proves which conversation called
    // us; the single intervening prompt in the pinned journal links it to a
    // native turn. Never infer completion here: wait for its final response.
    return state.lastUserPromptId;
}

export interface BrowserEnrollmentStore {
    list(): readonly BrowserTabEnrollment[];
    readOperatorView(): {
        readonly tabs: readonly BrowserTabEnrollmentView[];
        readonly automaticContinuationTransport: ChatgptGoalsStatus["automaticContinuationTransport"];
    };
    assertRequestNotFailed(conversationKey: string, role: string, idempotencyKey: string, now?: number): void;
    cancelPendingActivation(
        conversationKey: string,
        role: string,
        conversationIdentity: string,
        enrollmentId: string,
        expectedRevision: number,
        now?: number
    ): "cleared" | "already_clear";
    readPendingProof(
        conversationKey: string,
        role: string,
        conversationIdentity: string,
        enrollmentId: string,
        now?: number
    ): HeldGoalEnrollmentResult | null;
    revokePendingIdentity(id: string, reason: string, now?: number): BrowserTabEnrollmentView | null;
    begin(input: {
        readonly browserConversationId: string;
        readonly openCliSession: string;
        readonly contextId: string | null;
        readonly pageId: string;
        readonly now?: number;
    }): { readonly enrollment: BrowserTabEnrollment; readonly challenge: string };
    /**
  Verify a challenge presented by an authenticated MCP conversation. Returns
  the verified enrollment, or null for an unknown, expired or used challenge.
  */
    confirm(
        challenge: string,
        conversation: {
            readonly conversationKey: string;
            readonly role: string;
            readonly conversationIdentity: string;
            readonly recoveryObservation?: ChatgptTurnState;
            readonly recoveryGoalId?: string;
            readonly now?: number;
        }
    ): BrowserTabEnrollment | null;
    verifiedFor(conversationKey: string, role: string): BrowserTabEnrollment | null;
    /**
  Bind an identity-proven page for a pending `/goal` request. Reuses the conversation's
  pending request when the same request is retried; refuses a conflicting
  request, a candidate already proven or pending for another conversation, or
  too many pending requests. No challenge exists until `issueChallenge`.
  */
    beginForGoal(input: {
        readonly heldId?: string;
        readonly browserConversationId: string;
        readonly openCliSession: string;
        readonly contextId: string | null;
        readonly pageId: string;
        readonly activation: GoalEnrollmentRequest;
        readonly now?: number;
    }): { readonly enrollment: BrowserTabEnrollment; readonly reused: boolean };
    /**
  The live browser enrollment associated with this conversation's goal.
  */
    pendingActivationFor(conversationKey: string, role: string): HeldGoalEnrollment | null;
    /**
  Associate an already registered goal without assigning a browser page or issuing a challenge.
  */
    holdForGoal(activation: GoalEnrollmentRequest, now?: number): HeldGoalEnrollmentResult;
    pinProofTarget(id: string, proofToken: string, target: BrowserEnrollmentProofTarget, now?: number): BrowserEnrollmentProofTarget | null;
    expireIdentityActivations(now?: number): void;
    listPendingIdentity(): readonly PendingIdentity[];
    /**
  Issue the single-use challenge for a candidate awaiting its turn end. The
  state is persisted before the caller types the challenge, so a restart never
  types a second one; only `withdrawChallenge` (a definite non-submission)
  makes the candidate eligible again.
  */
    issueChallenge(id: string, now?: number): { readonly enrollment: LiveBrowserTabEnrollment; readonly challenge: string } | null;
    withdrawChallenge(id: string): BrowserTabEnrollment | null;
    /**
  Transition a verified enrollment into conversation-bound re-verification
  after a transient handle loss/rebind. Preserves the existing conversationKey,
  role, lastContinuedTurnKey and goal without creating a new goal.
  */
    beginRecoveryChallenge(
        id: string,
        rebind: {
            readonly openCliSession: string;
            readonly contextId: string | null;
            readonly pageId: string;
            readonly reason: string;
            readonly recoveryTurn?: Omit<RecoveryTurn, "issuedAt" | "confirmedPromptId">;
        },
        now?: number
    ): { readonly enrollment: LiveBrowserTabEnrollment; readonly challenge: string } | null;
    /**
  Record the outcome of a verified enrollment's goal activation once.
  */
    settleActivation(
        id: string,
        outcome: { readonly state: "activated" | "failed"; readonly reason: string; readonly now?: number }
    ): BrowserTabEnrollment | null;
    /**
  Apply `change` to one live enrollment under the store lease. Returns the
  updated record, or null when it was revoked or replaced meanwhile.
  */
    update(id: string, change: (enrollment: BrowserTabEnrollment) => BrowserTabEnrollment): BrowserTabEnrollment | null;
    revoke(id: string, reason: string, now?: number): BrowserTabEnrollment | null;
}

export interface BrowserEnrollmentStoreOptions {
    /**
  Called after a challenge-verified enrollment is durably committed, so an
  independent historical alias store can persist the verified mapping beyond
  the bounded live tab-enrollment lifecycle.
  */
    readonly onVerified?: (entry: {
        readonly browserConversationId: string;
        readonly conversationKey: string;
        readonly role: string;
        readonly verifiedAt: string;
    }) => void;
}

function invalidStore(message: string, error?: z.ZodError): Error {
    const fields = error ? [...new Set(error.issues.map((issue) => issue.path.map(String).join(".") || "root"))].slice(0, 8).join(", ") : "";
    return new Error(
        "Browser tab enrollment store " +
            message +
            "; the existing file was left unchanged." +
            (fields ? " Invalid fields: " + fields + "." : "") +
            " Restore a valid backup or re-enroll only after the record is repaired."
    );
}

function migrateVersionOne(entry: z.infer<typeof versionOneEnrollmentSchema>): BrowserTabEnrollment {
    const { tabPage, ...historical } = entry;
    const parsedPageId = pageIdSchema.safeParse(tabPage);
    if (parsedPageId.success) return enrollmentSchema.parse({ ...historical, pageId: parsedPageId.data });
    if (entry.status === "revoked") return enrollmentSchema.parse({ ...historical, pageId: null });

    return revokedEnrollmentSchema.parse({
        ...historical,
        pageId: null,
        status: "revoked",
        challengeDigest: null,
        challengeExpiresAt: null,
        revokedAt: entry.verifiedAt ?? entry.createdAt,
        revokedReason: "Legacy enrollment has no valid page identity; re-enrollment is required."
    });
}

export function createBrowserEnrollmentStore(directory: string, options: BrowserEnrollmentStoreOptions = {}): BrowserEnrollmentStore {
    const root = path.resolve(directory);
    const file = path.join(root, FILE_NAME);

    function readStateLocked(): z.infer<typeof fileSchema> {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat) return { version: 2, enrollments: [], pendingIdentity: [] };
        if (stat.size > MAX_FILE_BYTES) throw invalidStore("exceeds its size limit");
        let raw: string;
        try {
            raw = privateRead(file, MAX_FILE_BYTES);
        } catch (error) {
            if (error instanceof Error && error.message.includes("exceeds read capacity")) {
                throw invalidStore("exceeds its size limit");
            }
            throw error;
        }
        if (Buffer.byteLength(raw, "utf8") > MAX_FILE_BYTES) throw invalidStore("exceeds its size limit");

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw) as unknown;
        } catch {
            throw invalidStore("contains invalid JSON");
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw invalidStore("does not contain an object");
        }

        const version = (parsed as { readonly version?: unknown }).version;
        if (version === 2) {
            const current = fileSchema.safeParse(migrateHeldGoalRequests(parsed as Record<string, unknown>));
            if (!current.success) throw invalidStore("has an invalid version 2 record", current.error);
            return current.data;
        }
        if (version === 1) {
            const legacy = versionOneFileSchema.safeParse(parsed);
            if (!legacy.success) throw invalidStore("has an invalid version 1 record", legacy.error);
            const migrated = legacy.data.enrollments.map(migrateVersionOne);
            return { version: 2, enrollments: write(migrated, []), pendingIdentity: [] };
        }
        throw invalidStore("has an unsupported schema version");
    }

    function readLocked(): BrowserTabEnrollment[] {
        return readStateLocked().enrollments;
    }

    function write(
        enrollments: readonly BrowserTabEnrollment[],
        pendingIdentity: readonly PendingIdentity[] = readStateLocked().pendingIdentity
    ): BrowserTabEnrollment[] {
        // Revoked history is kept for diagnostics but bounded; live records win.
        const live = enrollments.filter((entry) => entry.status !== "revoked");
        const revoked = enrollments.filter((entry) => entry.status === "revoked");
        const retained = revoked.filter((entry) => isRetainedFailure(entry.activation, Date.now()));
        const optional = revoked.filter((entry) => !retained.includes(entry));
        const capacity = MAX_ENROLLMENTS - live.length - retained.length;
        if (capacity < 0) throw new Error("Browser enrollment history is full; retained failed requests cannot be evicted.");
        const kept = [...optional.slice(Math.max(0, optional.length - capacity)), ...retained, ...live];
        const encoded = JSON.stringify(fileSchema.parse({ version: 2, enrollments: kept, pendingIdentity }));
        if (Buffer.byteLength(encoded, "utf8") > MAX_FILE_BYTES) {
            throw new Error("The browser tab enrollment record is full.");
        }
        privateWrite(file, encoded);
        return kept;
    }

    return {
        list: () => withGoalStoreWriteLock(root, () => readLocked()),
        assertRequestNotFailed(conversationKey, role, idempotencyKey, now = Date.now()) {
            withGoalStoreWriteLock(root, () => {
                const state = readStateLocked();
                assertNotFailedRequest([...state.enrollments, ...state.pendingIdentity], conversationKey, role, idempotencyKey, now);
            });
        },
        cancelPendingActivation(conversationKey, role, conversationIdentity, enrollmentId, expectedRevision, now = Date.now()) {
            return withGoalStoreWriteLock(root, () => {
                const state = readStateLocked();
                const bound = state.enrollments.find((entry) => entry.id === enrollmentId);
                const pending = state.pendingIdentity.find((entry) => entry.id === enrollmentId);
                const activation = (bound ?? pending)?.activation;
                if (
                    !activation ||
                    activation.conversationKey !== conversationKey ||
                    activation.role !== role ||
                    activation.conversationIdentity !== conversationIdentity ||
                    activation.input.expectedRevision !== expectedRevision
                ) {
                    throw new Error("The pending enrollment identity or expected revision changed.");
                }
                if (activation.state === "failed") return "already_clear";
                if (activation.state === "activated" || bound?.status === "verified") {
                    throw new Error("The verified activation must reconcile before clearing its goal.");
                }
                const reason = "Cancelled by the requesting conversation.";
                if (bound) {
                    write(
                        state.enrollments.map((entry) =>
                            entry.id === bound.id ? revokedEnrollment(entry, reason, new Date(now).toISOString()) : entry
                        )
                    );
                } else if (pending) {
                    write(
                        state.enrollments,
                        state.pendingIdentity.map((entry) => (entry.id === pending.id ? failPendingIdentity(entry, reason, now) : entry))
                    );
                }
                return "cleared";
            });
        },
        readOperatorView: () =>
            withGoalStoreWriteLock(root, () => {
                const state = readStateLocked();
                const ownership = state.enrollments.map(browserGoalContinuationOwnership);
                const automaticContinuationTransport = ownership.some((entry) => entry?.transportState === "qualified")
                    ? "qualified"
                    : ownership.some((entry) => entry?.transportState === "unavailable") ||
                        state.enrollments.some((entry) => entry.status === "challenging" && entry.recovery?.state === "re_verifying")
                      ? "unavailable"
                      : "unqualified";
                return {
                    tabs: [...state.enrollments.map(toBrowserTabEnrollmentView), ...state.pendingIdentity.map(toPendingIdentityView)],
                    automaticContinuationTransport
                };
            }),
        readPendingProof(conversationKey, role, conversationIdentity, enrollmentId, now = Date.now()) {
            return withGoalStoreWriteLock(root, () => {
                const state = readStateLocked();
                const pending = state.pendingIdentity.find(
                    (entry) =>
                        entry.id === enrollmentId &&
                        entry.activation.conversationKey === conversationKey &&
                        entry.activation.role === role &&
                        entry.activation.conversationIdentity === conversationIdentity &&
                        entry.activation.state === "awaiting_identity" &&
                        Date.parse(entry.activation.expiresAt) > now
                );
                if (!pending) return null;
                const proofToken = pending.proofToken ?? randomBytes(32).toString("hex");
                if (!pending.proofToken) {
                    write(
                        state.enrollments,
                        state.pendingIdentity.map((entry) => (entry.id === pending.id ? { ...entry, proofToken } : entry))
                    );
                }
                return {
                    enrollment: { id: pending.id, activation: pending.activation },
                    reused: true,
                    proofToken,
                    ...(pending.proofTarget && { proofTarget: pending.proofTarget })
                };
            });
        },
        revokePendingIdentity(id, reason, now = Date.now()) {
            return withGoalStoreWriteLock(root, () => {
                const state = readStateLocked();
                const entry = state.pendingIdentity.find((candidate) => candidate.id === id);
                if (!entry) return null;
                if (entry.activation.state === "failed") return toPendingIdentityView(entry);
                const revoked = failPendingIdentity(entry, reason, now);
                write(
                    state.enrollments,
                    state.pendingIdentity.map((candidate) => (candidate.id === id ? revoked : candidate))
                );
                return toPendingIdentityView(revoked);
            });
        },

        begin({ browserConversationId, openCliSession, contextId, pageId, now = Date.now() }) {
            const nowIso = new Date(now).toISOString();
            const challenge = randomBytes(24).toString("base64url");
            const enrollment: BrowserTabEnrollment = enrollmentSchema.parse({
                id: randomUUID(),
                browserConversationId,
                openCliSession,
                contextId,
                pageId,
                status: "challenging",
                createdAt: nowIso,
                challengeDigest: sha256Hex(challenge),
                challengeExpiresAt: new Date(now + BROWSER_ENROLLMENT_CHALLENGE_TTL_MS).toISOString(),
                conversationKey: null,
                role: null,
                conversationIdentity: null,
                verifiedAt: null,
                revokedAt: null,
                revokedReason: null,
                lastContinuedTurnKey: null,
                inFlight: null,
                observation: null
            });
            withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const blocking = current.find(
                    (entry) =>
                        entry.browserConversationId === browserConversationId &&
                        (entry.inFlight !== null || (entry.status === "verified" && isActivationPending(entry.activation)))
                );
                if (blocking) {
                    throw new Error("This conversation's enrolled tab has an unsettled continuation; reconcile it first.");
                }
                // Explicit re-enrollment may replace a stale page/profile but
                // must retain the previous authenticated owner until it proves
                // the new binding. Never silently transfer conversation authority.
                const prior = current.findLast(
                    (entry) =>
                        entry.browserConversationId === browserConversationId &&
                        entry.verifiedAt !== null &&
                        entry.conversationKey !== null &&
                        entry.role !== null &&
                        entry.conversationIdentity !== null
                );
                if (prior) {
                    enrollment.conversationKey = prior.conversationKey;
                    enrollment.role = prior.role;
                    enrollment.conversationIdentity = prior.conversationIdentity;
                }
                // One live enrollment per browser conversation.
                write([
                    ...current.map((entry) =>
                        entry.browserConversationId === browserConversationId
                            ? revokedEnrollment(entry, "Replaced by a newer enrollment of this conversation.", nowIso)
                            : entry
                    ),
                    enrollment
                ]);
            });
            return { enrollment, challenge };
        },

        confirm(challenge, { conversationKey, role, conversationIdentity, recoveryObservation, recoveryGoalId, now = Date.now() }) {
            if (!BROWSER_ENROLLMENT_CHALLENGE_PATTERN.test(challenge)) return null;
            const nowIso = new Date(now).toISOString();
            return withGoalStoreWriteLock(root, () => {
                const state = readStateLocked();
                const current = state.enrollments;
                const target = current.find(
                    (entry) =>
                        entry.status === "challenging" && entry.challengeDigest !== null && isSha256DigestMatch(entry.challengeDigest, challenge)
                );
                if (!target || target.status !== "challenging") return null;
                const isRecovery = target.recovery?.state === "re_verifying";
                const isExpired = !target.challengeExpiresAt || Date.parse(target.challengeExpiresAt) <= now;
                const confirmedPromptId = recoveryChallengePromptId(target, recoveryObservation, now);
                if (isExpired) {
                    // Recovery expiry is an observation deadline, not proof
                    // of non-delivery. Accept late proof only for the exact
                    // original live goal and linked native challenge prompt.
                    if (isRecovery) {
                        if (!confirmedPromptId || !recoveryGoalId || target.recoveryTurn?.goalId !== recoveryGoalId) return null;
                    } else {
                        write(
                            current.map((entry) =>
                                entry.id === target.id
                                    ? revokedEnrollment(entry, "The enrollment challenge expired before confirmation.", nowIso)
                                    : entry
                            )
                        );
                        return null;
                    }
                }
                const { activation } = target;
                const expectedKey = activation?.conversationKey ?? target.conversationKey;
                const expectedRole = activation?.role ?? target.role;
                const expectedIdentity = activation?.conversationIdentity ?? target.conversationIdentity;
                if (
                    expectedKey !== null &&
                    expectedRole !== null &&
                    (expectedKey !== conversationKey ||
                        expectedRole !== role ||
                        (expectedIdentity !== null && expectedIdentity !== conversationIdentity))
                ) {
                    if (!isRecovery) {
                        write(current.map((entry) => (entry.id === target.id ? revokedEnrollment(entry, IDENTITY_MISMATCH_REASON, nowIso) : entry)));
                    }
                    throw new BrowserEnrollmentIdentityMismatchError();
                }
                const replacement = current.find(
                    (entry) =>
                        entry.id !== target.id && entry.status === "verified" && entry.conversationKey === conversationKey && entry.role === role
                );
                if (replacement?.inFlight || (replacement && isActivationPending(replacement.activation))) {
                    throw new Error("This conversation's previously enrolled tab has an unsettled continuation.");
                }
                const held =
                    isRecovery || target.activation
                        ? undefined
                        : state.pendingIdentity.find(
                              (entry) =>
                                  entry.activation.state === "awaiting_identity" &&
                                  Date.parse(entry.activation.expiresAt) > now &&
                                  entry.activation.conversationKey === conversationKey &&
                                  entry.activation.role === role &&
                                  entry.activation.conversationIdentity === conversationIdentity
                          );
                const verified: BrowserTabEnrollment = {
                    ...target,
                    identityProven: true,
                    ...(held && {
                        activation: {
                            ...held.activation,
                            state: "challenge_submitted" as const,
                            challengeSubmittedAt: target.createdAt
                        }
                    }),
                    status: "verified",
                    challengeDigest: null,
                    challengeExpiresAt: null,
                    conversationKey,
                    role,
                    conversationIdentity,
                    verifiedAt: nowIso,
                    recovery: null,
                    recoveryPreviousBinding: null,
                    ...(target.recoveryTurn && {
                        recoveryTurn: {
                            ...target.recoveryTurn,
                            confirmedPromptId
                        }
                    })
                };
                write(
                    current.map((entry) => {
                        if (entry.id === target.id) return verified;
                        return entry.id === replacement?.id
                            ? revokedEnrollment(entry, "Replaced by a newly verified tab for this conversation.", nowIso)
                            : entry;
                    }),
                    state.pendingIdentity.filter((entry) => entry.id !== held?.id)
                );
                try {
                    options.onVerified?.({
                        browserConversationId: verified.browserConversationId,
                        conversationKey,
                        role,
                        verifiedAt: nowIso
                    });
                } catch {
                    // Alias persistence is best-effort relative to the already-committed enrollment.
                }
                return verified;
            });
        },

        verifiedFor(conversationKey, role) {
            return (
                withGoalStoreWriteLock(root, () => readLocked()).find(
                    (entry) => entry.status === "verified" && entry.conversationKey === conversationKey && entry.role === role
                ) ?? null
            );
        },

        beginForGoal({ heldId, browserConversationId, openCliSession, contextId, pageId, activation, now = Date.now() }) {
            const nowIso = new Date(now).toISOString();
            const request = activationSchema.parse({
                ...activation,
                requestedAt: nowIso,
                expiresAt: new Date(now + GOAL_ENROLLMENT_ACTIVATION_TTL_MS).toISOString(),
                state: "awaiting_turn_end",
                challengeSubmittedAt: null,
                settledAt: null,
                outcome: null
            });
            if (Buffer.byteLength(JSON.stringify(request), "utf8") > MAX_ACTIVATION_BYTES) {
                throw new Error("The /goal request is too large to hold while its browser tab is enrolled.");
            }
            return withGoalStoreWriteLock(root, () => {
                const state = readStateLocked();
                const current = state.enrollments;
                const live = current.filter((entry) => entry.status !== "revoked");
                const sameRequest = live.find(
                    (entry) =>
                        isActivationPending(entry.activation) &&
                        entry.activation.conversationKey === request.conversationKey &&
                        entry.activation.role === request.role
                );
                if (sameRequest) {
                    if (!isSameActivationRequest(sameRequest.activation, request)) {
                        throw new Error("A different /goal request from this conversation is already waiting for its browser tab enrollment.");
                    }
                    return { enrollment: sameRequest, reused: true };
                }
                const held = state.pendingIdentity.find((entry) => entry.id === heldId);
                if (
                    heldId !== undefined &&
                    (!held ||
                        held.activation.state !== "awaiting_identity" ||
                        Date.parse(held.activation.expiresAt) <= now ||
                        !isSameActivationRequest(held.activation, request) ||
                        (held.proofTarget !== null && held.proofTarget.contextId !== contextId))
                ) {
                    throw new Error("The authenticated pending /goal request is no longer eligible for browser binding.");
                }
                assertNotFailedRequest(
                    [...current, ...state.pendingIdentity],
                    request.conversationKey,
                    request.role,
                    request.input.idempotencyKey,
                    now
                );
                if (
                    !held &&
                    state.pendingIdentity.some(
                        (entry) =>
                            entry.activation.state === "awaiting_identity" &&
                            entry.activation.conversationKey === request.conversationKey &&
                            entry.activation.role === request.role
                    )
                ) {
                    throw new Error("A pending /goal request must be bound using its exact identity.");
                }
                for (const entry of live) {
                    if (entry.browserConversationId !== browserConversationId) continue;
                    if (entry.inFlight) throw new Error("The browser conversation has an unsettled continuation; reconcile it first.");
                    if (entry.status === "verified" && (entry.conversationKey !== request.conversationKey || entry.role !== request.role)) {
                        throw new Error(
                            "The browser conversation is verified as a different ChatGPT conversation, so it cannot be this /goal request's page."
                        );
                    }
                    if (isActivationPending(entry.activation)) {
                        throw new Error("The browser conversation is already waiting to confirm another conversation's /goal.");
                    }
                }
                if (live.filter((entry) => isActivationPending(entry.activation)).length >= MAX_PENDING_ACTIVATIONS) {
                    throw new Error("Too many /goal requests are waiting for browser tab enrollment; retry after they settle.");
                }
                const enrollment = enrollmentSchema.parse({
                    id: held?.id ?? randomUUID(),
                    browserConversationId,
                    openCliSession,
                    contextId,
                    pageId,
                    status: "challenging",
                    createdAt: held?.activation.requestedAt ?? nowIso,
                    identityProven: true,
                    challengeDigest: null,
                    challengeExpiresAt: null,
                    conversationKey: null,
                    role: null,
                    conversationIdentity: null,
                    verifiedAt: null,
                    revokedAt: null,
                    revokedReason: null,
                    lastContinuedTurnKey: null,
                    inFlight: null,
                    observation: null,
                    activation: held ? { ...held.activation, state: "awaiting_turn_end" } : request
                });
                // Consume the exact held request atomically with the proven page binding.
                write(
                    [
                        ...current.map((entry) =>
                            entry.browserConversationId === browserConversationId && entry.status === "challenging"
                                ? revokedEnrollment(entry, "Replaced by a /goal enrollment of this conversation.", nowIso)
                                : entry
                        ),
                        enrollment
                    ],
                    state.pendingIdentity.filter((entry) => entry.id !== heldId)
                );
                return { enrollment, reused: false };
            });
        },

        holdForGoal(activation, now = Date.now()) {
            const requestedAt = new Date(now).toISOString();
            const request = activationSchema.parse({
                ...activation,
                requestedAt,
                expiresAt: new Date(now + GOAL_ENROLLMENT_ACTIVATION_TTL_MS).toISOString(),
                state: "awaiting_identity",
                challengeSubmittedAt: null,
                settledAt: null,
                outcome: null
            });
            if (Buffer.byteLength(JSON.stringify(request), "utf8") > MAX_ACTIVATION_BYTES) {
                throw new Error("The /goal request is too large to hold while awaiting browser identity.");
            }
            return withGoalStoreWriteLock(root, () => {
                const current = readStateLocked();
                const pendingHistory = current.pendingIdentity.map((entry) =>
                    entry.activation.state === "awaiting_identity" && Date.parse(entry.activation.expiresAt) <= now
                        ? failPendingIdentity(entry, pendingIdentityExpiryReason(entry), now)
                        : entry
                );
                assertNotFailedRequest(
                    [...current.enrollments, ...pendingHistory],
                    request.conversationKey,
                    request.role,
                    request.input.idempotencyKey,
                    now
                );
                const isSameScope = (entry: HeldGoalEnrollment) =>
                    entry.activation?.conversationKey === request.conversationKey && entry.activation.role === request.role;
                const bound = current.enrollments.find(
                    (entry) => entry.status !== "revoked" && isActivationPending(entry.activation) && isSameScope(entry)
                );
                const pending = current.pendingIdentity.find(
                    (entry) => isSameScope(entry) && entry.activation.state === "awaiting_identity" && Date.parse(entry.activation.expiresAt) > now
                );
                const existing = bound ?? pending;
                if (existing) {
                    if (!isSameActivationRequest(existing.activation, request)) {
                        throw new Error("A different /goal request is already pending for this conversation.");
                    }
                    if (pending && !bound) {
                        const proofToken = pending.proofToken ?? randomBytes(32).toString("hex");
                        if (!pending.proofToken) {
                            write(
                                current.enrollments,
                                current.pendingIdentity.map((entry) => (entry.id === pending.id ? { ...entry, proofToken } : entry))
                            );
                        }
                        return {
                            enrollment: { id: pending.id, activation: pending.activation },
                            reused: true,
                            proofToken,
                            ...(pending.proofTarget && { proofTarget: pending.proofTarget })
                        };
                    }
                    return { enrollment: existing, reused: true };
                }
                const active = current.pendingIdentity.filter(
                    (entry) => entry.activation.state === "awaiting_identity" && Date.parse(entry.activation.expiresAt) > now
                );
                if (
                    active.length +
                        current.enrollments.filter((entry) => entry.status !== "revoked" && isActivationPending(entry.activation)).length >=
                    MAX_PENDING_ACTIVATIONS
                ) {
                    throw new Error("Too many /goal requests are waiting for browser identity.");
                }
                const proofToken = randomBytes(32).toString("hex");
                const enrollment: PendingIdentity = { id: randomUUID(), activation: request, proofToken, proofTarget: null };
                const retained = pendingHistory.filter((entry) => isRetainedFailure(entry.activation, now));
                const capacity = MAX_ENROLLMENTS - active.length - retained.length - 1;
                if (capacity < 0) throw new Error("Browser enrollment history is full; retained failed requests cannot be evicted.");
                const optional = pendingHistory.filter((entry) => entry.activation.state === "failed" && !retained.includes(entry));
                write(current.enrollments, [...optional.slice(Math.max(0, optional.length - capacity)), ...retained, ...active, enrollment]);
                return { enrollment: { id: enrollment.id, activation: request }, reused: false, proofToken };
            });
        },

        listPendingIdentity() {
            return withGoalStoreWriteLock(root, () =>
                readStateLocked().pendingIdentity.filter((entry) => entry.activation.state === "awaiting_identity")
            );
        },

        pinProofTarget(id, proofToken, target, now = Date.now()) {
            const parsed = proofTargetSchema.parse(target);
            return withGoalStoreWriteLock(root, () => {
                const state = readStateLocked();
                const pending = state.pendingIdentity.find((entry) => entry.id === id);
                if (
                    !pending ||
                    pending.activation.state !== "awaiting_identity" ||
                    Date.parse(pending.activation.expiresAt) <= now ||
                    pending.proofToken !== proofToken
                )
                    return null;
                if (pending.proofTarget) {
                    return pending.proofTarget.contextId === parsed.contextId && pending.proofTarget.extensionId === parsed.extensionId
                        ? pending.proofTarget
                        : null;
                }
                write(
                    state.enrollments,
                    state.pendingIdentity.map((entry) => (entry.id === id ? { ...entry, proofTarget: parsed } : entry))
                );
                return parsed;
            });
        },

        expireIdentityActivations(now = Date.now()) {
            withGoalStoreWriteLock(root, () => {
                const current = readStateLocked();
                const pendingIdentity = current.pendingIdentity.map((entry): PendingIdentity => {
                    if (entry.activation.state !== "awaiting_identity" || Date.parse(entry.activation.expiresAt) > now) return entry;
                    return failPendingIdentity(entry, pendingIdentityExpiryReason(entry), now);
                });
                if (pendingIdentity.some((entry, index) => entry !== current.pendingIdentity[index])) {
                    write(current.enrollments, pendingIdentity);
                }
            });
        },

        pendingActivationFor(conversationKey, role) {
            return withGoalStoreWriteLock(root, () => {
                const current = readStateLocked();
                return (
                    current.enrollments.find(
                        (entry) =>
                            entry.status !== "revoked" &&
                            isActivationPending(entry.activation) &&
                            entry.activation.conversationKey === conversationKey &&
                            entry.activation.role === role
                    ) ??
                    (() => {
                        const entry = current.pendingIdentity.findLast(
                            (candidate) => candidate.activation.conversationKey === conversationKey && candidate.activation.role === role
                        );
                        return entry
                            ? {
                                  id: entry.id,
                                  activation: entry.activation,
                                  ...(entry.activation.state === "awaiting_identity" && {
                                      identityWaitDetail: `${pendingIdentityWaitDetail(entry)} ${
                                          entry.activation.registeredGoalId && entry.activation.registeredWorkspace
                                              ? "The goal is registered and work may proceed; automatic continuation waits for authenticated identity."
                                              : "No registered goal is associated with this browser request."
                                      }`
                                  })
                              }
                            : null;
                    })()
                );
            });
        },

        issueChallenge(id, now = Date.now()) {
            const nowIso = new Date(now).toISOString();
            return withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const entry = current.find((candidate) => candidate.id === id);
                if (
                    entry?.status !== "challenging" ||
                    entry.activation?.state !== "awaiting_turn_end" ||
                    !entry.identityProven ||
                    Date.parse(entry.activation.expiresAt) <= now
                )
                    return null;
                const challenge = randomBytes(24).toString("base64url");
                const issued: LiveBrowserTabEnrollment = {
                    ...entry,
                    challengeDigest: sha256Hex(challenge),
                    challengeExpiresAt: new Date(
                        Math.min(now + BROWSER_ENROLLMENT_CHALLENGE_TTL_MS, Date.parse(entry.activation.expiresAt))
                    ).toISOString(),
                    activation: { ...entry.activation, state: "challenge_submitted", challengeSubmittedAt: nowIso }
                };
                write(current.map((candidate) => (candidate.id === id ? issued : candidate)));
                return { enrollment: issued, challenge };
            });
        },

        withdrawChallenge(id) {
            return withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const entry = current.find((candidate) => candidate.id === id);
                if (entry?.status !== "challenging") return null;
                if (entry.recovery?.state === "re_verifying") {
                    // A definite refusal does not verify the new page.
                    // Restore the previously verified binding for another
                    // bounded recovery attempt, never promote the candidate.
                    if (!entry.recoveryPreviousBinding) return null;
                    const reverted: BrowserTabEnrollment = {
                        ...entry,
                        ...entry.recoveryPreviousBinding,
                        status: "verified",
                        recoveryPreviousBinding: null,
                        challengeDigest: null,
                        challengeExpiresAt: null,
                        recoveryTurn: null,
                        recovery: {
                            ...entry.recovery,
                            state: "reconnecting",
                            reason: "Recovery challenge was not submitted; retrying."
                        }
                    };
                    write(current.map((candidate) => (candidate.id === id ? reverted : candidate)));
                    return reverted;
                }
                if (entry.activation?.state !== "challenge_submitted") return null;
                const withdrawn: BrowserTabEnrollment = {
                    ...entry,
                    challengeDigest: null,
                    challengeExpiresAt: null,
                    activation: { ...entry.activation, state: "awaiting_turn_end", challengeSubmittedAt: null }
                };
                write(current.map((candidate) => (candidate.id === id ? withdrawn : candidate)));
                return withdrawn;
            });
        },

        beginRecoveryChallenge(id, rebind, now = Date.now()) {
            const nowIso = new Date(now).toISOString();
            return withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const entry = current.find((candidate) => candidate.id === id);
                if (entry?.status !== "verified" || entry.inFlight !== null || !entry.conversationKey || !entry.role) return null;
                const challenge = randomBytes(24).toString("base64url");
                const updated: LiveBrowserTabEnrollment = enrollmentSchema.parse({
                    ...entry,
                    status: "challenging",
                    openCliSession: rebind.openCliSession,
                    contextId: rebind.contextId,
                    pageId: rebind.pageId,
                    challengeDigest: sha256Hex(challenge),
                    challengeExpiresAt: new Date(now + BROWSER_ENROLLMENT_CHALLENGE_TTL_MS).toISOString(),
                    recoveryTurn: rebind.recoveryTurn ? { ...rebind.recoveryTurn, issuedAt: nowIso, confirmedPromptId: null } : null,
                    recoveryPreviousBinding: { openCliSession: entry.openCliSession, contextId: entry.contextId, pageId: entry.pageId },
                    recovery: {
                        state: "re_verifying",
                        reason: rebind.reason.slice(0, 240),
                        since: entry.recovery?.since ?? nowIso,
                        attempts: (entry.recovery?.attempts ?? 0) + 1,
                        nextAttemptAt: null,
                        lastError: null,
                        ...(entry.recovery?.confirmedClosedAt && { confirmedClosedAt: entry.recovery.confirmedClosedAt })
                    }
                }) as LiveBrowserTabEnrollment;
                write(current.map((candidate) => (candidate.id === id ? updated : candidate)));
                return { enrollment: updated, challenge };
            });
        },

        settleActivation(id, { state, reason, now = Date.now() }) {
            const nowIso = new Date(now).toISOString();
            return withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const entry = current.find((candidate) => candidate.id === id);
                if (entry?.status !== "verified" || !isActivationPending(entry.activation)) return null;
                const settled: BrowserTabEnrollment = { ...entry, activation: settledActivation(entry.activation, state, reason, nowIso) };
                write(current.map((candidate) => (candidate.id === id ? settled : candidate)));
                return settled;
            });
        },

        update(id, change) {
            return withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const entry = current.find((candidate) => candidate.id === id);
                if (!entry || entry.status === "revoked") return null;
                const updated = enrollmentSchema.parse(change(entry));
                if (updated.id !== entry.id || updated.status !== entry.status) {
                    throw new Error("Enrollment identity and status change only through confirm or revoke.");
                }
                write(current.map((candidate) => (candidate.id === id ? updated : candidate)));
                return updated;
            });
        },

        revoke(id, reason, now = Date.now()) {
            const nowIso = new Date(now).toISOString();
            return withGoalStoreWriteLock(root, () => {
                const current = readLocked();
                const entry = current.find((candidate) => candidate.id === id);
                if (!entry) return null;
                if (entry.inFlight || (entry.status === "verified" && isActivationPending(entry.activation))) {
                    throw new Error("The enrolled tab has an unsettled continuation or verified activation; reconcile the goal before revoking it.");
                }
                const updated = revokedEnrollment(entry, reason, nowIso);
                write(current.map((candidate) => (candidate.id === id ? updated : candidate)));
                return updated;
            });
        }
    };
}

/**
The operator view of an enrollment: no raw conversation identity, challenge
digest or settlement token ever leaves the gateway's private directory.
*/
export type BrowserTabEnrollmentView = ChatgptGoalBrowserTabView;

function pendingIdentityWaitDetail(entry: PendingIdentity): string {
    return entry.proofTarget
        ? "Browser Bridge profile is pinned; waiting for the authenticated proof from the requesting conversation. Check MCP widget rendering and proof delivery if this persists."
        : "No qualified Browser Bridge profile is pinned. Check that the OpenCLI Browser Bridge is connected in exactly one Chrome profile.";
}

function pendingIdentityExpiryReason(entry: PendingIdentity): string {
    return `Browser identity enrollment expired. ${pendingIdentityWaitDetail(entry)}`;
}

function failPendingIdentity(entry: PendingIdentity, reason: string, now: number): PendingIdentity {
    return {
        ...entry,
        proofToken: null,
        proofTarget: null,
        activation: { ...entry.activation, state: "failed", settledAt: new Date(now).toISOString(), outcome: reason.slice(0, 240) }
    };
}

function toPendingIdentityView(entry: PendingIdentity): BrowserTabEnrollmentView {
    const activation = entry.activation;
    return {
        enrollmentId: entry.id,
        status: activation.state === "failed" ? "revoked" : "pending_identity",
        browserConversationId: null,
        conversationKey: activation.conversationKey,
        role: activation.role,
        createdAt: activation.requestedAt,
        verifiedAt: null,
        revokedAt: activation.settledAt,
        revokedReason: activation.outcome,
        inFlightDispatchId: null,
        lastDecision: null,
        origin: "goal_request",
        activation: {
            state: activation.state,
            requestedAt: activation.requestedAt,
            expiresAt: activation.expiresAt,
            settledAt: activation.settledAt,
            outcome: activation.outcome
        },
        recovery: null
    };
}

export function toBrowserTabEnrollmentView(entry: BrowserTabEnrollment): BrowserTabEnrollmentView {
    return {
        enrollmentId: entry.id,
        status: entry.status,
        browserConversationId: entry.browserConversationId,
        conversationKey: entry.conversationKey,
        role: entry.role,
        createdAt: entry.createdAt,
        verifiedAt: entry.verifiedAt,
        revokedAt: entry.revokedAt,
        revokedReason: entry.revokedReason,
        inFlightDispatchId: entry.inFlight?.dispatchId ?? null,
        lastDecision: entry.observation,
        origin: entry.activation ? "goal_request" : "operator",
        activation: entry.activation && {
            state: entry.activation.state,
            requestedAt: entry.activation.requestedAt,
            expiresAt: entry.activation.expiresAt,
            settledAt: entry.activation.settledAt,
            outcome: entry.activation.outcome
        },
        recovery: entry.recovery
    };
}
