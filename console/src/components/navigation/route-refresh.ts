import { isWholePageNavigationPending } from "./whole-page-navigation.ts";

/**
Whether the route should be re-rendered now.

A refresh that lands while the Console is navigating takes the navigation's
place in the router: Next.js keeps the navigation it is running as a
promise in its state, and a refresh replaces that promise with its own, so
the navigation never applies its page -- the address bar does not move and
the page the operator asked for does not arrive.

It is not a rare race. The refresh used to run every five seconds on every
live-count surface, and the navigation to the densest page in the Console
-- the providers table, with a write form for every role and every limit --
takes longer than that to issue its request, so the two landed on top of
each other every time.

So the refresh waits for the navigation. The page that is being replaced
does not need to be reconciled.
*/
export function shouldRefreshRoute(): boolean {
    return !isWholePageNavigationPending();
}

/**
The event that asks for the current route to be re-rendered.

A route refresh is a whole-route re-render, so it is requested only when
the route's own contents have changed underneath it: a write landed, or a
read the page was waiting for produced a new answer to render. It is not a
timer: live state moves through the shared live poll, which reads the
source that changed rather than re-rendering everything around it.
*/
const ROUTE_REFRESH_EVENT = "autodev:refresh-route";

/**
Ask for the current route to be re-rendered now.
*/
export function requestRouteRefresh(target: EventTarget | undefined = (globalThis as { readonly window?: EventTarget }).window): void {
    target?.dispatchEvent(new Event(ROUTE_REFRESH_EVENT));
}

/**
Connect the route-refresh request to the shared Next router owner.
*/
export function registerRouteRefresh(
    refresh: () => void,
    target: EventTarget | undefined = (globalThis as { readonly window?: EventTarget }).window
): () => void {
    if (target === undefined) return () => {};
    const handleRefresh = (): void => refresh();
    target.addEventListener(ROUTE_REFRESH_EVENT, handleRefresh);
    return () => target.removeEventListener(ROUTE_REFRESH_EVENT, handleRefresh);
}
