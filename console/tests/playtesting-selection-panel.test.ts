import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    PLAYTESTS_MAX_ANALYSIS_SESSIONS
} from "@simulatorlife/autodev-core";
import {
    isControlApiPlaytestingAnalysesResponse,
    isControlApiPlaytestingAnalysisDispatchResponse
} from "@simulatorlife/autodev-core/control-api/playtesting-guards";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { requestLiveRevalidation } from "../src/components/live-poll/live-poll.ts";
import type { VisibilitySource } from "../src/components/navigation/visibility.ts";
import { type AnalystRuns, type AnalystStatusReading, startAnalystStatusPoll } from "../src/features/playtesting/playtesting-analysis-poll.ts";
import { parsePlaytestingScope } from "../src/features/playtesting/playtesting-url.ts";
import { PlaytestingAnalysisResults } from "../src/features/playtesting/PlaytestingAnalysisResults.ts";
import {
    dispatchAnalystReview,
    performAnalystReviewDispatch,
    PlaytestingSelectionPanel
} from "../src/features/playtesting/PlaytestingSelectionPanel.ts";

const scope = parsePlaytestingScope({
    view: "sessions",
    workspaceId: "fixture/game"
});

const run = {
    analysisId: "analysis-1",
    workspaceId: "fixture/game",
    analysisKind: "discovery" as const,
    status: "completed" as const,
    createdAt: "2026-10-14T12:00:00.000Z",
    finishedAt: "2026-10-14T12:00:05.000Z",
    requestedEpisodeIds: ["episode-1", "episode-2"],
    packets: [
        {
            episodeId: "episode-1",
            batchId: "batch-1",
            packetId: "packet-1"
        }
    ],
    receipts: [
        {
            episodeId: "episode-2",
            batchId: null,
            reason: "unknown-session",
            detail: "The session does not exist in the authorized workspace."
        }
    ],
    budget: [],
    reviews: [
        {
            episodeId: "episode-1",
            reviewId: "review-1",
            status: "hypothesis" as const
        }
    ],
    error: null
};

test("the Console action starts the bounded read-only analyst role", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingSelectionPanel, {
            scope,
            selectedEpisodeIds: ["episode-1"],
            episodes: [],
            rejectedSelection: false,
            onSelectionChange: () => {}
        })
    );

    assert.match(markup, /aria-label="Analyst review"/u);
    assert.match(markup, /Analyze the selected session/u);
    assert.match(markup, /It plays nothing, and what it reports are hypotheses/u);
    // A selected session whose record was not read is still named and removable.
    assert.match(markup, /data-selected-session="episode-1"/u);
    assert.match(markup, /could not be read for this session/u);
    assert.match(markup, /aria-label="Remove session episode-1 from the review"/u);
    assert.match(markup, /Start analyst review/u);
});

test("an oversized shareable selection is explicitly rejected without truncation", () => {
    const oversizedSelection = Array.from({ length: PLAYTESTS_MAX_ANALYSIS_SESSIONS + 1 }, (_, index) => `episode-${String(index + 1)}`).join(",");
    const rejectedScope = parsePlaytestingScope({
        view: "sessions",
        workspaceId: "fixture/game",
        sessions: oversizedSelection
    });
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingSelectionPanel, {
            scope: rejectedScope,
            selectedEpisodeIds: rejectedScope.selectedEpisodeIds,
            episodes: [],
            rejectedSelection: rejectedScope.invalidSelection,
            onSelectionChange: () => {}
        })
    );

    assert.equal(rejectedScope.selectedEpisodeIds.length, 0);
    assert.match(markup, /shared session selection was rejected/u);
    assert.match(markup, /nothing was started/u);
    assert.match(markup, /data-selected="0"/u);
    assert.match(markup, /disabled=""/u);
});

test("dispatch with no prepared packet renders the Runtime receipt and session link", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingAnalysisResults, {
            scope,
            result: {
                schema: "autodev-control-playtesting-analysis-v1",
                operation: "dispatch",
                workspaceId: "fixture/game",
                requested: 1,
                packets: [],
                receipts: [
                    {
                        episodeId: "episode-unverified",
                        batchId: "batch-unverified",
                        reason: "packet-unavailable",
                        detail: "Player-visible analyst review is withheld because the game's observation/UI equivalence is unverified for this episode's trace; the step is recorded without being projected into player-visible evidence."
                    }
                ],
                budget: [],
                analysis: null
            },
            runs: [],
            stale: false
        })
    );

    assert.match(markup, /No analyst process was started/u);
    assert.match(markup, /playtesting-analysis-dispatch-receipt/u);
    assert.match(markup, /packet-unavailable/u);
    assert.match(markup, /observation\/UI equivalence is unverified/u);
    assert.match(markup, /Open session episode-unverified/u);
});

test("persisted analyst review and unavailable receipts link to their full session details", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingAnalysisResults, {
            scope,
            result: null,
            runs: [run],
            stale: false
        })
    );

    assert.match(markup, /Analyst process completed; 1 of 2 selected sessions have a persisted review./u);
    assert.match(markup, /playtesting-analysis-review-link/u);
    assert.match(markup, /Open hypothesis review for episode-1/u);
    assert.match(markup, /href="\/playtesting\/sessions\/episode-1\?view=sessions&amp;workspaceId=fixture%2Fgame"/u);
    assert.match(markup, /Open session episode-2/u);
    assert.match(markup, /href="\/playtesting\/sessions\/episode-2\?view=sessions&amp;workspaceId=fixture%2Fgame"/u);
    assert.match(markup, /does not exist in the authorized workspace/u);
});

test("status failures are rendered as stale rather than current", () => {
    const markup = renderToStaticMarkup(
        React.createElement(PlaytestingAnalysisResults, {
            scope,
            result: null,
            runs: [run],
            stale: true
        })
    );

    assert.match(markup, /data-analysis-status="stale"/u);
    assert.match(markup, /Last known status/u);
});

test("the Core contract guards accept valid analyst dispatch and list responses and refuse mismatches", () => {
    const dispatch = {
        schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
        operation: "dispatch",
        workspaceId: "fixture/game",
        requested: 2,
        packets: run.packets,
        receipts: run.receipts,
        budget: run.budget,
        analysis: run
    };
    assert.equal(isControlApiPlaytestingAnalysisDispatchResponse(dispatch), true);
    assert.equal(isControlApiPlaytestingAnalysisDispatchResponse({ ...dispatch, analysis: null }), false);

    const analyses = {
        schema: CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
        workspaceId: "fixture/game",
        runs: [run]
    };
    assert.equal(isControlApiPlaytestingAnalysesResponse(analyses), true);
    assert.equal(isControlApiPlaytestingAnalysesResponse({ ...analyses, runs: [{ ...run, analysisKind: "scored" }] }), false);
    assert.equal(isControlApiPlaytestingAnalysesResponse({ ...analyses, runs: [{ ...run, workspaceId: "other/game" }] }), false);
});

test("the Console refuses an analyst dispatch for another workspace or another selection", async (t) => {
    const dispatch = {
        schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
        operation: "dispatch",
        workspaceId: "fixture/game",
        requested: 2,
        packets: run.packets,
        receipts: run.receipts,
        budget: run.budget,
        analysis: run
    };
    t.mock.method(globalThis, "fetch", (async () => Response.json({ kind: "ok", data: dispatch }, { status: 200 })) as typeof globalThis.fetch);

    assert.equal((await dispatchAnalystReview("fixture/game", ["episode-1", "episode-2"])).ok, true);
    assert.equal((await dispatchAnalystReview("other/game", ["episode-1", "episode-2"])).ok, false);
    assert.equal((await dispatchAnalystReview("fixture/game", ["episode-1"])).ok, false);
});

function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

function createFakeVisibility(isVisibleInitially: boolean): VisibilitySource & {
    readonly setVisible: (isVisible: boolean) => void;
} {
    let isPageVisible = isVisibleInitially;
    let listeners: (() => void)[] = [];
    return {
        isVisible: () => isPageVisible,
        onVisible: (listener: () => void) => {
            listeners.push(listener);
            return () => {
                listeners = listeners.filter((entry) => entry !== listener);
            };
        },
        setVisible: (isVisible: boolean) => {
            const wasHidden = !isPageVisible;
            isPageVisible = isVisible;
            if (wasHidden && isVisible) {
                for (const listener of listeners) listener();
            }
        }
    };
}

function createFakeTimeoutScheduler(): {
    readonly scheduler: Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
    readonly delays: number[];
    readonly pendingCount: () => number;
    readonly fireNext: () => boolean;
} {
    let nextId = 1;
    const pending = new Map<number, { readonly callback: () => void; readonly delay: number }>();
    const delays: number[] = [];
    return {
        scheduler: {
            setTimeout: ((callback: () => void, delay = 0) => {
                const id = nextId++;
                delays.push(delay);
                pending.set(id, { callback, delay });
                return id as unknown as ReturnType<typeof setTimeout>;
            }) as typeof globalThis.setTimeout,
            clearTimeout: ((id: ReturnType<typeof setTimeout>) => {
                pending.delete(id as unknown as number);
            }) as typeof globalThis.clearTimeout
        },
        delays,
        pendingCount: () => pending.size,
        fireNext: () => {
            const first = pending.entries().next().value;
            if (!first) return false;
            const [id, entry] = first;
            pending.delete(id);
            entry.callback();
            return true;
        }
    };
}

function analysesEnvelope(workspaceId: string, runs: AnalystRuns): Response {
    return Response.json(
        {
            kind: "ok",
            data: {
                schema: CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
                workspaceId,
                runs
            }
        },
        { status: 200 }
    );
}

const runningRun = {
    ...run,
    analysisId: "analysis-running",
    status: "running" as const,
    finishedAt: null,
    createdAt: "2026-10-14T12:01:00.000Z"
};

test("analyst status poll skips hidden tabs and reads immediately on visibility return", async () => {
    const visibility = createFakeVisibility(false);
    const timers = createFakeTimeoutScheduler();
    const readings: AnalystStatusReading[] = [];
    let requests = 0;

    const stop = startAnalystStatusPoll({
        workspaceId: "fixture/game",
        visibility,
        timeoutScheduler: timers.scheduler,
        fetchImpl: (async () => {
            requests += 1;
            return analysesEnvelope("fixture/game", [runningRun]);
        }) as typeof fetch,
        onReading: (reading) => {
            readings.push(reading);
        }
    });

    await flushMicrotasks();
    assert.equal(requests, 0, "hidden tab issues 0 status requests (down from 5 over 20s under bespoke polling)");
    assert.equal(timers.pendingCount(), 0);

    visibility.setVisible(true);
    await flushMicrotasks();
    assert.equal(requests, 1, "returning to visible triggers one immediate read");
    assert.equal(readings[0]?.status, "observed");
    assert.deepEqual(timers.delays, [1500]);

    stop();
});

test("analyst status poll preserves 1500->3000->6000->8000ms backoff and stops recurring on terminal responses", async () => {
    const visibility = createFakeVisibility(true);
    const timers = createFakeTimeoutScheduler();
    const revalidationTarget = new EventTarget();
    const readings: AnalystStatusReading[] = [];
    const completedRunningRun = {
        ...runningRun,
        status: "completed" as const,
        finishedAt: "2026-10-14T12:02:00.000Z"
    };
    const responses: AnalystRuns[] = [[runningRun], [runningRun], [runningRun], [runningRun], [runningRun], [completedRunningRun]];
    let calls = 0;

    const stop = startAnalystStatusPoll({
        workspaceId: "fixture/game",
        visibility,
        timeoutScheduler: timers.scheduler,
        revalidationTarget,
        fetchImpl: (async () => {
            const runs = responses[calls] ?? [completedRunningRun];
            calls += 1;
            return analysesEnvelope("fixture/game", runs);
        }) as typeof fetch,
        onReading: (reading) => {
            readings.push(reading);
        }
    });

    await flushMicrotasks();
    for (let step = 0; step < 5; step += 1) {
        assert.equal(timers.fireNext(), true);
        await flushMicrotasks();
    }

    assert.equal(calls, 6);
    assert.deepEqual(timers.delays, [1500, 3000, 6000, 8000, 8000]);
    assert.equal(timers.pendingCount(), 0, "terminal all-non-running response stops recurring timers");
    assert.equal(readings.at(-1)?.keepPolling, false);

    // Revalidation while idle triggers an immediate read and restarts backoff cleanly if active again.
    responses[6] = [runningRun];
    requestLiveRevalidation(revalidationTarget);
    await flushMicrotasks();
    assert.equal(calls, 7);
    assert.deepEqual(timers.delays, [1500, 3000, 6000, 8000, 8000, 1500]);

    stop();
});

test("analyst status poll retains stale state on failures, retries initial failures, and merges missing active runs", async () => {
    const visibility = createFakeVisibility(true);
    const timers = createFakeTimeoutScheduler();
    const readings: AnalystStatusReading[] = [];
    let attempt = 0;

    const stop = startAnalystStatusPoll({
        workspaceId: "fixture/game",
        visibility,
        timeoutScheduler: timers.scheduler,
        fetchImpl: (async () => {
            attempt += 1;
            if (attempt === 1) return Response.json({ error: "temporary outage" }, { status: 503 });
            if (attempt === 2) return analysesEnvelope("fixture/game", [runningRun]);
            if (attempt === 3) return analysesEnvelope("fixture/game", [run]);
            if (attempt === 4) return analysesEnvelope("other/game", [run]);
            throw new Error("network dropped");
        }) as typeof fetch,
        onReading: (reading) => {
            readings.push(reading);
        }
    });

    // Attempt 1: initial failure -> stale + scheduled retry at 1500ms.
    await flushMicrotasks();
    assert.equal(readings[0]?.stale, true);
    assert.equal(readings[0]?.keepPolling, true);
    assert.deepEqual(timers.delays, [1500]);

    // Attempt 2: recovers with running run -> observed + backoff continues at 3000ms.
    assert.equal(timers.fireNext(), true);
    await flushMicrotasks();
    assert.equal(readings[1]?.status, "observed");
    assert.equal(readings[1]?.stale, false);
    assert.deepEqual(
        readings[1]?.runs.map((entry) => entry.analysisId),
        ["analysis-running"]
    );

    // Attempt 3: server omits previously known running run -> merged and marked stale.
    assert.equal(timers.fireNext(), true);
    await flushMicrotasks();
    assert.equal(readings[2]?.status, "stale");
    assert.equal(readings[2]?.stale, true);
    assert.equal(readings[2]?.keepPolling, true);
    assert.deepEqual(
        readings[2]?.runs.map((entry) => entry.analysisId),
        ["analysis-running", "analysis-1"]
    );

    // Attempt 4: mismatched workspaceId is refused and retains stale runs.
    assert.equal(timers.fireNext(), true);
    await flushMicrotasks();
    assert.equal(readings[3]?.status, "stale");
    assert.equal(readings[3]?.stale, true);
    assert.deepEqual(
        readings[3]?.runs.map((entry) => entry.analysisId),
        ["analysis-running", "analysis-1"]
    );

    // Attempt 5: thrown fetch error retains stale runs and keeps retrying while active.
    assert.equal(timers.fireNext(), true);
    await flushMicrotasks();
    assert.equal(readings[4]?.status, "stale");
    assert.equal(readings[4]?.keepPolling, true);
    assert.deepEqual(timers.delays, [1500, 3000, 6000, 8000, 8000]);

    stop();
});

test("analyst status poll aborts on workspace switch/cleanup, suppresses late replies, and coalesces in-flight revalidations without overlap", async () => {
    const visibility = createFakeVisibility(true);
    const timers = createFakeTimeoutScheduler();
    const revalidationTarget = new EventTarget();
    const readings: AnalystStatusReading[] = [];
    let activeRequests = 0;
    let maximumConcurrent = 0;
    let firstSignal: AbortSignal | undefined;
    let settleFirst: (() => void) | undefined;
    let callCount = 0;

    const stopFirst = startAnalystStatusPoll({
        workspaceId: "fixture/game",
        visibility,
        timeoutScheduler: timers.scheduler,
        revalidationTarget,
        fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
            callCount += 1;
            activeRequests += 1;
            maximumConcurrent = Math.max(maximumConcurrent, activeRequests);
            if (callCount === 1) {
                firstSignal = init?.signal ?? undefined;
                return new Promise<Response>((resolve) => {
                    settleFirst = () => {
                        activeRequests -= 1;
                        resolve(analysesEnvelope("fixture/game", [run]));
                    };
                });
            }
            activeRequests -= 1;
            return analysesEnvelope("fixture/game", [run]);
        }) as typeof fetch,
        onReading: (reading) => {
            readings.push(reading);
        }
    });

    assert.equal(callCount, 1);
    requestLiveRevalidation(revalidationTarget);
    requestLiveRevalidation(revalidationTarget);
    assert.equal(callCount, 1, "revalidations during an in-flight read do not start overlapping requests");

    settleFirst?.();
    await flushMicrotasks();
    assert.equal(callCount, 2, "multiple in-flight revalidations coalesce into one immediate follow-up read");
    assert.equal(maximumConcurrent, 1);

    // Now simulate workspace switch / unmount while a request is in flight.
    let abortableSignal: AbortSignal | undefined;
    let resolveLate: (() => void) | undefined;
    const readingsAfterSwitch: AnalystStatusReading[] = [];
    const stopSecond = startAnalystStatusPoll({
        workspaceId: "fixture/other",
        visibility,
        timeoutScheduler: timers.scheduler,
        fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
            abortableSignal = init?.signal ?? undefined;
            return new Promise<Response>((resolve) => {
                resolveLate = () => resolve(analysesEnvelope("fixture/other", [runningRun]));
            });
        }) as typeof fetch,
        onReading: (reading) => {
            readingsAfterSwitch.push(reading);
        }
    });

    assert.equal(abortableSignal?.aborted, false);
    stopSecond();
    assert.equal(abortableSignal?.aborted, true, "cleanup aborts the in-flight status fetch");
    resolveLate?.();
    await flushMicrotasks();
    assert.equal(readingsAfterSwitch.length, 0, "late replies after cleanup publish nothing");
    assert.equal(firstSignal?.aborted, false);

    stopFirst();
});

test("successful analyst review dispatch updates retained runs and triggers shared live revalidation without restarting the poll", async (t) => {
    const visibility = createFakeVisibility(true);
    const timers = createFakeTimeoutScheduler();
    const revalidationTarget = new EventTarget();
    let retainedRuns: AnalystRuns = [];
    const readings: AnalystStatusReading[] = [];
    let statusRequests = 0;

    const dispatchPayload = {
        schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
        operation: "dispatch" as const,
        workspaceId: "fixture/game",
        requested: 2,
        packets: runningRun.packets,
        receipts: runningRun.receipts,
        budget: runningRun.budget,
        analysis: runningRun
    };

    const stop = startAnalystStatusPoll({
        workspaceId: "fixture/game",
        visibility,
        timeoutScheduler: timers.scheduler,
        revalidationTarget,
        getRetainedRuns: () => retainedRuns,
        fetchImpl: (async () => {
            statusRequests += 1;
            // First read returns terminal completed run (poll goes idle); second read after dispatch returns running run.
            return analysesEnvelope("fixture/game", statusRequests === 1 ? [run] : [runningRun, run]);
        }) as typeof fetch,
        onReading: (reading) => {
            retainedRuns = reading.runs;
            readings.push(reading);
        }
    });

    await flushMicrotasks();
    assert.equal(statusRequests, 1);
    assert.equal(timers.pendingCount(), 0, "poll is idle after terminal initial read");

    // Failed dispatch does not signal revalidation.
    t.mock.method(globalThis, "fetch", (async () => Response.json({ error: "denied" }, { status: 400 })) as typeof fetch);
    const failedDispatch = await performAnalystReviewDispatch({
        workspaceId: "fixture/game",
        episodeIds: ["episode-1", "episode-2"],
        currentRuns: retainedRuns,
        revalidationTarget,
        onDispatched: () => assert.fail("failed dispatch must not invoke onDispatched")
    });
    await flushMicrotasks();
    assert.equal(failedDispatch.ok, false);
    assert.equal(statusRequests, 1);

    // Successful dispatch updates local runs and triggers immediate shared revalidation.
    t.mock.method(globalThis, "fetch", (async () => Response.json({ kind: "ok", data: dispatchPayload }, { status: 200 })) as typeof fetch);
    const succeededDispatch = await performAnalystReviewDispatch({
        workspaceId: "fixture/game",
        episodeIds: ["episode-1", "episode-2"],
        currentRuns: retainedRuns,
        revalidationTarget,
        onDispatched: (_data, nextRuns) => {
            if (nextRuns !== null) retainedRuns = nextRuns;
        }
    });
    await flushMicrotasks();
    assert.equal(succeededDispatch.ok, true);
    assert.equal(statusRequests, 2, "successful dispatch immediately revalidates the idle status poll");
    assert.deepEqual(timers.delays, [1500], "active run after revalidation resumes at the initial 1500ms cadence");
    assert.equal(readings.at(-1)?.runs[0]?.analysisId, "analysis-running");

    stop();
});
