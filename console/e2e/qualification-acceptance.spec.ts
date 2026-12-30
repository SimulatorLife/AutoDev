import { expect, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";

test("Overview shows what did not pass first and opens the full record from the keyboard", async ({ page }) => {
    await page.goto("/overview");
    await waitForPageContent(page);
    await expect(page.locator('[data-qualification-verdict="failed"]')).toBeVisible();

    const exceptions = page.getByRole("list", { name: "Qualification checks that did not pass" }).getByRole("listitem");
    await expect(exceptions).toHaveCount(2);
    await expect(exceptions.nth(0)).toContainText("Commands run a declared script");
    await expect(exceptions.nth(0)).toContainText("Restart the Commands service.");
    await expect(exceptions.nth(1)).toContainText("Untested");

    const passed = page.getByRole("list", { name: "Passed qualification checks" });
    await expect(passed).toBeHidden();
    await expect(page.getByText("qualification-run-1")).toBeHidden();
    await page.locator("[data-qualification-details] summary").focus();
    await page.keyboard.press("Enter");
    await expect(passed.getByRole("listitem")).toHaveCount(2);
    await expect(page.getByText("qualification-run-1")).toBeVisible();
});
