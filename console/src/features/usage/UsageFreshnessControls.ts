"use client";

import { type UsageRefreshPayload, type UsageRefreshQuery } from "@simulatorlife/autodev-core";
import React from "react";

import { Button } from "../../components/forms/Button.ts";
import { Icon } from "../../components/icons/Icon.ts";
import { CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { FILTER_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { requestRouteRefresh, shouldRefreshRoute } from "../../components/navigation/route-refresh.ts";
import { ResourceUnavailable } from "../../components/status/ResourceUnavailable.ts";
import { NOT_OBSERVED_STATUS, StatusBadge, type StatusBadgeVariant } from "../../components/status/StatusBadge.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { usageApiUrl } from "./usage-contract.ts";
import { ACTIVE_SESSIONS_REFRESH_INTERVAL_MS, HISTORICAL_USAGE_REFRESH_INTERVAL_MS, startUsageRefreshLoop } from "./usage-refresh.ts";

/**
What the page rendered for the scope this bar refreshes.

- `observed`: the page rendered a snapshot, which a failed refresh marks stale
  rather than clearing.
- `pending`: the page rendered without telemetry because the read had not
  answered yet. The bar reads it at once, and refreshes the page when it
  answers so the page renders the answer. Pending is never an empty answer.
- `unavailable`: the page's own read failed, and said so.
*/
type UsageFreshnessSnapshot = "observed" | "pending" | "unavailable";

export interface UsageFreshnessProperties {
    readonly query: UsageRefreshQuery;
    readonly initialObservedAt: string;
    readonly initialLastSuccessAt: string | null;
    readonly snapshot: UsageFreshnessSnapshot;
    readonly intervalMs?: number | undefined;
}

interface RefreshFailure {
    readonly title: string;
    readonly code: string;
    readonly message: string;
    readonly hint: string | null;
}

const UNREADABLE_TITLE = "Usage telemetry could not be read";

function cadenceText(scope: UsageRefreshQuery["scope"], isPaused: boolean, intervalMs: number, scheduledDelayMs: number): string {
    if (isPaused) return "Auto-refresh paused";
    if (scheduledDelayMs > intervalMs) {
        return `Auto-refresh backed off (${Math.round(scheduledDelayMs / 1000)}s)`;
    }
    return scope === "active-sessions-refresh" ? "Auto-refreshes every 5s while visible" : "Auto-refreshes every 60s while visible";
}

function freshnessBadge(
    state: "pending" | "unavailable" | "observed",
    isStale: boolean,
    isPaused: boolean
): {
    readonly status: StatusBadgeVariant;
    readonly label: string;
} {
    if (state === "pending") return { status: "pending", label: "Reading" };
    if (state === "unavailable") return { status: "unavailable", label: "Unavailable" };
    if (isStale) return { status: "unavailable", label: "Stale" };
    if (isPaused) return { status: NOT_OBSERVED_STATUS, label: "Paused" };
    return { status: "ready", label: "Current" };
}

function renderTimestampsMeta(observedAt: string, lastSuccessAt: string | null, cadence: string): React.JSX.Element {
    return React.createElement(
        "span",
        { className: `flex flex-wrap items-center gap-3 ${MUTED_META_CLASS}` },
        React.createElement(
            "span",
            null,
            "Observed ",
            React.createElement(InstantDisplay, {
                value: observedAt,
                label: "Observation time"
            })
        ),
        React.createElement(
            "span",
            null,
            "Last success ",
            React.createElement(InstantDisplay, {
                value: lastSuccessAt,
                label: "Last successful refresh"
            })
        ),
        React.createElement("span", null, cadence)
    );
}

function renderActionButtons(isRefreshing: boolean, isPaused: boolean, onRefresh: () => void, onTogglePaused: () => void): React.JSX.Element {
    const refreshIcon = React.createElement(Icon, {
        name: isRefreshing ? "spinner" : "refresh",
        size: 14,
        className: isRefreshing ? "animate-spin" : undefined
    });
    const refreshText = React.createElement("span", null, isRefreshing ? "Refreshing" : "Refresh");
    const refreshContent = React.createElement("span", { className: "inline-flex items-center gap-1.5" }, refreshIcon, refreshText);

    return React.createElement(
        "div",
        { className: "flex flex-wrap items-center gap-2" },
        React.createElement(
            Button,
            {
                type: "button",
                variant: "secondary",
                size: "compact",
                busy: isRefreshing,
                testId: "usage-refresh-now",
                onClick: onRefresh
            },
            refreshContent
        ),
        React.createElement(
            Button,
            {
                type: "button",
                variant: "quiet",
                size: "compact",
                ariaPressed: isPaused,
                testId: "usage-refresh-toggle",
                onClick: onTogglePaused
            },
            isPaused ? "Resume auto-refresh" : "Pause auto-refresh"
        )
    );
}

function renderRefreshFailureBanner(hasSnapshot: boolean, failure: RefreshFailure | null): React.JSX.Element | null {
    if (failure === null) return null;
    const text = hasSnapshot
        ? `Showing the last confirmed snapshot (stale): refresh failed (${failure.code}) — ${failure.message}`
        : `Latest refresh attempt failed (${failure.code}) — ${failure.message}`;
    return React.createElement(
        "p",
        {
            className: CALLOUT_WARNING_CLASS,
            role: "status",
            "data-usage-freshness-error": failure.code
        },
        text
    );
}

/**
What a pending bar shows below itself: the read in progress, or the reason it
failed with what to do about it.
*/
function renderPendingRead(failure: RefreshFailure | null): React.JSX.Element {
    if (failure !== null) {
        return React.createElement(
            "div",
            { "data-usage-telemetry": "unavailable" },
            React.createElement(ResourceUnavailable, {
                title: failure.title,
                code: failure.code,
                message: failure.message,
                ...(failure.hint !== null && { hint: failure.hint }),
                retry: "none"
            })
        );
    }
    return React.createElement(
        "p",
        { className: MUTED_META_CLASS, role: "status", "data-usage-telemetry": "pending" },
        "Reading Usage telemetry. The historical metrics appear when the read answers."
    );
}

function requestPageRefresh(): void {
    requestRouteRefresh();
}

/**
Freshness bar and visibility-aware auto-refresh controller for `/usage`.

Displays the observation and last-success timestamps, provides manual refresh
and pause/resume controls, backs off on failures, and labels a retained
last-known snapshot as stale when a subsequent refresh fails instead of
clearing or zeroing rendered metrics.

A pending page -- one rendered before its telemetry read answered -- is read
from here at once, and the page is refreshed when the read answers so the
server renders the answer from its cache. A failed read is rendered here as
the unavailable state, because the page's render never saw it.
*/
export function UsageFreshnessControls({
    query,
    initialObservedAt,
    initialLastSuccessAt,
    snapshot,
    intervalMs
}: UsageFreshnessProperties): React.JSX.Element {
    const scope = query.scope;
    const hasSnapshot = snapshot === "observed";
    const isPending = snapshot === "pending";
    // A pending historical page has no rendered snapshot to bypass, so its
    // read takes the cached answer the server page already started.
    const readScope = isPending && scope !== "active-sessions-refresh" ? "dashboard-read" : scope;
    const baseIntervalMs =
        intervalMs ?? (scope === "active-sessions-refresh" ? ACTIVE_SESSIONS_REFRESH_INTERVAL_MS : HISTORICAL_USAGE_REFRESH_INTERVAL_MS);
    const scopeKey = usageApiUrl(query);
    const refreshUrl = usageApiUrl({ ...query, scope: readScope });

    const [observedAt, setObservedAt] = React.useState(initialObservedAt);
    const [lastSuccessAt, setLastSuccessAt] = React.useState<string | null>(initialLastSuccessAt);
    const [isStale, setIsStale] = React.useState(false);
    const [isPaused, setIsPaused] = React.useState(false);
    const [isRefreshing, setIsRefreshing] = React.useState(false);
    const [failure, setFailure] = React.useState<RefreshFailure | null>(null);
    const [scheduledDelayMs, setScheduledDelayMs] = React.useState(baseIntervalMs);

    const pausedReference = React.useRef(isPaused);
    pausedReference.current = isPaused;
    const previousScopeKey = React.useRef(scopeKey);
    const loopReference = React.useRef<{
        readonly stop: () => void;
        readonly triggerNow: () => void;
    } | null>(null);

    React.useEffect(() => {
        const hasScopeChanged = previousScopeKey.current !== scopeKey;
        previousScopeKey.current = scopeKey;
        setObservedAt(initialObservedAt);
        if (hasScopeChanged || initialLastSuccessAt !== null) {
            setLastSuccessAt(initialLastSuccessAt);
        }
        if (!hasScopeChanged && snapshot !== "unavailable") return;
        setIsStale(false);
        setFailure(null);
        setScheduledDelayMs(baseIntervalMs);
    }, [baseIntervalMs, initialLastSuccessAt, initialObservedAt, scopeKey, snapshot]);

    const performRefresh = React.useCallback(async (): Promise<boolean> => {
        setIsRefreshing(true);
        try {
            const response = await fetch(refreshUrl, {
                headers: { accept: "application/json" },
                cache: "no-store"
            });
            let parsed: UsageRefreshPayload | null = null;
            if (response.ok) {
                const bodyRead = await readBoundedJsonResponse(response, {
                    maxBytes: 256 * 1024,
                    timeoutMs: 15_000,
                    label: "Usage refresh response"
                });
                parsed =
                    bodyRead.kind === "ok" && bodyRead.data !== null && typeof bodyRead.data === "object"
                        ? (bodyRead.data as UsageRefreshPayload)
                        : null;
            }
            if (parsed === null) {
                setObservedAt(new Date().toISOString());
                setFailure({
                    title: UNREADABLE_TITLE,
                    code: response.ok ? "autodev_usage_refresh_invalid_response" : `autodev_usage_refresh_http_${response.status}`,
                    message: response.ok ? "Usage refresh returned an unreadable response." : `Usage refresh returned HTTP ${response.status}.`,
                    hint: null
                });
                if (hasSnapshot) setIsStale(true);
                return false;
            }

            setObservedAt(parsed.observedAt);
            if (parsed.status === "ok") {
                setLastSuccessAt(parsed.observedAt);
                setIsStale(false);
                setFailure(null);
                setScheduledDelayMs(baseIntervalMs);
                if (shouldRefreshRoute()) requestPageRefresh();
                return true;
            }

            setFailure({
                title: parsed.failureTitle,
                code: parsed.failureCode,
                message: parsed.failureMessage,
                hint: parsed.failureHint
            });
            if (hasSnapshot) setIsStale(true);
            return false;
        } catch {
            setObservedAt(new Date().toISOString());
            setFailure({
                title: UNREADABLE_TITLE,
                code: "autodev_usage_refresh_unreachable",
                message: "The Console could not complete the Usage refresh request.",
                hint: null
            });
            if (hasSnapshot) setIsStale(true);
            return false;
        } finally {
            setIsRefreshing(false);
        }
    }, [baseIntervalMs, hasSnapshot, refreshUrl]);

    React.useEffect(() => {
        const loop = startUsageRefreshLoop({
            baseIntervalMs,
            refresh: performRefresh,
            isPaused: () => pausedReference.current,
            onScheduledDelay: (delayMs) => setScheduledDelayMs(delayMs)
        });
        loopReference.current = loop;
        return () => {
            loop.stop();
            if (loopReference.current === loop) loopReference.current = null;
        };
    }, [baseIntervalMs, isPaused, performRefresh, scopeKey]);

    // A pending page is read now, not one interval from now: the page is
    // waiting on this read for its numbers. A page that is re-rendered still
    // pending -- a new `initialObservedAt` -- is read again.
    React.useEffect(() => {
        if (isPending) loopReference.current?.triggerNow();
    }, [initialObservedAt, isPending, scopeKey]);

    const readState = hasSnapshot ? "observed" : isPending && failure === null ? "pending" : "unavailable";
    const freshnessState = readState === "observed" ? (isStale ? "stale" : isPaused ? "paused" : "current") : readState;
    const badge = freshnessBadge(readState, isStale, isPaused);
    const cadence = cadenceText(scope, isPaused, baseIntervalMs, scheduledDelayMs);

    const summary = React.createElement(
        "div",
        { className: "flex min-w-0 flex-wrap items-center gap-3" },
        React.createElement(StatusBadge, {
            status: badge.status,
            label: badge.label
        }),
        renderTimestampsMeta(observedAt, lastSuccessAt, cadence)
    );
    const actions = renderActionButtons(
        isRefreshing,
        isPaused,
        () => loopReference.current?.triggerNow(),
        () => setIsPaused((current) => !current)
    );
    const bar = React.createElement(
        "div",
        {
            className: `${FILTER_PANEL_CLASS} flex flex-wrap items-center justify-between gap-3`
        },
        summary,
        actions
    );

    return React.createElement(
        "div",
        {
            className: "flex flex-col gap-2",
            "data-usage-freshness": freshnessState,
            "data-usage-refresh-paused": isPaused ? "true" : "false"
        },
        bar,
        isPending ? renderPendingRead(failure) : renderRefreshFailureBanner(hasSnapshot, failure)
    );
}
