import { expect, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";

/**
The role strip is an aligned configuration, so its columns line up.

Each provider carries two fixed roles, and each role's row is a strip of
controls: the role's label, its priority, its model, and its reasoning
effort. The strip is a *grid* precisely so that the rows' controls
start at the same x position and the eye can scan down a column -- the
operator compares priorities across roles, and a column that drifts makes
that comparison a hunt.

The label column is the one track that can break that. Sized to its own
content (`max-content`), every row sized its own label track to its own
label, so the four rows' controls started at four different x positions:
measured in Chromium against the production build, the priority column
drifted 38px between `Smart` and `Orchestrator`, and the model column
drifted with it.

The other half of the repair is that a fixed label column must still fit
the longest label. `Orchestrator`, with its icon, needs 92px, and the
column is 92px -- so this sweep also checks that no role label is cut by
the column it sits in.
*/
const ROUTES = ["/providers", "/providers/claude"];
const FIXTURE_BASE_URL = `http://127.0.0.1:${process.env.AUTODEV_PLAYTEST_FIXTURE_PORT ?? "4311"}`;

const WIDTHS = [390, 768, 1280];

const LAYOUTS = ROUTES.flatMap((route) => WIDTHS.map((width) => ({ route, width })));

for (const { route, width } of LAYOUTS) {
    test(`${route} lines the role strip's columns up at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(route);
        await waitForPageContent(page);

        const strips = await page.evaluate(() =>
            Array.from(document.querySelectorAll("[data-provider-roles]"), (strip) => {
                const rows = Array.from(strip.querySelectorAll(":scope > li"));
                const leftsOf = (name: string): number[] =>
                    rows
                        .map((row) =>
                            // The Subagent model is the hierarchical select's closed
                            // control rather than a native select.
                            row.querySelector<HTMLElement>(
                                `select[name="${CSS.escape(name)}"], [data-hierarchical-select] > span[id^="select-${CSS.escape(name)}-"]`
                            )
                        )
                        .filter((select): select is HTMLElement => select !== null)
                        .map((select) => Math.round(select.getBoundingClientRect().left));
                const clippedLabels = rows
                    .map((row) => row.querySelector<HTMLElement>(":scope > span"))
                    .filter((label): label is HTMLElement => label !== null)
                    .filter((label) => label.scrollWidth > label.clientWidth + 0.5)
                    .map((label) => (label.textContent ?? "").trim());
                const headerLefts = Array.from(strip.parentElement?.querySelectorAll(":scope > [data-role-columns] > span") ?? [], (name) =>
                    Math.round(name.getBoundingClientRect().left)
                );
                return {
                    headerLefts,
                    roles: rows.length,
                    priorityLefts: leftsOf("priority"),
                    modelLefts: leftsOf("model"),
                    clippedLabels
                };
            })
        );

        expect(strips.length, "the page renders provider role strips").toBeGreaterThan(0);
        for (const strip of strips) {
            if (route === "/providers") {
                expect(strip.roles, "each strip carries the two fixed roles").toBe(2);
            } else {
                expect(strip.roles, "provider detail carries fixed roles plus per-agent model rows").toBeGreaterThanOrEqual(2);
            }
            expect(new Set(strip.priorityLefts).size, `the priority column starts at one x position, not ${strip.priorityLefts.join(", ")}`).toBe(1);
            expect(new Set(strip.modelLefts).size, `the model column starts at one x position, not ${strip.modelLefts.join(", ")}`).toBe(1);
            expect(strip.headerLefts.slice(1, 3), "the Priority and Model headers start where their controls do").toEqual([
                strip.priorityLefts[0],
                strip.modelLefts[0]
            ]);
            expect(strip.clippedLabels, "a role label is cut by the column it sits in").toEqual([]);
        }
    });
}

test("a role's controls are wide enough for the longest choice and a long model name", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/providers");
    await waitForPageContent(page);
    const spare = await page.evaluate(() => {
        const pixels = (length: string): number => Number(length.replace("px", ""));
        const context = document.createElement("canvas").getContext("2d")!;
        const spareFor = (name: string, text: string): number[] =>
            Array.from(document.querySelectorAll<HTMLSelectElement>(`[data-provider-roles] select[name="${CSS.escape(name)}"]`), (select) => {
                const style = getComputedStyle(select);
                context.font = style.font;
                const padding = pixels(style.paddingLeft) + pixels(style.paddingRight);
                // The field fills its track, so a narrower select could still grow to it.
                const track = pixels(getComputedStyle(select.closest("form")!).gridTemplateColumns.split(" ")[name === "priority" ? 1 : 2]!);
                return track - 2 - padding - context.measureText(text).width;
            });
        return [...spareFor("priority", "Disabled"), ...spareFor("model", "claude-opus-5-5-medium")];
    });
    expect(spare.length).toBeGreaterThan(0);
    expect(Math.min(...spare), `a choice is cut off: ${spare.join(", ")}`).toBeGreaterThanOrEqual(0);
});

test("opening and closing the Subagent model never scrolls the app shell", async ({ page }) => {
    // A short viewport puts the last provider's control below the fold, where
    // focusing a toggle positioned against the shell instead of the control
    // scrolls the `overflow-hidden` shell and leaves an empty band behind.
    await page.setViewportSize({ width: 1280, height: 520 });
    await page.goto("/providers");
    await waitForPageContent(page);

    const controls = page.locator('label[data-hierarchical-select^="select-model-"][data-hierarchical-select$="-subagent"]');
    const control = controls.last();
    const id = await control.getAttribute("data-hierarchical-select");
    const menu = page.locator(`#${id}-menu`);
    const menuOptions = page.locator('ul[id$="-menu"] button[type="submit"]');
    await expect(menu).toBeHidden();
    await expect(menuOptions).toHaveCount(0);
    await control.click();
    await expect(menu).toBeVisible();
    await expect(menuOptions).not.toHaveCount(0);
    await control.click();
    await expect(menu).toBeHidden();
    await expect(menuOptions).toHaveCount(0);

    const shift = await page.evaluate(() =>
        [...document.querySelectorAll("body *")]
            .filter((element) => getComputedStyle(element).overflowY === "hidden" && element.scrollTop > 0)
            .map((element) => element.className)
    );
    expect(shift).toEqual([]);
    const box = await control.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(520);
});

test("the Subagent model opens to each agent role and applies a role's own model", async ({ page }) => {
    const reset = await page.request.post(`${FIXTURE_BASE_URL}/fixture/providers/roles?state=reset`);
    expect(reset.ok()).toBe(true);
    await page.goto("/providers");
    await waitForPageContent(page);

    const control = page.locator('[data-hierarchical-select="select-model-claude-subagent"]');
    const menu = page.locator("#select-model-claude-subagent-menu");
    await expect(menu).toBeHidden();
    await control.click();
    await expect(menu).toBeVisible();
    // The opened menu sits below the role's controls, inside the strip, and is
    // not clipped by it.
    const [controlBox, menuBox] = await Promise.all([control.boundingBox(), menu.boundingBox()]);
    expect(menuBox!.y).toBeGreaterThan(controlBox!.y + controlBox!.height - 1);
    for (const level of ["All subagents", "explorer", "worker", "smart"]) {
        await expect(menu.getByText(level, { exact: true })).toBeVisible();
    }

    await menu.locator('[data-hierarchical-level="explorer"] > summary').click();
    await menu.locator('[data-hierarchical-level="explorer"] button[value="sonnet"]').click();
    await waitForPageContent(page);
    await expect(page).toHaveURL(/\/providers(?:\?|$)/u);
    await expect(page.locator('[data-hierarchical-select="select-model-claude-subagent"]')).toContainText("+1");
});
