import { expect, test } from "@playwright/test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Pagination } from "../src/components/navigation/Pagination.ts";
import { waitForPageContent } from "./acceptance-helpers.ts";

test("keyboard users can follow a stale-page recovery link without JavaScript", async ({ page }) => {
    const markup = renderToStaticMarkup(
        React.createElement(Pagination, {
            label: "Provider records",
            offset: 500,
            limit: 50,
            total: 120,
            hrefForOffset: (offset) => "/providers?tab=activity&workspaceId=fixture%2Fgame&offset=" + offset
        })
    );

    await page.goto("/providers");
    await waitForPageContent(page);
    await page.setContent(markup);

    const lastPage = page.getByRole("link", { name: "Last page" });
    await page.keyboard.press("Tab");
    await expect(lastPage).toBeFocused();
    await page.keyboard.press("Enter");
    await page.waitForURL(
        (url) =>
            url.pathname === "/providers" &&
            url.searchParams.get("tab") === "activity" &&
            url.searchParams.get("workspaceId") === "fixture/game" &&
            url.searchParams.get("offset") === "100"
    );
});
