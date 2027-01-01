import { expect, test } from "@playwright/test";
import { isSessionDiagnosticsReport, type RecoveryDiagnosticsReportContract, type SessionDiagnosticsReport } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ChatgptGoalsPanel } from "../src/features/mcps/chatgpt-goals/index.ts";
import { RecoveryBlockersPanel } from "../src/features/mcps/RecoveryBlockersPanel.ts";
import { SessionDiagnosticsView, type SessionDiagnosticsViewState } from "../src/features/usage/SessionDiagnosticsView.ts";
import { waitForPageContent } from "./acceptance-helpers.ts";
import { GOALS_FIXTURE } from "./execution-lookup-fixture.ts";
import { DIAGNOSTICS_SESSION_ID, sessionDiagnosticsReport } from "./session-diagnostics-fixture.ts";

function recoveryReportWithThirteenDetails(): RecoveryDiagnosticsReportContract {
    const count = 13;
    return {
        summary: {
            totalCoordinators: count,
            blockedCoordinators: count,
            totalCommandLeases: count,
            blockedCommandLeases: count
        },
        xacpxCoordinators: Array.from({ length: count }, (_, index) => ({
            directoryHash: `directory-${index}`,
            coordinatorSession: `coordinator-${index + 1}`,
            workspace: `/workspace-${index}`,
            liveOwner: false,
            mayHaveExecuted: true,
            terminal: false,
            legacyDirty: false,
            recoveryState: "failed_process_observation",
            blockingScopes: [],
            recommendedAction: "Inspect coordinator checkpoint and reconcile.",
            recoveryTickets: 1,
            settledTickets: 0,
            checkpointDigest: `digest-${index}`
        })),
        commandLeaseRoots: [{ rootIndex: 1, status: "observed", active: 0, unresolved: count, notLaunched: 0, settled: 0 }],
        commandLeases: Array.from({ length: count }, (_, index) => ({
            rootIndex: 1,
            processEvidence: "unresolved",
            launchProvenNotStarted: false,
            workspaceKey: `workspace-${index + 1}`,
            recoveryGuardPresent: true,
            state: "unverifiable",
            supervised: false,
            holder: null,
            command: null,
            isHolderAlive: false,
            isCommandAlive: false,
            settlement: "uncertain"
        })),
        specializedTurns: {
            status: "observed",
            reservations: Array.from({ length: count }, (_, index) => ({
                id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
                provider: "codex",
                model: "gpt-6-luna",
                supervisorPid: null,
                state: "unverified",
                recommendedAction: "Inspect supervisor settlement evidence."
            }))
        }
    };
}

function diagnosticsReportWithThirteenToolNames(): SessionDiagnosticsReport {
    const base = sessionDiagnosticsReport();
    const aggregates = base.aggregates as Record<string, unknown>;
    const toolCallsByName = Object.fromEntries(Array.from({ length: 13 }, (_, index) => [`tool-${String(index + 1).padStart(2, "0")}`, index + 1]));
    const toolCallsTotal = Object.values(toolCallsByName).reduce((total, calls) => total + calls, 0);
    const report: unknown = {
        ...base,
        aggregates: {
            ...aggregates,
            toolCallsCoverage: "observed",
            toolCallsTotal,
            toolCallsByName
        }
    };
    if (!isSessionDiagnosticsReport(report)) throw new Error("The retained tool fixture must match the diagnostics contract.");
    return report;
}

function renderSessionDiagnostics(): React.JSX.Element {
    const state: SessionDiagnosticsViewState = {
        scope: { kind: "session", sessionId: DIAGNOSTICS_SESSION_ID },
        sessionId: DIAGNOSTICS_SESSION_ID,
        range: "24H",
        tab: "overview",
        spanOffset: 0,
        spanLimit: 50,
        spanSort: "desc",
        eventsOffset: 0,
        eventsLimit: 50,
        itemsOffset: 0,
        itemsLimit: 50,
        threadId: undefined,
        failureCategory: undefined
    };
    return SessionDiagnosticsView({
        state,
        report: diagnosticsReportWithThirteenToolNames(),
        diagnosticsFailure: null,
        spans: null,
        spansFailure: null,
        spanHrefFor: () => "/usage"
    });
}

test("retained detail disclosures expand by keyboard without another request", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/providers");
    await waitForPageContent(page);
    const recoveryReport = recoveryReportWithThirteenDetails();
    const recoveryPanel = React.createElement(RecoveryBlockersPanel, { report: recoveryReport });
    const sessionPanel = renderSessionDiagnostics();
    const content = renderToStaticMarkup(React.createElement(React.Fragment, null, recoveryPanel, sessionPanel));
    await page.setContent(content);

    const requests: string[] = [];
    page.on("request", (request) => {
        requests.push(request.url());
    });

    const coordinatorDetails = page.locator('[data-retained-expansion="coordinators"]');
    const thirteenthCoordinator = page.getByText(/coordinator-13/u);
    const nonexistentCoordinator = page.getByText(/coordinator-14/u);
    const firstExpandedTool = page.getByText("tool-01", { exact: true });
    const nonexistentTool = page.getByText("tool-14", { exact: true });
    const coordinatorSummary = coordinatorDetails.locator("summary");
    await expect(coordinatorDetails).not.toHaveAttribute("open", "");
    await expect(thirteenthCoordinator).toBeHidden();
    await coordinatorSummary.focus();
    await page.keyboard.press("Enter");
    await expect(coordinatorDetails).toHaveAttribute("open", "");
    await expect(thirteenthCoordinator).toBeVisible();

    const toolDetails = page.locator('[data-retained-tool-expansion="true"]');
    const toolSummary = toolDetails.locator("summary");
    await expect(toolDetails).not.toHaveAttribute("open", "");
    await expect(firstExpandedTool).toBeHidden();
    await toolSummary.focus();
    await page.keyboard.press("Space");
    await expect(toolDetails).toHaveAttribute("open", "");
    await expect(firstExpandedTool).toBeVisible();

    expect(requests).toEqual([]);
    await expect(nonexistentCoordinator).toHaveCount(0);
    await expect(nonexistentTool).toHaveCount(0);
});

test("enrolled browser tabs stay short on a phone and open one at a time", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/mcps");
    await waitForPageContent(page);
    const reason = "The focused tab was not the requesting conversation.";
    const browserTabs = Array.from({ length: 13 }, (_, index) => ({
        enrollmentId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        status: "revoked" as const,
        browserConversationId: null,
        conversationKey: null,
        role: null,
        createdAt: "2026-12-03T18:00:00.000Z",
        verifiedAt: null,
        revokedAt: "2026-12-03T18:01:00.000Z",
        revokedReason: reason,
        inFlightDispatchId: null,
        lastDecision: null,
        origin: "goal_request" as const,
        activation: {
            state: "failed" as const,
            requestedAt: "2026-12-03T18:00:00.000Z",
            expiresAt: "2026-12-03T18:15:00.000Z",
            settledAt: "2026-12-03T18:01:00.000Z",
            outcome: reason
        }
    }));
    const markup = renderToStaticMarkup(React.createElement(ChatgptGoalsPanel, { goals: { ...GOALS_FIXTURE, browserTabs } }));
    // The panel takes the page's place inside `main`, so it keeps its stylesheet.
    await page.locator("main").evaluate((main, html) => {
        main.innerHTML = html;
    }, markup);

    const tabs = page.getByRole("listitem").filter({ hasText: "Awaiting browser identity" });
    await expect(tabs).toHaveCount(13);
    const entries = await tabs.all();
    for (const tab of entries) {
        await expect(tab.getByText(`Enrollment revoked: ${reason}`)).toBeVisible();
        const box = await tab.boundingBox();
        expect(box?.height, "a folded tab takes at most a quarter of the screen").toBeLessThan(211);
    }
    const first = tabs.first();
    await expect(first.getByText("Goal activation")).toBeHidden();
    await first.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(first.getByText("Goal activation")).toBeVisible();
    await expect(tabs.nth(1).getByText("Goal activation")).toBeHidden();
});
