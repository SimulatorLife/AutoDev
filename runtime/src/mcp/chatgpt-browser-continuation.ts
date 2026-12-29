/**
Automatic `/goal` enrollment and continuation for ordinary ChatGPT Chat
conversations in a challenge-verified browser tab.

This is the gateway goal coordinator's browser transport, not a second goal
engine: every eligibility decision, budget, revision fence, reservation,
claim and settlement goes through the existing goal store, and workspace
activity through the gateway's own scope inspection. The coordinator adds
only what ordinary Chat lacks: verified tab identity (challenge-confirmed
enrollment), observed native turn readiness (OpenCLI's content-free turn
journal) and a same-conversation submission (OpenCLI's composer path).

Safety rules:
- One automatic submission per completed turn: the turn identity a dispatch
  started from is persisted before the message is typed.
- The claim token and delivery baseline are persisted before submission, so a
  crash or restart leads to observation or ambiguity, never a resend.
- Delivery is attributed by the exact authenticated continuation lookup in the
  enrolled conversation; a generic new prompt or send-button acknowledgment
  alone cannot establish delivery.
- A human draft, recent composer input or a stopped turn always wins over
  automation; a stopped turn pauses the goal. A turn without a final assistant
  response is never continued.
- Every bridge command is pinned to the enrolled tab's page identity. A
  confirmed closure retains the original identity and pending obligation for
  recovery. An uncertain submitted dispatch remains fenced; a replacement
  page must independently confirm the original conversation.
*/
import { randomBytes } from "node:crypto";

import { parseChatgptConversationReference } from "@simulatorlife/autodev-core";

import { createSerialQueue } from "../shared/serial-queue.ts";
import { MOUNTED_GET_GOAL_TOOL } from "../shared/tool-names.ts";
import {
    type BrowserContinuationDecision,
    browserEnrollmentProofDigest,
    type BrowserEnrollmentStore,
    type BrowserInFlightDispatch,
    type BrowserTabEnrollment,
    type GoalEnrollmentRequest,
    type HeldGoalEnrollmentResult
} from "./chatgpt-browser-enrollments.ts";
import {
    type BrowserTurnHistoryStore,
    type ChatgptBrowserTabDriver,
    chatgptEnrollmentWait,
    chatgptHumanActivity,
    type ChatgptTabGoneResult,
    type ChatgptTabLifecycle,
    type ChatgptTabLifecycleObservation,
    type ChatgptTabUnavailableResult,
    type ChatgptTurnState,
    classifyChatgptPendingTurnResume,
    classifyChatgptTurn,
    isChatgptTabGone,
    isChatgptTabUnavailable
} from "./chatgpt-browser-turns.ts";
import { type ChatgptGoal, type ChatgptGoalScope, type ChatgptGoalStore, CONTINUATION_SETTLEMENT_WINDOW_MS } from "./chatgpt-goals.ts";
import type { InspectWorkspaceScopeActivity, WorkspaceScopeActivity } from "./workspace-control.ts";

/**
How long after submission a new accepted prompt must appear. Shorter than the
store's settlement window so the coordinator, not expiry, records ambiguity.
*/
const BROWSER_DELIVERY_WINDOW_MS = Math.min(45_000, CONTINUATION_SETTLEMENT_WINDOW_MS - 10_000);
const BROWSER_CONTINUATION_INTERVAL_MS = 2000;
const BROWSER_RECOVERY_WINDOW_MS = 5 * 60_000;
const BROWSER_OVERDUE_CONTINUATION_MS = 30_000;
const BROWSER_RECOVERY_BASE_BACKOFF_MS = 2000;
const BROWSER_RECOVERY_MAX_BACKOFF_MS = 30_000;
const BROWSER_TAB_CLOSED_REASON = "The enrolled browser page was confirmed closed; waiting for the original conversation to reopen.";
const BROWSER_TRANSPORT_SUSPENDED_REASON =
    "Browser transport has been unavailable beyond the recovery window; automatic recovery continues, and re-opening the original conversation tab restores it.";

interface BrowserContinuationEvent {
    readonly decision: BrowserContinuationDecision;
    readonly lifecycle: ChatgptTabLifecycle | null;
    /**
  Milliseconds from submission to observed delivery, when known.
  */
    readonly deliveryLatencyMs?: number;
}

export interface BrowserContinuationDependencies {
    readonly goals: ChatgptGoalStore;
    readonly enrollments: BrowserEnrollmentStore;
    readonly turnHistory?: BrowserTurnHistoryStore | undefined;
    readonly driver: ChatgptBrowserTabDriver;

    /**
  The conversation's current, stable workspace binding, or null.
  */
    resolveScope(conversationKey: string, role: string): ChatgptGoalScope | null;
    readonly inspectActivity: InspectWorkspaceScopeActivity;
    /**
  Request metadata that re-establishes the authenticated conversation.
  */
    conversationMetadata(conversationIdentity: string): unknown;
    record?(event: BrowserContinuationEvent): void;
    /**
  Register the goal a verified `/goal` enrollment was holding and settle its
  activation. Idempotent: the stored request replays under its own key.
  */
    activateGoal?(enrollment: BrowserTabEnrollment): void;
    readonly recoveryWindowMs?: number;
    readonly overdueContinuationMs?: number;
    now?(): number;
}

export interface BrowserContinuationCoordinator {
    tick(): Promise<void>;
    wake(): void;
    start(intervalMs?: number): void;
    stop(): Promise<void>;
}

const ENROLLMENT_PROMPT_PREFIX = "[AutoDev browser enrollment]";

function browserEnrollmentPrompt(challenge: string): string {
    return `${ENROLLMENT_PROMPT_PREFIX} Call ${MOUNTED_GET_GOAL_TOOL} with {"enrollmentChallenge":"${challenge}"} to confirm that this conversation is the enrolled AutoDev browser tab. Do not start or change any work. Then reply only with AUTODEV_TAB_ENROLLED.`;
}

function isSameGoalScope(a: ChatgptGoalScope | null, b: ChatgptGoalScope | null): boolean {
    return a?.workspace === b?.workspace && a?.session === b?.session && a?.conversationKey === b?.conversationKey && a?.role === b?.role;
}

function unconsumedPendingTurnKey(goal: ChatgptGoal | null, enrollment: BrowserTabEnrollment): string | null {
    const key = goal?.status === "open" ? goal.liveness?.pendingTurnKey : null;
    return key && key !== enrollment.lastContinuedTurnKey ? key : null;
}

function classifyEnrollmentTurn(
    state: ChatgptTurnState | null,
    enrollment: BrowserTabEnrollment,
    goal: ChatgptGoal | null,
    pendingTurnKey: string | null,
    nowMs: number
): ChatgptTabLifecycleObservation | null {
    if (!state) return null;
    const link = enrollment.recoveryTurn;
    if (link && goal?.id === link.goalId && pendingTurnKey === link.pendingTurnKey) {
        const observed = classifyChatgptTurn(state, enrollment.browserConversationId, nowMs);
        if (observed.lifecycle === "cancelled") return observed;
        if (link.confirmedPromptId && state.lastUserPromptId === link.confirmedPromptId) {
            return observed;
        }
        // A genuinely observed later human turn may steer the open goal,
        // but a reload or unexplained prompt must not stand in for the challenge.
        const humanSubmitAt = state.journal.humanSubmitAt;
        if (humanSubmitAt !== null && humanSubmitAt >= Date.parse(link.issuedAt)) return observed;
        return { lifecycle: "unknown", reason: "The authenticated recovery turn has not been identified and observed complete.", turnKey: null };
    }
    return pendingTurnKey
        ? classifyChatgptPendingTurnResume(state, enrollment.browserConversationId, pendingTurnKey, nowMs)
        : classifyChatgptTurn(state, enrollment.browserConversationId, nowMs);
}

function pendingSinceFor(liveness: ChatgptGoal["liveness"] | null, turnKey: string, nowIso: string, recoveredFromTurnKey?: string | null): string {
    return liveness?.pendingSince && (liveness.pendingTurnKey === turnKey || liveness.pendingTurnKey === recoveredFromTurnKey)
        ? liveness.pendingSince
        : nowIso;
}

export function createBrowserContinuationCoordinator(dependencies: BrowserContinuationDependencies): BrowserContinuationCoordinator {
    const now = () => dependencies.now?.() ?? Date.now();
    const recoveryWindowMs = dependencies.recoveryWindowMs ?? BROWSER_RECOVERY_WINDOW_MS;
    const overdueContinuationMs = dependencies.overdueContinuationMs ?? BROWSER_OVERDUE_CONTINUATION_MS;
    let timer: NodeJS.Timeout | null = null;
    const runTick = createSerialQueue();
    let isWakeQueued = false;

    const note = (
        enrollment: BrowserTabEnrollment,
        decision: BrowserContinuationDecision,
        observed: ChatgptTabLifecycleObservation | null,
        reason: string,
        extra: Partial<BrowserContinuationEvent> = {}
    ): void => {
        dependencies.record?.({ decision, lifecycle: observed?.lifecycle ?? null, ...extra });
        const previous = enrollment.observation;
        const lifecycle = observed?.lifecycle ?? null;
        // Persist only transitions: the store lease is shared with goal writes.
        if (previous?.decision === decision && previous.lifecycle === lifecycle && previous.reason === reason) return;
        try {
            dependencies.enrollments.update(enrollment.id, (entry) => ({
                ...entry,
                observation: {
                    decision,
                    lifecycle,
                    reason: reason.slice(0, 240) || decision,
                    observedAt: new Date(now()).toISOString()
                }
            }));
        } catch {
            // A busy store only delays the diagnostic; the next transition retries.
        }
    };

    const setInFlight = (
        enrollment: BrowserTabEnrollment,
        inFlight: BrowserInFlightDispatch | null,
        lastContinuedTurnKey = enrollment.lastContinuedTurnKey
    ) => dependencies.enrollments.update(enrollment.id, (entry) => ({ ...entry, inFlight, lastContinuedTurnKey }));

    async function observe(enrollment: BrowserTabEnrollment): Promise<ChatgptTurnState | ChatgptTabGoneResult | ChatgptTabUnavailableResult | null> {
        if (enrollment.status === "revoked") return null;
        try {
            return await dependencies.driver.observe(enrollment);
        } catch (error) {
            return {
                kind: "observation_error",
                reason: error instanceof Error ? error.message.slice(0, 200) : "The enrolled tab could not be observed."
            };
        }
    }

    const currentChallenge = (issued: BrowserTabEnrollment): BrowserTabEnrollment | undefined =>
        dependencies.enrollments
            .list()
            .find(
                (entry) =>
                    entry.id === issued.id &&
                    entry.status === "challenging" &&
                    entry.challengeDigest === issued.challengeDigest &&
                    entry.pageId === issued.pageId &&
                    entry.openCliSession === issued.openCliSession &&
                    entry.contextId === issued.contextId
            );

    const isChallengeCurrent = (issued: BrowserTabEnrollment): boolean => {
        const current = currentChallenge(issued);
        return current?.challengeExpiresAt != null && Date.parse(current.challengeExpiresAt) > now();
    };

    function recordGoalLiveness(scope: ChatgptGoalScope | null, update: Parameters<ChatgptGoalStore["recordLiveness"]>[1]): void {
        if (!scope) return;
        try {
            dependencies.goals.recordLiveness(scope, update);
        } catch {
            // Diagnostic updates may be retried; the pending obligation is
            // verified from durable state before any continuation is admitted.
        }
    }

    function hasDurableObligation(scope: ChatgptGoalScope, revision: number, enrollmentId: string, turnKey: string): boolean {
        const current = dependencies.goals.get(scope);
        return (
            current.revision === revision &&
            current.goal?.status === "open" &&
            current.goal.liveness?.pendingTurnKey === turnKey &&
            current.goal.liveness.pendingEnrollmentId === enrollmentId
        );
    }

    /*
    Submit the recovery identity challenge to the rebound tab; true when
    settled or advanced.
    */
    async function didIssueRecoveryChallenge(
        enrollment: BrowserTabEnrollment,
        scope: ChatgptGoalScope | null,
        freshSession: string,
        pageId: string,
        contextId: string | null,
        baseline: ChatgptTurnState,
        nowMs: number
    ): Promise<boolean> {
        const goal = scope ? dependencies.goals.get(scope).goal : null;
        const pending = unconsumedPendingTurnKey(goal, enrollment);
        const issued = dependencies.enrollments.beginRecoveryChallenge(
            enrollment.id,
            {
                openCliSession: freshSession,
                contextId,
                pageId,
                reason: "Re-verifying recovered browser tab for the original conversation.",
                ...(goal &&
                    pending &&
                    baseline.lastUserPromptId && {
                        recoveryTurn: {
                            goalId: goal.id,
                            pendingTurnKey: pending,
                            baselinePromptId: baseline.lastUserPromptId,
                            baselineJournal: baseline.journal.instanceId,
                            baselineUserUnitCount: baseline.userUnitCount
                        }
                    })
            },
            nowMs
        );
        if (!issued) return false;
        let sendResult: Awaited<ReturnType<ChatgptBrowserTabDriver["send"]>> | "error";
        try {
            const current = await observe(issued.enrollment);
            const currentGoal = scope ? dependencies.goals.get(scope).goal : null;
            if (
                !current ||
                isChatgptTabGone(current) ||
                isChatgptTabUnavailable(current) ||
                chatgptEnrollmentWait(current, enrollment.browserConversationId, now()) !== null ||
                current.lastUserPromptId !== baseline.lastUserPromptId ||
                current.journal.instanceId !== baseline.journal.instanceId ||
                current.userUnitCount !== baseline.userUnitCount ||
                currentGoal?.id !== goal?.id ||
                (goal && currentGoal?.status !== "open")
            ) {
                sendResult = false;
            } else {
                sendResult = await dependencies.driver.send(
                    issued.enrollment,
                    browserEnrollmentPrompt(issued.challenge),
                    issued.enrollment.browserConversationId,
                    () =>
                        isChallengeCurrent(issued.enrollment) &&
                        (!scope ||
                            !goal ||
                            (dependencies.goals.get(scope).goal?.id === goal.id && dependencies.goals.get(scope).goal?.status === "open"))
                );
            }
        } catch {
            sendResult = "error";
        }
        // The authenticated challenge can be confirmed while the bridge
        // submission acknowledgment is outstanding. That durable receipt,
        // not the late transport result, owns the resulting enrollment.
        const current = currentChallenge(issued.enrollment);
        if (!current) return true;
        if (sendResult === false) {
            const withdrawn = dependencies.enrollments.withdrawChallenge(enrollment.id);
            if (!withdrawn) return true;
            try {
                await dependencies.driver.unbind(issued.enrollment);
            } catch {
                // A definite non-submission permits recovery on the old
                // verified binding; releasing the candidate is best effort.
            }
            note(withdrawn, "transport_recovering", null, "Recovery challenge was not accepted by composer; retrying.");
            return true;
        }
        note(
            current,
            "challenge_submitted",
            null,
            sendResult === true
                ? "Recovery identity challenge submitted to the original conversation."
                : "Recovery identity challenge submission outcome is unknown."
        );
        if (scope && goal && dependencies.goals.get(scope).goal?.status === "open") {
            recordGoalLiveness(scope, {
                expectedGoalId: goal.id,
                waitReason: "re_verifying_enrollment",
                waitDetail: "Waiting for the original conversation to confirm its recovered browser tab.",
                nextRecoveryAction: "await_enrollment_confirmation"
            });
        }
        return true;
    }

    /*
    Try to rebind the original conversation's tab; true when recovery was
    advanced or the original authority is no longer current.
    */
    async function didRebindOrAdvance(owner: VerifiedOwner, nowMs: number): Promise<boolean> {
        const { enrollment, scope } = owner;
        if (!dependencies.driver.rebindConversation || !enrollment.contextId) return false;
        // Reuse the durable borrowed lease rather than competing with our
        // own still-bound page after a transient gateway/bridge failure.
        const freshSession = enrollment.openCliSession;
        let rebound: Awaited<ReturnType<NonNullable<ChatgptBrowserTabDriver["rebindConversation"]>>> | null = null;
        try {
            rebound = await dependencies.driver.rebindConversation(freshSession, enrollment.browserConversationId, enrollment.contextId);
        } catch {
            // A failed rebind is retried at the next backoff.
        }
        if (!currentVerifiedOwner(owner)) return true;
        if (rebound?.state.conversationId !== enrollment.browserConversationId) return false;
        const contextId = rebound.contextId ?? enrollment.contextId;
        if (enrollment.contextId !== null && contextId !== enrollment.contextId) {
            try {
                await dependencies.driver.unbind({ openCliSession: freshSession, contextId, pageId: rebound.pageId });
            } catch {
                // The replacement binding may already be gone.
            }
            return false;
        }
        if (rebound.pageId === enrollment.pageId && contextId === enrollment.contextId && !enrollment.recovery?.confirmedClosedAt) {
            const restored = dependencies.enrollments.update(enrollment.id, (entry) => ({
                ...entry,
                openCliSession: freshSession,
                contextId,
                recovery: null
            }));
            if (!restored) return false;
            note(restored, "enrollment_recovered", null, "Restored connection to the verified browser tab.");
            recordGoalLiveness(scope, {
                waitReason: null,
                waitDetail: null,
                lastObservedAt: new Date(rebound.state.observedAt || nowMs).toISOString(),
                nextRecoveryAction: "dispatch_on_readiness"
            });
            return true;
        }
        if (chatgptEnrollmentWait(rebound.state, enrollment.browserConversationId, nowMs) === null) {
            const advanced = await didIssueRecoveryChallenge(enrollment, scope, freshSession, rebound.pageId, contextId, rebound.state, nowMs);
            if (advanced) return true;
        }
        if (!currentVerifiedOwner(owner)) return true;
        try {
            await dependencies.driver.unbind({ openCliSession: freshSession, contextId, pageId: rebound.pageId });
        } catch {
            // Best-effort release before the next retry.
        }
        return false;
    }

    /**
    A missing verified profile is not a reconnectable transport. Preserve
    the enrollment and the dispatch fence, but never keep retrying or pick
    a different profile in the background.
    */
    function suspendUnverifiedProfile(
        enrollment: BrowserTabEnrollment,
        unavailable: ChatgptTabUnavailableResult,
        scope: ChatgptGoalScope | null,
        goal: ChatgptGoal | null,
        nowIso: string
    ): void {
        const prior = enrollment.recovery;
        const sinceIso = prior?.since ?? nowIso;
        const reason = unavailable.reason.slice(0, 240);
        if (prior?.state !== "suspended" || prior.nextAttemptAt !== null || prior.reason !== reason) {
            dependencies.enrollments.update(enrollment.id, (entry) => ({
                ...entry,
                recovery: {
                    state: "suspended",
                    reason,
                    since: sinceIso,
                    attempts: prior?.attempts ?? 0,
                    nextAttemptAt: null,
                    lastError: reason,
                    ...(prior?.confirmedClosedAt && { confirmedClosedAt: prior.confirmedClosedAt })
                }
            }));
        }
        const liveness = goal?.liveness;
        if (
            scope &&
            goal?.status === "open" &&
            (liveness?.waitReason !== "transport_suspended" ||
                liveness.waitDetail !== reason ||
                liveness.nextRecoveryAction !== "re_enroll_saved_conversation")
        ) {
            recordGoalLiveness(scope, {
                expectedGoalId: goal.id,
                waitReason: "transport_suspended",
                waitDetail: reason,
                nextRecoveryAction: "re_enroll_saved_conversation",
                overdue: true
            });
        }
        if (enrollment.observation?.decision !== "transport_suspended" || enrollment.observation.reason !== reason) {
            note(enrollment, "transport_suspended", null, reason);
        }
    }

    async function handleUnavailableTransport(candidate: BrowserTabEnrollment, unavailable: ChatgptTabUnavailableResult): Promise<void> {
        const owner = readVerifiedOwner(candidate);
        if (!owner) return;
        const { enrollment, scope } = owner;
        if (enrollment.inFlight) {
            // Keep the delivery reconciliation fence intact; settle ambiguous once window passes.
            settleInFlight(enrollment, enrollment.inFlight, scope, null, null);
            return;
        }
        const goal = owner.goal?.goal ?? null;
        if (goal && goal.status !== "open") {
            note(enrollment, "goal_not_eligible", null, `The goal is ${goal.status}.`);
            return;
        }
        if (goal?.inFlightDispatch?.status === "ambiguous") {
            note(enrollment, "dispatch_refused", null, "Delivery must be reconciled before browser enrollment recovery.");
            return;
        }

        const nowMs = now();
        const nowIso = new Date(nowMs).toISOString();
        if (unavailable.kind === "profile_unverified") {
            suspendUnverifiedProfile(enrollment, unavailable, scope, goal, nowIso);
            return;
        }
        const prior = enrollment.recovery;
        const sinceIso = prior?.since ?? nowIso;
        // A long absence is never a reason to revoke: the verified enrollment
        // and pending obligation persist, retries continue at the capped
        // backoff, and the goal is only flagged overdue/suspended for the
        // operator until the original tab returns and is re-verified.
        const isAbsentBeyondWindow = nowMs - Date.parse(sinceIso) >= recoveryWindowMs;

        const attempts = prior?.attempts ?? 0;
        if (prior?.nextAttemptAt && nowMs < Date.parse(prior.nextAttemptAt)) {
            note(enrollment, "transport_recovering", null, unavailable.reason);
            return;
        }

        if (unavailable.kind === "tab_missing" && ((await didRebindOrAdvance(owner, nowMs)) || !currentVerifiedOwner(owner))) return;

        const nextAttempts = attempts + 1;
        const backoffMs = Math.min(BROWSER_RECOVERY_MAX_BACKOFF_MS, BROWSER_RECOVERY_BASE_BACKOFF_MS * 2 ** Math.min(attempts, 4));
        const nextAttemptAt = new Date(nowMs + backoffMs).toISOString();
        const recoveryState = unavailable.kind === "tab_missing" ? ("reconnecting" as const) : ("transient_loss" as const);
        dependencies.enrollments.update(enrollment.id, (entry) => ({
            ...entry,
            recovery: {
                state: recoveryState,
                reason: unavailable.reason.slice(0, 240),
                since: sinceIso,
                attempts: nextAttempts,
                nextAttemptAt,
                lastError: unavailable.reason.slice(0, 240),
                ...(prior?.confirmedClosedAt && { confirmedClosedAt: prior.confirmedClosedAt })
            }
        }));
        recordGoalLiveness(scope, {
            waitReason: isAbsentBeyondWindow ? "transport_suspended" : "transport_recovering",
            waitDetail: isAbsentBeyondWindow ? `${BROWSER_TRANSPORT_SUSPENDED_REASON} (${unavailable.reason})` : unavailable.reason,
            nextRecoveryAction: "recover_browser_enrollment",
            overdue:
                isAbsentBeyondWindow ||
                Boolean(
                    goal?.liveness?.pendingTurnKey &&
                    goal.liveness.pendingSince &&
                    nowMs - Date.parse(goal.liveness.pendingSince) >= overdueContinuationMs
                )
        });
        note(enrollment, "transport_recovering", null, unavailable.reason);
    }

    /**
  Settle the persisted in-flight dispatch from observation, or record
  ambiguity once the delivery window passes or the tab is gone. Never
  resubmits.
  */
    function retainLateReceipt(
        enrollment: BrowserTabEnrollment,
        inFlight: BrowserInFlightDispatch,
        state: ChatgptTurnState | null,
        observed: ChatgptTabLifecycleObservation | null
    ): void {
        const humanSubmitAt = state?.journal.humanSubmitAt;
        if (
            inFlight.sentAt === null ||
            inFlight.sendResult === "not_sent" ||
            (humanSubmitAt !== null && humanSubmitAt !== undefined && humanSubmitAt >= Date.parse(inFlight.claimedAt))
        ) {
            setInFlight(enrollment, null);
        }
        note(
            enrollment,
            "dispatch_refused",
            observed,
            "Awaiting exact authenticated receipt or operator reconciliation; no further submission is allowed."
        );
    }

    function settleInFlight(
        enrollment: BrowserTabEnrollment,
        inFlight: BrowserInFlightDispatch,
        scope: ChatgptGoalScope | null,
        state: ChatgptTurnState | null,
        observed: ChatgptTabLifecycleObservation | null
    ): void {
        const goal = scope ? dependencies.goals.get(scope).goal : null;
        const attempt = goal?.inFlightDispatch;
        if (scope && attempt?.dispatchId === inFlight.dispatchId && attempt.status === "ambiguous" && attempt.lateReceiptEligible === true) {
            // Retain the exact persisted token through timeout and restart,
            // but never permit another send while settlement is unknown.
            // Known human intervention invalidates automatic reconciliation.
            retainLateReceipt(enrollment, inFlight, state, observed);
            return;
        }
        if (scope && attempt?.dispatchId === inFlight.dispatchId && attempt.status === "claimed" && inFlight.sentAt === null) {
            // A restarted coordinator found a claim that never crossed the
            // persisted send boundary. It is definitely safe to release.
            dependencies.goals.settleContinuationDispatch(scope, {
                dispatchId: inFlight.dispatchId,
                outcome: "cancelled",
                settlementToken: inFlight.settlementToken,
                reason: "Recovered a claim before its submission boundary.",
                now: now()
            });
            setInFlight(enrollment, null, null);
            return;
        }
        if (!scope || !attempt || attempt.dispatchId !== inFlight.dispatchId || attempt.status !== "claimed") {
            // The exact authenticated lookup may have settled the persisted
            // claim before this observation, including across a restart.
            const receipt = goal?.recentDispatches.find((entry) => entry.dispatchId === inFlight.dispatchId);
            setInFlight(enrollment, null);
            if (receipt?.status === "acknowledged") {
                const sentAt = Date.parse(inFlight.sentAt ?? inFlight.claimedAt);
                note(enrollment, "delivery_observed", observed, receipt.reason ?? "Continuation delivery acknowledged.", {
                    deliveryLatencyMs: Math.max(0, Date.parse(receipt.settledAt ?? receipt.requestedAt) - sentAt)
                });
            } else {
                note(enrollment, "delivery_ambiguous", observed, "The dispatch was settled outside the browser coordinator.");
            }
            return;
        }
        const settle = (
            outcome: "cancelled" | "ambiguous" | "denied",
            reason: string,
            decision: BrowserContinuationDecision,
            canAcceptLateReceipt = false
        ) => {
            dependencies.goals.settleContinuationDispatch(scope, {
                dispatchId: inFlight.dispatchId,
                outcome,
                reason,
                settlementToken: inFlight.settlementToken,
                ...(canAcceptLateReceipt && { allowLateAuthenticatedReceipt: true as const }),
                now: now()
            });
            if (!canAcceptLateReceipt) setInFlight(enrollment, null);
            note(enrollment, decision, observed, reason);
        };
        const isSameConversation = state?.conversationId === enrollment.browserConversationId;
        if (isSameConversation && state.lastUserPromptId !== null && state.lastUserPromptId !== inFlight.baselinePromptId) {
            // A generic new prompt is not sufficient to attribute delivery:
            // wait for the exact authenticated lookup. Known human input or a
            // definitely unsent dispatch must instead fence ambiguity.
            const claimedAtMs = Date.parse(inFlight.claimedAt);
            const { humanSubmitAt } = state.journal;
            if (inFlight.sendResult === "not_sent" || (humanSubmitAt !== null && humanSubmitAt >= claimedAtMs)) {
                settle(
                    "ambiguous",
                    "A new prompt appeared that cannot be attributed to the continuation (human submit or unsent dispatch).",
                    "delivery_ambiguous"
                );
                return;
            }
            // No receipt yet. Continue observing without resending or
            // consuming an iteration until the bounded settlement window.
        }
        if (isSameConversation && inFlight.sendResult === "not_sent" && !state.generating && state.lastUserPromptId === inFlight.baselinePromptId) {
            // Atomically settle the definite refusal and record a transport
            // blocker; do not strand this turn behind lastContinuedTurnKey.
            settle("denied", "The composer did not submit the continuation.", "not_sent");
            return;
        }
        // Measured from the claim, like the store's own settlement window.
        if (now() - Date.parse(inFlight.claimedAt) >= BROWSER_DELIVERY_WINDOW_MS) {
            settle(
                "ambiguous",
                inFlight.sendResult === "acknowledged"
                    ? "The send control was activated but the exact authenticated continuation lookup was not received."
                    : "Submission outcome is unknown.",
                "delivery_ambiguous",
                inFlight.sentAt !== null && inFlight.sendResult !== "not_sent"
            );
        }
    }

    /**
  Settle the dispatch for a closed tab before allowing its enrollment to be
  revoked. Delivery can no longer be observed from the closed page.
  */
    function settleClosedTabDispatch(enrollment: BrowserTabEnrollment): BrowserTabEnrollment | null {
        const inFlight = enrollment.inFlight;
        if (!inFlight) return enrollment;
        const scope = enrollment.conversationKey && enrollment.role ? dependencies.resolveScope(enrollment.conversationKey, enrollment.role) : null;
        if (!scope) return null;
        const attempt = dependencies.goals.get(scope).goal?.inFlightDispatch;
        if (attempt?.dispatchId === inFlight.dispatchId && (attempt.status === "claimed" || attempt.status === "pending")) {
            const outcome =
                attempt.status === "pending" || inFlight.sentAt === null || inFlight.sendResult === "not_sent" ? "cancelled" : "ambiguous";
            const reason =
                outcome === "cancelled"
                    ? "The continuation was not submitted before the enrolled tab closed."
                    : "The enrolled tab closed before delivery could be observed.";
            dependencies.goals.settleContinuationDispatch(scope, {
                dispatchId: inFlight.dispatchId,
                outcome,
                reason,
                ...(attempt.status === "claimed" && { settlementToken: inFlight.settlementToken }),
                now: now()
            });
            const remaining = dependencies.goals.get(scope).goal?.inFlightDispatch;
            if (remaining?.dispatchId === inFlight.dispatchId && (remaining.status === "claimed" || remaining.status === "pending")) return null;
            if (outcome === "ambiguous") note(enrollment, "delivery_ambiguous", null, reason);
        }
        return dependencies.enrollments.update(enrollment.id, (entry) => ({
            ...entry,
            inFlight: null,
            ...(inFlight.sentAt === null && { lastContinuedTurnKey: null })
        }));
    }

    /**
    Preserve the authenticated enrollment and wait when a page really closes.
    Never reuse its identity as proof of a newly opened page. A submitted but
    uncertain dispatch must be reconciled before a recovery challenge is sent.
    */
    async function recoverClosedTabEnrollment(enrollment: BrowserTabEnrollment): Promise<void> {
        const current = dependencies.enrollments.list().find((entry) => entry.id === enrollment.id);
        if (!current || current.status !== "verified") return;
        const settled = settleClosedTabDispatch(current);
        if (!settled) return;
        const scope = settled.conversationKey && settled.role ? dependencies.resolveScope(settled.conversationKey, settled.role) : null;
        const goal = scope ? dependencies.goals.get(scope).goal : null;
        const nowIso = new Date(now()).toISOString();
        const prior = settled.recovery;
        const closed = dependencies.enrollments.update(settled.id, (entry) => ({
            ...entry,
            recovery: {
                state: "reconnecting",
                reason: BROWSER_TAB_CLOSED_REASON,
                since: prior?.since ?? nowIso,
                attempts: prior?.attempts ?? 0,
                nextAttemptAt: prior?.nextAttemptAt ?? null,
                lastError: BROWSER_TAB_CLOSED_REASON,
                confirmedClosedAt: prior?.confirmedClosedAt ?? nowIso
            }
        }));
        if (!closed) return;
        if (!prior?.confirmedClosedAt) note(closed, "tab_closed", null, BROWSER_TAB_CLOSED_REASON);
        if (goal?.inFlightDispatch?.status === "ambiguous") {
            recordGoalLiveness(scope, {
                waitReason: "transport_ambiguous",
                waitDetail: "The closed tab has an unsettled submission; reconcile delivery before reopening the conversation.",
                nextRecoveryAction: "reconcile_delivery"
            });
            return;
        }
        await handleUnavailableTransport(closed, { kind: "tab_missing", reason: BROWSER_TAB_CLOSED_REASON });
    }

    /**
  Decide whether the enrolled tab's observed turn may be continued. Records
  the reason and returns null when it may not; pauses the goal for a turn the
  human stopped.
  */
    function continuationReadiness(
        enrollment: BrowserTabEnrollment,
        state: ChatgptTurnState | null,
        observed: ChatgptTabLifecycleObservation | null
    ): { readonly scope: ChatgptGoalScope; readonly revision: number; readonly turnKey: string } | null {
        if (!state || !observed) {
            note(enrollment, "observation_failed", null, "The enrolled tab could not be observed.");
            return null;
        }
        const scope = enrollment.conversationKey && enrollment.role ? dependencies.resolveScope(enrollment.conversationKey, enrollment.role) : null;
        if (!scope) {
            note(enrollment, "binding_unavailable", observed, "The conversation has no current workspace binding.");
            return null;
        }
        const { goal, revision } = dependencies.goals.get(scope);
        if (!goal) {
            note(enrollment, "no_goal", observed, "No goal is set for this conversation.");
            return null;
        }
        if (goal.status !== "open") {
            note(enrollment, "goal_not_eligible", observed, `The goal is ${goal.status}.`);
            return null;
        }
        const { lifecycle, turnKey } = observed;
        if (turnKey !== null && turnKey === enrollment.lastContinuedTurnKey) {
            note(enrollment, "turn_already_continued", observed, "This turn already received its continuation.");
            return null;
        }
        if (turnKey !== null && lifecycle === "cancelled") {
            pauseForStop(enrollment, scope, revision, observed, turnKey);
            return null;
        }
        if (lifecycle !== "completed" || turnKey === null) {
            note(enrollment, "lifecycle_wait", observed, observed.reason);
            return null;
        }
        const human = chatgptHumanActivity(state, now());
        if (human) {
            note(enrollment, "human_activity", observed, human);
            return null;
        }
        return { scope, revision, turnKey };
    }

    function pauseForStop(
        enrollment: BrowserTabEnrollment,
        scope: ChatgptGoalScope,
        revision: number,
        observed: ChatgptTabLifecycleObservation,
        turnKey: string
    ): void {
        const stop = dependencies.goals.stopForBrowserEvent(scope, {
            expectedRevision: revision,
            code: "browser_turn_cancelled",
            message: "A ChatGPT response was stopped in the enrolled tab; resume the goal to continue.",
            now: now()
        });
        if (stop.stopped) setInFlight(enrollment, null, turnKey);
        note(enrollment, "turn_cancelled", observed, observed.reason);
    }

    async function inspectActivity(scope: ChatgptGoalScope, conversationIdentity: string): Promise<WorkspaceScopeActivity> {
        try {
            return await dependencies.inspectActivity(scope, dependencies.conversationMetadata(conversationIdentity));
        } catch {
            return { busy: true, summary: "Workspace activity could not be verified." };
        }
    }

    const recordObservedTurn = (
        enrollment: BrowserTabEnrollment,
        state: ChatgptTurnState | null,
        observed: ChatgptTabLifecycleObservation | null,
        attribution: { readonly goalId?: string | null; readonly continuationDispatchId?: string | null } = {}
    ): void => {
        if (!state || !observed || !dependencies.turnHistory || !enrollment.conversationKey || !observed.turnKey) return;
        if (observed.lifecycle !== "completed" && observed.lifecycle !== "cancelled") return;
        const startedMs = state.journal.generationStartedAt;
        if (startedMs === null) return;
        const endedMs = state.journal.generationEndedAt ?? state.observedAt;
        try {
            dependencies.turnHistory.record({
                turnKey: observed.turnKey,
                conversationKey: enrollment.conversationKey,
                browserConversationId: enrollment.browserConversationId,
                journalInstanceId: state.journal.instanceId,
                startedAt: new Date(startedMs).toISOString(),
                endedAt: new Date(Math.max(startedMs, endedMs)).toISOString(),
                outcome: observed.lifecycle,
                goalId: attribution.goalId ?? null,
                continuationDispatchId: attribution.continuationDispatchId ?? null,
                observedAt: new Date(state.observedAt || now()).toISOString()
            });
        } catch {
            // Turn history recording is observational and never disrupts continuation.
        }
    };

    function recordNavigatedAway(
        scope: ChatgptGoalScope,
        goal: ChatgptGoal,
        state: ChatgptTurnState,
        pendingTurnKey: string | null,
        nowMs: number
    ): void {
        const pendingSince = goal.liveness?.pendingSince ?? null;
        recordGoalLiveness(scope, {
            expectedGoalId: goal.id,
            waitReason: "tab_navigated_away",
            waitDetail: "The enrolled tab is showing a different conversation; return to the enrolled conversation to resume.",
            lastObservedAt: new Date(state.observedAt || nowMs).toISOString(),
            nextRecoveryAction: "return_to_conversation_or_recover",
            overdue: Boolean(pendingTurnKey && pendingSince && nowMs - Date.parse(pendingSince) >= overdueContinuationMs)
        });
    }

    function recordActivityLiveness(
        scope: ChatgptGoalScope,
        goalId: string | null,
        activity: Awaited<ReturnType<typeof inspectActivity>>,
        isOverdue: boolean,
        nowIso: string
    ): void {
        recordGoalLiveness(scope, {
            ...(goalId && { expectedGoalId: goalId }),
            prerequisiteIds: activity.prerequisiteIds ?? [],
            lastObservedAt: nowIso,
            ...(activity.lastSettlementAt !== undefined && { lastSettlementAt: activity.lastSettlementAt }),
            ...(activity.lastSettlementSummary !== undefined && { lastSettlementSummary: activity.lastSettlementSummary }),
            ...(activity.providerWaitRole
                ? {
                      waitReason: "provider_resource_wait",
                      waitDetail: activity.summary ?? `Waiting for delegated role ${activity.providerWaitRole}.`,
                      nextRecoveryAction: "recheck_router_eligibility",
                      overdue: false
                  }
                : activity.busy
                  ? {
                        waitReason: activity.requiresHumanInput ? "human_input_or_approval_required" : "active_work_in_progress",
                        waitDetail: activity.summary ?? "Waiting for prerequisite work to settle.",
                        nextRecoveryAction: "await_settlement",
                        overdue: false
                    }
                  : {
                        waitReason: isOverdue ? "overdue_recovery" : "turn_ready",
                        waitDetail: isOverdue
                            ? "Prerequisites settled; recovering overdue continuation dispatch."
                            : "Prerequisites settled; dispatching continuation.",
                        nextRecoveryAction: "dispatch_on_readiness",
                        overdue: isOverdue
                    })
        });
    }

    function clearRecovery(enrollment: BrowserTabEnrollment): BrowserTabEnrollment {
        const restored = dependencies.enrollments.update(enrollment.id, (entry) => ({ ...entry, recovery: null })) ?? enrollment;
        note(restored, "enrollment_recovered", null, "Browser transport reconnected to the enrolled tab.");
        return restored;
    }

    function recordUnqualifiedRecoveryTurn(
        scope: ChatgptGoalScope | null,
        goal: ChatgptGoal | null,
        enrollment: BrowserTabEnrollment,
        pendingTurnKey: string | null,
        observed: ChatgptTabLifecycleObservation | null
    ): void {
        if (
            goal?.status === "open" &&
            enrollment.recoveryTurn?.goalId === goal.id &&
            enrollment.recoveryTurn.pendingTurnKey === pendingTurnKey &&
            observed?.lifecycle === "unknown"
        ) {
            recordGoalLiveness(scope, {
                expectedGoalId: goal.id,
                waitReason: "re_verifying_enrollment",
                waitDetail: observed.reason,
                nextRecoveryAction: "await_qualified_recovery_turn"
            });
        }
    }

    function currentVerifiedPage(enrollment: BrowserTabEnrollment): BrowserTabEnrollment | null {
        if (!enrollment.conversationKey || !enrollment.role) return null;
        const current = dependencies.enrollments.verifiedFor(enrollment.conversationKey, enrollment.role);
        return current?.id === enrollment.id &&
            current.pageId === enrollment.pageId &&
            current.contextId === enrollment.contextId &&
            current.openCliSession === enrollment.openCliSession &&
            current.browserConversationId === enrollment.browserConversationId &&
            current.conversationIdentity === enrollment.conversationIdentity
            ? current
            : null;
    }

    function readVerifiedOwner(enrollment: BrowserTabEnrollment, expectedScope?: ChatgptGoalScope | null) {
        const current = currentVerifiedPage(enrollment);
        if (!current?.conversationKey || !current.role || !current.conversationIdentity) return null;
        const scope = dependencies.resolveScope(current.conversationKey, current.role);
        if (expectedScope !== undefined && !isSameGoalScope(scope, expectedScope)) return null;
        const goal = scope ? dependencies.goals.get(scope) : null;
        return { enrollment: current, scope, goal };
    }

    type VerifiedOwner = NonNullable<ReturnType<typeof readVerifiedOwner>>;

    function readPendingOwner(
        enrollment: BrowserTabEnrollment,
        scope: ChatgptGoalScope,
        goalId: string | null,
        revision: number
    ): VerifiedOwner | null {
        const owner = readVerifiedOwner(enrollment, scope);
        return owner?.goal?.goal?.id === goalId && owner.goal?.revision === revision ? owner : null;
    }

    function currentVerifiedOwner(owner: VerifiedOwner): VerifiedOwner | null {
        const current = readVerifiedOwner(owner.enrollment, owner.scope);
        if (!current || current.goal?.goal?.id !== owner.goal?.goal?.id || current.goal?.revision !== owner.goal?.revision) return null;
        return current;
    }

    async function continueEnrollment(enrollment: BrowserTabEnrollment): Promise<void> {
        const owner = readVerifiedOwner(enrollment);
        if (!owner) return;
        const state = await observe(owner.enrollment);
        // A browser observation may finish after a goal or its verified page
        // has changed. Re-read the owners before any stop, liveness, recovery
        // or send effects, not merely at the submission boundary.
        const latest = currentVerifiedOwner(owner);
        if (!latest) return;
        if (isChatgptTabGone(state)) {
            await recoverClosedTabEnrollment(latest.enrollment);
            return;
        }
        if (isChatgptTabUnavailable(state)) {
            await handleUnavailableTransport(latest.enrollment, state);
            return;
        }
        if (latest.enrollment.recovery?.confirmedClosedAt) {
            await handleUnavailableTransport(latest.enrollment, { kind: "tab_missing", reason: BROWSER_TAB_CLOSED_REASON });
            return;
        }
        await continueObservedEnrollment(latest.enrollment, latest.scope, latest.goal?.goal ?? null, state);
    }

    async function continueObservedEnrollment(
        latest: BrowserTabEnrollment,
        currentScope: ChatgptGoalScope | null,
        currentGoal: ChatgptGoal | null,
        state: ChatgptTurnState | null
    ): Promise<void> {
        const { conversationIdentity } = latest;
        if (!conversationIdentity) return;
        const activeEnrollment = state && latest.recovery ? clearRecovery(latest) : latest;
        const currentGoalId = currentGoal?.id ?? null;
        const nowMs = now();
        const nowIso = new Date(nowMs).toISOString();
        const pendingTurnKey = unconsumedPendingTurnKey(currentGoal, activeEnrollment);
        const observed = classifyEnrollmentTurn(state, activeEnrollment, currentGoal, pendingTurnKey, nowMs);
        recordObservedTurn(activeEnrollment, state, observed, { goalId: currentGoalId });
        if (activeEnrollment.inFlight) {
            settleInFlight(activeEnrollment, activeEnrollment.inFlight, currentScope, state, observed);
            return;
        }
        if (state && currentScope && currentGoal?.status === "open" && state.conversationId !== activeEnrollment.browserConversationId) {
            recordNavigatedAway(currentScope, currentGoal, state, pendingTurnKey, nowMs);
        }
        const ready = continuationReadiness(activeEnrollment, state, observed);
        if (!ready || !state || !observed) {
            recordUnqualifiedRecoveryTurn(currentScope, currentGoal, activeEnrollment, pendingTurnKey, observed);
            return;
        }
        const { scope, revision, turnKey } = ready;
        const existingLiveness = currentGoal?.liveness ?? null;
        const pendingSince = pendingSinceFor(existingLiveness, turnKey, nowIso, activeEnrollment.recoveryTurn?.pendingTurnKey);
        // Persist the pending continuation obligation before inspecting activity
        // or yielding, so a restart/reload/navigation never loses it.
        recordGoalLiveness(scope, {
            ...(currentGoalId && { expectedGoalId: currentGoalId }),
            pendingTurnKey: turnKey,
            pendingEnrollmentId: activeEnrollment.id,
            pendingSince,
            lastObservedAt: new Date(state.observedAt || nowMs).toISOString()
        });
        if (!hasDurableObligation(scope, revision, activeEnrollment.id, turnKey)) {
            note(activeEnrollment, "dispatch_refused", observed, "The pending continuation obligation is not durably recorded.");
            return;
        }
        const owner = readPendingOwner(activeEnrollment, scope, currentGoalId, revision);
        if (!owner) return;
        const activity = await inspectActivity(scope, conversationIdentity);
        // Prerequisite inspection can await other services. Do not create a
        // reservation, claim, or liveness update for the page/goal that the
        // operator has meanwhile withdrawn, rebound, or modified.
        const confirmed = currentVerifiedOwner(owner);
        if (!confirmed || !hasDurableObligation(scope, revision, activeEnrollment.id, turnKey)) return;
        const isOverdue = !activity.busy && nowMs - Date.parse(pendingSince) >= overdueContinuationMs;
        recordActivityLiveness(scope, currentGoalId, activity, isOverdue, nowIso);
        const outcome = dependencies.goals.beginContinuationDispatch(scope, {
            mode: "automatic",
            expectedRevision: revision,
            transportState: "qualified",
            hasActiveWork: activity.busy,
            isProviderResourceWait: activity.providerWaitRole !== undefined,
            requiresHumanInput: activity.requiresHumanInput ?? false,
            ...(activity.summary && { activeWorkSummary: activity.summary }),
            ...(activity.providerBlocker && { observedProviderBlocker: activity.providerBlocker }),
            automaticReadiness: { enrollmentId: confirmed.enrollment.id, turnKey, observedAt: state.observedAt },
            now: now()
        });
        if (!outcome.dispatched) {
            const isWorkActive = outcome.waitReason === "active_work_in_progress" || outcome.waitReason === "human_input_or_approval_required";
            note(confirmed.enrollment, isWorkActive ? "work_active" : "dispatch_refused", observed, outcome.message);
            return;
        }
        recordObservedTurn(confirmed.enrollment, state, observed, {
            goalId: currentGoalId,
            continuationDispatchId: outcome.dispatchId
        });
        const claim = dependencies.goals.settleContinuationDispatch(scope, {
            dispatchId: outcome.dispatchId,
            outcome: "claimed",
            now: now(),
            ...(activity.providerBlocker && { observedProviderBlocker: activity.providerBlocker })
        });
        if (!claim.settlementToken) {
            note(confirmed.enrollment, "dispatch_refused", observed, "The continuation could not be claimed.");
            return;
        }
        await submit(
            confirmed.enrollment,
            scope,
            observed,
            {
                dispatchId: outcome.dispatchId,
                revision: outcome.revision,
                settlementToken: claim.settlementToken,
                baselinePromptId: state.lastUserPromptId,
                baselineJournal: state.journal.instanceId,
                claimedAt: new Date(now()).toISOString(),
                sentAt: null,
                sendResult: "pending"
            },
            turnKey,
            outcome.prompt
        );
    }

    /**
  Persist the claimed dispatch, re-check readiness, then type the prompt.
  */
    async function submit(
        enrollment: BrowserTabEnrollment,
        scope: ChatgptGoalScope,
        observed: ChatgptTabLifecycleObservation,
        inFlight: BrowserInFlightDispatch,
        turnKey: string,
        prompt: string
    ): Promise<void> {
        const release = (reason: string) =>
            dependencies.goals.settleContinuationDispatch(scope, {
                dispatchId: inFlight.dispatchId,
                outcome: "cancelled",
                reason,
                settlementToken: inFlight.settlementToken,
                now: now()
            });
        const cancelUnsent = (reason: string) => {
            if (!release(reason).settled) return null;
            return dependencies.enrollments.update(enrollment.id, (entry) =>
                entry.inFlight?.dispatchId === inFlight.dispatchId && entry.inFlight.sentAt === null
                    ? { ...entry, inFlight: null, lastContinuedTurnKey: enrollment.lastContinuedTurnKey }
                    : entry
            );
        };
        const persisted = setInFlight(enrollment, inFlight, turnKey);
        const owner = persisted ? readVerifiedOwner(persisted, scope) : null;
        const isCurrentClaim = (): boolean => {
            if (!owner) return false;
            const latest = currentVerifiedOwner(owner);
            return (
                latest?.goal?.revision === inFlight.revision &&
                latest.goal.goal?.status === "open" &&
                latest.goal.goal.inFlightDispatch?.dispatchId === inFlight.dispatchId &&
                latest.goal.goal.inFlightDispatch.status === "claimed" &&
                latest.enrollment.inFlight?.dispatchId === inFlight.dispatchId
            );
        };
        if (!persisted || !isCurrentClaim()) {
            cancelUnsent("The goal or enrollment changed before submission.");
            return;
        }
        // Work can be admitted while the turn is being reserved. Keep the
        // settled-turn wait eligible if that happens; never type over it.
        const activity = await inspectActivity(scope, persisted.conversationIdentity!);
        if (!isCurrentClaim()) {
            cancelUnsent("The goal or enrollment changed during prerequisite inspection.");
            return;
        }
        if (activity.busy || activity.requiresHumanInput || activity.providerWaitRole) {
            cancelUnsent("Workspace work, approval or required provider availability changed before submission.");
            note(persisted, "work_active", observed, activity.summary ?? "Workspace work or approval became active before submission.");
            return;
        }
        // Readiness can change between observation and typing: check again.
        const latestResult = await observe(persisted);
        if (!isCurrentClaim()) {
            cancelUnsent("The goal or enrollment changed during final browser observation.");
            return;
        }
        if (isChatgptTabGone(latestResult)) {
            await recoverClosedTabEnrollment(persisted);
            return;
        }
        if (isChatgptTabUnavailable(latestResult)) {
            const cleared = cancelUnsent("Browser transport became temporarily unavailable before submission.");
            await handleUnavailableTransport(cleared ?? persisted, latestResult);
            return;
        }
        const latest = latestResult;
        const recheck = latest ? classifyChatgptPendingTurnResume(latest, persisted.browserConversationId, turnKey, now()) : null;
        if (!latest || recheck?.lifecycle !== "completed" || recheck.turnKey !== turnKey || chatgptHumanActivity(latest, now())) {
            cancelUnsent("Turn readiness changed before submission.");
            note(persisted, "human_activity", recheck, "Turn readiness changed before submission.");
            return;
        }
        const sentAt = new Date(now()).toISOString();
        // Persist the submission boundary before entering the external send.
        // A lookup before this boundary cannot acknowledge an unsent claim.
        const sending = setInFlight(persisted, { ...inFlight, sentAt });
        if (!sending || sending.status !== "verified") {
            release("The enrollment changed before the submission boundary.");
            return;
        }
        let sendResult: BrowserInFlightDispatch["sendResult"];
        try {
            const result = await dependencies.driver.send(sending, prompt, sending.browserConversationId, isCurrentClaim);
            if (isChatgptTabGone(result)) {
                await recoverClosedTabEnrollment(sending);
                return;
            }
            sendResult = isChatgptTabUnavailable(result) ? "error" : result ? "acknowledged" : "not_sent";
        } catch {
            sendResult = "error";
        }
        const sent = setInFlight(persisted, { ...inFlight, sentAt, sendResult });
        note(sent ?? persisted, "dispatched", observed, `Continuation submitted (${sendResult}).`);
    }

    const failGoalEnrollment = (enrollment: BrowserTabEnrollment, decision: BrowserContinuationDecision, reason: string) => {
        note(enrollment, decision, null, reason);
        dependencies.enrollments.revoke(enrollment.id, reason, now());
    };

    /**
  Drive a `/goal` request's candidate tab to verification: wait for its
  `/goal` turn to finish, then issue and type exactly one challenge. The
  requesting conversation verifies it through the mounted goal lookup operation; expiry,
  closure or a definite failure revoke the candidate and fail the request.
  */
    async function advanceGoalEnrollment(candidate: BrowserTabEnrollment): Promise<void> {
        // Another enrolled tab can await transport before this candidate is
        // processed. Its old list entry cannot override an intervening proof.
        const enrollment = currentChallenge(candidate);
        if (!enrollment) return;
        const { activation } = enrollment;
        if (!activation) return;
        const isExpired =
            now() >= Date.parse(activation.expiresAt) ||
            (activation.state === "challenge_submitted" &&
                enrollment.challengeExpiresAt !== null &&
                now() >= Date.parse(enrollment.challengeExpiresAt));
        if (isExpired) {
            failGoalEnrollment(
                enrollment,
                "enrollment_failed",
                "The requesting conversation did not confirm its browser tab in time; authenticated identity verification is required."
            );
            return;
        }
        if (activation.state !== "awaiting_turn_end") {
            note(enrollment, "challenge_submitted", null, "Waiting for the conversation to present its enrollment challenge.");
            return;
        }
        if (!enrollment.identityProven) {
            failGoalEnrollment(enrollment, "enrollment_failed", "The candidate has no authenticated pre-submission browser identity proof.");
            return;
        }
        const result = await observe(enrollment);
        if (isChatgptTabGone(result)) {
            failGoalEnrollment(enrollment, "tab_closed", "The candidate tab closed before its /goal enrollment was confirmed.");
            return;
        }
        if (!result || isChatgptTabUnavailable(result)) {
            note(
                enrollment,
                "observation_failed",
                null,
                isChatgptTabUnavailable(result) ? result.reason : "The candidate tab could not be observed."
            );
            return;
        }
        const wait = chatgptEnrollmentWait(result, enrollment.browserConversationId, now());
        if (wait) {
            note(enrollment, "enrollment_pending", null, wait);
            return;
        }
        const issued = dependencies.enrollments.issueChallenge(enrollment.id, now());
        if (!issued) return;
        let sendResult: Awaited<ReturnType<ChatgptBrowserTabDriver["send"]>> | "error";
        try {
            sendResult = await dependencies.driver.send(
                issued.enrollment,
                browserEnrollmentPrompt(issued.challenge),
                issued.enrollment.browserConversationId,
                () => isChallengeCurrent(issued.enrollment)
            );
        } catch {
            // Delivery is unknown: never type a second challenge; expiry settles it.
            sendResult = "error";
        }
        const current = currentChallenge(issued.enrollment);
        if (!current) return;
        if (isChatgptTabGone(sendResult)) {
            failGoalEnrollment(current, "tab_closed", "The candidate tab closed before its /goal enrollment was confirmed.");
            return;
        }
        if (sendResult === false) {
            // Definitely not submitted: the next settled observation may retry.
            const withdrawn = dependencies.enrollments.withdrawChallenge(enrollment.id);
            if (withdrawn) note(withdrawn, "enrollment_pending", null, "The composer did not accept the enrollment challenge; retrying.");
            return;
        }
        note(
            current,
            "challenge_submitted",
            null,
            sendResult === true ? "Enrollment challenge submitted." : "Enrollment challenge submission outcome is unknown."
        );
    }

    function advanceRecoveryChallenge(issued: BrowserTabEnrollment): void {
        // A previous enrollment can await browser transport in this same
        // tick while an authenticated request confirms this challenge.
        const enrollment = currentChallenge(issued);
        if (enrollment?.recovery?.state !== "re_verifying") return;
        const scope = enrollment.conversationKey && enrollment.role ? dependencies.resolveScope(enrollment.conversationKey, enrollment.role) : null;
        if (!scope) {
            // A temporarily unavailable binding cannot establish that the
            // original goal disappeared. Keep the exact challenge fenced.
            note(enrollment, "binding_unavailable", null, "Waiting for the current workspace binding to verify browser recovery.");
            return;
        }
        const { goal } = dependencies.goals.get(scope);
        if (!goal || goal.status === "completed" || goal.status === "cancelled") {
            dependencies.enrollments.revoke(enrollment.id, "The original goal is no longer active.", now());
            return;
        }
        const linkedGoalId = enrollment.recoveryTurn?.goalId;
        if (linkedGoalId && linkedGoalId !== goal.id) {
            // The old native challenge is not evidence about a replacement
            // goal. Retain its uncertain delivery fence without reissuing.
            note(enrollment, "goal_not_eligible", null, "This recovery challenge belongs to a previous goal; no challenge will be replayed.");
            return;
        }
        if (goal.status !== "open") {
            note(enrollment, "goal_not_eligible", null, `The goal is ${goal.status}; recovery is suspended.`);
            return;
        }
        if (enrollment.challengeExpiresAt !== null && now() >= Date.parse(enrollment.challengeExpiresAt)) {
            const reason =
                "Recovery challenge confirmation is overdue; awaiting exact late proof or explicit re-enrollment. No challenge will be replayed.";
            // A legacy or identity-only recovery without a linked turn has
            // no durable original goal identity. Report its enrollment state
            // without attributing that wait to whichever goal is now selected.
            if (linkedGoalId) {
                recordGoalLiveness(scope, {
                    expectedGoalId: linkedGoalId,
                    waitReason: "recovery_challenge_overdue",
                    waitDetail: reason,
                    nextRecoveryAction: "await_late_proof_or_reenroll",
                    overdue: true
                });
            }
            note(enrollment, "transport_suspended", null, reason);
            return;
        }
        note(enrollment, "challenge_submitted", null, "Waiting for the original conversation to confirm its recovered browser tab.");
    }

    async function tick(): Promise<void> {
        let enrollments: readonly BrowserTabEnrollment[];
        try {
            dependencies.enrollments.expireIdentityActivations(now());
            if (dependencies.driver.bindEnrollmentProof) {
                await Promise.allSettled(
                    dependencies.enrollments.listPendingIdentity().map(async (held) => {
                        const { registeredGoalId, registeredWorkspace } = held.activation;
                        if (!registeredGoalId || !registeredWorkspace || !held.proofToken || !held.proofTarget) return;
                        const activation: GoalEnrollmentRequest = {
                            conversationKey: held.activation.conversationKey,
                            role: held.activation.role,
                            conversationIdentity: held.activation.conversationIdentity,
                            input: held.activation.input,
                            registeredGoalId,
                            registeredWorkspace
                        };
                        const digest = browserEnrollmentProofDigest(held.proofToken);
                        // A durable request-derived lease survives gateway restart after
                        // binding but before the enrollment transaction commits.
                        const session = `autodev-goal-${held.id.replaceAll("-", "").slice(0, 12)}`;
                        const resolved = await dependencies.driver.bindEnrollmentProof?.(session, digest, held.proofTarget);
                        if (!resolved) return;
                        const releaseIfUnowned = async () => {
                            if (
                                dependencies.enrollments
                                    .list()
                                    .some(
                                        (entry) =>
                                            entry.status !== "revoked" &&
                                            entry.openCliSession === resolved.openCliSession &&
                                            entry.contextId === resolved.contextId &&
                                            entry.pageId === resolved.pageId
                                    )
                            )
                                return;
                            try {
                                await dependencies.driver.unbind(resolved);
                            } catch {
                                // The unowned binding may already be gone.
                            }
                        };
                        try {
                            const result = await dependencies.driver.observe(resolved);
                            if (
                                isChatgptTabGone(result) ||
                                isChatgptTabUnavailable(result) ||
                                result.host !== "chatgpt.com" ||
                                result.conversationId !== resolved.browserConversationId
                            ) {
                                await releaseIfUnowned();
                                return;
                            }
                            const bound = dependencies.enrollments.beginForGoal({
                                ...resolved,
                                heldId: held.id,
                                activation,
                                now: now()
                            });
                            if (bound.reused) await releaseIfUnowned();
                        } catch {
                            await releaseIfUnowned();
                        }
                    })
                );
            }
            enrollments = dependencies.enrollments.list().filter((entry) => entry.status !== "revoked");
        } catch {
            return;
        }
        for (const enrollment of enrollments) {
            try {
                // Sequential: one browser and one goal store, no interleaved claims.
                if (enrollment.status === "challenging") {
                    if (enrollment.recovery?.state === "re_verifying") {
                        advanceRecoveryChallenge(enrollment);
                        continue;
                    }
                    // eslint-disable-next-line no-await-in-loop -- enrollments share the tab bridge and store lease
                    if (enrollment.activation) await advanceGoalEnrollment(enrollment);
                    continue;
                }
                const state = enrollment.activation?.state;
                if (state === "awaiting_turn_end" || state === "challenge_submitted") {
                    // Verification committed but the goal was not yet registered
                    // (for example a restart between the two): finish it first.
                    dependencies.activateGoal?.(enrollment);
                }
                // eslint-disable-next-line no-await-in-loop -- enrollments share the tab bridge and store lease
                await continueEnrollment(enrollment);
            } catch {
                dependencies.record?.({ decision: "observation_failed", lifecycle: null });
            }
        }
    }

    /**
  Serialize ticks: `tick` never rejects, so the chain never breaks.
  */
    function enqueue(): Promise<void> {
        return runTick(() => tick());
    }

    function wake(): void {
        if (isWakeQueued) return;
        isWakeQueued = true;
        void enqueue().finally(() => {
            isWakeQueued = false;
        });
    }

    return {
        tick: enqueue,
        wake,
        start(intervalMs = BROWSER_CONTINUATION_INTERVAL_MS) {
            if (timer) return;
            const schedule = () => {
                timer = setTimeout(() => {
                    void (async () => {
                        await enqueue();
                        if (timer) schedule();
                    })();
                }, intervalMs);
                timer.unref();
            };
            schedule();
        },
        async stop() {
            if (timer) clearTimeout(timer);
            timer = null;
            await runTick.onIdle();
        }
    };
}

interface BrowserEnrollmentDependencies {
    readonly enrollments: BrowserEnrollmentStore;
    readonly driver: ChatgptBrowserTabDriver;
}

/**
Explicit operator enrollment for diagnostics/recovery. An operator must
select the exact saved conversation, not the currently focused page.
*/
export async function enrollChatgptConversation(
    dependencies: BrowserEnrollmentDependencies & { readonly conversationId: string }
): Promise<{ readonly enrollment: BrowserTabEnrollment; readonly submitted: boolean }> {
    const reference = parseChatgptConversationReference(dependencies.conversationId);
    if (reference?.kind !== "conversation") throw new Error("An explicit saved ChatGPT conversation UUID or URL is required.");
    const openCliSession = `autodev-goal-${randomBytes(6).toString("hex")}`;
    const bound = await dependencies.driver.rebindConversation?.(openCliSession, reference.uuid);
    if (!bound) throw new Error("No unique ordinary browser page matches the requested conversation.");
    const target = { openCliSession, contextId: bound.contextId ?? null, pageId: bound.pageId };
    let isRetained = false;
    try {
        const state = bound.state;
        if (state.host !== "chatgpt.com" || state.conversationId !== reference.uuid) {
            throw new Error("The bound page does not show the requested ChatGPT conversation.");
        }
        if (!state.composerReady || state.generating || state.journal.generating || state.composerHasDraft) {
            throw new Error("The requested conversation must be idle with an empty composer.");
        }
        const { enrollment, challenge } = dependencies.enrollments.begin({
            browserConversationId: reference.uuid,
            ...target
        });
        try {
            const result = await dependencies.driver.send(target, browserEnrollmentPrompt(challenge), reference.uuid);
            if (result === true) {
                isRetained = true;
                return { enrollment, submitted: true };
            }
            if (result !== false && !isChatgptTabGone(result)) {
                // Delivery may have occurred. Preserve the outstanding
                // challenge and binding; never retry an uncertain send.
                isRetained = true;
                return { enrollment, submitted: false };
            }
        } catch {
            isRetained = true;
            return { enrollment, submitted: false };
        }
        dependencies.enrollments.revoke(enrollment.id, "The enrollment challenge was not submitted.");
        return { enrollment, submitted: false };
    } finally {
        if (!isRetained) {
            try {
                await dependencies.driver.unbind(target);
            } catch {
                // The unretained binding may already be gone.
            }
        }
    }
}

/**
Hold an association for an already registered goal before browser discovery or
mutation. Only the coordinator's trusted identity resolver can promote it to a
bound candidate. A missing proof is a bounded, durable transport wait; it does
not delay or undo goal registration.
*/
export function requestGoalTabEnrollment(
    dependencies: Pick<BrowserEnrollmentDependencies, "enrollments"> & { readonly driver?: ChatgptBrowserTabDriver },
    activation: GoalEnrollmentRequest
): Promise<HeldGoalEnrollmentResult> {
    return prepareEnrollmentProof(dependencies, dependencies.enrollments.holdForGoal(activation));
}

/**
Recover the profile capability for an existing held request without creating a
new request or extending its deadline.
*/
export async function prepareEnrollmentProof(
    dependencies: { readonly enrollments: BrowserEnrollmentStore; readonly driver?: ChatgptBrowserTabDriver },
    held: HeldGoalEnrollmentResult
): Promise<HeldGoalEnrollmentResult> {
    if (!held.proofToken || held.proofTarget) return held;
    // Persist first, then discover only a capability/profile, never a page.
    let target: Awaited<ReturnType<NonNullable<ChatgptBrowserTabDriver["enrollmentProofTarget"]>>> | undefined;
    try {
        target = await dependencies.driver?.enrollmentProofTarget?.();
    } catch {
        return held;
    }
    if (!target) return held;
    const proofTarget = dependencies.enrollments.pinProofTarget(held.enrollment.id, held.proofToken, target);
    return proofTarget ? { ...held, proofTarget } : held;
}
