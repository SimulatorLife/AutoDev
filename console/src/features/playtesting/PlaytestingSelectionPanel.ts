"use client";

/**
Bounded Console selection and live dispatch to the read-only analyst role.
*/
import {
    type ControlApiPlaytestingAnalysesResponse,
    type ControlApiPlaytestingAnalysisDispatchResponse,
    isRecord,
    type PlaytestEpisode,
    PLAYTESTS_MAX_ANALYSIS_SESSIONS
} from "@simulatorlife/autodev-core";
import { isControlApiPlaytestingAnalysisDispatchResponse } from "@simulatorlife/autodev-core/control-api/playtesting-guards";
import React, { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "../../components/forms/Button.ts";
import { CALLOUT_BAR_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { requestLiveRevalidation } from "../../components/live-poll/live-poll.ts";
import { MUTED_BODY_CLASS } from "../../components/ui/text-classes.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { type AnalystRuns, startAnalystStatusPoll } from "./playtesting-analysis-poll.ts";
import { responseMessage } from "./playtesting-run-messages.ts";
import type { PlaytestingScope } from "./playtesting-url.ts";
import { PlaytestingAnalysisResults } from "./PlaytestingAnalysisResults.ts";
import { PlaytestingSelectedSessions } from "./PlaytestingSelectedSessions.ts";

export const PLAYTESTING_SELECTION_PANEL_ID = "playtesting-analyst-review";

/**
The response body as JSON, or `null` when the body is not JSON at all.

A body the browser cannot parse is not a fact the surface can show, so the
reply's own status is what the caller reads instead.
*/
const ANALYST_DISPATCH_MAX_BYTES = 4 * 1024 * 1024;
const ANALYST_DISPATCH_READ_TIMEOUT_MS = 10_000;

async function readJsonOrNull(response: Response): Promise<unknown> {
    const result = await readBoundedJsonResponse(response, {
        maxBytes: ANALYST_DISPATCH_MAX_BYTES,
        timeoutMs: ANALYST_DISPATCH_READ_TIMEOUT_MS,
        label: "Playtesting analyst dispatch response"
    });
    return result.kind === "ok" ? result.data : null;
}

export async function dispatchAnalystReview(
    workspaceId: string,
    episodeIds: readonly string[]
): Promise<
    | {
          readonly ok: true;
          readonly data: ControlApiPlaytestingAnalysisDispatchResponse;
      }
    | { readonly ok: false; readonly message: string }
> {
    const body = new URLSearchParams({
        workspaceId,
        episodeIds: JSON.stringify(episodeIds)
    });
    const response = await fetch("/api/playtesting/analyses", {
        method: "POST",
        headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded"
        },
        body
    });
    const payload: unknown = await readJsonOrNull(response);
    if (!response.ok) {
        return { ok: false, message: responseMessage(payload) };
    }
    const envelope = isRecord(payload) ? payload : null;
    const data = envelope?.kind === "ok" ? envelope.data : null;
    // The shape is Core's contract; the workspace this read asked for and the
    // selection it asked about are this caller's own correlation.
    if (!isControlApiPlaytestingAnalysisDispatchResponse(data) || data.workspaceId !== workspaceId || data.requested !== episodeIds.length) {
        return { ok: false, message: responseMessage(payload) };
    }
    return { ok: true, data };
}

/**
Dispatch an analyst review, update retained local runs on success, and notify
the shared live-poll revalidation boundary so active or idle observations pick
up the new run immediately without restarting the polling effect.
*/
export async function performAnalystReviewDispatch(options: {
    readonly workspaceId: string;
    readonly episodeIds: readonly string[];
    readonly currentRuns: AnalystRuns;
    readonly onDispatched: (data: ControlApiPlaytestingAnalysisDispatchResponse, nextRuns: AnalystRuns | null) => void;
    readonly revalidationTarget?: EventTarget;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
    const outcome = await dispatchAnalystReview(options.workspaceId, options.episodeIds);
    if (!outcome.ok) return outcome;
    const analysis = outcome.data.analysis;
    const nextRuns = analysis === null ? null : [analysis, ...options.currentRuns.filter((run) => run.analysisId !== analysis.analysisId)];
    options.onDispatched(outcome.data, nextRuns);
    requestLiveRevalidation(options.revalidationTarget);
    return { ok: true };
}

export interface PlaytestingSelectionPanelProperties {
    readonly scope: PlaytestingScope;
    readonly selectedEpisodeIds: readonly string[];
    /**
  The records of the selected sessions, as far as they could be read.
  */
    readonly episodes: readonly PlaytestEpisode[];
    readonly rejectedSelection: boolean;
    readonly onSelectionChange: (episodeIds: readonly string[]) => void;
}

export function PlaytestingSelectionPanel({
    scope,
    selectedEpisodeIds,
    episodes,
    rejectedSelection,
    onSelectionChange
}: PlaytestingSelectionPanelProperties): React.JSX.Element {
    const workspaceId = scope.workspaceId;
    const [pending, setPending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [resultState, setResultState] = useState<{
        readonly workspaceId: string;
        readonly selectionKey: string;
        readonly data: ControlApiPlaytestingAnalysisDispatchResponse;
    } | null>(null);
    const [runsState, setRunsState] = useState<{
        readonly workspaceId: string;
        readonly runs: ControlApiPlaytestingAnalysesResponse["runs"];
    } | null>(null);
    const [statusState, setStatusState] = useState<{
        readonly workspaceId: string;
        readonly stale: boolean;
    } | null>(null);
    const knownRuns = useRef<{
        readonly workspaceId: string;
        readonly runs: ControlApiPlaytestingAnalysesResponse["runs"];
    } | null>(null);

    const selectionKey = selectedEpisodeIds.join("\0");
    const result = resultState?.workspaceId === workspaceId && resultState.selectionKey === selectionKey ? resultState.data : null;
    const runs = runsState?.workspaceId === workspaceId ? runsState.runs : [];
    const stale = statusState?.workspaceId === workspaceId && statusState.stale;

    useEffect(() => {
        setError(null);
    }, [workspaceId, selectionKey]);

    useEffect(() => {
        if (!workspaceId) return () => {};
        return startAnalystStatusPoll({
            workspaceId,
            getRetainedRuns: () => (knownRuns.current?.workspaceId === workspaceId ? knownRuns.current.runs : []),
            onReading: (reading) => {
                if (reading.runs.length > 0 || !reading.stale) {
                    knownRuns.current = {
                        workspaceId,
                        runs: reading.runs
                    };
                    setRunsState({
                        workspaceId,
                        runs: reading.runs
                    });
                }
                setStatusState({ workspaceId, stale: reading.stale });
            }
        });
    }, [workspaceId]);

    const start = useCallback(async () => {
        if (!workspaceId || selectedEpisodeIds.length === 0) return;
        setPending(true);
        setError(null);
        try {
            const currentRuns = knownRuns.current?.workspaceId === workspaceId ? knownRuns.current.runs : [];
            const outcome = await performAnalystReviewDispatch({
                workspaceId,
                episodeIds: selectedEpisodeIds,
                currentRuns,
                onDispatched: (data, nextRuns) => {
                    setResultState({ workspaceId, selectionKey, data });
                    if (nextRuns !== null) {
                        knownRuns.current = {
                            workspaceId,
                            runs: nextRuns
                        };
                        setRunsState({
                            workspaceId,
                            runs: nextRuns
                        });
                    }
                    setStatusState({ workspaceId, stale: false });
                }
            });
            if (!outcome.ok) {
                setError(outcome.message);
            }
        } finally {
            setPending(false);
        }
    }, [selectedEpisodeIds, selectionKey, workspaceId]);

    const resultRunId = result?.analysis?.analysisId;
    const focusedRun = (resultRunId ? runs.find((run) => run.analysisId === resultRunId) : null) ?? result?.analysis ?? runs[0] ?? null;
    const displayedRuns = focusedRun ? [focusedRun, ...runs.filter((run) => run.analysisId !== focusedRun.analysisId)] : runs;

    return React.createElement(
        "section",
        {
            id: PLAYTESTING_SELECTION_PANEL_ID,
            tabIndex: -1,
            "aria-label": "Analyst review",
            className: `${LIST_PANEL_CLASS} flex flex-col gap-3`,
            "data-testid": "playtesting-selection",
            "data-selected": String(selectedEpisodeIds.length)
        },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Analyze the selected sessions"),
        React.createElement(
            "p",
            { className: MUTED_BODY_CLASS },
            "One analyst reads the selected sessions together. It plays nothing, and what it reports are hypotheses, not verified findings. Runtime applies the approved critique budget and says why it leaves a session out."
        ),
        rejectedSelection
            ? React.createElement(
                  "p",
                  {
                      className: `${MUTED_BODY_CLASS} ${CALLOUT_BAR_WARNING_CLASS}`,
                      role: "alert",
                      "data-testid": "playtesting-selection-invalid-query"
                  },
                  `The shared session selection was rejected. Choose at most ${String(PLAYTESTS_MAX_ANALYSIS_SESSIONS)} sessions; nothing was started.`
              )
            : null,
        React.createElement(PlaytestingSelectedSessions, {
            selectedEpisodeIds,
            episodes,
            disabled: pending,
            onSelectionChange
        }),
        React.createElement(
            Button,
            {
                variant: "secondary",
                size: "compact",
                className: "w-fit",
                // A request that is on its way is a control that is working, not a
                // control that is unavailable: it stays in the page's focus order so
                // the operator keeps their place, and a second press is swallowed by
                // the vocabulary rather than starting a second review. The two
                // conditions that are genuinely unavailable -- no workspace, and
                // nothing selected -- still disable it.
                busy: pending,
                disabled: !workspaceId || selectedEpisodeIds.length === 0,
                onClick: () => void start()
            },
            pending ? "Starting analyst review" : "Start analyst review"
        ),
        error
            ? React.createElement(
                  "p",
                  {
                      className: `${MUTED_BODY_CLASS} ${CALLOUT_BAR_WARNING_CLASS}`,
                      "data-testid": "playtesting-selection-error"
                  },
                  error
              )
            : null,
        React.createElement(PlaytestingAnalysisResults, {
            result,
            runs: displayedRuns,
            stale,
            scope
        })
    );
}
