import { expect, type Page, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";

/**
The navigation, driven the way the operator drives it.

The unit tests cover what the navigation owner asks the router for and in
what order. They cannot cover the thing the operator actually sees: that a
click on a page link moves the address bar and moves the page with it.

That claim has two ways of failing, and both of them were measured here.

The first is a navigation that never commits. The owner used to wait for
the request that carries the destination's page, and a destination the
router already holds needs no request at all -- so the wait was a wait for
something that was never going to happen. Five of thirteen navigations
between the Console's own pages never committed, and every one of them was
a destination the router already held: the operator's click did nothing,
the address bar stayed where it was, and the page did not move.

The second is a navigation that commits too late to be usable. A navigation
that has to fetch the destination's page does not always commit either: the
reducer applies the destination, React renders it, and the commit that moves
the address bar does not run. The owner leaves again when the answer
arrives, and the navigation commits then.

So the spec visits the Console's pages in a circle, more than once, and
asks for the address bar to move every time. A circle is what makes both
failures visible: the second visit to a page is the visit the router
already holds an answer for, and the page the session started on is the
visit the router holds in the least helpful way.
*/

/**
The navigation item of one resource.
*/
function navItem(page: Page, section: string) {
    return page.locator(`[data-nav-item="${section}"]`);
}

/**
Open the Agents page and wait until it has settled.

The Console streams a page, and the streamed copy of the shell sits in the
document until the page takes it over. Clicking a link while the shell is
still there would click the shell's copy of the navigation.
*/
async function openAgentsPage(page: Page): Promise<void> {
    await page.goto("/agents");
    await waitForPageContent(page);
}

/**
Click a destination and wait for the navigation to commit.

The commit is the address bar moving. The page's own content follows it,
and the spec checks that separately, because a navigation that moves the
address bar and leaves the old page on the screen is a different failure
from one that never moves.
*/
async function navigateTo(page: Page, section: string, heading: string): Promise<void> {
    await navItem(page, section).click();
    await expect(page).toHaveURL(new RegExp(`${section}$`, "u"));
    await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
}

test("a click on a page link moves the address bar and the page with it", async ({ page }) => {
    await openAgentsPage(page);

    await navigateTo(page, "providers", "Providers");
    await navigateTo(page, "mcps", "MCPs");
    await navigateTo(page, "usage", "Usage");
});

test("a destination the router already holds still moves the page", async ({ page }) => {
    await openAgentsPage(page);

    // The first visit is a destination the router has to fetch. The second is
    // one it already holds an answer for, and that answer is carried by no
    // request at all: a navigation that waits for a request there waits for
    // one that is never going to be made, and the operator's click does
    // nothing.
    await navigateTo(page, "providers", "Providers");
    await navigateTo(page, "agents", "Agents");
    await navigateTo(page, "providers", "Providers");
});

test("the page the session started on is still a destination", async ({ page }) => {
    await openAgentsPage(page);

    // The router holds the page the session started on in the least helpful
    // way it holds any page: it is not a prefetched page, and a navigation to
    // it has to fetch it for itself.
    await navigateTo(page, "providers", "Providers");
    await navigateTo(page, "agents", "Agents");
    await navigateTo(page, "hooks", "Hooks");
    await navigateTo(page, "agents", "Agents");
});

test("a circle through the Console's pages commits every time", async ({ page }) => {
    await openAgentsPage(page);

    const circle: ReadonlyArray<readonly [string, string]> = [
        ["providers", "Providers"],
        ["mcps", "MCPs"],
        ["usage", "Usage"],
        ["agents", "Agents"],
        ["hooks", "Hooks"],
        ["providers", "Providers"]
    ];

    for (const [section, heading] of circle) {
        await navigateTo(page, section, heading);
    }
});

test("records initial load, live refresh and route navigation timings", async ({ page }) => {
    const requestStarts = new WeakMap<
        object,
        {
            readonly kind: "route-refresh" | "runtime-poll";
            readonly pathname: string;
            readonly prefetch: boolean;
            readonly at: number;
        }
    >();
    const refreshTimings: Array<{
        readonly kind: "route-refresh" | "runtime-poll";
        readonly pathname: string;
        readonly prefetch: boolean;
        readonly durationMs: number;
    }> = [];

    page.on("request", (request) => {
        const url = new URL(request.url());
        const kind = url.pathname === "/api/runtime/live-projection" ? "runtime-poll" : url.searchParams.has("_rsc") ? "route-refresh" : null;
        if (kind === null) return;
        const headers = request.headers();
        requestStarts.set(request, {
            kind,
            pathname: url.pathname,
            prefetch: headers["next-router-prefetch"] === "1" || headers.purpose === "prefetch",
            at: performance.now()
        });
    });
    page.on("requestfinished", (request) => {
        const started = requestStarts.get(request);
        if (started === undefined) return;
        refreshTimings.push({
            kind: started.kind,
            pathname: started.pathname,
            prefetch: started.prefetch,
            durationMs: performance.now() - started.at
        });
    });

    await page.addInitScript(() => {
        const durations: number[] = [];
        Object.defineProperty(globalThis, "__autodevLongTaskDurations", { configurable: true, value: durations });
        if (typeof PerformanceObserver === "undefined" || !PerformanceObserver.supportedEntryTypes.includes("longtask")) return;
        const observer = new PerformanceObserver((list) => {
            durations.push(...list.getEntries().map((entry) => entry.duration));
        });
        observer.observe({ type: "longtask", buffered: true });
    });

    const initialLoadStartedAt = performance.now();
    await openAgentsPage(page);
    const initialLoadMs = performance.now() - initialLoadStartedAt;
    const initialResourceStats = await page.evaluate(() => {
        const scripts = performance
            .getEntriesByType("resource")
            .filter(
                (entry): entry is PerformanceResourceTiming =>
                    entry instanceof PerformanceResourceTiming && entry.name.includes("/_next/static/") && /\.js(?:\?|$)/u.test(entry.name)
            );
        return {
            scriptCount: scripts.length,
            transferBytes: scripts.reduce((total, entry) => total + entry.transferSize, 0),
            encodedBytes: scripts.reduce((total, entry) => total + entry.encodedBodySize, 0)
        };
    });
    await page.mouse.move(1279, 719);

    await page.waitForTimeout(6000);
    const pollTimings = refreshTimings.slice();
    expect(pollTimings.filter((timing) => timing.kind === "runtime-poll")).not.toHaveLength(0);
    expect(pollTimings.filter((timing) => timing.kind === "route-refresh" && !timing.prefetch)).toHaveLength(0);
    const navigationStartedAt = performance.now();
    await navItem(page, "providers").click();
    await expect(page).toHaveURL(/\/providers$/u);
    await waitForPageContent(page);
    const navigationMs = performance.now() - navigationStartedAt;

    console.log(
        "[frontend-perf] " +
            JSON.stringify({
                initialLoadMs,
                initialResourceStats,
                longTaskDurations: await page.evaluate(
                    () => (globalThis as typeof globalThis & { __autodevLongTaskDurations?: number[] }).__autodevLongTaskDurations ?? []
                ),
                pollTimings,
                navigationMs,
                navigationTimings: refreshTimings.slice(pollTimings.length)
            })
    );
});

test("measures navigation while a slow live-count poll is in flight", async ({ page }) => {
    const proxyPort = process.env.AUTODEV_STATE_PROXY_PORT;
    if (proxyPort === undefined) throw new Error("The Playwright state proxy did not publish its port.");

    const stateUrl = `http://127.0.0.1:${proxyPort}/__state`;
    const setState = async (state: "normal" | "slow"): Promise<void> => {
        const response = await page.request.post(stateUrl, { data: { state } });
        expect(response.ok()).toBe(true);
    };

    const requests: Array<{
        readonly kind: "runtime-poll" | "route-refresh";
        readonly pathname: string;
        readonly prefetch: boolean;
        readonly durationMs: number;
        readonly outcome: "finished" | "failed";
    }> = [];
    const requestStarts = new WeakMap<
        object,
        { readonly kind: "runtime-poll" | "route-refresh"; readonly pathname: string; readonly prefetch: boolean; readonly at: number }
    >();
    page.on("request", (request) => {
        const url = new URL(request.url());
        const kind = url.pathname === "/api/runtime/live-projection" ? "runtime-poll" : url.searchParams.has("_rsc") ? "route-refresh" : null;
        if (kind === null || (kind === "route-refresh" && url.pathname !== "/agents" && url.pathname !== "/providers")) return;
        const headers = request.headers();
        requestStarts.set(request, {
            kind,
            pathname: url.pathname,
            prefetch: headers["next-router-prefetch"] === "1" || headers.purpose === "prefetch",
            at: performance.now()
        });
    });
    page.on("requestfinished", (request) => {
        const started = requestStarts.get(request);
        if (started === undefined) return;
        requests.push({ ...started, durationMs: performance.now() - started.at, outcome: "finished" });
    });
    page.on("requestfailed", (request) => {
        const started = requestStarts.get(request);
        if (started === undefined) return;
        requests.push({ ...started, durationMs: performance.now() - started.at, outcome: "failed" });
    });

    await openAgentsPage(page);
    await page.mouse.move(1279, 719);
    await page.waitForTimeout(300);

    const navigationMs = await (async (): Promise<number> => {
        try {
            const pollStarted = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/runtime/live-projection");
            const pollSettled = Promise.race([
                page.waitForEvent("requestfinished", {
                    predicate: (request) => new URL(request.url()).pathname === "/api/runtime/live-projection"
                }),
                page.waitForEvent("requestfailed", {
                    predicate: (request) => new URL(request.url()).pathname === "/api/runtime/live-projection"
                })
            ]);
            await setState("slow");
            await pollStarted;
            await page.waitForTimeout(100);
            await setState("normal");

            const navigationStartedAt = performance.now();
            await navItem(page, "providers").click();
            await expect(page).toHaveURL(/\/providers$/u, { timeout: 8000 });
            await waitForPageContent(page);
            const elapsed = performance.now() - navigationStartedAt;
            await pollSettled;
            return elapsed;
        } finally {
            await setState("normal");
        }
    })();

    expect(navigationMs).toBeLessThan(1000);
    expect(requests.filter((request) => request.kind === "runtime-poll")).not.toHaveLength(0);
    expect(requests.filter((request) => request.kind === "route-refresh" && request.pathname === "/agents" && !request.prefetch)).toHaveLength(0);
    console.log("[frontend-perf] slow-poll " + JSON.stringify({ navigationMs, requests }));
});
