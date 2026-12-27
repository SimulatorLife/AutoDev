import { expect, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";

/**
A narrowed list explains an empty result and gives the operator a direct route
back to its default address. That route remains a real link, so it is
bookmarkable and the browser's back and forward history keeps working.

The prompt and tool searches below cannot match. The skills role filter uses a
role absent from the catalog; the one-click reset remains available for that
URL state whether or not unassigned skills are present.
*/

/**
A list and the query parameter that narrows it to no matches.
*/
const SEARCHABLE_LISTS: readonly {
    readonly path: string;
    readonly query: string;
}[] = [
    { path: "/prompts", query: "q" },
    { path: "/tools", query: "q" }
];

for (const list of SEARCHABLE_LISTS) {
    test(`${list.path} clears an empty search and preserves back/forward navigation`, async ({ page }) => {
        const parameters = new URLSearchParams();
        parameters.set(list.query, "no-such-thing-matches-this");
        const filteredSearch = `?${parameters.toString()}`;

        await page.goto(list.path);
        await waitForPageContent(page);
        await expect(page.locator("[data-filter-reset='true']")).toHaveCount(0);

        await page.goto(`${list.path}${filteredSearch}`);
        await waitForPageContent(page);
        const body = ((await page.locator("main").textContent()) ?? "").replaceAll(/\s+/g, " ").trim();

        expect(body, `${list.path} narrowed by a search that cannot match says the criteria matched nothing`).toContain(
            "matching the current criteria"
        );
        expect(body, `${list.path} does not blame a filter that was never applied`).not.toContain("are configured.");

        const clearLink = page.getByRole("link", { name: "Clear filters" });
        await expect(clearLink).toHaveAttribute("href", list.path);
        await clearLink.click();
        await page.waitForURL((url) => url.pathname === list.path && url.search === "");
        await waitForPageContent(page);
        await expect(page.locator("[data-filter-reset='true']")).toHaveCount(0);

        await page.goBack();
        await page.waitForURL((url) => url.pathname === list.path && url.search === filteredSearch);
        await waitForPageContent(page);
        await expect(page.getByRole("link", { name: "Clear filters" })).toBeVisible();

        await page.goForward();
        await page.waitForURL((url) => url.pathname === list.path && url.search === "");
        await waitForPageContent(page);
        await expect(page.locator("[data-filter-reset='true']")).toHaveCount(0);
    });
}

test("an invalid tool source URL has a clear route to the default list", async ({ page }) => {
    await page.goto("/tools?source=not-a-tool-source");
    await waitForPageContent(page);

    const clearLink = page.getByRole("link", { name: "Clear filters" });
    await expect(clearLink).toHaveAttribute("href", "/tools");
    await clearLink.click();
    await page.waitForURL((url) => url.pathname === "/tools" && url.search === "");
    await waitForPageContent(page);
    await expect(page.locator("[data-filter-reset='true']")).toHaveCount(0);
});

test("the skill role filter clears back to a default list with no reset action", async ({ page }) => {
    await page.goto("/skills");
    await waitForPageContent(page);
    await expect(page.locator("[data-filter-reset='true']")).toHaveCount(0);

    await page.goto("/skills?role=no-such-role");
    await waitForPageContent(page);
    const clearLink = page.getByRole("link", { name: "Clear filters" });
    await expect(clearLink).toHaveAttribute("href", "/skills");
    await clearLink.click();
    await page.waitForURL((url) => url.pathname === "/skills" && url.search === "");
    await waitForPageContent(page);
    await expect(page.locator("[data-filter-reset='true']")).toHaveCount(0);
});
