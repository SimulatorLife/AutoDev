import { expect, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";

/**
A control that shows a state names that state.

The agent and model enablement pills wear the item's current value and
activate the opposite, so one control carries both facts. The accessible
name has to carry them too: `aria-label` overrides the button's content, so
a name that carried only the action left the state reachable by sight alone.

Read out of the accessibility tree, every agent row's pill used to announce
"Disable browser-tester" -- and nothing said whether any of them was
currently enabled. The visible word was the state, and it never reached
assistive technology.

This is a rendering claim, so it is measured where it happens: the browser's
own accessible name for the control, against the word the control shows.
*/
test("the agent enablement pill names the state it shows", async ({ page }) => {
    await page.goto("/agents");
    await waitForPageContent(page);

    const pills = page.locator('[data-enablement="agent"]');
    const count = await pills.count();
    expect(count, "the agents page renders enablement pills").toBeGreaterThan(0);

    for (let index = 0; index < count; index += 1) {
        const pill = pills.nth(index);
        const shown = ((await pill.textContent()) ?? "").trim();
        expect(shown.length, "the pill shows its state as a word").toBeGreaterThan(0);

        // The accessible name has to contain the word that is visible, which is
        // WCAG 2.5.3's Label in Name, and it has to state the action as well.
        await expect(pill).toHaveAccessibleName(new RegExp(`^${shown}: `));
    }
});

/**
A tapped switch sends one change and keeps showing the state it still has.

The write is held open and then dropped, so nothing the fixture holds is
changed: until the Runtime answers, the switch must not claim the new state,
and a second tap must not send a second change.
*/
test.describe("by touch, while a change is pending", () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

    for (const { kind, path } of [
        { kind: "agent", path: "/agents" },
        { kind: "provider", path: "/providers" },
        { kind: "model", path: "/providers/claude" },
        { kind: "workspace", path: "/workspaces" },
        { kind: "github-workflow", path: "/github" },
        { kind: "github-managed-job", path: "/github" }
    ]) {
        test(`a ${kind} switch submits once and does not run ahead of the answer`, async ({ page }) => {
            const answer = Promise.withResolvers<undefined>();
            let submissions = 0;
            await page.route("**/api/**", async (route) => {
                if (route.request().method() !== "POST") return route.fallback();
                submissions += 1;
                await answer.promise;
                return route.abort();
            });
            await page.goto(path);
            await waitForPageContent(page);

            const pill = page.locator(`[data-enablement="${kind}"]:enabled`).first();
            const shown = ((await pill.textContent()) ?? "").trim();
            const status = await pill.getAttribute("data-status");
            await pill.tap();
            await expect(page.locator("[data-form-navigation-owner]")).toHaveAttribute("data-form-navigation-status", "submitting");
            await pill.tap({ force: true });

            await expect(pill).toHaveText(shown);
            await expect(pill).toHaveAttribute("data-status", status ?? "");
            expect(submissions).toBe(1);
            answer.resolve(undefined);
            await expect(page.locator("[data-form-navigation-owner]")).toHaveAttribute("data-form-navigation-status", "error");
            await expect(pill).toHaveAttribute("data-status", status ?? "");
        });
    }
});
