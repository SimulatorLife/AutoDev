/**
Automatic `/goal` continuation for ordinary ChatGPT Chat conversations in an
operator-enrolled browser tab.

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
    type BrowserTabEnrollment
} from "./chatgpt-browser-enrollments.ts";
import {
    type ChatgptBrowserTabDriver,
    chatgptHumanActivity,
    type ChatgptTabGoneResult,
    type ChatgptTabLifecycle,
    type ChatgptTabLifecycleObservation,
    type ChatgptTurnState,
    classifyChatgptTurn,
    isChatgptTabGone
} from "./chatgpt-browser-turns.ts";
import { type ChatgptGoalScope, type ChatgptGoalStore, CONTINUATION_SETTLEMENT_WINDOW_MS } from "./chatgpt-goals.ts";
import type { InspectWorkspaceScopeActivity, WorkspaceScopeActivity } from "./workspace-control.ts";

/**
How long after submission a new accepted prompt must appear. Shorter than the
store's settlement window so the coordinator, not expiry, records ambiguity.
*/
export const BROWSER_DELIVERY_WINDOW_MS = Math.min(45_000, CONTINUATION_SETTLEMENT_WINDOW_MS - 10_000);
export const BROWSER_CONTINUATION_INTERVAL_MS = 2000;
export const BROWSER_TAB_CLOSED_REASON = "The enrolled tab was closed (the browser bridge no longer holds it).";

export interface BrowserContinuationEvent {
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
            outcome: "acknowledged" | "cancelled" | "ambiguous",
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
            settle("cancelled", "The composer did not submit the continuation.", "not_sent");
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
        const stop = dependencies.goals.pauseForBrowserStop(scope, {
            expectedRevision: revision,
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
        if (enrollment.inFlight) {
            settleInFlight(enrollment, enrollment.inFlight, dependencies.resolveScope(conversationKey, role), state, observed);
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

    async function tick(): Promise<void> {
        let enrollments: readonly BrowserTabEnrollment[];
        try {
            enrollments = dependencies.enrollments.list().filter((entry) => entry.status === "verified");
        } catch {
            return;
        }
        for (const enrollment of enrollments) {
            try {
                // Sequential: one browser and one goal store, no interleaved claims.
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

/**
Enroll the operator's focused ChatGPT tab: bind it, check that it shows a
saved conversation that is idle with an empty composer, record a challenge
and submit the challenge message into that tab only. The gateway verifies the
binding when the conversation presents the challenge.
*/
export async function enrollFocusedChatgptTab(dependencies: {
    readonly enrollments: BrowserEnrollmentStore;
    readonly driver: ChatgptBrowserTabDriver;
}): Promise<{ readonly enrollment: BrowserTabEnrollment; readonly submitted: boolean }> {
    const openCliSession = `autodev-goal-${randomBytes(6).toString("hex")}`;
    const { url, pageId } = await dependencies.driver.bindFocusedTab(openCliSession);
    const target = { openCliSession, contextId: null, pageId };
    const unbind = async () => {
        try {
            await dependencies.driver.unbind(target);
        } catch {
            // The binding is a lease: an unreachable bridge drops it anyway.
        }
    };
    const refuse = async (message: string): Promise<never> => {
        await unbind();
        throw new Error(message);
    };
    const parsed = new URL(enrollableUrlSchema.parse(url));
    const result = parsed.hostname === "chatgpt.com" ? await dependencies.driver.observe(target) : null;
    if (isChatgptTabGone(result)) {
        return refuse("The focused browser tab closed before it could be enrolled.");
    }
    const state = result;
    if (!state?.conversationId) {
        return refuse("Focus a saved ChatGPT conversation (https://chatgpt.com/c/<id>) in Chrome, then enroll again.");
    }
    if (state.generating || state.journal.generating) return refuse("Wait for ChatGPT to finish responding, then enroll again.");
    if (state.composerHasDraft) return refuse("The conversation composer holds a draft; send or clear it first.");
    const { enrollment, challenge } = dependencies.enrollments.begin({
        browserConversationId: state.conversationId,
        openCliSession,
        contextId: null,
        pageId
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
