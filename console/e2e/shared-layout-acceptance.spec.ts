import { expect, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";
import { DIAGNOSTICS_SESSION_ID } from "./session-diagnostics-fixture.ts";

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

test("workspace settings show each choice in full, with every control on one line", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/workspaces/fixture/game");
    await waitForPageContent(page);
    const form = page.locator('form[data-workspace-configuration="fixture/game"]');
    const spare = await form.locator("select").evaluateAll((selects) => {
        const pixels = (length: string): number => Number(length.replace("px", ""));
        const context = document.createElement("canvas").getContext("2d")!;
        return selects.flatMap((element) => {
            const select = element as HTMLSelectElement;
            const style = getComputedStyle(select);
            context.font = style.font;
            const padding = pixels(style.paddingLeft) + pixels(style.paddingRight);
            return Array.from(select.options, ({ text }) => select.clientWidth - padding - context.measureText(text).width);
        });
    });
    expect(spare.length).toBeGreaterThan(0);
    expect(Math.min(...spare), `a choice is cut off: ${spare.join(", ")}`).toBeGreaterThanOrEqual(0);
    const arrowsOutside = await form
        .locator("select")
        .evaluateAll(
            (selects) =>
                selects.filter((select) => select.nextElementSibling!.getBoundingClientRect().right > select.getBoundingClientRect().right).length
        );
    expect(arrowsOutside, "a menu's arrow sits inside its box").toBe(0);
    const firstRow = await form
        .locator('select, input[type="text"], input:not([type])')
        .evaluateAll((controls) => controls.slice(0, 3).map((control) => Math.round(control.getBoundingClientRect().top)));
    expect(new Set(firstRow).size, `controls start at ${firstRow.join(", ")}`).toBe(1);
});

test("the Models table breaks a long provider name only at its hyphens", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/providers?tab=models");
    await waitForPageContent(page);
    const lines = await page
        .locator("tbody tr")
        .first()
        .locator("td")
        .nth(1)
        .evaluate((cell) => {
            const name = cell.querySelector("a") ?? cell;
            name.textContent = "antigravity-claude-gpt";
            const text = name.firstChild!;
            const tops = Array.from("antigravity", (_, index) => {
                const range = document.createRange();
                range.setStart(text, index);
                range.setEnd(text, index + 1);
                return Math.round(range.getBoundingClientRect().top);
            });
            return new Set(tops).size;
        });
    expect(lines).toBe(1);
});

test("a session's tables keep header words whole and never scroll the phone page sideways", async ({ page }) => {
    for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`/usage?sessionId=${DIAGNOSTICS_SESSION_ID}`);
        await waitForPageContent(page);
        const { broken, count, sideways } = await page.evaluate(() => {
            const labels = Array.from(document.querySelectorAll("main [data-column-label]"));
            const words = labels.flatMap((label) =>
                Array.from((label.textContent ?? "").matchAll(/\w+/gu), (match) => {
                    const range = document.createRange();
                    range.setStart(label.firstChild!, match.index);
                    range.setEnd(label.firstChild!, match.index + match[0].length);
                    const lines = new Set(Array.from(range.getClientRects(), ({ top }) => Math.round(top))).size;
                    return { word: match[0], lines };
                })
            );
            const main = document.querySelector("main")!;
            // A tool list joined by commas has no space to break at.
            const sentence = main.querySelector("p")!;
            sentence.textContent = "mcp_filesystem_write_file,".repeat(12);
            return {
                count: words.length,
                broken: words.filter(({ lines }) => lines > 1).map(({ word }) => word),
                sideways: main.scrollWidth - main.clientWidth
            };
        });
        expect(count, "the session page shows its tables").toBeGreaterThan(0);
        expect(broken, `header words broken at ${width}px`).toEqual([]);
        expect(sideways, `the page scrolls sideways at ${width}px`).toBe(0);
    }
});
