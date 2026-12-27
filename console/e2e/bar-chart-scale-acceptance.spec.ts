import { expect, test } from "@playwright/test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { BarChart } from "../src/components/charts/BarChart.ts";
import { waitForPageContent } from "./acceptance-helpers.ts";

function renderNarrowBarChart(): string {
    return renderToStaticMarkup(
        React.createElement(
            "div",
            { style: { width: "220px", maxWidth: "100%" } },
            React.createElement(BarChart, {
                data: [
                    { label: "one", value: 1, valueText: "1" },
                    { label: "hundred", value: 100, valueText: "100" },
                    { label: "maximum", value: 10_000, valueText: "10,000" }
                ],
                label: "Requests by role",
                notObservedMessage: "Role telemetry not observed.",
                emptyMessage: "No requests in range.",
                barClass: "bg-chart-1"
            })
        )
    );
}

test("tiny values keep proportional widths and a distinct marker in a narrow chart", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/providers");
    await waitForPageContent(page);
    await page.evaluate((markup) => {
        document.body.innerHTML = markup;
    }, renderNarrowBarChart());

    const chart = page.getByRole("list", { name: "Requests by role" });
    const rows = chart.locator(":scope > li");
    await expect(chart).toBeVisible();
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0).locator("[style]")).toHaveAttribute("style", "width:0.01%");
    await expect(rows.nth(1).locator("[style]")).toHaveAttribute("style", "width:1%");
    await expect(rows.nth(2).locator("[style]")).toHaveAttribute("style", "width:100%");
    await expect(rows.nth(0).locator('[data-bar-value-marker="below-scale"]')).toBeVisible();
    await expect(rows.nth(0).locator(".sr-only")).toHaveText(" (nonzero, below 1.5% of chart maximum)");
    await expect(rows.nth(1).locator('[data-bar-value-marker="below-scale"]')).toBeVisible();
    await expect(rows.nth(2).locator('[data-bar-value-marker="below-scale"]')).toHaveCount(0);

    const chartBounds = await chart.evaluate((element) => ({
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth
    }));
    expect(chartBounds.scrollWidth).toBeLessThanOrEqual(chartBounds.clientWidth);
    const documentFits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    expect(documentFits).toBe(true);
});
