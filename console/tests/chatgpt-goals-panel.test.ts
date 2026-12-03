import assert from "node:assert/strict";
import test from "node:test";

import type { ChatgptGoalsStatus } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ChatgptGoalsPanel } from "../src/features/mcps/ChatgptGoalsPanel.ts";
import { fetchChatgptGoals } from "../src/lib/server/control-api.ts";

const STATUS: ChatgptGoalsStatus = {
  schema: "autodev-chatgpt-goals-v1",
  observedAt: "2026-12-02T21:00:00.000Z",
  automaticContinuationTransport: "unqualified",
  userConfirmedContinuationTransport: "qualified",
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
        missingChecks: ["test"]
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
        continuationsRemaining: 18,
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
        requestedAt: "2026-12-02T20:55:00.000Z",
        claimedAt: "2026-12-02T20:55:02.000Z",
        settledAt: "2026-12-02T20:55:17.000Z",
        reason: "Message acknowledgment timed out"
      },
      recentDispatches: [],
      createdAt: "2026-12-02T20:40:00.000Z",
      updatedAt: "2026-12-02T20:56:00.000Z"
    }
  ]
};

test("ChatgptGoalsPanel renders active goals, budgets, gateway-verified checks, and reconciliation controls", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatgptGoalsPanel, { goals: STATUS })
  );
  assert.match(html, /data-chatgpt-goals-status="1 active"/u);
  assert.match(html, /Harden ChatGPT goal lifecycle/u);
  assert.match(html, /Verification: unverified/u);
  assert.match(html, /passed: typecheck/u);
  assert.match(html, /missing: test/u);
  assert.match(html, /2\/20 turns/u);
  assert.match(html, /action="\/api\/mcp-gateway\/goals"/u);
  assert.match(html, /Reconcile as delivered/u);
  assert.match(html, /Reconcile as not delivered/u);
  assert.match(html, /Pause/u);
  assert.match(html, /Cancel/u);
  assert.match(html, /Clear/u);
});

test("ChatgptGoalsPanel renders unavailable state truthfully", () => {
  const html = renderToStaticMarkup(
    React.createElement(ChatgptGoalsPanel, { goals: null })
  );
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
