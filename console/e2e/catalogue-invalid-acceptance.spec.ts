import { expect, type Page, test } from "@playwright/test";

/**
The state proxy's port.

The Console reads the Control API through the proxy, and the proxy answers
in the state the spec asks for. The port is fixed because the Console is
started before the spec runs and its Control API address is part of that
start.
*/
const PROXY_PORT = Number(process.env.AUTODEV_STATE_PROXY_PORT ?? 4370);
const PROXY = `http://127.0.0.1:${String(PROXY_PORT)}`;

/**
Put the Control API into one state.

The proxy answers the control route honestly, so a spec that puts the
service back is leaving no trace for the next one.
*/
async function setControlApiState(state: string): Promise<void> {
    const response = await fetch(`${PROXY}/__state`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state })
    });
    expect(response.status).toBe(200);
}

test.afterEach(async () => {
    await setControlApiState("normal");
});

/**
The explicit state a page shows when it could not read its resource.
*/
function unavailableState(page: Page) {
    return page.locator('[data-status="unavailable"]').first();
}

test("a hook event whose declaration could not be applied is not an unknown event", async ({ page }) => {
    await setControlApiState("catalogue-invalid");
    await page.goto("/hooks/preToolUse");

    // The event is declared -- the fixture declares it, and it is declared a
    // moment ago too -- but the declaration could not be applied, so nothing
    // about it could be read. The page says so, and says why.
    const state = unavailableState(page);
    await expect(state).toBeVisible();
    await expect(state).toHaveAttribute("data-error-code", "autodev_console_hooks_catalogue_invalid");
    await expect(state).toContainText("The hook declaration could not be applied.");

    // And it is not the not-found page. A 404 here would say the event does not
    // exist, which is a claim about the declaration that nobody made.
    await expect(page.locator('[data-testid="not-found-page"]')).toHaveCount(0);
});

test("an MCP server whose declaration could not be applied is not an unknown server", async ({ page }) => {
    await setControlApiState("catalogue-invalid");
    await page.goto("/mcps/lsp");

    const state = unavailableState(page);
    await expect(state).toBeVisible();
    await expect(state).toHaveAttribute("data-error-code", "autodev_console_mcps_catalogue_invalid");
    await expect(state).toContainText("The MCP declaration could not be applied.");
    await expect(page.locator('[data-testid="not-found-page"]')).toHaveCount(0);
});

test("a tool whose catalogue could not be applied is not an unknown tool", async ({ page }) => {
    await setControlApiState("catalogue-invalid");
    await page.goto("/tools/read_file");

    const state = unavailableState(page);
    await expect(state).toBeVisible();
    await expect(state).toHaveAttribute("data-error-code", "autodev_console_tools_catalogue_invalid");
    await expect(page.locator('[data-testid="not-found-page"]')).toHaveCount(0);
});

test("a skill catalogue that could not be applied is not an empty catalogue", async ({ page }) => {
    await setControlApiState("catalogue-invalid");
    await page.goto("/skills");

    // The catalogue holds no skill because it could not be read, which is not
    // the same claim as the repository holding no skill. The page says which
    // one it is showing, and the badge that counts the catalogue is not
    // published at all -- a count of zero would be a count.
    await expect(page.locator('[data-skill-source-validity="false"]')).toHaveCount(1);
    await expect(page.getByText("catalog contents are unavailable")).toBeVisible();
    await expect(page.getByText("The skill catalogue could not be applied.")).toBeVisible();
    // And the navigation badge counts nothing, because nothing was counted.
    await expect(page.locator('[data-nav-item="skills"]')).toHaveAttribute("aria-label", "Skills");
});

test("a prompt catalogue that could not be applied is not an empty catalogue", async ({ page }) => {
    await setControlApiState("catalogue-invalid");
    await page.goto("/prompts");

    await expect(page.locator('[data-prompt-command-source="false"]')).toHaveCount(1);
    await expect(page.getByText("slash-command results are unavailable")).toBeVisible();
    await expect(page.getByText("The prompt catalogue could not be applied.")).toBeVisible();
    // The catalogue is two reads -- the RuleSync command catalogue and the
    // canonical role-prompt directory -- and the half that could not be applied
    // takes the count away: the card says the catalogue is invalid rather than
    // counting the half that survived. A number here would count a catalogue
    // the Runtime never declared.
    const canonicalCard = page.locator("dl").filter({ has: page.locator("dt", { hasText: "Canonical Prompts" }) });
    await expect(canonicalCard.locator("dd span").first()).toHaveText("Invalid");
    await expect(page.locator('[data-nav-item="prompts"]')).toHaveAttribute("aria-label", "Prompts");
});

test("an agent catalogue nobody read is not an empty catalogue", async ({ page }) => {
    await setControlApiState("catalogue-invalid");
    await page.goto("/agents");

    // The agent catalogue is the execution contract's roles, and an unread
    // contract falls back to an empty one. The page has to say which of the two
    // it is showing.
    await expect(page.getByText("The execution contract was not read, so the agent catalogue is not known.")).toBeVisible();
    await expect(page.locator('[data-nav-item="agents"]')).toHaveAttribute("aria-label", "Agents");
});

test("a role matrix nobody read is not an empty matrix", async ({ page }) => {
    await setControlApiState("catalogue-invalid");
    await page.goto("/permissions");

    await expect(page.getByText("The execution contract was not read, so no role capability matrix is known.")).toBeVisible();
    await expect(page.getByText("The execution contract was not read, so no MCP tool grants are known.")).toBeVisible();
    await expect(page.locator('[data-nav-item="permissions"]')).toHaveAttribute("aria-label", "Permissions");
});

test("a timed-out detail read retries the same route and recovers", async ({ page }) => {
    await setControlApiState("timeout");
    const route = "/hooks/preToolUse";
    await page.goto(route);

    const failure = page.locator('[data-status="unavailable"][data-error-code]');
    await expect(failure).toHaveAttribute("data-error-code", "autodev_control_api_timeout");
    await expect(page.locator("[data-hydration-marker][data-hydrated='true']")).toHaveCount(1);

    await setControlApiState("normal");
    await page.locator('[data-button="resource-retry"]').click();
    await expect(failure).toHaveCount(0);
    expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(route);
});

test("a repeated read failure stays visible and allows another retry", async ({ page }) => {
    await setControlApiState("unavailable");
    await page.goto("/providers?tab=models");

    const failure = page.locator('[data-status="unavailable"][data-error-code]');
    await expect(failure).toBeVisible();
    await expect(page.locator("[data-hydration-marker][data-hydrated='true']")).toHaveCount(1);
    await page.locator('[data-button="resource-retry"]').click();

    await expect(failure.locator('[data-resource-retry-status="still-unavailable"]')).toHaveText("The read is still unavailable after retry.");
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe("/providers?tab=models");
});

test("an in-flight read retry stays busy and ignores a second click", async ({ page }) => {
    await setControlApiState("unavailable");
    await page.goto("/providers?tab=models");

    await expect(page.locator('[data-status="unavailable"][data-error-code]')).toBeVisible();
    await expect(page.locator("[data-hydration-marker][data-hydrated='true']")).toHaveCount(1);
    await setControlApiState("slow");

    const routeRequests: string[] = [];
    page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/providers" && url.searchParams.has("_rsc")) routeRequests.push(request.method());
    });
    const retry = page.locator('[data-button="resource-retry"]');
    await retry.click();
    await expect(retry).toHaveAttribute("aria-disabled", "true");
    await expect(retry).toHaveText("Retrying…");
    await retry.evaluate((element) => (element as HTMLButtonElement).click());

    await expect(page.locator('[data-status="unavailable"][data-error-code]')).toHaveCount(0);
    expect(routeRequests).toEqual(["GET"]);
});
