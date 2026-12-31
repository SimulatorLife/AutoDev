import { expect, test } from "@playwright/test";

import { movingElements, SWEEP_ROUTES, waitForPageContent } from "./acceptance-helpers.ts";

/**
No motion runs when the operator has asked for reduced motion.

The target state names it in the acceptance contract: "Accessibility:
named controls, live-region announcement without incessant focus changes,
accessible data tables, reduced motion."

The check is the browser's own answer rather than a reading of the source:
the page is rendered with `prefers-reduced-motion: reduce` emulated, and
every element is asked whether it moves or would move when it changes.
A settled page shows few of the Console's moving parts, so the busy states
are held open and asked the same question.
*/
test("no motion runs when the operator asked for reduced motion", async ({ page }) => {
    const moving: string[] = [];
    let measured = 0;

    for (const path of SWEEP_ROUTES) {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(path);
        await waitForPageContent(page);

        const found = await movingElements(page);
        measured += found.counted;
        for (const finding of found.moving) moving.push(`${path}: ${finding}`);
    }

    expect(
        moving,
        "an operator who asked for reduced motion must not be given motion: the preference is a system setting, and a pulse is the animation nobody checks"
    ).toEqual([]);
    // The sweep has to have read something: a Console that failed to render would
    // answer every route with an error page, and an error page animates nothing
    // -- so a sweep that found nothing would pass the rule above without having
    // looked at a single element.
    expect(measured, "the sweep has to read the elements the Console renders, not an error page").toBeGreaterThan(20);
});

test.describe("while work is in progress", () => {
    test.use({ contextOptions: { reducedMotion: "reduce" } });

    test("a provider re-check shows its progress without turning", async ({ page }) => {
        const answer = Promise.withResolvers<undefined>();
        await page.route("**/api/providers/*/check", async (route) => {
            await answer.promise;
            await route.abort();
        });
        await page.goto("/providers");
        await waitForPageContent(page);
        const control = page.locator("[data-provider-check]").first();
        await control.click();
        const form = page.locator("form[aria-busy='true']");
        await expect(form).toHaveCount(1);
        await expect(form.locator("svg.animate-spin")).toBeVisible();
        expect((await movingElements(page)).moving).toEqual([]);
        answer.resolve(undefined);
    });

    test("a Usage refresh says so without turning", async ({ page }) => {
        const answer = Promise.withResolvers<undefined>();
        await page.route("**/api/usage**", async (route) => {
            await answer.promise;
            await route.abort();
        });
        await page.goto("/usage");
        await waitForPageContent(page);
        const refresh = page.locator('[data-button="usage-refresh-now"]');
        await refresh.click();
        await expect(refresh).toHaveText("Refreshing");
        await expect(refresh.locator("svg.animate-spin")).toBeVisible();
        expect((await movingElements(page)).moving).toEqual([]);
        answer.resolve(undefined);
    });
});
