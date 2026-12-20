import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { browserVisibilitySource } from "../src/components/navigation/visibility.ts";

test("the visibility source reads the browser's own answer", () => {
    const listeners = new Map<string, () => void>();
    let state = "hidden";
    const documentReference = {
        get visibilityState(): string {
            return state;
        },
        addEventListener: (type: string, listener: () => void) => {
            listeners.set(type, listener);
        },
        removeEventListener: (type: string) => {
            listeners.delete(type);
        }
    };

    const source = browserVisibilitySource(documentReference);
    assert.equal(source.isVisible(), false, "a hidden page is not visible");

    state = "visible";
    assert.equal(source.isVisible(), true, "a visible page is visible");

    let notified = 0;
    const unsubscribe = source.onVisible(() => {
        notified += 1;
    });
    state = "hidden";
    listeners.get("visibilitychange")?.();
    assert.equal(notified, 0, "a page that is still hidden notifies nobody");

    state = "visible";
    listeners.get("visibilitychange")?.();
    assert.equal(notified, 1, "becoming visible notifies the listener");

    unsubscribe();
    listeners.get("visibilitychange")?.();
    assert.equal(notified, 1, "an unsubscribed listener is not notified");
});

test("a page with no document is visible", () => {
    const source = browserVisibilitySource(undefined);
    assert.equal(source.isVisible(), true, "the server renders a page for an operator who asked for it; there is nothing hidden about that");
});

test("the playtesting watch stops refreshing a session the operator cannot see", () => {
    const source = readFileSync(new URL("../src/features/playtesting/PlaytestingSessionLiveWatch.ts", import.meta.url), "utf8");
    assert.match(source, /visibilitySource\.isVisible\(\)/u, "the watch asks whether the page is visible before it re-reads the session");
    assert.match(source, /visibilitySource\.onVisible\(/u, "the watch refreshes the session as soon as the page is shown again");
});
