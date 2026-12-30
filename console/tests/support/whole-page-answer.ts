/**
The browser's side of the whole-page answer.

The Console's navigation owner learns that the destination's whole page has
arrived from the browser's own record of the request that carries it: the
browser keeps that record, and the owner sees it through a
`PerformanceObserver`. A unit test has no browser to keep one.

So this stands in for the browser: an observer the owner can install, an
address bar the owner can read, and an answer the test can hand it. The
answer is reported the way the browser reports it -- as a finished request
for a destination, carrying the marker that says how the answer was carried.
*/

interface FakeObserver {
    readonly callback: PerformanceObserverCallback;
    observe(): void;
    disconnect(): void;
    takeRecords(): PerformanceEntry[];
}

/**
The observers the owner has installed.
*/
const observers = new Set<FakeObserver>();

class AnswerObserver implements FakeObserver {
    readonly callback: PerformanceObserverCallback;

    constructor(callback: PerformanceObserverCallback) {
        this.callback = callback;
        observers.add(this);
    }

    observe(): void {}

    disconnect(): void {
        observers.delete(this);
    }

    takeRecords(): PerformanceEntry[] {
        return [];
    }
}

/**
Where the address bar says the browser is, when a test has put it somewhere.
*/
const addressState: { current: { readonly href: string } | null } = { current: null };

const browserEvents = new EventTarget();

/**
Give the owner a browser to watch.

Node has an observer of its own, and it keeps the record of Node's
requests -- not the record of the request the owner is waiting for. Without
this, the owner would wait for an answer that never arrives.
*/
export function installWholePageBrowserForTests(): void {
    Object.defineProperty(globalThis, "PerformanceObserver", {
        configurable: true,
        writable: true,
        value: AnswerObserver
    });
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    if (descriptor === undefined || descriptor.configurable) {
        Object.defineProperty(globalThis, "window", {
            configurable: true,
            get: () => (addressState.current === null ? undefined : Object.assign(browserEvents, { location: addressState.current }))
        });
    }
}

/**
Report that the request for a destination has finished.

The answer carries the marker that says how it was carried, because that is
how the owner recognises it: the marker is not part of the destination's
identity.
*/
export function deliverWholePageAnswer(href: string): void {
    // The marker belongs in the query, before the hash: a destination's hash is
    // not part of its identity, and a marker behind the hash would be part of
    // the hash instead.
    const hashIndex = href.indexOf("#");
    const withoutHash = hashIndex === -1 ? href : href.slice(0, hashIndex);
    const hash = hashIndex === -1 ? "" : href.slice(hashIndex);
    const separator = withoutHash.includes("?") ? "&" : "?";
    const name = `https://console.test${withoutHash}${separator}_rsc=test${hash}`;
    const entry = {
        name,
        startTime: 0,
        responseEnd: 1
    } as PerformanceResourceTiming;
    const entries = {
        getEntries: () => [entry],
        getEntriesByName: () => [],
        getEntriesByType: () => []
    } as unknown as PerformanceObserverEntryList;
    for (const observer of observers) {
        observer.callback(entries, observer as unknown as PerformanceObserver);
    }
}

/**
Stand in for the browser's address bar.

The owner reads the address bar to tell a committed navigation from one that
did not commit, so a test that says "the navigation committed" has to be
able to say so.
*/
export function setBrowserAddress(href: string): void {
    const url = new URL(href, "http://console.test");
    addressState.current = { href: url.href };
}

/**
Move through the browser's history, the way Back and Forward do.
*/
export function traverseBrowserHistory(href: string): void {
    setBrowserAddress(href);
    browserEvents.dispatchEvent(new Event("popstate"));
}

/**
Take the browser's address bar away again.
*/
export function clearBrowserAddress(): void {
    addressState.current = null;
}
