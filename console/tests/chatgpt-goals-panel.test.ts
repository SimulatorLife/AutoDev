import assert from "node:assert/strict";
import test from "node:test";

import type { ChatgptGoalsStatus } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { GOALS_FIXTURE as STATUS } from "../e2e/execution-lookup-fixture.ts";
import { ChatgptGoalHistory } from "../src/features/mcps/chatgpt-goals/ChatgptGoalHistory.ts";
import { ChatgptGoalDetail, ChatgptGoalsPanel } from "../src/features/mcps/chatgpt-goals/index.ts";
import { fetchChatgptGoals } from "../src/lib/server/control-api.ts";

test("ChatgptGoalsPanel renders active goals, budgets, gateway-observed checks, and reconciliation controls", () => {
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: STATUS }));
    assert.match(html, /data-chatgpt-goals-status="1 Active goal"/u);
    assert.match(html, /<details class="text-sm" data-chatgpt-goal-details="[^"]+"><summary/u);
    assert.match(html, /Harden ChatGPT goal lifecycle/u);
    assert.match(html, /Original objective/u);
    assert.match(html, /Preserve workspace ownership while verifying goal completion/u);
    assert.match(html, /1 outstanding/u);
    assert.match(html, /Checks/u);
    assert.match(html, /outstanding: test failed/u);
    assert.match(html, /passed: typecheck \(workspaces=runtime\)/u);
    assert.match(html, /User requirements/u);
    assert.match(html, /Keep the operator view read-only/u);
    assert.match(html, /2\/20 turns used · 1 reserved/u);
    assert.match(html, /Workspace session delegation/u);
    assert.match(html, /Commands recovery/u);
    assert.match(html, /Command cleanup could not be verified/u);
    assert.match(html, /Configured for orchestrator\. Ordinary Chat delivery unverified/u);
    assert.match(html, /<a[^>]*href="\/agents\/explorer"[^>]*>explorer<\/a> · waiting for human · /u);
    assert.match(html, /href="\/usage\?taskId=task-9"/u);
    assert.match(html, /Peer → reviewer · needs confirmation · peer-3/u);
    assert.match(html, /1 peer request\(s\) are not linked to a goal/u);
    assert.match(html, /1 more peer request\(s\) in the coordinator journal/u);
    assert.match(html, /action="\/api\/mcp-gateway\/goals"/u);
    assert.match(html, /Reconcile as delivered/u);
    assert.match(html, /Reconcile as not delivered/u);
    assert.match(html, /Pause/u);
    assert.match(html, /Cancel/u);
    assert.doesNotMatch(html, /name="action" value="clear"/u);
    assert.match(html, /<summary[^>]*>Goal history<\/summary>/u);
});

test("an open goal with no budget left says why it cannot continue and what to do", () => {
    const goal = STATUS.goals[0]!;
    const exhausted = {
        code: "budget_wall_time_exhausted",
        message: "Maximum active execution time (120 minutes) reached.",
        recovery: "Clear this goal."
    };
    const render = (overrides: Partial<typeof goal>): string =>
        renderToStaticMarkup(
            React.createElement(ChatgptGoalsPanel, {
                goals: { ...STATUS, goals: [{ ...goal, remainingBudget: { ...goal.remainingBudget, exhausted }, ...overrides }] }
            })
        );
    assert.match(
        render({ status: "open", stopReason: null }),
        /No further continuation can start\. Maximum active execution time \(120 minutes\) reached\. Clear this goal\./u
    );
    // A recorded stop already gives the reason, so only the way out is added.
    const paused = render({
        status: "paused",
        inFlightDispatch: null,
        clearBlockedReason: null,
        stopReason: { code: exhausted.code, message: exhausted.message, recordedAt: "2026-12-02T20:55:00.000Z" }
    });
    assert.equal(paused.match(/Maximum active execution time/gu)?.length, 1);
    assert.match(paused, /data-goal-budget="exhausted">Clear this goal\.</u);
    assert.doesNotMatch(paused, /name="action" value="resume"/u);
    const available = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: STATUS }));
    assert.doesNotMatch(available, /data-goal-budget/u);
});

test("ChatgptGoalHistory renders all retained history when opened", () => {
    const goal = STATUS.goals[0]!;
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalHistory, { history: goal, defaultOpen: true }));
    assert.match(html, /Continuation attempts/u);
    assert.match(html, /Message acknowledgment timed out/u);
    // The moment is shown through the Console's one toggle, and the
    // machine-readable value stays on the element.
    assert.match(html, /Claimed <time dateTime="2026-12-02T20:55:02\.000Z"/u);
    assert.match(html, /Host rejected the earlier continuation/u);
    assert.match(html, /Checkpoint history/u);
    assert.match(html, /Remaining items 1 · Passing checks 1/u);
    assert.match(html, /Gateway check results/u);
    assert.match(html, /typecheck \(workspaces=runtime\) · Commands · passed/u);
    assert.match(html, /test · Commands · failed/u);
    assert.doesNotMatch(html, /Completion report/u);
    assert.match(html, /Reported evidence/u);
    assert.match(html, /Edited chatgpt-goals\.ts/u);
});

test("large goal collections render one bounded page and retain access to every goal", () => {
    const goal = STATUS.goals[0]!;
    const goals = Array.from({ length: 33 }, (_, index) => ({
        ...goal,
        recordKey: index.toString(16).padStart(64, "0")
    }));
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals } }));
    assert.match(html, /data-chatgpt-goals-status="33 Active goals"/u);
    assert.equal(html.match(/data-chatgpt-goal=/gu)?.length, 10);
    assert.equal(html.match(/data-chatgpt-goal-history=/gu)?.length, 10);
    assert.match(html, /aria-label="ChatGPT goals pagination"/u);
    assert.match(html, /1–10 of 33/u);
    assert.match(html, /href="\/mcps\?goalOffset=10"/u);
    assert.doesNotMatch(
        html,
        /data-chatgpt-goal-history-content|Continuation attempts|Message acknowledgment timed out|Checkpoint history|Gateway check results/u
    );

    const secondPageHtml = renderToStaticMarkup(
        React.createElement(ChatgptGoalsPanel, {
            goals: { ...STATUS, goals },
            pageOffset: 10
        })
    );
    const secondGoalKey = goals[10]!.recordKey;
    const firstGoalKey = goals[0]!.recordKey;
    assert.match(secondPageHtml, new RegExp(`data-chatgpt-goal="${secondGoalKey}"`, "u"));
    assert.doesNotMatch(secondPageHtml, new RegExp(`data-chatgpt-goal="${firstGoalKey}"`, "u"));
    assert.ok(secondPageHtml.includes('href="/mcps?goalOffset=20"'));
});

test("ChatgptGoalsPanel exposes the observed provider wait and retry deadline", () => {
    const goal = {
        ...STATUS.goals[0]!,
        providerWait: {
            role: "validator",
            state: "waiting" as const,
            requestedAt: "2026-12-02T20:50:00.000Z",
            lastCheckedAt: "2026-12-02T20:51:00.000Z",
            nextCheckAt: "2026-12-02T20:51:30.000Z"
        }
    };
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals: [goal] } }));
    assert.match(html, /Required delegated role/u);
    assert.match(html, /<a[^>]*href="\/agents\/validator"[^>]*>validator<\/a> · No eligible provider/u);
    assert.match(html, /checked <time dateTime="2026-12-02T20:51:00\.000Z"/u);
    assert.match(html, /next check <time dateTime="2026-12-02T20:51:30\.000Z"/u);
});

test("ChatgptGoalsPanel separates a goal that never continued from unobserved liveness", () => {
    const base = STATUS.goals[0]!;
    const never = { ...base, status: "open" as const, liveness: null, observedUsage: { ...base.observedUsage, continuationsDispatched: 0 } };
    const continued = { ...base, liveness: null, observedUsage: { ...base.observedUsage, continuationsDispatched: 2 } };
    const neverHtml = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals: [never] } }));
    assert.match(neverHtml, /Continuation liveness<\/[a-z]+>\s*<[a-z][^>]*>No continuation tracked yet/u);
    const continuedHtml = renderToStaticMarkup(
        React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals: [{ ...continued, status: "open" as const }] } })
    );
    assert.match(continuedHtml, /Continuation liveness<\/[a-z]+>\s*<[a-z][^>]*><span[^>]*data-not-observed="true"/u);
    // A settled goal will not continue again, so liveness does not apply.
    const settledHtml = renderToStaticMarkup(
        React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals: [{ ...continued, status: "completed" as const }] } })
    );
    assert.match(settledHtml, /Continuation liveness<\/[a-z]+>\s*<[a-z][^>]*>Not applicable \(goal settled\)/u);
});

test("ChatgptGoalsPanel keeps a closed enrolled tab and its reason visible", () => {
    const html = renderToStaticMarkup(
        React.createElement(ChatgptGoalsPanel, {
            goals: {
                ...STATUS,
                browserTabs: [
                    {
                        enrollmentId: "33333333-3333-4333-8333-333333333333",
                        status: "revoked",
                        browserConversationId: "6b119978-6f5c-83e8-950b-a11aa23bc2a2",
                        conversationKey: "0123456789abcdef01234567",
                        role: "orchestrator",
                        createdAt: "2026-12-03T17:00:00.000Z",
                        verifiedAt: "2026-12-03T17:01:00.000Z",
                        revokedAt: "2026-12-03T17:05:00.000Z",
                        revokedReason: "The enrolled tab was closed.",
                        inFlightDispatchId: null,
                        lastDecision: {
                            decision: "tab_closed",
                            lifecycle: null,
                            reason: "The enrolled tab was closed.",
                            observedAt: "2026-12-03T17:05:00.000Z"
                        },
                        origin: "operator",
                        activation: null
                    },
                    {
                        enrollmentId: "44444444-4444-4444-8444-444444444444",
                        status: "revoked",
                        browserConversationId: "6b117da3-0000-83e8-950b-a11aa23bc2a2",
                        conversationKey: null,
                        role: null,
                        createdAt: "2026-12-03T18:00:00.000Z",
                        verifiedAt: null,
                        revokedAt: "2026-12-03T18:01:00.000Z",
                        revokedReason: "The focused tab was not the requesting conversation.",
                        inFlightDispatchId: null,
                        lastDecision: null,
                        origin: "goal_request",
                        activation: {
                            state: "failed",
                            requestedAt: "2026-12-03T18:00:00.000Z",
                            expiresAt: "2026-12-03T18:15:00.000Z",
                            settledAt: "2026-12-03T18:01:00.000Z",
                            outcome: "The focused tab was not the requesting conversation."
                        }
                    }
                ]
            }
        })
    );
    // Closed tabs are folded away; a tab that needs attention stays in view.
    assert.match(html, /<details open=""><summary[^>]*>Enrolled browser tabs \(1\)</u);
    assert.match(html, /<details><summary[^>]*>Closed browser tabs \(1\)</u);
    assert.match(html, /Origin.*Operator recovery/u);
    assert.match(html, /Origin.*Goal command/u);
    assert.match(html, /Goal activation.*failed: The focused tab was not the requesting conversation\./u);
    // A tab's state and latest decision are read without opening it, and a
    // reason the two share is said once.
    assert.match(html, />Enrollment revoked: The enrolled tab was closed\.<\/p><p[^>]*>Last decision: tab_closed<\/p><details /u);
    assert.match(html, />Enrollment revoked: The focused tab was not the requesting conversation\.<\/p><p[^>]*>No decision yet<\/p><details /u);
    assert.doesNotMatch(html, /<details [^>]*open[^>]*data-chatgpt-tab-details/u);
    // A closed tab is decided without reading a turn, so its lifecycle is not
    // applicable rather than a missing observation.
    assert.match(html, /Turn lifecycle<\/[a-z]+>\s*<[a-z][^>]*>Not applicable/u);
});

test("ChatgptGoalsPanel counts current bound goals separately from retained records", () => {
    const current = STATUS.goals[0]!;
    const completed = { ...current, recordKey: "b".repeat(64), title: "Finished goal record", status: "completed" as const };
    const cancelled = { ...current, recordKey: "c".repeat(64), title: "Cancelled goal record", status: "cancelled" as const };
    const orphaned = { ...current, recordKey: "d".repeat(64), orphaned: true };
    const render = (goals: ChatgptGoalsStatus["goals"]) =>
        renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals } }));

    const mixed = render([current, completed, cancelled, orphaned]);
    assert.match(mixed, /data-chatgpt-goals-status="1 Active goal · 1 Orphaned goal"/u);
    assert.match(mixed, /Finished goal record/u);
    assert.match(mixed, /Cancelled goal record/u);
    const retained = render([completed, cancelled]);
    assert.match(retained, /data-chatgpt-goals-status="No active goals"/u);
    assert.match(retained, /Finished goal record/u);
});

test("ChatgptGoalsPanel separates observed and asserted completion criteria", () => {
    const base = STATUS.goals[0]!;
    const passed = base.evidence.passed[0]!;
    const failed = base.evidence.outstanding[0]!;
    const goal = {
        ...base,
        status: "completed" as const,
        inFlightDispatch: null,
        completion: {
            recordedAt: "2026-12-02T21:00:00.000Z",
            summary: "Lifecycle hardened",
            criteria: [
                {
                    criterion: "Typecheck passes",
                    origin: "agent" as const,
                    status: "met" as const,
                    evidence: "runtime typecheck passed",
                    basis: "observed" as const,
                    observations: [passed]
                },
                {
                    criterion: "Keep the operator view read-only",
                    origin: "user" as const,
                    status: "met" as const,
                    evidence: "No write paths added",
                    basis: "asserted" as const,
                    observations: []
                }
            ],
            failures: [{ observation: failed, explanation: "Pre-existing flaky suite unrelated to this goal" }],
            limitations: ["Full build not run"],
            observations: base.evidence
        }
    };
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalHistory, { history: goal, defaultOpen: true }));
    assert.match(html, /Completion report/u);
    assert.match(html, /Acceptance criterion · met · backed by typecheck \(workspaces=runtime\)/u);
    assert.match(html, /User requirement · met · agent assertion/u);
    assert.match(html, /Explained failed · test/u);
    assert.match(html, /Pre-existing flaky suite unrelated to this goal/u);
    assert.match(html, /Full build not run/u);
    assert.doesNotMatch(html, /name="action" value="pause"/u);
});

test("ChatgptGoalsPanel requires a settlement note for operator clear", () => {
    const goal = STATUS.goals[0]!;
    const html = renderToStaticMarkup(
        React.createElement(ChatgptGoalsPanel, {
            goals: { ...STATUS, goals: [{ ...goal, inFlightDispatch: null, orphaned: true, commandsRecovery: null, clearBlockedReason: null }] }
        })
    );
    assert.match(html, /name="action" value="clear"/u);
    assert.match(html, /How did you verify the goal’s work settled\?/u);
    assert.match(html, /<input(?=[^>]*name="reason")(?=[^>]*required="")[^>]*>/u);
});

test("ChatgptGoalsPanel explains why an operator cannot resume or clear a bound goal", () => {
    const goal = { ...STATUS.goals[0]!, status: "paused" as const, inFlightDispatch: null };
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals: [goal] } }));
    assert.match(html, /Commands workspace cleanup could not be verified\./u);
    assert.doesNotMatch(html, /name="action" value="clear"/u);
    assert.doesNotMatch(html, /name="action" value="resume"/u);
    const settled = { ...goal, clearBlockedReason: null };
    const settledHtml = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals: [settled] } }));
    assert.match(settledHtml, /name="action" value="resume"/u);

    const claiming = {
        ...settled,
        inFlightDispatch: { ...STATUS.goals[0]!.inFlightDispatch!, status: "claimed" as const }
    };
    const claimingHtml = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals: [claiming] } }));
    assert.doesNotMatch(claimingHtml, /name="action" value="(?:resume|clear)"/u);
});

test("ChatgptGoalsPanel shows probe acknowledgment separately from delivery evidence", () => {
    const probeId = "00000000-0000-4000-8000-000000000020";
    const html = renderToStaticMarkup(
        React.createElement(ChatgptGoalsPanel, {
            goals: {
                ...STATUS,
                goals: [],
                diagnosticProbes: [
                    {
                        probeId,
                        role: "orchestrator",
                        issuedAt: "2026-12-02T20:59:00.000Z",
                        expiresAt: "2026-12-02T21:00:00.000Z",
                        claimedAt: "2026-12-02T20:59:10.000Z",
                        reportExpiresAt: "2026-12-02T21:00:10.000Z",
                        widgetResourceUri: "ui://autodev/goal-probe-v4-3-7.html",
                        widgetBridgeOutcome: "acknowledged",
                        widgetReportedAt: "2026-12-02T20:59:12.000Z",
                        hostDelivery: "not_observed"
                    },
                    {
                        probeId: "00000000-0000-4000-8000-000000000021",
                        role: "orchestrator",
                        issuedAt: "2026-12-02T21:00:00.000Z",
                        expiresAt: "2026-12-02T21:01:00.000Z",
                        claimedAt: "2026-12-02T21:00:10.000Z",
                        reportExpiresAt: "2026-12-02T21:01:10.000Z",
                        widgetBridgeOutcome: "ambiguous",
                        widgetReportedAt: "2026-12-02T21:00:12.000Z",
                        widgetBridgeAmbiguity: { reason: "rpc_error", rpcErrorCode: -32_001 },
                        hostDelivery: "not_observed"
                    },
                    {
                        probeId: "00000000-0000-4000-8000-000000000022",
                        role: "orchestrator",
                        issuedAt: "2026-12-02T21:01:00.000Z",
                        expiresAt: "2026-12-02T21:02:00.000Z",
                        claimedAt: "2026-12-02T21:01:10.000Z",
                        reportExpiresAt: "2026-12-02T21:02:10.000Z",
                        widgetBridgeOutcome: "ambiguous",
                        widgetReportedAt: "2026-12-02T21:01:12.000Z",
                        widgetBridgeAmbiguity: { reason: "host_reported_failure" },
                        hostDelivery: "not_observed"
                    }
                ]
            }
        })
    );
    assert.match(html, /Automatic probe receipts/u);
    assert.match(html, new RegExp(probeId, "u"));
    assert.match(html, /Host acknowledgment reported/u);
    assert.match(html, /Widget-reported reason.*Host RPC error -32001/u);
    assert.match(html, /Widget-reported reason.*Host reported a send failure/u);
    assert.match(html, /Ordinary Chat delivery.*Unknown/u);

    const unavailable = renderToStaticMarkup(
        React.createElement(ChatgptGoalsPanel, {
            goals: { ...STATUS, diagnosticProbes: null }
        })
    );
    assert.match(unavailable, /Automatic probe receipt history is unavailable/u);
    assert.match(unavailable, /Harden ChatGPT goal lifecycle/u);
});

test("ChatgptGoalsPanel renders unavailable state truthfully", () => {
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: null }));
    assert.match(html, /data-chatgpt-goals-status="Unknown"/u);
    assert.match(html, /ChatGPT goal state is unavailable\./u);
});

test("fetchChatgptGoals validates schema and fails closed on invalid payloads", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const ok = await fetchChatgptGoals(config, {
        fetchImpl: async () => Response.json({ ok: true, data: STATUS })
    });
    assert.equal(ok.kind, "ok");

    const bad = await fetchChatgptGoals(config, {
        fetchImpl: async () => Response.json({ ok: true, data: { ...STATUS, schema: "wrong-schema" } })
    });
    assert.equal(bad.kind, "invalid-response");
});

test("Usage goal details render retained goal evidence without operator mutations", () => {
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalDetail, { goal: STATUS.goals[0]! }));
    assert.match(html, /Harden ChatGPT goal lifecycle/u);
    assert.match(html, /href="\/usage\?taskId=task-9"/u);
    assert.doesNotMatch(html, /action="\/api\/mcp-gateway\/goals"/u);
});
