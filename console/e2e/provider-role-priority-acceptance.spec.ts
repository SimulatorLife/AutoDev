import { type APIRequestContext, expect, test } from "@playwright/test";

/**
A provider role's priority, changed on the Providers page, reaches the
Runtime, and the page shows what the Runtime holds.

An operator set Claude's orchestrator role to Disabled, the page showed
Disabled, and the Runtime never received the change. These pin the three
ways that could happen: a write that lands, a write the Runtime refuses (the
select must not keep showing the refused choice), and a change made before
the page's scripts run (the change must still be submitted).
*/

const FIXTURE_BASE_URL = `http://127.0.0.1:${process.env.AUTODEV_PLAYTEST_FIXTURE_PORT ?? "4311"}`;
const PROVIDERS_URL = "/providers";
const PRIORITY_SELECT = "#select-priority-claude-orchestrator";
const INITIAL_PRIORITY = "2";

async function roleWrites(request: APIRequestContext): Promise<Record<string, { priority: unknown; model: unknown }>> {
    const response = await request.get(`${FIXTURE_BASE_URL}/fixture/providers/roles`);
    expect(response.ok()).toBe(true);
    return ((await response.json()) as { writes: Record<string, never> }).writes;
}

test.afterEach(async ({ request }) => {
    const response = await request.post(`${FIXTURE_BASE_URL}/fixture/providers/roles?state=reset`);
    expect(response.ok()).toBe(true);
});

test("Disabling a provider's orchestrator role reaches the Runtime and stays shown", async ({ page, request }) => {
    await page.goto(PROVIDERS_URL);
    const priority = page.locator(PRIORITY_SELECT);
    await expect(priority).toHaveValue(INITIAL_PRIORITY);

    await priority.selectOption("disabled");
    await expect.poll(async () => (await roleWrites(request))["claude:orchestrator"]).toMatchObject({ priority: "disabled" });
    await expect(priority).toHaveValue("disabled");

    // A fresh read of the page is the Runtime's answer, not the browser's memory.
    await page.reload();
    await expect(page.locator(PRIORITY_SELECT)).toHaveValue("disabled");
});

test("A documented Copilot model reaches the Runtime and survives reload", async ({ page, request }) => {
    await page.goto(PROVIDERS_URL);
    const model = page.locator('[data-select="role-model-copilot-orchestrator"]');
    await expect(model).toHaveValue("");
    await model.selectOption("gpt-5.3-codex");
    await expect.poll(async () => (await roleWrites(request))["copilot:orchestrator"]).toMatchObject({ model: "gpt-5.3-codex" });
    await page.reload();
    await expect(model).toHaveValue("gpt-5.3-codex");
});

test("A refused role change does not keep showing the refused choice", async ({ page, request }) => {
    const refuse = await request.post(
        `${FIXTURE_BASE_URL}/fixture/providers/roles?state=refuse-next&code=autodev_control_api_provider_cannot_delegate`
    );
    expect(refuse.ok()).toBe(true);
    await page.goto(PROVIDERS_URL);
    const priority = page.locator(PRIORITY_SELECT);
    await expect(priority).toHaveValue(INITIAL_PRIORITY);

    await priority.selectOption("disabled");
    // The refusal is said, and the select shows the priority the Runtime kept.
    await expect(page).toHaveURL(/control=failed/u);
    await expect(page.locator(PRIORITY_SELECT)).toHaveValue(INITIAL_PRIORITY);
    expect((await roleWrites(request))["claude:orchestrator"]).toBeUndefined();
});

test("A role change made before the page's scripts run is still submitted", async ({ page, request }) => {
    // No bundle loads, so nothing hydrates: the only listener is the inline one.
    await page.route("**/_next/static/**", (route) => route.abort());
    await page.goto(PROVIDERS_URL);
    const priority = page.locator(PRIORITY_SELECT);
    await expect(priority).toHaveValue(INITIAL_PRIORITY);

    await Promise.all([
        page.waitForURL((url) => url.pathname === PROVIDERS_URL, {
            waitUntil: "domcontentloaded"
        }),
        priority.selectOption("disabled")
    ]);
    await expect.poll(async () => (await roleWrites(request))["claude:orchestrator"]).toMatchObject({ priority: "disabled" });
    await expect(page.locator(PRIORITY_SELECT)).toHaveValue("disabled");
});

const AGENT_LIMITS_HELP =
    "Provider-wide concurrent-agent limits. Per session caps one session's agents; Across sessions caps every session's agents together. Unlimited has no ceiling. Slots in use counts the agents running now, including sessions you start yourself; those are never blocked, so the count can pass the limit.";

test.describe("provider table column help", () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

    test("opens for keyboard and touch without clipping or changing header geometry", async ({ page }) => {
        await page.goto(PROVIDERS_URL);
        const tableRegion = page.locator('[role="region"]').filter({ has: page.getByRole("table") });
        await expect(tableRegion).toHaveCount(1);
        await expect(tableRegion).toHaveCSS("overflow-x", "auto");

        const header = tableRegion.getByRole("columnheader", { name: "Agent Limits" });
        const trigger = tableRegion.getByRole("button", { name: "Help for Agent Limits" });
        await expect(header).toHaveAccessibleName("Agent Limits");
        await expect(trigger).toHaveAccessibleName("Help for Agent Limits");
        await expect(trigger).not.toHaveAttribute("title");
        const descriptionId = await trigger.getAttribute("aria-describedby");
        expect(descriptionId).not.toBeNull();
        await expect(page.locator(`[id="${descriptionId}"]`)).toHaveText(AGENT_LIMITS_HELP);
        expect(await page.getByText(AGENT_LIMITS_HELP, { exact: true }).count()).toBe(1);

        await trigger.scrollIntoViewIfNeeded();
        expect(await tableRegion.evaluate((region) => region.scrollLeft)).toBeGreaterThan(0);
        const headerBeforeOpen = await header.boundingBox();
        expect(headerBeforeOpen).not.toBeNull();

        await trigger.focus();
        await page.keyboard.press("Enter");
        const tooltip = page.getByRole("tooltip");
        await expect(tooltip).toHaveText(AGENT_LIMITS_HELP);
        await expect(trigger).toHaveAttribute("aria-expanded", "true");
        await expect.poll(() => trigger.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
        await expect(trigger).toHaveCSS("outline-style", "solid");

        const tooltipId = await tooltip.getAttribute("id");
        expect(tooltipId).toBe(descriptionId);
        await expect(trigger).toHaveAttribute("aria-describedby", descriptionId!);
        expect(await page.getByText(AGENT_LIMITS_HELP, { exact: true }).count()).toBe(1);
        expect(await tooltip.evaluate((element) => element.closest('[role="region"]') === null)).toBe(true);

        const geometry = await tooltip.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            return {
                left: bounds.left,
                right: bounds.right,
                top: bounds.top,
                bottom: bounds.bottom,
                clientWidth: element.clientWidth,
                scrollWidth: element.scrollWidth,
                text: element.textContent
            };
        });
        expect(geometry.left).toBeGreaterThanOrEqual(0);
        expect(geometry.right).toBeLessThanOrEqual(390);
        expect(geometry.top).toBeGreaterThanOrEqual(0);
        expect(geometry.bottom).toBeLessThanOrEqual(844);
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
        expect(geometry.text).toBe(AGENT_LIMITS_HELP);
        expect(await header.boundingBox()).toEqual(headerBeforeOpen);

        await page.keyboard.press("Escape");
        await expect(tooltip).toHaveCount(0);
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
        await expect(trigger).toBeFocused();

        await trigger.tap();
        await expect(tooltip).toHaveText(AGENT_LIMITS_HELP);
        await page.getByRole("heading", { name: "Providers", exact: true, level: 1 }).tap();
        await expect(tooltip).toHaveCount(0);
    });
});
