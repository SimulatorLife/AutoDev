import { expect, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";

test("a tag is as wide as its text, not its column", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/permissions");
    await waitForPageContent(page);
    const spare = await page.locator("td [data-tag]").evaluateAll((tags) =>
        tags.map((tag) => {
            const text = document.createRange();
            text.selectNodeContents(tag);
            return tag.getBoundingClientRect().width - text.getBoundingClientRect().width;
        })
    );
    expect(spare.length).toBeGreaterThan(0);
    // 8px of padding and a 1px border on each side.
    expect(Math.max(...spare)).toBeLessThanOrEqual(19);
});

test("an empty list's message is centred under its icon", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/playtesting");
    await waitForPageContent(page);
    const message = page.getByText("Choose a workspace to start a run or read its playtest history.");
    const offset = await message.evaluate((element) => {
        const centre = ({ left, width }: DOMRect): number => left + width / 2;
        return Math.abs(centre(element.getBoundingClientRect()) - centre(element.parentElement!.getBoundingClientRect()));
    });
    expect(offset).toBeLessThanOrEqual(1);
});

test("the MCPs page keeps its panels apart", async ({ page }) => {
    await page.goto("/mcps");
    await waitForPageContent(page);
    const gaps = await page.locator("[data-mcp-gateway-status]").evaluate((gateway) => {
        const boxes = Array.from(gateway.parentElement!.children, (panel) => panel.getBoundingClientRect()).filter(({ height }) => height > 0);
        return boxes.slice(1).map((box, index) => Math.round(box.top - boxes[index]!.bottom));
    });
    expect(gaps.length).toBeGreaterThan(1);
    expect(new Set(gaps)).toEqual(new Set([24]));
});
