import { expect, test } from "@playwright/test";

import { doesDocumentFitViewport, expectNotObserved } from "./acceptance-helpers.ts";

const UNSUPPORTED_MODEL_ID = "claude-preview-unroutable";
const STALE_AVAILABILITY_TITLE = /availability is stale/u;
const MOUNTED_DOCUMENT_TOKEN = "mounted-document-1";
const TOOLS_SOURCE_MCP_URL = /\/tools\?source=mcp$/u;
const TOOLS_SOURCE_MCP_ROLE_ORCHESTRATOR_URL = /\/tools\?source=mcp&role=orchestrator$/u;
const TOOLS_ROLE_ORCHESTRATOR_URL = /\/tools\?role=orchestrator$/u;
const PROVIDERS_NAV_LINK_PATTERN = /^Providers/u;
const PROVIDERS_URL = /\/providers$/u;
const PROVIDERS_MODELS_URL = /\/providers\?tab=models$/u;
const CLAUDE_PROVIDER_ID = "claude";
const MODEL_ID = "sonnet";
const PROVIDERS_TAB_URL = "/providers?tab=providers";
const PROVIDER_DETAIL_URL_PATTERN = /\/providers\/[A-Za-z0-9._-]+$/u;

test("Providers distinguishes observed, stale, declared, and unsupported models", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
        localStorage.removeItem("autodev.console.sidebar.collapsed");
    });
    await page.goto("/providers?tab=models");

    await expect(page.getByRole("navigation", { name: "Providers views" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
    await expect(page.locator(`[data-provider-discovery="${CLAUDE_PROVIDER_ID}"]`)).toContainText("Listed · 2 models");
    await expect(page.locator('[data-provider-discovery="codex"]')).toContainText("Stale · 1 last-known models");
    const copilot = page.locator('[data-provider-discovery="copilot"]');
    await expect(copilot).toHaveAttribute("data-discovery-status", "declared");
    await expect(copilot.getByRole("link", { name: "Declared, not discovered" })).toHaveAttribute(
        "href",
        "https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#supported-models"
    );
    const copilotModel = page.getByRole("row").filter({ hasText: "gpt-5.3-codex" });
    await expect(copilotModel).toContainText("Declared, not discovered");
    await expect(page.locator(`[data-unsupported-model="${UNSUPPORTED_MODEL_ID}"]`)).toBeVisible();
    await expect(page.getByRole("link", { name: `Open model ${UNSUPPORTED_MODEL_ID}` })).toHaveCount(0);
    expect(await doesDocumentFitViewport(page)).toBe(true);

    await page.goto(PROVIDERS_TAB_URL);
    await expect(page.locator('[data-tab-panel="providers"]')).toBeVisible();
    const currentModel = page.locator(`[data-select="role-model-${CLAUDE_PROVIDER_ID}-orchestrator"]`);
    await expect(currentModel).toBeVisible();
    const currentOptions = await currentModel
        .locator("option")
        .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
    expect(currentOptions).toEqual(["", "sonnet"]);
    expect(currentOptions).not.toContain(UNSUPPORTED_MODEL_ID);

    const declaredModel = page.locator('[data-select="role-model-copilot-orchestrator"]');
    await expect(declaredModel).toBeEnabled();
    await expect(declaredModel.locator('option[value="gpt-5.3-codex"]')).toHaveText("gpt-5.3-codex — Declared, not discovered");

    const staleModel = page.locator('[data-select="role-model-codex-orchestrator"]');
    await expect(staleModel).toBeDisabled();
    await expect(staleModel).toHaveAttribute("title", STALE_AVAILABILITY_TITLE);
    await expect(staleModel).toHaveAttribute("aria-describedby", "select-model-codex-orchestrator-reason");
    const staleReason = page.locator('[data-select-disabled-reason="role-model-codex-orchestrator"]');
    await expect(staleReason).toBeVisible();
    await expect(staleReason).toContainText("Provider model availability is stale.");
    expect(await doesDocumentFitViewport(page)).toBe(true);
    const staleForm = page.locator('[data-role-form="codex-orchestrator"]');
    await expect(staleForm.locator('input[name="model"]')).toHaveValue("gpt-6-luna");

    await page.setViewportSize({ width: 1280, height: 844 });
    await expect(staleReason).toBeVisible();
    expect(await doesDocumentFitViewport(page)).toBe(true);
});

test("Tools source/role filters and resource/tab links navigate in place without remounting the document", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/tools");

    // The catalogue takes the Console's own filter bar, so a tool can be found
    // by name as well as by facet. The count of what is in view appears only
    // once the list is narrowed; an unfiltered catalogue reports its size in the
    // stat row above it.
    await expect(page.getByRole("searchbox")).toBeVisible();
    // The exact name, because a role chip in the same row is named after the
    // tool it filters ("Filter tools exposed to worker for read_file"). A
    // substring match reaches the chip as well as the row's own link, and a
    // locator that resolves to three links cannot say which one it meant.
    await expect(page.getByRole("link", { name: "read_file", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "lsp_goto_definition", exact: true })).toBeVisible();

    await page.evaluate((token) => {
        document.documentElement.dataset.autodevNavigationMountToken = token;
    }, MOUNTED_DOCUMENT_TOKEN);
    const readMountToken = (): Promise<string | undefined> => page.evaluate(() => document.documentElement.dataset.autodevNavigationMountToken);

    await page.locator('[data-source-filter="mcp"]').click();
    await expect(page).toHaveURL(TOOLS_SOURCE_MCP_URL);
    await expect(page.getByText("Showing 1 of 2 tool entries")).toBeVisible();
    await expect(page.getByRole("link", { name: "lsp_goto_definition", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "read_file", exact: true })).toHaveCount(0);
    expect(await readMountToken()).toBe(MOUNTED_DOCUMENT_TOKEN);

    await page.locator('[data-role-filter="orchestrator"]').click();
    await expect(page).toHaveURL(TOOLS_SOURCE_MCP_ROLE_ORCHESTRATOR_URL);
    await expect(page.getByText("Showing 0 of 2 tool entries")).toBeVisible();
    await expect(page.getByText("No tool entries found matching the current criteria.")).toBeVisible();
    expect(await readMountToken()).toBe(MOUNTED_DOCUMENT_TOKEN);

    await page.locator('[data-source-filter="all"]').click();
    await expect(page).toHaveURL(TOOLS_ROLE_ORCHESTRATOR_URL);
    await expect(page.getByText("Showing 1 of 2 tool entries")).toBeVisible();
    await expect(page.getByRole("link", { name: "read_file", exact: true })).toBeVisible();
    expect(await readMountToken()).toBe(MOUNTED_DOCUMENT_TOKEN);

    await page.getByRole("navigation", { name: "AutoDev Console Navigation" }).getByRole("link", { name: PROVIDERS_NAV_LINK_PATTERN }).click();
    await expect(page).toHaveURL(PROVIDERS_URL);
    await expect(page.locator('[data-tab-panel="providers"]')).toBeVisible();
    expect(await readMountToken()).toBe(MOUNTED_DOCUMENT_TOKEN);

    await page.getByRole("navigation", { name: "Providers views" }).getByRole("link", { name: "Models" }).click();
    await expect(page).toHaveURL(PROVIDERS_MODELS_URL);
    await expect(page.locator('[data-tab-panel="models"]')).toBeVisible();
    expect(await readMountToken()).toBe(MOUNTED_DOCUMENT_TOKEN);
});

test("Providers keeps its five-column role table readable at narrow and desktop widths", async ({ page }) => {
    await page.goto(PROVIDERS_TAB_URL);
    const table = page.locator('[data-tab-panel="providers"] table');
    const expectedColumns = ["Provider", "Status", "Active Agents", "Roles", "Agent Limits"];
    const checkWidth = async (width: number): Promise<void> => {
        await page.setViewportSize({ width, height: 844 });
        await expect(table).toBeVisible();
        await expect(page.locator('[data-tab-panel="providers"] [data-column-label]')).toHaveText(expectedColumns);

        const roleLabels = await table
            .locator("tbody [data-role-label]")
            .evaluateAll((nodes) => Array.from(new Set(nodes.map((node) => node.textContent?.trim() ?? ""))));
        expect(roleLabels).toEqual(["Orchestrator", "Subagent"]);

        const widths = await table.evaluate((element) => {
            const scroller = element.parentElement;
            return {
                scroller: scroller?.clientWidth ?? 0,
                table: element.scrollWidth
            };
        });
        expect(widths.table).toBeGreaterThan(0);
        if (width === 390) {
            expect(widths.table).toBeGreaterThan(widths.scroller);
        }
        expect(await doesDocumentFitViewport(page)).toBe(true);
    };

    await checkWidth(390);
    await checkWidth(768);
    await checkWidth(1280);
});

test("Providers reset opens a confirmation modal that cancels without posting", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(PROVIDERS_TAB_URL);

    const actions = page.getByRole("group", {
        name: "Provider configuration actions"
    });
    await expect(actions).toBeVisible();
    await expect(actions.getByRole("checkbox")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add provider" })).toHaveCount(0);
    await expect(page.getByText("Add a Runtime adapter before configuring another provider.")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const posts: string[] = [];
    page.on("request", (request) => {
        if (request.method() === "POST") posts.push(request.url());
    });

    const reset = actions.getByRole("button", { name: "Reset to defaults" });
    await reset.click();
    const dialog = page.getByRole("dialog", {
        name: "Reset provider settings to defaults?"
    });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(
        "role assignments, provider disables, model disables, and provider agent limits, returning to unset operator preferences and neutral automatic allocation"
    );
    await expect(dialog).toContainText(
        "does not edit config/providers.jsonc and preserves Agent admission, provider discovery snapshots, live health/cooldown, and Runtime concurrency limits"
    );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(reset).toBeFocused();

    await reset.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect(posts).toEqual([]);
    expect(await doesDocumentFitViewport(page)).toBe(true);
});

test("Providers reset posts only after the modal is confirmed", async ({ page }) => {
    await page.goto(PROVIDERS_TAB_URL);
    const resetPost = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/api/providers/reset"));
    await page.getByRole("button", { name: "Reset to defaults" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Reset provider settings" }).click();
    expect((await resetPost).postData()).toContain("confirm=true");
});

test("the providers table names the CLI version each provider is on", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(PROVIDERS_TAB_URL);

    // The version is the CLI's own release, and it is named with the CLI it
    // belongs to: a number beside a provider would not say which program it is
    // the version of.
    const claudeVersion = page.locator('[data-tab-panel="providers"] [data-provider-cli-version="observed"]');
    await expect(claudeVersion).toHaveText("claude 2.1.280");

    // A CLI that is installed but would not answer is not the same fact as a
    // CLI that is not installed, and the page says which one it is.
    const MIDDLE_DOT = "\u{B7}";
    await expect(page.locator('[data-tab-panel="providers"] [data-provider-cli-version="not-readable"]')).toHaveText(`codex ${MIDDLE_DOT} Not read`);
    await expect(page.locator('[data-tab-panel="providers"] [data-provider-cli-version="not-installed"]')).toHaveText(
        `copilot ${MIDDLE_DOT} Not installed`
    );

    // The provider's own page carries the same fact, in the place where an
    // operator looks for the provider's own details.
    await page.goto(`/providers/${CLAUDE_PROVIDER_ID}`);
    const details = page.locator("[data-detail-grid]");
    await expect(details.locator('dt:text-is("CLI version")').locator("xpath=following-sibling::dd[1]")).toHaveText("claude 2.1.280");
});

test("the providers table and detail page explain held capacity beside the limits, without a second agent count", async ({ page }) => {
    for (const route of ["/providers", "/providers/claude"]) {
        await page.goto(route);
        const hold = page.locator('[data-capacity-hold="claude"]');
        await expect(hold).toBeVisible();
        await expect(hold).toHaveText("1 ended turn still holds capacity until its cleanup is confirmed. See why");
        await expect(hold.getByRole("link")).toHaveAttribute("href", "/mcps#recovery-blockers-heading");
        expect(await hold.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    }
});

test("Provider detail reuses provider-wide controls and navigates in place", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(PROVIDERS_TAB_URL);
    await page.evaluate((token) => {
        document.documentElement.dataset.autodevProviderDetailDocumentToken = token;
    }, MOUNTED_DOCUMENT_TOKEN);

    await page
        .locator('[data-tab-panel="providers"] [data-section="providers"]')
        .getByRole("link", { name: `Open provider ${CLAUDE_PROVIDER_ID}` })
        .click();
    await expect(page).toHaveURL(PROVIDER_DETAIL_URL_PATTERN);
    await expect(page.locator(`[data-role-form="${CLAUDE_PROVIDER_ID}-subagent"]`)).toBeVisible();
    await expect(page.locator(`[data-provider-limits="${CLAUDE_PROVIDER_ID}"]`)).toBeVisible();
    await expect(page.locator(`[data-enablement="provider"][data-enablement-target="${CLAUDE_PROVIDER_ID}"]`)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.dataset.autodevProviderDetailDocumentToken)).toBe(MOUNTED_DOCUMENT_TOKEN);
    expect(await doesDocumentFitViewport(page)).toBe(true);

    await page.setViewportSize({ width: 1280, height: 844 });
    expect(await doesDocumentFitViewport(page)).toBe(true);
});

test("the model detail is the model's own page, not its provider's", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto(`/providers/${CLAUDE_PROVIDER_ID}/models/${MODEL_ID}`);

    // The page is about this model.
    await expect(page.getByRole("heading", { name: MODEL_ID, exact: true, level: 1 })).toBeVisible();
    const details = page.locator("[data-detail-grid]");
    await expect(details.locator('dt:text-is("Provider")').locator("xpath=following-sibling::dd[1]")).toHaveText(CLAUDE_PROVIDER_ID);
    await expect(details.locator('dt:text-is("Tiers")').locator("xpath=following-sibling::dd[1]")).toHaveText("default, smart, subagent");

    // The enablement control is the model's own, and the action it offers is
    // the one the model's own state calls for: the model is enabled, so the
    // action is to disable it.
    //
    // The name carries the state as well as the action, and it begins with the
    // word the control shows: the pill wears the current value and activates
    // the opposite, so a name that carried only the action left the state
    // reachable by sight alone.
    const enablement = page.locator('[data-enablement="model"]');
    await expect(enablement).toHaveAttribute("data-enablement-target", MODEL_ID);
    await expect(enablement).toHaveText("Enabled");
    await expect(enablement).toHaveAttribute("aria-label", `Enabled: Disable ${MODEL_ID}`);
    // The provider's own enablement is a different control and is not here.
    await expect(page.locator('[data-enablement="provider"]')).toHaveCount(0);

    // The Runtime has not reported the model's convergence, so the page says
    // that rather than presenting the desired state as a settled one.
    await expect(details.locator('[data-status="not-observed"]')).toBeVisible();
    // The Runtime published no live projection, so the live agent count is not
    // observed rather than measured as zero.
    await expectNotObserved(details.locator('dt:text-is("Active agents")').locator("xpath=following-sibling::dd[1]"));
    expect(await doesDocumentFitViewport(page)).toBe(true);
});
