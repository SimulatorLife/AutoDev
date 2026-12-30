import assert from "node:assert/strict";
import { test } from "node:test";

import { type FragmentFocusView, registerFragmentFocus } from "../src/components/navigation/fragment-focus.ts";

const ORIGIN = "http://console.test";

interface ClickOptions {
    readonly target?: string;
    readonly metaKey?: boolean;
    readonly prevented?: boolean;
}

/**
A page whose address, elements, animation frame and timer the test moves.
*/
function createPage() {
    const observers = new Set<() => void>();
    const timers = new Map<number, () => void>();
    const elements = new Map<string, { focus: () => void }>();
    const focused: string[] = [];
    const frames: (() => void)[] = [];
    const location = { href: `${ORIGIN}/evaluations`, origin: ORIGIN };
    let timerId = 0;
    const page = Object.assign(new EventTarget(), {
        document: Object.assign(new EventTarget(), { body: {}, querySelector: (selector: string) => elements.get(selector.slice(1)) ?? null }),
        CSS: { escape: (id: string) => id },
        location,
        MutationObserver: class {
            readonly callback: () => void;
            constructor(callback: () => void) {
                this.callback = callback;
            }
            observe(): void {
                observers.add(this.callback);
            }
            disconnect(): void {
                observers.delete(this.callback);
            }
        },
        setTimeout: (callback: () => void) => {
            timerId += 1;
            timers.set(timerId, callback);
            return timerId;
        },
        clearTimeout: (id: number) => timers.delete(id),
        requestAnimationFrame: (callback: () => void) => {
            frames.push(callback);
        }
    });
    const mutate = (): void => {
        for (const callback of observers) callback();
    };
    return {
        view: page as unknown as FragmentFocusView,
        focused,
        waits: () => observers.size + timers.size,
        click(href: string, { target, metaKey = false, prevented = false }: ClickOptions = {}): void {
            const anchor = { href: new URL(href, location.href).href, getAttribute: () => target ?? null };
            const event = new Event("click", { cancelable: true });
            Object.defineProperties(event, {
                target: { value: { closest: () => anchor } },
                button: { value: 0 },
                metaKey: { value: metaKey }
            });
            if (prevented) event.preventDefault();
            page.document.dispatchEvent(event);
        },
        commit(href: string): void {
            location.href = new URL(href, location.href).href;
            mutate();
        },
        traverse(href: string): void {
            location.href = new URL(href, location.href).href;
            page.dispatchEvent(new Event("popstate"));
        },
        render(id: string): void {
            elements.set(id, {
                focus: () => {
                    focused.push(id);
                }
            });
            mutate();
        },
        runFrame(): void {
            for (const frame of frames.splice(0)) frame();
        },
        expire(): void {
            for (const callback of timers.values()) callback();
        }
    };
}

test("a target that renders after the address moves receives the focus once", () => {
    const page = createPage();
    registerFragmentFocus(page.view);
    page.click("/evaluations?id=1#drawer");
    page.runFrame();
    page.commit("/evaluations?id=1#drawer");
    assert.deepEqual(page.focused, []);
    page.render("drawer");
    page.render("other");
    assert.deepEqual(page.focused, ["drawer"]);
    assert.equal(page.waits(), 0);
});

test("a target already on the page receives the focus on the next frame", () => {
    const page = createPage();
    registerFragmentFocus(page.view);
    page.render("drawer");
    page.commit("#drawer");
    page.click("#drawer");
    page.runFrame();
    assert.deepEqual(page.focused, ["drawer"]);
});

const ABANDONMENTS: readonly (readonly [string, (page: ReturnType<typeof createPage>) => void])[] = [
    ["a navigation without a fragment", (page) => page.click("/tools")],
    ["a navigation to another origin", (page) => page.click("https://example.test/#drawer")],
    ["Back", (page) => page.traverse("/evaluations")],
    ["leaving the destination", (page) => page.commit("/tools")],
    ["the wait limit", (page) => page.expire()]
];

for (const [name, abandon] of ABANDONMENTS) {
    test(`${name} ends the wait, so a later target does not take the focus`, () => {
        const page = createPage();
        registerFragmentFocus(page.view);
        page.click("#drawer");
        page.commit("#drawer");
        abandon(page);
        assert.equal(page.waits(), 0);
        page.commit("/evaluations#drawer");
        page.render("drawer");
        page.runFrame();
        assert.deepEqual(page.focused, []);
    });
}

test("a newer fragment navigation replaces the one that is waiting", () => {
    const page = createPage();
    registerFragmentFocus(page.view);
    page.click("#first");
    page.click("#second");
    page.commit("#second");
    page.render("first");
    page.render("second");
    assert.deepEqual(page.focused, ["second"]);
});

test("clicks that do not navigate this page start no wait and keep the current one", () => {
    const page = createPage();
    registerFragmentFocus(page.view);
    page.click("#drawer", { metaKey: true });
    page.click("#drawer", { target: "_blank" });
    page.click("#drawer", { prevented: true });
    page.click("#");
    page.click("#%E0%A4%A");
    assert.equal(page.waits(), 0);
    page.click("#drawer");
    page.click("/tools", { metaKey: true });
    page.commit("#drawer");
    page.render("drawer");
    assert.deepEqual(page.focused, ["drawer"]);
});

test("cleanup ends the wait and stops listening", () => {
    const page = createPage();
    const cleanup = registerFragmentFocus(page.view);
    page.click("#drawer");
    cleanup();
    assert.equal(page.waits(), 0);
    page.click("#drawer");
    assert.equal(page.waits(), 0);
});
