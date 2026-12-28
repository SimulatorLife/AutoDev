import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { createWholePageWarmUp, navigationIntentHandlers } from "../src/components/navigation/navigation-intent.ts";
import type { WholePageRouter } from "../src/components/navigation/whole-page-navigation.ts";

/**
A router that records what it was asked to warm.
*/
function recordingRouter(): {
    readonly router: WholePageRouter;
    readonly warmed: string[];
} {
    const warmed: string[] = [];
    return {
        warmed,
        router: {
            prefetch: (href: string) => {
                warmed.push(href);
            },
            push: () => undefined,
            replace: () => undefined
        }
    };
}

function wait(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 50);
    });
}

test("a pointer that crosses the rail warms only the destination it settled on", async () => {
    const warmUp = createWholePageWarmUp(0);
    const { router, warmed } = recordingRouter();

    // A sweep: the pointer crosses four links in a row.
    warmUp.schedule(router, "/agents", 0);
    warmUp.schedule(router, "/providers", 0);
    warmUp.schedule(router, "/skills", 0);
    warmUp.schedule(router, "/workspaces", 0);

    await wait();

    assert.deepEqual(
        warmed,
        ["/workspaces"],
        "a pointer that was only passing through warms the destination it came to rest on, not every destination it passed"
    );
});

test("a warm-up that was never replaced still happens", async () => {
    const warmUp = createWholePageWarmUp(0);
    const { router, warmed } = recordingRouter();

    warmUp.schedule(router, "/evaluations", 0);
    await wait();

    assert.deepEqual(warmed, ["/evaluations"]);
});

test("the same destination is not warmed twice inside the router's reuse window", async () => {
    const warmUp = createWholePageWarmUp(0);
    const { router, warmed } = recordingRouter();

    warmUp.schedule(router, "/hooks", 0);
    await wait();
    warmUp.schedule(router, "/hooks", 0);
    await wait();

    assert.deepEqual(warmed, ["/hooks"], "the router would throw the second answer away: it may only reuse a page it fetched inside its own window");
});

test("the playtesting poll loop is not re-created when the watch state flips", () => {
    const source = readFileSync(new URL("../src/features/playtesting/active-runs/use-active-runs.ts", import.meta.url), "utf8");
    assert.doesNotMatch(
        source,
        /\}, \[nonce, paused, watching, workspaceId\]\)/u,
        "the watch state flips whenever a poll changes it, and re-running the effect on that flip tore the loop down and built a new one"
    );
    assert.match(
        source,
        /shouldContinue: \(\) =>\s*!pausedReference\.current && isWatching\(runsReference\.current\)/u,
        "the loop reads the watch state from the runs it just merged, which are current the moment they exist"
    );
});

test("focus handling runs alongside the route warm-up intent", () => {
    const events: string[] = [];
    const handlers = navigationIntentHandlers(
        () => {
            events.push("warm-up");
        },
        () => {
            events.push("composite focus");
        }
    );

    handlers.onFocus({} as Parameters<typeof handlers.onFocus>[0]);

    assert.deepEqual(events, ["composite focus", "warm-up"], "a consumer's focus behavior must not be replaced by NavigationLink's prefetch");
});
