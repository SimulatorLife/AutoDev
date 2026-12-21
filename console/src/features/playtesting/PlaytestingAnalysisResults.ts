/**
Runtime-owned analyst task state and links to persisted review details.
*/
import type {
    ControlApiPlaytestingAnalysesResponse,
    ControlApiPlaytestingAnalysisDispatchResponse,
    ControlApiPlaytestingAnalystRun
} from "@simulatorlife/autodev-core";
import React from "react";

import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { ACTION_LINK_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { playtestingEpisodeHref, type PlaytestingScope } from "./playtesting-url.ts";

type AnalysisReceipt = ControlApiPlaytestingAnalysisDispatchResponse["receipts"][number];

function analysisReceiptList(receipts: readonly AnalysisReceipt[], scope: PlaytestingScope, testId: string): React.JSX.Element | null {
    if (receipts.length === 0) return null;
    return React.createElement(
        "ul",
        {
            className: "list-none p-0 m-0 flex flex-col gap-1",
            "aria-label": "Analyst packet availability receipts"
        },
        ...receipts.map((receipt) =>
            React.createElement(
                "li",
                {
                    key: `${receipt.episodeId}:${receipt.batchId ?? "unknown"}:${receipt.reason}`,
                    className: MUTED_META_CLASS,
                    "data-testid": testId,
                    "data-reason": receipt.reason
                },
                scope.workspaceId === null ? `${receipt.episodeId}: ${receipt.reason} — ${receipt.detail}` : analysisReceiptLink(scope, receipt)
            )
        )
    );
}

/**
The receipt's session link, for the scope that has a workspace to link into.

It lives in its own function so the link's own call chain is not stacked on
top of the list item that carries it.
*/
function analysisReceiptLink(scope: PlaytestingScope, receipt: AnalysisReceipt): React.JSX.Element {
    return React.createElement(
        React.Fragment,
        null,
        React.createElement(
            NavigationLink,
            {
                className: ACTION_LINK_CLASS,
                href: playtestingEpisodeHref(scope, receipt.episodeId, null)
            },
            `Open session ${receipt.episodeId}`
        ),
        `: ${receipt.reason} — ${receipt.detail}`
    );
}

function statusDescription(run: ControlApiPlaytestingAnalystRun): string {
    const requested = run.requestedEpisodeIds.length;
    const persisted = run.reviews.length;
    const progress = `${String(persisted)} of ${String(requested)} selected ${requested === 1 ? "session has" : "sessions have"} a persisted review.`;
    if (run.status === "running") {
        return `Analyst review running; ${progress}`;
    }
    if (run.status === "completed") {
        return `Analyst process completed; ${progress}`;
    }
    if (run.status === "partial") {
        return `Analyst process partially completed; ${progress}`;
    }
    return `The analyst process failed; ${progress}`;
}

export function PlaytestingAnalysisResults({
    result,
    runs,
    stale,
    scope
}: {
    readonly result: ControlApiPlaytestingAnalysisDispatchResponse | null;
    readonly runs: ControlApiPlaytestingAnalysesResponse["runs"];
    readonly stale: boolean;
    readonly scope: PlaytestingScope;
}): React.JSX.Element {
    const runItems = runs.map((run) => {
        return React.createElement(
            "section",
            {
                key: run.analysisId,
                className: "flex flex-col gap-2 border-l-2 border-l-border pl-3",
                "data-testid": "playtesting-analysis-run",
                "data-analysis-id": run.analysisId,
                "data-analysis-status": stale ? "stale" : run.status
            },
            React.createElement(
                "p",
                { className: MUTED_BODY_CLASS },
                statusDescription(run),
                stale ? " Last known status; the Runtime could not refresh it." : ""
            ),
            run.error
                ? React.createElement(
                      "p",
                      {
                          className: MUTED_META_CLASS,
                          "data-testid": "playtesting-analysis-error"
                      },
                      run.error
                  )
                : null,
            run.reviews.length > 0
                ? React.createElement(
                      "ul",
                      { className: "list-none p-0 m-0 flex flex-col gap-1" },
                      ...run.reviews.map((review) =>
                          React.createElement(
                              "li",
                              {
                                  key: review.episodeId,
                                  className: MUTED_META_CLASS,
                                  "data-testid": "playtesting-analysis-review-link",
                                  "data-review-status": review.status
                              },
                              React.createElement(
                                  NavigationLink,
                                  {
                                      className: ACTION_LINK_CLASS,
                                      href: playtestingEpisodeHref(scope, review.episodeId, null)
                                  },
                                  `Open ${review.status} review for ${review.episodeId}`
                              )
                          )
                      )
                  )
                : null,
            analysisReceiptList(run.receipts, scope, "playtesting-analysis-receipt"),
            ...run.budget.map((entry) =>
                React.createElement(
                    "p",
                    {
                        key: entry.batchId,
                        className: MUTED_META_CLASS,
                        "data-testid": "playtesting-analysis-budget"
                    },
                    `${entry.batchId}: ${String(entry.remaining)} of ${String(entry.reviewCap)} critiques remain; ${String(entry.reserved)} reserved.`
                )
            )
        );
    });

    const isNoAnalysisStarted = result !== null && result.analysis === null;
    const noRunMessage = isNoAnalysisStarted
        ? React.createElement(
              "p",
              {
                  className: MUTED_BODY_CLASS,
                  "data-testid": "playtesting-analysis-not-started"
              },
              result.packets.length === 0
                  ? `No analyst process was started: Runtime found no new reviewable packet among ${String(result.requested)} selected sessions.`
                  : "Runtime returned prepared packets but did not start an analyst process."
          )
        : null;
    const dispatchReceipts = isNoAnalysisStarted ? analysisReceiptList(result.receipts, scope, "playtesting-analysis-dispatch-receipt") : null;

    return React.createElement(
        "div",
        {
            "data-testid": "playtesting-selection-result",
            className: "flex flex-col gap-3"
        },
        noRunMessage,
        dispatchReceipts,
        stale && runs.length === 0
            ? React.createElement(
                  "p",
                  {
                      className: MUTED_BODY_CLASS,
                      "data-testid": "playtesting-analysis-stale"
                  },
                  "Analyst status is unavailable. No current state is being shown."
              )
            : null,
        ...runItems
    );
}
