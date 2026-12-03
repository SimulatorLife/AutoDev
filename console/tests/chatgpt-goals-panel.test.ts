import assert from "node:assert/strict";
import test from "node:test";

import type { ChatgptGoalsStatus } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ChatgptGoalDetail, ChatgptGoalsPanel } from "../src/features/mcps/ChatgptGoalsPanel.ts";
import { fetchChatgptGoals } from "../src/lib/server/control-api.ts";

const STATUS: ChatgptGoalsStatus = {
    schema: "autodev-chatgpt-goals-v1",
    observedAt: "2026-12-02T21:00:00.000Z",
    automaticContinuationTransport: "unqualified",
    userConfirmedContinuationTransport: "configured",
    userConfirmedContinuationRoles: ["orchestrator"],
    diagnosticProbes: [],
    browserTabs: [],
    goals: [
        {
            recordKey: "a".repeat(64),
            recordVersion: 2,
            orphaned: false,
            conversationKey: "0123456789abcdef01234567",
            role: "orchestrator",
            workspace: "/Users/operator/Projects/AutoDev",
            workspaceLabel: "AutoDev",
            revision: 3,
            id: "00000000-0000-4000-8000-000000000010",
            title: "Harden ChatGPT goal lifecycle",
            objective: "Preserve workspace ownership while verifying goal completion",
            description: "Implement verification and budgets",
            status: "open",
            acceptanceCriteria: ["Typecheck passes", "Unit tests pass"],
            remainingWork: ["Run full build"],
            requiredChecks: ["typecheck", "test"],
            progressPercent: 70,
            progressSummary: "Core logic updated",
            reportedEvidence: ["Edited chatgpt-goals.ts"],
            verifiedChecks: [
                {
                    id: "check-1",
                    source: "gateway_command",
                    name: "typecheck",
                    outcome: "passed",
                    observedAt: "2026-12-02T20:55:00.000Z",
                    stale: false,
                    invalidatedAt: null
                }
            ],
            verification: {
                status: "unverified",
                passedChecks: ["typecheck"],
                failedChecks: [],
                staleChecks: [],
                pendingChecks: ["pending-check"],
                interruptedChecks: ["interrupted-check"],
                unavailableChecks: ["unavailable-check"],
                unknownChecks: ["unknown-check"],
                blockedChecks: ["blocked-check"],
                missingChecks: ["test"],
                remediatedValidatorFailures: ["validator:task-4"]
            },
            checkpoints: [
                {
                    revision: 3,
                    recordedAt: "2026-12-02T20:56:00.000Z",
                    status: "open",
                    progressPercent: 70,
                    progressSummary: "Core logic updated",
                    remainingWorkCount: 1,
                    verifiedCheckCount: 1,
                    fingerprint: "0123456789abcdef"
                }
            ],
            commandsRecovery: "unavailable",
            clearBlockedReason: "Commands workspace cleanup could not be verified.",
            delegatedWork: {
                totalTasks: 1,
                tasks: [{ taskId: "task-9", agent: "explorer", role: "explorer", status: "waiting_for_human", updatedAt: "2026-12-02T20:55:00.000Z" }]
            },
            budget: {
                maxContinuations: 20,
                maxWallTimeMinutes: 120,
                maxNoProgressContinuations: 3
            },
            observedUsage: {
                continuationsDispatched: 2,
                consecutiveNoProgress: 0,
                consecutiveFailures: 0,
                activeElapsedMs: 600_000,
                lastResumedAt: "2026-12-02T20:50:00.000Z",
                lastDispatchAt: "2026-12-02T20:55:00.000Z"
            },
            remainingBudget: {
                continuationsRemaining: 17,
                activeElapsedMs: 600_000,
                wallTimeMinutesRemaining: 110,
                noProgressContinuationsRemaining: 3
            },
            stopReason: null,
            inFlightDispatch: {
                dispatchId: "11111111-1111-4111-8111-111111111111",
                revision: 3,
                mode: "user_confirmed",
                status: "ambiguous",
                progressFingerprint: "0123456789abcdef",
                requestedAt: "2026-12-02T20:55:00.000Z",
                claimedAt: "2026-12-02T20:55:02.000Z",
                settledAt: "2026-12-02T20:55:17.000Z",
                reason: "Message acknowledgment timed out"
            },
            recentDispatches: [
                {
                    dispatchId: "22222222-2222-4222-8222-222222222222",
                    revision: 2,
                    mode: "user_confirmed",
                    status: "denied",
                    requestedAt: "2026-12-02T20:54:00.000Z",
                    claimedAt: "2026-12-02T20:54:02.000Z",
                    settledAt: "2026-12-02T20:54:03.000Z",
                    reason: "Host rejected the earlier continuation"
                }
            ],
            createdAt: "2026-12-02T20:40:00.000Z",
            updatedAt: "2026-12-02T20:56:00.000Z"
        }
    ]
};

test("ChatgptGoalsPanel renders active goals, budgets, gateway-verified checks, and reconciliation controls", () => {
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: STATUS }));
    assert.match(html, /data-chatgpt-goals-status="1 active"/u);
    assert.match(html, /Harden ChatGPT goal lifecycle/u);
    assert.match(html, /Original objective/u);
    assert.match(html, /Preserve workspace ownership while verifying goal completion/u);
    assert.match(html, /Verification: unverified/u);
    assert.match(html, /passed: typecheck/u);
    assert.match(html, /pending: pending-check/u);
    assert.match(html, /interrupted: interrupted-check/u);
    assert.match(html, /input unavailable: unavailable-check/u);
    assert.match(html, /outcome unknown: unknown-check/u);
    assert.match(html, /blocked: blocked-check/u);
    assert.match(html, /missing: test/u);
    assert.match(html, /validator failures resolved: validator:task-4/u);
    assert.match(html, /2\/20 turns used · 1 reserved/u);
    assert.match(html, /Workspace session delegation/u);
    assert.match(html, /Commands recovery/u);
    assert.match(html, /Command cleanup could not be verified/u);
    assert.match(html, /Configured for orchestrator\. Ordinary Chat delivery unverified/u);
    assert.match(html, /explorer · waiting for human · /u);
    assert.match(html, /href="\/usage\?taskId=task-9"/u);
    assert.match(html, /action="\/api\/mcp-gateway\/goals"/u);
    assert.match(html, /Reconcile as delivered/u);
    assert.match(html, /Reconcile as not delivered/u);
    assert.match(html, /Pause/u);
    assert.match(html, /Cancel/u);
    assert.doesNotMatch(html, /name="action" value="clear"/u);
    assert.match(html, /<summary[^>]*>Goal history<\/summary>/u);
    assert.match(html, /Continuation attempts/u);
    assert.match(html, /Message acknowledgment timed out/u);
    assert.match(html, /Claimed 2026-12-02T20:55:02\.000Z/u);
    assert.match(html, /Host rejected the earlier continuation/u);
    assert.match(html, /Checkpoint history/u);
    assert.match(html, /Remaining items 1 · Passing checks 1/u);
    assert.match(html, /Gateway check results/u);
    assert.match(html, /typecheck · Commands · passed/u);
    assert.match(html, /Reported evidence/u);
    assert.match(html, /Edited chatgpt-goals\.ts/u);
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
                        }
                    }
                ]
            }
        })
    );
    assert.match(html, /Enrollment.*revoked/u);
    assert.match(html, /tab_closed: The enrolled tab was closed\./u);
    assert.match(html, /Revoked.*The enrolled tab was closed\./u);
});

test("ChatgptGoalsPanel counts current bound goals separately from retained records", () => {
    const current = STATUS.goals[0]!;
    const completed = { ...current, recordKey: "b".repeat(64), title: "Finished goal record", status: "completed" as const };
    const cancelled = { ...current, recordKey: "c".repeat(64), title: "Cancelled goal record", status: "cancelled" as const };
    const orphaned = { ...current, recordKey: "d".repeat(64), orphaned: true };
    const render = (goals: ChatgptGoalsStatus["goals"]) =>
        renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals } }));

    const mixed = render([current, completed, cancelled, orphaned]);
    assert.match(mixed, /data-chatgpt-goals-status="1 active · 1 orphaned"/u);
    assert.match(mixed, /Finished goal record/u);
    assert.match(mixed, /Cancelled goal record/u);
    const retained = render([completed, cancelled]);
    assert.match(retained, /data-chatgpt-goals-status="No active goals"/u);
    assert.match(retained, /Finished goal record/u);
});

test("ChatgptGoalsPanel lets an operator pause while completion is pending", () => {
    const goal = { ...STATUS.goals[0]!, status: "completion_requested" as const };
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...STATUS, goals: [goal] } }));
    assert.match(html, /name="action" value="pause"/u);
    assert.doesNotMatch(html, /name="action" value="resume"/u);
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
    assert.match(html, /Ordinary Chat delivery.*Not observed/u);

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
    assert.match(html, /data-chatgpt-goals-status="Not observed"/u);
    assert.match(html, /ChatGPT goal state is unavailable\./u);
});

test("fetchChatgptGoals validates schema and fails closed on invalid payloads", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const ok = await fetchChatgptGoals(config, {
        fetchImpl: async () => Response.json(STATUS)
    });
    assert.equal(ok.kind, "ok");

    const bad = await fetchChatgptGoals(config, {
        fetchImpl: async () => Response.json({ ...STATUS, schema: "wrong-schema" })
    });
    assert.equal(bad.kind, "invalid-response");
});


test("Usage goal details render retained goal evidence without operator mutations", () => {
    const html = renderToStaticMarkup(React.createElement(ChatgptGoalDetail, { goal: STATUS.goals[0]! }));
    assert.match(html, /Harden ChatGPT goal lifecycle/u);
    assert.match(html, /href="\/usage\?taskId=task-9"/u);
    assert.doesNotMatch(html, /action="\/api\/mcp-gateway\/goals"/u);
});
