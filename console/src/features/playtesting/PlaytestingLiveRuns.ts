"use client";

/**
Client host for live batch monitoring.

Mounted next to the run controls so starting a batch and watching it are one
surface. The focused batch lives in the URL, so a refresh or Back keeps the
operator on the same batch rather than resetting them to a list.
*/
import type { ControlApiPlaytestingRunRecord } from "@simulatorlife/autodev-core";
import React, { useCallback, useEffect, useRef, useState } from "react";

import { CALLOUT_BAR_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { MUTED_BODY_CLASS } from "../../components/ui/text-classes.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { isTerminal, PlaytestingActiveRunsPanel, readRunStatus, type UsePlaytestingActiveRunsResult } from "./active-runs/index.ts";
import { responseMessage } from "./playtesting-run-messages.ts";
import type { PlaytestingScope } from "./playtesting-url.ts";

const PLAYTESTING_LIVE_RUN_MAX_BYTES = 4 * 1024 * 1024;
const PLAYTESTING_LIVE_RUN_READ_TIMEOUT_MS = 10_000;

/**
The response body as JSON, or `null` when the body is not JSON at all.

A body the browser cannot parse is not a fact the surface can show, so the
reply's own status is what the caller reads instead.
*/
async function readJsonOrNull(response: Response): Promise<unknown> {
    const result = await readBoundedJsonResponse(response, {
        maxBytes: PLAYTESTING_LIVE_RUN_MAX_BYTES,
        timeoutMs: PLAYTESTING_LIVE_RUN_READ_TIMEOUT_MS,
        label: "Playtesting run response"
    });
    return result.kind === "ok" ? result.data : null;
}

async function postCancel(workspaceId: string, batchId: string): Promise<{ ok: true } | { ok: false; message: string }> {
    // The route ID already identifies the batch; its form contract accepts only
    // workspaceId, so do not send a redundant, rejected body field.
    const body = new URLSearchParams({ workspaceId });
    const response = await fetch(`/api/playtesting/runs/${encodeURIComponent(batchId)}/cancel`, {
        method: "POST",
        headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded"
        },
        body
    });
    const payload: unknown = await readJsonOrNull(response);
    if (!response.ok) return { ok: false, message: responseMessage(payload) };
    return { ok: true };
}

/**
Cancellation is confirmed against a server-read status, never against the
browser's own idea of what the batch was doing a moment ago.
*/
async function isBatchStillRunning(workspaceId: string, batchId: string, expected: ControlApiPlaytestingRunRecord): Promise<boolean> {
    if (isTerminal(expected)) {
        return false;
    }
    // The browser endpoint accepts workspaceId only; the server-side proxy
    // supplies Runtime's waitMs=0 parameter itself.
    const query = new URLSearchParams({ workspaceId });
    const response = await fetch(`/api/playtesting/runs/${encodeURIComponent(batchId)}?${query}`, { headers: { accept: "application/json" } });
    const payload: unknown = await readJsonOrNull(response);
    if (!response.ok) throw new Error(responseMessage(payload));
    const record = readRunStatus(payload, batchId);
    if (!record) throw new Error("The Runtime returned an incompatible run-status response.");
    return record.status === "running" || record.status === "persisting";
}

export interface PlaytestingLiveRunsProperties {
    readonly workspaceId: string;
    readonly scope: PlaytestingScope;
    /**
  Focused batch, read from the URL so refresh and Back restore it.
  */
    readonly initialFocusedBatchId: string | null;
    readonly showEmptyState: boolean;
    readonly allowCancel: boolean;
    readonly cancelUnavailableReason: string | null;
    /**
  The dashboard's single status owner, shared with the run start card.
  */
    readonly live: UsePlaytestingActiveRunsResult;
}

export function PlaytestingLiveRuns({
    workspaceId,
    scope,
    initialFocusedBatchId,
    showEmptyState,
    allowCancel,
    cancelUnavailableReason,
    live
}: PlaytestingLiveRunsProperties): React.JSX.Element {
    const { state, refresh, watching } = live;
    const [busyBatchId, setBusyBatchId] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [focusedBatchId, setFocusedBatchId] = useState<string | null>(initialFocusedBatchId);
    const [autoFocusApplied, setAutoFocusApplied] = useState(initialFocusedBatchId !== null);
    const previousInitialFocus = useRef(initialFocusedBatchId);

    useEffect(() => {
        if (initialFocusedBatchId !== null && initialFocusedBatchId !== previousInitialFocus.current) {
            setFocusedBatchId(initialFocusedBatchId);
            setAutoFocusApplied(true);
        }
        previousInitialFocus.current = initialFocusedBatchId;
    }, [initialFocusedBatchId]);

    useEffect(() => {
        if (focusedBatchId !== null || autoFocusApplied) return;
        const active = state.runs.find((run) => !isTerminal(run.record));
        if (!active) {
            return;
        }

        setFocusedBatchId(active.batchId);
        setAutoFocusApplied(true);
    }, [autoFocusApplied, focusedBatchId, state.runs]);

    // The focused batch is address state. Writing it through the History API
    // (and reading it back on popstate) is what makes a refresh or Back return
    // the operator to the batch they were watching instead of a bare list.
    const focusBatch = useCallback((batchId: string | null) => {
        setFocusedBatchId(batchId);
        setAutoFocusApplied(true);
        const url = new URL(globalThis.location.href);
        if (batchId === null) url.searchParams.delete("liveBatch");
        else url.searchParams.set("liveBatch", batchId);
        globalThis.history.pushState(null, "", url);
    }, []);

    useEffect(() => {
        const onPopState = (): void => {
            setFocusedBatchId(new URLSearchParams(globalThis.location.search).get("liveBatch"));
            setAutoFocusApplied(true);
        };
        globalThis.addEventListener("popstate", onPopState);
        return () => globalThis.removeEventListener("popstate", onPopState);
    }, []);

    const cancel = useCallback(
        async (batchId: string) => {
            const known = state.runs.find((run) => run.batchId === batchId);
            if (!known) return;
            setBusyBatchId(batchId);
            setActionError(null);
            if (!globalThis.confirm(`Cancel playtest batch ${batchId}? The run cannot be resumed.`)) {
                setBusyBatchId(null);
                return;
            }
            try {
                // Confirm against a fresh server read before mutating, so a batch that
                // finished between polls is not cancelled as if it were live.
                const stillRunning = await isBatchStillRunning(workspaceId, batchId, known.record);
                if (!stillRunning) {
                    setActionError("The batch is no longer running, so it was not cancelled. Refresh to see its final status.");
                    refresh();
                    return;
                }
                const result = await postCancel(workspaceId, batchId);
                if (!result.ok) {
                    setActionError(result.message);
                    return;
                }
                refresh();
            } catch (error) {
                setActionError(error instanceof Error ? error.message : "The Console could not confirm the batch cancellation.");
            } finally {
                setBusyBatchId(null);
            }
        },
        [refresh, state.runs, workspaceId]
    );

    return React.createElement(
        "div",
        { className: "flex flex-col gap-4" },
        React.createElement(PlaytestingActiveRunsPanel, {
            scope,
            runs: state.runs,
            freshness: state.freshness,
            lastFailure: state.lastFailure,
            watching,
            onRefresh: refresh,
            focusedBatchId,
            showEmptyState,
            onFocusBatch: focusBatch,
            onCancel: allowCancel ? cancel : null,
            cancelUnavailableReason,
            busyBatchId
        }),
        actionError
            ? React.createElement(
                  "p",
                  {
                      className: `${MUTED_BODY_CLASS} ${CALLOUT_BAR_WARNING_CLASS}`,
                      "data-testid": "playtesting-live-runs-action-error"
                  },
                  actionError
              )
            : null
    );
}
