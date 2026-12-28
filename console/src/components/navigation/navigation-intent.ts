import type React from "react";

import { ROUTER_STALE_SECONDS } from "../../lib/router-staleness.ts";
import { warmUpWholePage, type WholePageRouter } from "./whole-page-navigation.ts";

/**
Intent events that authorize one dynamic-route prefetch.
*/
interface NavigationIntentHandlers {
    readonly onMouseEnter: () => void;
    readonly onTouchStart: () => void;
    readonly onFocus: React.FocusEventHandler<HTMLAnchorElement>;
}

export function navigationIntentHandlers(onIntent: () => void, onFocus?: React.FocusEventHandler<HTMLAnchorElement>): NavigationIntentHandlers {
    return {
        onMouseEnter: onIntent,
        onTouchStart: onIntent,
        onFocus: (event) => {
            onFocus?.(event);
            onIntent();
        }
    };
}

/**
The Console does not ask for the same destination twice inside the router's
own reuse window: the second ask would be thrown away, because the router
may only reuse a page it fetched for that window. The window is the
Console's live-count cadence, so a destination the operator comes back to
after a moment is warm again -- and one they come back to after a minute
is fetched afresh, which is what a page of live state wants.
*/
const PREFETCH_COOLDOWN_MS = ROUTER_STALE_SECONDS * 1000;

/**
How long a pointer has to rest on a link before the link warms it.

The Console's rail is fourteen links, and a pointer crossing it enters
every link it passes. Each entry used to warm that destination's whole
page: fourteen full page reads for a pointer that was only passing
through, each one a server render of a route the operator may never
open.

The delay is the difference between a pointer that is travelling and a
pointer that has arrived. The destination the pointer settles on is the
one the operator is about to open, and it is warmed when they arrive.
*/
const PREFETCH_INTENT_DELAY_MS = 200;

/**
Create a debounced whole-page warm-up scheduler with per-destination cooldown.

One pending warm-up at a time: the pointer has one destination at a time, and
the last link it entered is the one it is heading towards. A second intent
replaces the first rather than adding to it.
*/
export function createWholePageWarmUp(defaultDelayMs: number = PREFETCH_INTENT_DELAY_MS): {
    readonly schedule: (router: WholePageRouter | null, destination: string, delayMs?: number) => void;
} {
    const recentPrefetches = new Map<string, number>();
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;

    const shouldPrefetch = (destination: string, now: number = Date.now()): boolean => {
        if (!destination) return false;
        const last = recentPrefetches.get(destination);
        if (last !== undefined && now - last < PREFETCH_COOLDOWN_MS) {
            return false;
        }
        recentPrefetches.set(destination, now);
        if (recentPrefetches.size > 200) {
            for (const [key, timestamp] of recentPrefetches) {
                if (now - timestamp >= PREFETCH_COOLDOWN_MS) {
                    recentPrefetches.delete(key);
                }
            }
        }
        return true;
    };

    const cancelPending = (): void => {
        if (pendingTimer === null) return;
        clearTimeout(pendingTimer);
        pendingTimer = null;
    };

    return {
        schedule: (router: WholePageRouter | null, destination: string, delayMs: number = defaultDelayMs): void => {
            cancelPending();
            if (router === null || !destination) return;
            pendingTimer = setTimeout(() => {
                pendingTimer = null;
                // The cooldown is consulted when the warm-up happens rather than when
                // the intent was signalled: a destination that was never warmed was
                // never asked for, and the router would still answer for it.
                if (!shouldPrefetch(destination)) return;
                warmUpWholePage(router, destination);
            }, delayMs);
        }
    };
}
