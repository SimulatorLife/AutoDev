import assert from "node:assert/strict";
import test from "node:test";

import { USAGE_API_SCHEMA, type UsageRefreshPayload, type UsageRefreshQuery } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { VisibilitySource } from "../src/components/navigation/visibility.ts";
import { usageApiUrl } from "../src/features/usage/usage-contract.ts";
import {
    ACTIVE_SESSIONS_REFRESH_INTERVAL_MS,
    HISTORICAL_USAGE_REFRESH_INTERVAL_MS,
    startUsageRefreshLoop
} from "../src/features/usage/usage-refresh.ts";
import { UsageFreshnessControls } from "../src/features/usage/UsageFreshnessControls.ts";

function fakeVisibility(): VisibilitySource & {
    readonly setVisible: (isNextVisible: boolean) => void;
} {
    let isVisible = true;
    let listeners: (() => void)[] = [];
    return {
        isVisible: () => isVisible,
        onVisible: (listener: () => void) => {
            listeners.push(listener);
            return () => {
                listeners = listeners.filter((item) => item !== listener);
            };
        },
        setVisible: (isNextVisible: boolean) => {
            const hasBecomeVisible = !isVisible && isNextVisible;
            isVisible = isNextVisible;
            if (hasBecomeVisible) {
                for (const listener of listeners) listener();
            }
        }
    };
}

type RefreshScheduler = NonNullable<Parameters<typeof startUsageRefreshLoop>[0]["scheduler"]>;

function fakeTimerQueue(): {
    readonly scheduler: RefreshScheduler;
    readonly delays: number[];
    readonly flushNext: () => void;
    readonly pendingCount: () => number;
} {
    let nextId = 1;
    const tasks = new Map<number, () => void>();
    const delays: number[] = [];
    return {
        scheduler: {
            setTimeout: (callback: () => void, delayMs: number) => {
                const id = nextId;
                nextId += 1;
                delays.push(delayMs);
                tasks.set(id, callback);
                return id;
            },
            clearTimeout: (handle: number) => {
                tasks.delete(handle);
            }
        } as unknown as RefreshScheduler,
        delays,
        flushNext: () => {
            const first = tasks.entries().next();
            if (first.done) return;
            const [id, callback] = first.value;
            tasks.delete(id);
            callback();
        },
        pendingCount: () => tasks.size
    };
}

test("Usage refresh constants and failure backoff follow the target-state cadence", async () => {
    assert.equal(HISTORICAL_USAGE_REFRESH_INTERVAL_MS, 60_000);
    assert.equal(ACTIVE_SESSIONS_REFRESH_INTERVAL_MS, 5000);

    const queue = fakeTimerQueue();
    const handle = startUsageRefreshLoop({
        baseIntervalMs: HISTORICAL_USAGE_REFRESH_INTERVAL_MS,
        refresh: async () => false,
        isPaused: () => false,
        scheduler: queue.scheduler,
        visibility: fakeVisibility(),
        canRefresh: () => true
    });
    assert.deepEqual(queue.delays, [60_000]);

    for (const expectedDelay of [120_000, 240_000, 300_000, 300_000]) {
        queue.flushNext();
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(queue.delays.at(-1), expectedDelay);
    }

    handle.stop();
    assert.equal(queue.pendingCount(), 0);
});

test("startUsageRefreshLoop pauses when hidden, backs off on failures, and resumes on visibility", async () => {
    const queue = fakeTimerQueue();
    const visibility = fakeVisibility();
    let hasSucceeded = true;
    let calls = 0;

    const handle = startUsageRefreshLoop({
        baseIntervalMs: HISTORICAL_USAGE_REFRESH_INTERVAL_MS,
        refresh: async () => {
            calls += 1;
            return hasSucceeded;
        },
        isPaused: () => false,
        scheduler: queue.scheduler,
        visibility,
        canRefresh: () => true
    });

    assert.deepEqual(queue.delays, [60_000]);

    hasSucceeded = false;
    queue.flushNext();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(calls, 1);
    assert.deepEqual(queue.delays, [60_000, 120_000]);

    hasSucceeded = true;
    queue.flushNext();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(calls, 2);
    assert.deepEqual(queue.delays, [60_000, 120_000, 60_000]);

    visibility.setVisible(false);
    queue.flushNext();
    await Promise.resolve();
    assert.equal(calls, 2, "hidden page does not trigger scheduled refresh");

    visibility.setVisible(true);
    await Promise.resolve();
    assert.equal(calls, 3, "becoming visible triggers an immediate catch-up tick");

    handle.stop();
    assert.equal(queue.pendingCount(), 0);
});

test("startUsageRefreshLoop honors pause state and supports manual refresh", async () => {
    const queue = fakeTimerQueue();
    const visibility = fakeVisibility();
    let calls = 0;

    const handle = startUsageRefreshLoop({
        baseIntervalMs: HISTORICAL_USAGE_REFRESH_INTERVAL_MS,
        refresh: async () => {
            calls += 1;
            return true;
        },
        isPaused: () => true,
        scheduler: queue.scheduler,
        visibility,
        canRefresh: () => true
    });

    assert.equal(queue.pendingCount(), 0);
    handle.triggerNow();
    await Promise.resolve();
    assert.equal(calls, 1, "manual trigger still runs while auto-refresh is paused");
    assert.equal(queue.pendingCount(), 0);

    handle.stop();
});

test("generated Usage queries serialize arrays as repeated same-origin parameters", () => {
    const refresh: UsageRefreshQuery = {
        scope: "dashboard-refresh",
        range: "7D",
        workspace: ["a/b", "second"]
    };
    assert.equal(usageApiUrl(refresh), "/api/usage?scope=dashboard-refresh&range=7D&workspace=a%2Fb&workspace=second");

    assert.equal(usageApiUrl({ scope: "dashboard-read", range: "24H" }), "/api/usage?scope=dashboard-read&range=24H");
    assert.equal(usageApiUrl({ scope: "active-sessions-refresh" }), "/api/usage?scope=active-sessions-refresh");

    const payload: UsageRefreshPayload = {
        schema: USAGE_API_SCHEMA,
        scope: "dashboard-refresh",
        status: "error",
        observedAt: "2026-11-27T12:00:00.000Z",
        failureTitle: "Usage query failed",
        failureCode: "autodev_openlit_usage_http_503",
        failureMessage: "Service unavailable",
        failureHint: "Check the OpenLIT Usage endpoint status.",
        httpStatus: 503
    };
    assert.equal(payload.failureCode, "autodev_openlit_usage_http_503");
});

test("UsageFreshnessControls renders observation timestamps and accessible controls", () => {
    const observed = "2026-11-27T12:00:00.000Z";
    const markup = renderToStaticMarkup(
        React.createElement(UsageFreshnessControls, {
            query: { scope: "dashboard-refresh", range: "24H" },
            initialObservedAt: observed,
            initialLastSuccessAt: observed,
            snapshot: "observed"
        })
    );

    assert.match(markup, /data-usage-freshness="current"/u);
    assert.match(markup, /Current/u);
    assert.match(markup, /2026-11-27 12:00:00 UTC/u);
    assert.match(markup, /Auto-refreshes every 60s while visible/u);
    assert.match(markup, /data-button="usage-refresh-now"/u);
    assert.match(markup, /data-button="usage-refresh-toggle"/u);
    assert.match(markup, /Pause auto-refresh/u);
});

test("UsageFreshnessControls renders a pending read as its own state, never as an empty answer", () => {
    const markup = renderToStaticMarkup(
        React.createElement(UsageFreshnessControls, {
            query: { scope: "dashboard-refresh", range: "24H" },
            initialObservedAt: "2026-12-04T12:00:00.000Z",
            initialLastSuccessAt: null,
            snapshot: "pending"
        })
    );

    assert.match(markup, /data-usage-freshness="pending"/u);
    assert.match(markup, />Reading</u);
    assert.match(markup, /data-usage-telemetry="pending"/u);
    assert.match(markup, /The historical metrics appear when the read answers/u);
    assert.doesNotMatch(markup, /Unavailable|Stale|data-usage-freshness-error/u);
});
