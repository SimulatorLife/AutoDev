import { expect, type Page, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";

/**
What a finished or abandoned navigation leaves behind: nothing that takes the
operator's focus later, and nothing that holds back the live refresh.
*/

async function openAgentsPage(page: Page): Promise<void> {
    await page.goto("/agents");
    await waitForPageContent(page);
}

/**
Follow a link to a fragment of the current page, the way an operator does.
*/
async function followFragment(page: Page, id: string): Promise<void> {
    await page.evaluate((fragment) => {
        const link = document.createElement("a");
        link.href = `#${fragment}`;
        link.textContent = "Fragment under test";
        link.dataset.fragmentUnderTest = "true";
        document.querySelector("main")!.prepend(link);
    }, id);
    await page.locator("[data-fragment-under-test]").click();
    await expect(page).toHaveURL(new RegExp(`#${id}$`, "u"));
}

async function renderTarget(page: Page, id: string): Promise<void> {
    await page.evaluate((targetId) => {
        const target = document.createElement("section");
        target.id = targetId;
        target.tabIndex = -1;
        target.textContent = "Late target";
        document.querySelector("main")!.append(target);
    }, id);
}

test("a fragment target that renders late receives the focus", async ({ page }) => {
    await openAgentsPage(page);
    await followFragment(page, "late-target");
    await renderTarget(page, "late-target");
    await expect(page.locator("#late-target")).toBeFocused();
});

test("an abandoned fragment does not take the focus after the next navigation", async ({ page }) => {
    await openAgentsPage(page);
    await followFragment(page, "abandoned-target");
    await page.locator('[data-nav-item="providers"]').click();
    await expect(page).toHaveURL(/\/providers$/u);
    await waitForPageContent(page);
    // The same address is reached again by other means, and the target appears.
    await page.evaluate(() => history.pushState(null, "", "/agents#abandoned-target"));
    await renderTarget(page, "abandoned-target");
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator("#abandoned-target")).not.toBeFocused();
});

test("the live refresh runs again after Back leaves a committed navigation", async ({ page }) => {
    await openAgentsPage(page);
    await page.locator('[data-nav-item="providers"]').click();
    await expect(page).toHaveURL(/\/providers$/u);
    await waitForPageContent(page);
    await page.goBack();
    await expect(page).toHaveURL(/\/agents$/u);
    await waitForPageContent(page);
    const refresh = page.waitForRequest((request) => new URL(request.url()).pathname === "/agents" && request.headers().rsc !== undefined);
    await page.evaluate(() => dispatchEvent(new Event("autodev:refresh-route")));
    await refresh;
});
