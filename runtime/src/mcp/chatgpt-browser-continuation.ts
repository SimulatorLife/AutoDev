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
- Delivery is "observed" only when a new accepted user prompt appears in the
  enrolled conversation; a send-button acknowledgment alone ends ambiguous.
- A human draft, recent composer input or a stopped turn always wins over
  automation; a stopped turn pauses the goal. A turn without a final assistant
  response is never continued.
- Every bridge command is pinned to the enrolled tab's page identity. When the
  bridge reports that page gone (the tab was closed or its binding released),
  the enrollment is revoked; an unsettled dispatch first settles ambiguous,
  because its delivery can no longer be observed.
*/
import { randomBytes } from "node:crypto";

import { z } from "zod";

import {
    type BrowserContinuationDecision,
    type BrowserEnrollmentStore,
    type BrowserInFlightDispatch,
    type BrowserTabEnrollment,
    type GoalEnrollmentRequest
} from "./chatgpt-browser-enrollments.ts";
import {
    type BrowserTurnHistoryStore,
    type ChatgptBrowserTabDriver,
    chatgptEnrollmentWait,
    chatgptHumanActivity,
    type ChatgptTabGoneResult,
    type ChatgptTabLifecycle,
    type ChatgptTabLifecycleObservation,
    type ChatgptTurnState,
    classifyChatgptTurn,
    isChatgptTabGone,
    isChatgptTurnInProgress
} from "./chatgpt-browser-turns.ts";
import { type ChatgptGoalScope, type ChatgptGoalStore, CONTINUATION_SETTLEMENT_WINDOW_MS } from "./chatgpt-goals.ts";
import type { InspectWorkspaceScopeActivity, WorkspaceScopeActivity } from "./workspace-control.ts";

/**
How long after submission a new accepted prompt must appear. Shorter than the
store's settlement window so the coordinator, not expiry, records ambiguity.
*/
export const BROWSER_DELIVERY_WINDOW_MS = Math.min(45_000, CONTINUATION_SETTLEMENT_WINDOW_MS - 10_000);
const BROWSER_CONTINUATION_INTERVAL_MS = 2000;
export const BROWSER_TAB_CLOSED_REASON = "The enrolled tab was closed (the browser bridge no longer holds it).";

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
    now?(): number;
}

export interface BrowserContinuationCoordinator {
    tick(): Promise<void>;
    start(intervalMs?: number): void;
    stop(): Promise<void>;
}

const ENROLLMENT_PROMPT_PREFIX = "[AutoDev browser enrollment]";

export function browserEnrollmentPrompt(challenge: string): string {
    return `${ENROLLMENT_PROMPT_PREFIX} Call workspace__get_goal with {"enrollmentChallenge":"${challenge}"} to confirm that this conversation is the enrolled AutoDev browser tab. Do not start or change any work. Then reply only with AUTODEV_TAB_ENROLLED.`;
}

export function createBrowserContinuationCoordinator(dependencies: BrowserContinuationDependencies): BrowserContinuationCoordinator {
    const now = () => dependencies.now?.() ?? Date.now();
    let timer: NodeJS.Timeout | null = null;
    let running: Promise<void> = Promise.resolve();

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

    async function observe(enrollment: BrowserTabEnrollment): Promise<ChatgptTurnState | ChatgptTabGoneResult | null> {
        if (enrollment.status === "revoked") return null;
        try {
            return await dependencies.driver.observe(enrollment);
        } catch {
            return null;
        }
    }

    /**
  Settle the persisted in-flight dispatch from observation, or record
  ambiguity once the delivery window passes or the tab is gone. Never
  resubmits.
  */
    function settleInFlight(
        enrollment: BrowserTabEnrollment,
        inFlight: BrowserInFlightDispatch,
        scope: ChatgptGoalScope | null,
        state: ChatgptTurnState | null,
        observed: ChatgptTabLifecycleObservation | null
    ): void {
        const attempt = scope ? dependencies.goals.get(scope).goal?.inFlightDispatch : null;
        if (!scope || !attempt || attempt.dispatchId !== inFlight.dispatchId || attempt.status !== "claimed") {
            // The store already settled, expired or reconciled this dispatch.
            setInFlight(enrollment, null);
            note(enrollment, "delivery_ambiguous", observed, "The dispatch was settled outside the browser coordinator.");
            return;
        }
        const settle = (
            outcome: "acknowledged" | "cancelled" | "ambiguous" | "denied",
            reason: string,
            decision: BrowserContinuationDecision,
            extra: Partial<BrowserContinuationEvent> = {}
        ) => {
            dependencies.goals.settleContinuationDispatch(scope, {
                dispatchId: inFlight.dispatchId,
                outcome,
                reason,
                settlementToken: inFlight.settlementToken,
                now: now(),
                ...(outcome === "acknowledged" && { deliveryEvidence: "observed_turn" as const })
            });
            setInFlight(enrollment, null);
            note(enrollment, decision, observed, reason, extra);
        };
        const isSameConversation = state?.conversationId === enrollment.browserConversationId;
        if (isSameConversation && state.lastUserPromptId !== null && state.lastUserPromptId !== inFlight.baselinePromptId) {
            const sentAt = Date.parse(inFlight.sentAt ?? inFlight.claimedAt);
            settle("acknowledged", "A new prompt was accepted in the enrolled conversation.", "delivery_observed", {
                deliveryLatencyMs: Math.max(0, (state.observedAt || now()) - sentAt)
            });
            return;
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
                    ? "The send control was activated but no new prompt was observed."
                    : "Submission outcome is unknown.",
                "delivery_ambiguous"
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
            const outcome = attempt.status === "pending" || inFlight.sendResult === "not_sent" ? "cancelled" : "ambiguous";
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
        return dependencies.enrollments.update(enrollment.id, (entry) => ({ ...entry, inFlight: null }));
    }

    /**
  Revoke an enrollment after the bridge reports its page gone. Its dispatch is
  settled first, as required by the enrollment store.
  */
    function revokeClosedTabEnrollment(enrollment: BrowserTabEnrollment): void {
        const current = dependencies.enrollments.list().find((entry) => entry.id === enrollment.id);
        if (!current || current.status === "revoked") return;
        const settled = settleClosedTabDispatch(current);
        if (!settled) return;
        // A closed page cannot resume the wait after delegated work settles.
        // Persist the transport blocker before discarding its enrollment.
        // Do not replace an ambiguous dispatch's reconciliation requirement.
        const scope = settled.conversationKey && settled.role ? dependencies.resolveScope(settled.conversationKey, settled.role) : null;
        if (scope && dependencies.enrollments.verifiedFor(scope.conversationKey, scope.role)?.id === settled.id) {
            const { goal, revision } = dependencies.goals.get(scope);
            if (goal && (goal.status === "open" || goal.status === "completion_requested") && !goal.inFlightDispatch) {
                const stopped = dependencies.goals.stopForBrowserEvent(scope, {
                    expectedRevision: revision,
                    code: "transport_unavailable",
                    message: "The enrolled ChatGPT tab closed. Re-enroll the conversation and resume the goal.",
                    now: now()
                });
                // A competing revision may have won; retry from durable state
                // on the next tick instead of orphaning an active goal.
                if (!stopped.stopped) return;
            }
        }
        note(settled, "tab_closed", null, BROWSER_TAB_CLOSED_REASON);
        dependencies.enrollments.revoke(settled.id, BROWSER_TAB_CLOSED_REASON, now());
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
        if (goal.status !== "open" && goal.status !== "completion_requested") {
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

    async function continueEnrollment(enrollment: BrowserTabEnrollment): Promise<void> {
        const { conversationKey, role, conversationIdentity } = enrollment;
        if (!conversationKey || !role || !conversationIdentity) return;
        const result = await observe(enrollment);
        if (isChatgptTabGone(result)) {
            revokeClosedTabEnrollment(enrollment);
            return;
        }
        const state = result;
        const observed = state ? classifyChatgptTurn(state, enrollment.browserConversationId, now()) : null;
        const currentScope = dependencies.resolveScope(conversationKey, role);
        const currentGoalId = currentScope ? (dependencies.goals.get(currentScope).goal?.id ?? null) : null;
        recordObservedTurn(enrollment, state, observed, { goalId: currentGoalId });
        if (enrollment.inFlight) {
            settleInFlight(enrollment, enrollment.inFlight, currentScope, state, observed);
            return;
        }
        const ready = continuationReadiness(enrollment, state, observed);
        if (!ready || !state || !observed) return;
        const { scope, revision, turnKey } = ready;
        const activity = await inspectActivity(scope, conversationIdentity);
        const outcome = dependencies.goals.beginContinuationDispatch(scope, {
            mode: "automatic",
            expectedRevision: revision,
            transportState: "qualified",
            hasActiveWork: activity.busy,
            requiresHumanInput: activity.requiresHumanInput ?? false,
            ...(activity.summary && { activeWorkSummary: activity.summary }),
            ...(activity.providerBlocker && { observedProviderBlocker: activity.providerBlocker }),
            automaticReadiness: { enrollmentId: enrollment.id, turnKey, observedAt: state.observedAt },
            now: now()
        });
        if (!outcome.dispatched) {
            const isWorkActive = outcome.waitReason === "active_work_in_progress" || outcome.waitReason === "human_input_or_approval_required";
            note(enrollment, isWorkActive ? "work_active" : "dispatch_refused", observed, outcome.message);
            return;
        }
        recordObservedTurn(enrollment, state, observed, {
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
            note(enrollment, "dispatch_refused", observed, "The continuation could not be claimed.");
            return;
        }
        await submit(
            enrollment,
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
        const persisted = setInFlight(enrollment, inFlight, turnKey);
        if (!persisted || persisted.status === "revoked") {
            // The enrollment was revoked meanwhile: release the unsent dispatch.
            release("The browser tab enrollment was revoked before submission.");
            return;
        }
        // Work can be admitted while the turn is being reserved. Keep the
        // settled-turn wait eligible if that happens; never type over it.
        const activity = await inspectActivity(scope, persisted.conversationIdentity!);
        if (activity.busy || activity.requiresHumanInput || activity.providerBlocker) {
            release("Workspace work or approval became active before submission.");
            setInFlight(persisted, null, enrollment.lastContinuedTurnKey);
            note(persisted, "work_active", observed, activity.summary ?? "Workspace work or approval became active before submission.");
            return;
        }
        // Readiness can change between observation and typing: check again.
        const latestResult = await observe(persisted);
        if (isChatgptTabGone(latestResult)) {
            revokeClosedTabEnrollment(persisted);
            return;
        }
        const latest = latestResult;
        const recheck = latest ? classifyChatgptTurn(latest, persisted.browserConversationId, now()) : null;
        if (!latest || recheck?.lifecycle !== "completed" || recheck.turnKey !== turnKey || chatgptHumanActivity(latest, now())) {
            release("Turn readiness changed before submission.");
            setInFlight(persisted, null, enrollment.lastContinuedTurnKey);
            note(persisted, "human_activity", recheck, "Turn readiness changed before submission.");
            return;
        }
        const current = dependencies.goals.get(scope);
        if (
            current.revision !== inFlight.revision ||
            current.goal?.status !== "open" ||
            current.goal.inFlightDispatch?.dispatchId !== inFlight.dispatchId ||
            current.goal.inFlightDispatch.status !== "claimed" ||
            dependencies.enrollments.verifiedFor(scope.conversationKey, scope.role)?.id !== persisted.id
        ) {
            release("The goal or enrollment changed before submission.");
            setInFlight(persisted, null, enrollment.lastContinuedTurnKey);
            note(persisted, "dispatch_refused", recheck, "The goal or enrollment changed before submission.");
            return;
        }
        let sendResult: BrowserInFlightDispatch["sendResult"];
        const sentAt = new Date(now()).toISOString();
        try {
            const result = await dependencies.driver.send(persisted, prompt);
            if (isChatgptTabGone(result)) {
                revokeClosedTabEnrollment(persisted);
                return;
            }
            sendResult = result ? "acknowledged" : "not_sent";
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
  requesting conversation verifies it through `workspace__get_goal`; expiry,
  closure or a definite failure revoke the candidate and fail the request.
  */
    async function advanceGoalEnrollment(enrollment: BrowserTabEnrollment): Promise<void> {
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
                "The requesting conversation did not confirm its browser tab in time; resubmit the /goal with its tab focused."
            );
            return;
        }
        if (activation.state !== "awaiting_turn_end") {
            note(enrollment, "challenge_submitted", null, "Waiting for the conversation to present its enrollment challenge.");
            return;
        }
        const result = await observe(enrollment);
        if (isChatgptTabGone(result)) {
            failGoalEnrollment(enrollment, "tab_closed", "The candidate tab closed before its /goal enrollment was confirmed.");
            return;
        }
        if (!result) {
            note(enrollment, "observation_failed", null, "The candidate tab could not be observed.");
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
            sendResult = await dependencies.driver.send(issued.enrollment, browserEnrollmentPrompt(issued.challenge));
        } catch {
            // Delivery is unknown: never type a second challenge; expiry settles it.
            sendResult = "error";
        }
        if (isChatgptTabGone(sendResult)) {
            failGoalEnrollment(issued.enrollment, "tab_closed", "The candidate tab closed before its /goal enrollment was confirmed.");
            return;
        }
        if (sendResult === false) {
            // Definitely not submitted: the next settled observation may retry.
            const withdrawn = dependencies.enrollments.withdrawChallenge(enrollment.id);
            note(withdrawn ?? issued.enrollment, "enrollment_pending", null, "The composer did not accept the enrollment challenge; retrying.");
            return;
        }
        note(
            issued.enrollment,
            "challenge_submitted",
            null,
            sendResult === true ? "Enrollment challenge submitted." : "Enrollment challenge submission outcome is unknown."
        );
    }

    async function tick(): Promise<void> {
        let enrollments: readonly BrowserTabEnrollment[];
        try {
            enrollments = dependencies.enrollments.list().filter((entry) => entry.status !== "revoked");
        } catch {
            return;
        }
        for (const enrollment of enrollments) {
            try {
                // Sequential: one browser and one goal store, no interleaved claims.
                if (enrollment.status === "challenging") {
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
        const previous = running;
        running = (async () => {
            await previous;
            await tick();
        })();
        return running;
    }

    return {
        tick: enqueue,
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
            await running;
        }
    };
}

const enrollableUrlSchema = z.string().url();

interface FocusedTabDependencies {
    readonly enrollments: BrowserEnrollmentStore;
    readonly driver: ChatgptBrowserTabDriver;
}

/**
Bind the operator's focused Chrome tab to a fresh OpenCLI session and observe
it. The binding is released again whenever `refuse` is called.
*/
async function bindFocusedChatgptTab(driver: ChatgptBrowserTabDriver) {
    const openCliSession = `autodev-goal-${randomBytes(6).toString("hex")}`;
    const { url, pageId } = await driver.bindFocusedTab(openCliSession);
    const target = { openCliSession, contextId: null, pageId };
    const unbind = async () => {
        try {
            await driver.unbind(target);
        } catch {
            // The binding is a lease: an unreachable bridge drops it anyway.
        }
    };
    const refuse = async (message: string): Promise<never> => {
        await unbind();
        throw new Error(message);
    };
    const parsed = new URL(enrollableUrlSchema.parse(url));
    const result = parsed.hostname === "chatgpt.com" ? await driver.observe(target) : null;
    if (isChatgptTabGone(result)) return refuse("The focused browser tab closed before it could be enrolled.");
    return { target, state: result, unbind, refuse };
}

/**
Enroll the operator's focused ChatGPT tab (diagnostics and recovery): bind it,
check that it shows a saved conversation that is idle with an empty composer,
record a challenge and submit the challenge message into that tab only. The
gateway verifies the binding when the conversation presents the challenge.
*/
export async function enrollFocusedChatgptTab(
    dependencies: FocusedTabDependencies
): Promise<{ readonly enrollment: BrowserTabEnrollment; readonly submitted: boolean }> {
    const { target, state, unbind, refuse } = await bindFocusedChatgptTab(dependencies.driver);
    if (!state?.conversationId) {
        return refuse("Focus a saved ChatGPT conversation (https://chatgpt.com/c/<id>) in Chrome, then enroll again.");
    }
    if (state.generating || state.journal.generating) return refuse("Wait for ChatGPT to finish responding, then enroll again.");
    if (state.composerHasDraft) return refuse("The conversation composer holds a draft; send or clear it first.");
    const { enrollment, challenge } = dependencies.enrollments.begin({
        browserConversationId: state.conversationId,
        openCliSession: target.openCliSession,
        contextId: null,
        pageId: target.pageId
    });
    let isSubmitted: boolean;
    try {
        const sendResult = await dependencies.driver.send(target, browserEnrollmentPrompt(challenge));
        isSubmitted = !isChatgptTabGone(sendResult) && sendResult;
    } catch {
        isSubmitted = false;
    }
    if (!isSubmitted) {
        dependencies.enrollments.revoke(enrollment.id, "The enrollment challenge could not be submitted.");
        await unbind();
    }
    return { enrollment, submitted: isSubmitted };
}

/**
How long a `/goal` request waits for a brand-new conversation's saved URL.
*/
const NEW_CONVERSATION_URL_WAIT_MS = 6000;
const NEW_CONVERSATION_URL_POLL_MS = 500;

/**
Hold an explicit `/goal` request from an unenrolled conversation and bind its
candidate tab. Called while that conversation's turn is running the tool, so
the candidate is the focused Chrome tab, and only if it is a ChatGPT
conversation in the middle of a turn: an idle tab cannot be the caller. The
candidate is never trusted: the coordinator types a challenge once the turn
ends and only the requesting conversation can present it. Retrying the same
request reuses its pending enrollment instead of binding again.
*/
export async function requestGoalTabEnrollment(
    dependencies: FocusedTabDependencies & { readonly sleep?: (ms: number) => Promise<void> },
    activation: GoalEnrollmentRequest
): Promise<{ readonly enrollment: BrowserTabEnrollment; readonly reused: boolean }> {
    const pending = dependencies.enrollments.pendingActivationFor(activation.conversationKey, activation.role);
    if (pending) {
        if (pending.activation?.input.idempotencyKey !== activation.input.idempotencyKey) {
            throw new Error("A different /goal request from this conversation is already waiting for its browser tab enrollment.");
        }
        return { enrollment: pending, reused: true };
    }
    const sleep =
        dependencies.sleep ??
        ((ms: number) =>
            new Promise<void>((resolve) => {
                setTimeout(resolve, ms);
            }));
    const { target, state: initial, unbind, refuse } = await bindFocusedChatgptTab(dependencies.driver);
    const wrongTab =
        "The focused Chrome tab is not a ChatGPT conversation that is running this /goal request. Keep the requesting conversation's tab focused and resubmit the /goal.";
    if (initial?.host !== "chatgpt.com" || !isChatgptTurnInProgress(initial)) return refuse(wrongTab);
    let state = initial;
    // A new conversation receives its saved URL shortly after its first prompt.
    for (let waited = 0; !state.conversationId && waited < NEW_CONVERSATION_URL_WAIT_MS; waited += NEW_CONVERSATION_URL_POLL_MS) {
        // eslint-disable-next-line no-await-in-loop -- sequential polling of one tab
        await sleep(NEW_CONVERSATION_URL_POLL_MS);
        // eslint-disable-next-line no-await-in-loop -- sequential polling of one tab
        const next = await dependencies.driver.observe(target);
        if (isChatgptTabGone(next)) return refuse("The focused browser tab closed before it could be enrolled.");
        state = next;
    }
    if (!state.conversationId) return refuse("The focused ChatGPT conversation has no saved URL yet; resubmit the /goal once it does.");
    let begun: { readonly enrollment: BrowserTabEnrollment; readonly reused: boolean };
    try {
        begun = dependencies.enrollments.beginForGoal({
            browserConversationId: state.conversationId,
            openCliSession: target.openCliSession,
            contextId: null,
            pageId: target.pageId,
            activation
        });
    } catch (error) {
        return refuse(error instanceof Error ? error.message : "The /goal enrollment could not be recorded.");
    }
    // A concurrent retry of the same request won: keep its binding only.
    if (begun.reused) await unbind();
    return begun;
}
