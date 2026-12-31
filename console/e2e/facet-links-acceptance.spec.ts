import { expect, test } from "@playwright/test";

import { doesDocumentFitViewport, waitForPageContent } from "./acceptance-helpers.ts";

for (const width of [390, 1280]) {
    test(`independent facets are named, keyboard operable and follow history at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto("/tools?q=o");
        await waitForPageContent(page);
        const source = page.getByRole("group", { name: "Source", exact: true });
        const role = page.getByRole("group", { name: "Role", exact: true });
        const chosen = (group: typeof source) => group.locator('[aria-current="true"]');
        await expect(chosen(source)).toHaveText("All");
        await expect(chosen(role)).toHaveText("All");

        await source.getByRole("link", { name: "MCP", exact: true }).focus();
        await page.keyboard.press("Enter");
        await expect(chosen(source)).toHaveText("MCP");
        await role.getByRole("link", { name: "orchestrator", exact: true }).focus();
        await page.keyboard.press("Enter");
        await expect(chosen(role)).toHaveText("orchestrator");
        // Each facet leaves the other, and the search, as they were.
        await expect(chosen(source)).toHaveText("MCP");
        await expect(page).toHaveURL(/\/tools\?source=mcp&role=orchestrator&q=o$/u);
        expect(await doesDocumentFitViewport(page)).toBe(true);

        await page.goBack();
        await expect(chosen(role)).toHaveText("All");
        await expect(chosen(source)).toHaveText("MCP");
        await page.goForward();
        await expect(chosen(role)).toHaveText("orchestrator");

        await role.getByRole("link", { name: "All", exact: true }).click();
        await source.getByRole("link", { name: "All", exact: true }).click();
        await expect(page).toHaveURL(/\/tools\?q=o$/u);
    });
}

test("a facet value the page does not hold is named, and the unfiltered choice is marked", async ({ page }) => {
    await page.goto("/tools?source=bogus");
    await waitForPageContent(page);
    await expect(page.locator("[data-feature-filter-notice]")).toContainText('source="bogus"');
    await expect(page.getByRole("group", { name: "Source", exact: true }).locator('[aria-current="true"]')).toHaveText("All");
});
