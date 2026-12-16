/**
Rendered-browser acceptance for equal-height stat card rows across pages and
widths, plus `/agents` Ready Agents and Converged Agents stat cards.
*/

import { expect, test } from "@playwright/test";

const REPRESENTATIVE_ROUTES = ["/agents", "/providers", "/skills", "/tools", "/usage", "/evaluations"] as const;

const VIEWPORT_WIDTHS = [768, 1280] as const;

function groupCardHeightsByRow(boxes: readonly { top: number; height: number }[]): number[][] {
    const rows: number[][] = [];
    for (const box of boxes) {
        const existing = rows.find((row) => Math.abs((row[0] ?? 0) - box.top) <= 2);
        if (existing) {
            existing.push(box.height);
        } else {
            rows.push([box.top, box.height]);
        }
    }
    return rows;
}

for (const width of VIEWPORT_WIDTHS) {
    test(`stat cards in every row share equal rendered height at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });

        for (const routePath of REPRESENTATIVE_ROUTES) {
            await page.goto(routePath);
            const grids = page.locator("[data-stat-grid]");
            // Usage fills its grid after the asynchronous telemetry read.
            await expect(grids.first(), `${routePath} should render a stat grid`).toBeVisible();
            const gridCount = await grids.count();
            expect(gridCount, `${routePath} should render a stat grid`).toBeGreaterThan(0);

            for (let gridIndex = 0; gridIndex < gridCount; gridIndex += 1) {
                const cards = grids.nth(gridIndex).locator(":scope > dl");
                const cardCount = await cards.count();
                if (cardCount < 2) continue;

                const boxes = await cards.evaluateAll((elements) =>
                    elements.map((element) => {
                        const rect = element.getBoundingClientRect();
                        return {
                            top: Math.round(rect.top),
                            height: rect.height
                        };
                    })
                );

                const rows = groupCardHeightsByRow(boxes);

                for (const row of rows) {
                    const heights = row.slice(1);
                    if (heights.length < 2) continue;
                    const minHeight = Math.min(...heights);
                    const maxHeight = Math.max(...heights);
                    expect(
                        maxHeight - minHeight,
                        `${routePath} at ${width}px grid[${gridIndex}] row has mismatched stat card heights (${heights.join(", ")})`
                    ).toBeLessThanOrEqual(1);
                }
            }
        }
    });
}

test("/agents renders Ready Agents and Converged Agents cards truthfully", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/agents");

    const statGrid = page.locator("[data-stat-grid]").first();
    const readyCard = statGrid.locator("dl", { hasText: "Ready Agents" });
    const convergedCard = statGrid.locator("dl", { hasText: "Converged Agents" });

    await expect(readyCard).toBeVisible();
    await expect(convergedCard).toBeVisible();

    const readyText = await readyCard.textContent();
    const convergedText = await convergedCard.textContent();
    expect(readyText).toMatch(/Runtime health|No runtime health probe/u);
    expect(convergedText).toMatch(/Desired vs actual|No reconciliation observation/u);
});
