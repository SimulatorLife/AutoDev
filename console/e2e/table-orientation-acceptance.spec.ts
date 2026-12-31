import { expect, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";

/**
A table that scrolls sideways still says which row is which.

The Providers table is wider than a tablet's content column, so it scrolls
there. Its first column names the provider and stays in view; on a phone the
same column would take most of the screen, so it scrolls away.
*/
const LAYOUTS = [
    { width: 1024, isPinned: true },
    { width: 390, isPinned: false }
];

for (const { width, isPinned } of LAYOUTS) {
    test(`the Providers table ${isPinned ? "keeps" : "releases"} its identity column at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto("/providers");
        await waitForPageContent(page);

        const region = page.locator("[data-table-region]").first();
        const offsets = await region.evaluate((element) => {
            element.scrollLeft = element.scrollWidth;
            const left = element.getBoundingClientRect().left + element.clientLeft;
            return {
                scrolled: element.scrollLeft,
                cells: Array.from(element.querySelectorAll(":scope tr > :first-child"), (cell) =>
                    Math.round(cell.getBoundingClientRect().left - left)
                )
            };
        });
        expect(offsets.scrolled, "the table is wider than its region").toBeGreaterThan(0);
        expect(new Set(offsets.cells)).toEqual(new Set([isPinned ? 0 : -Math.round(offsets.scrolled)]));
    });
}

test("a control focused behind the pinned column is scrolled clear of it", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto("/providers");
    await waitForPageContent(page);

    const region = page.locator("[data-table-region]").first();
    await region.evaluate((element) => {
        element.scrollLeft = element.scrollWidth;
    });
    const control = region.locator("tbody tr").first().locator("[data-provider-check]");
    await control.focus();
    const overlap = await control.evaluate((element) => {
        const identity = element.closest("tr")?.firstElementChild;
        return (identity?.getBoundingClientRect().right ?? 0) - element.getBoundingClientRect().left;
    });
    expect(overlap).toBeLessThanOrEqual(0);
});
