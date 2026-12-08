/**
The Console's whole-page navigation owner.

A Next.js client navigation commits -- the address bar moves and the page
moves with it -- when the destination's whole page is in the router's
prefetch cache *and the router has it in hand* at the moment the navigation
is dispatched. The browser acceptance measured both halves of that on this
Console: a navigation whose destination was already in the router's cache
committed every time, and a navigation that had to answer for itself did
not commit at all.

So the Console asks for the destination's whole page first -- a full
prefetch, because a partial prefetch answers with the route's loading state
rather than with the page -- and navigates second.

The owner leaves for the destination in the same turn as the ask, and it
leaves again for every answer the destination produces.

The first leave is what commits a destination the router already holds:
there is no request to wait for, the router answers it from its cache, and
the navigation commits at once. The owner does not wait for that answer
before it leaves, because a wait on a request that is never going to be
made is a wait that never ends -- and the browser acceptance measured
exactly that: of thirteen navigations between the Console's own pages, five
never committed, and every one of them a destination the router already
held. The operator's click did nothing at all: the URL stayed where it was
and the page did not move.

The leaves after that are for the destinations the router has to fetch. A
navigation that answers for itself does not always commit -- the reducer
applies the destination, React renders it, and the commit that moves the
address bar does not run. Leaving again, with the page in the router's cache
by then, is what commits it. The owner stops as soon as the address bar has
moved, so the ordinary navigation leaves once and the hard one leaves a few
times.

Nothing here waits on the page's clock. The browser acceptance holds that
clock still on purpose -- a feedback that dismisses itself after five
seconds has to be told apart from one the operator closed, and the way to
tell them apart is to stop the clock -- so a wait on a timer would stop
with it.
*/

export type WholePageNavigationMode = "push" | "replace";

export interface WholePageNavigationOptions {
    readonly mode?: WholePageNavigationMode | undefined;
    readonly scroll?: boolean | undefined;
}

export interface WholePageRouter {
    /**
  Ask for the destination's page.
  
  Asking with no kind is asking for the whole page: Next.js's prefetch
  answers with the full page unless it is told otherwise. A partial prefetch
  answers with the route's loading state rather than with the page, and a
  navigation that finds that answer waiting for it never commits.
  */
    readonly prefetch: (href: string) => void;
    readonly push: (href: string, options?: { readonly scroll?: boolean }) => void;
    readonly replace: (href: string, options?: { readonly scroll?: boolean }) => void;
}

/**
The two facts the owner reads from the browser: where the address bar is, and
the browser's own record of the request that carries an answer.

The owner reads them through this seam. In the browser the seam is the
browser; a unit test has no browser to read either from, and stands in for
one here.
*/
export interface WholePageBrowser {
    /**
  Where the address bar is now, or nothing when there is no browser to ask.
  */
    readonly address: () => { readonly href: string; readonly pathname: string; readonly search: string } | null;
    /**
  Watch the requests that carry the answers, or nothing when the browser
  keeps no such record.
  */
    readonly observeAnswers: (callback: PerformanceObserverCallback) => PerformanceObserver | null;
}

/**
The browser itself.
*/
const browser: WholePageBrowser = {
    address: () => {
        const view = globalThis.window;
        if (view === undefined) return null;
        const current = view.location;
        return { href: current.href, pathname: current.pathname, search: current.search };
    },
    observeAnswers: (callback) => {
        if (typeof PerformanceObserver === "undefined") return null;
        return new PerformanceObserver(callback);
    }
};

/**
The browser the tests stand in for; the browser itself when there is none.
*/
const browserState: { forTests: WholePageBrowser | null } = { forTests: null };

/**
Stand in for the browser the owner reads.

A unit test has no address bar to read and no observer to watch the requests
that carry an answer with, so the tests stand in for both here.
*/
export function setWholePageBrowserForTests(stand: WholePageBrowser | null): void {
    browserState.forTests = stand;
}

function currentBrowser(): WholePageBrowser {
    return browserState.forTests ?? browser;
}

/**
Whether the destination is one the Console routes in place.

A destination that leaves the Console belongs to the browser: the browser
opens it in the way the operator asked for.
*/
export function isLocalWholePageDestination(href: string): boolean {
    return href.startsWith("/") && !href.startsWith("//");
}

/**
The identity of a destination: where it is, without the marker that says how
the answer for it was carried.
*/
function destinationKey(href: string): string {
    const url = new URL(href, "http://console.invalid");
    const parameters = new URLSearchParams(url.search);
    parameters.delete("_rsc");
    const query = parameters.toString();
    return query.length > 0 ? `${url.pathname}?${query}` : url.pathname;
}

function destinationKeyOf(requestUrl: string): string | null {
    try {
        const url = new URL(requestUrl);
        if (!url.searchParams.has("_rsc")) return null;
        return destinationKey(`${url.pathname}${url.search}`);
    } catch {
        return null;
    }
}

/**
Whether the browser is already at the destination.

The address bar is the only place a committed navigation shows itself, and
it is the one thing the owner can read without a clock.
*/
function isAtDestination(href: string): boolean {
    const current = currentBrowser().address();
    if (current === null) return false;
    const url = new URL(href, current.href);
    return current.pathname === url.pathname && current.search === url.search;
}

/**
How many times the owner leaves for a destination before it stops.

The bound is a bound, not a plan: a navigation that has committed does not
answer again, and the owner stops as soon as the address bar has moved.
*/
const MAX_ATTEMPTS = 3;

/**
The navigation the owner is on; a newer one replaces it.
*/
const navigationState: {
    pendingNavigation: number;
    activeWaiter: { readonly key: string; readonly run: () => void } | null;
    activeDestination: string | null;
    answerObserver: PerformanceObserver | null;
} = {
    pendingNavigation: 0,
    activeWaiter: null,
    activeDestination: null,
    answerObserver: null
};

/**
Watch the requests that carry the answers.

The browser's own record of a request is the signal: the answer is in hand
when the request that carries it has finished. Watching it costs the page
nothing -- the browser is keeping that record either way -- and it is an
event rather than a question, so it does not need a clock to ask it with.
*/
function installAnswerObserver(): void {
    if (navigationState.answerObserver !== null) return;
    const observer = currentBrowser().observeAnswers((list) => {
        for (const entry of list.getEntries()) {
            const key = destinationKeyOf(entry.name);
            if (key === null || navigationState.activeWaiter === null || navigationState.activeWaiter.key !== key) continue;
            navigationState.activeWaiter.run();
        }
    });
    if (observer === null) return;
    navigationState.answerObserver = observer;
    observer.observe({ type: "resource", buffered: true });
}

/**
Ask for the destination's whole page.

The ask is the whole point: a navigation that leaves with the destination's
page already on its way finds the page in the router's cache instead of
asking for it while the navigation is on its way.
*/
export function warmUpWholePage(router: WholePageRouter, href: string): void {
    if (!router || !isLocalWholePageDestination(href)) return;
    installAnswerObserver();
    router.prefetch(href);
}

/**
Leave for the destination, in place.
*/
function dispatch(router: WholePageRouter, href: string, mode: WholePageNavigationMode, options: { readonly scroll?: boolean }): void {
    if (mode === "replace") {
        router.replace(href, { scroll: options.scroll ?? false });
        return;
    }
    router.push(href, { scroll: options.scroll ?? false });
}

/**
Navigate to the destination, with its whole page on the way.

The owner leaves in the same turn as the ask, so a destination the router
already holds commits at once, and it leaves again for every answer the
destination produces, so a destination the router had to fetch commits too.
*/
export function navigateToWholePage(router: WholePageRouter, href: string, options: WholePageNavigationOptions = {}): void {
    if (!router || !isLocalWholePageDestination(href)) return;
    const mode = options.mode ?? "push";
    const token = ++navigationState.pendingNavigation;
    const key = destinationKey(href);
    let attempts = 0;

    // Ask for the destination's whole page, so that the router holds it by the
    // time the navigation leaves.
    warmUpWholePage(router, href);

    /**
  Leave for the destination.
  
  The first leave carries the destination's page on its way, which is what
  commits a destination the router already holds. The leaves after that are
  for a destination the router had to fetch: that navigation answers for
  itself, and the router does not always commit it. Leaving again, with the
  page in the router's cache by then, is what commits it.
  */
    const leave = (isFirst: boolean): void => {
        if (navigationState.pendingNavigation !== token || attempts >= MAX_ATTEMPTS) return;
        if (!isFirst && isAtDestination(href)) return;
        attempts += 1;
        dispatch(router, href, mode, { scroll: options.scroll ?? false });
    };

    navigationState.activeDestination = href;
    leave(true);

    // A newer navigation replaces the one that was waiting.
    navigationState.activeWaiter = {
        key,
        run: (): void => {
            if (navigationState.pendingNavigation !== token) return;
            leave(false);
        }
    };
}

/**
Whether the Console is navigating.

The answer matters to anything else that asks the router to do work while a
navigation is in flight, and the live-count refresh is that thing.

Next.js's router keeps the navigation it is running as a promise in its
state, and a `router.refresh()` replaces that promise with its own -- so a
refresh that lands while a navigation is in flight takes the navigation's
place, and the navigation never applies its page: the address bar does not
move and the page the operator asked for does not arrive. It is not a rare
race either. The refresh runs every five seconds, and the navigation to the
densest page in the Console -- the providers table, with a write form for
every role and every limit -- takes longer than that to issue its request,
so the navigation and the refresh landed on top of each other every time.

Measured in Chromium with the refresh left on: the navigation to
`/providers` issued its request three seconds after the click, the request
was cancelled, and the address bar stayed where it was. With the refresh
left off: the same navigation committed in 575 milliseconds.

So the refresh waits for the navigation. The address bar is the only place
a committed navigation shows itself, and it is the one thing the owner can
read without a clock.
*/
export function isWholePageNavigationPending(): boolean {
    if (navigationState.activeDestination === null) return false;
    return !isAtDestination(navigationState.activeDestination);
}

/**
Forget the navigation the owner was on; the tests need a clean slate.
*/
export function clearWholePageNavigationForTests(): void {
    navigationState.activeWaiter = null;
    navigationState.activeDestination = null;
    navigationState.pendingNavigation = 0;
    navigationState.answerObserver?.disconnect();
    navigationState.answerObserver = null;
}
