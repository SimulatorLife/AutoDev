import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";

const FIXTURE_BASE_URL = `http://127.0.0.1:${process.env.AUTODEV_PLAYTEST_FIXTURE_PORT ?? "4311"}`;
const WORKSPACE_DETAIL_URL = "/workspaces/fixture/game";
const WORKSPACE_ID = "fixture/game";
const APPROVE_LABEL = "Approve grant";

async function resetFixture(request: APIRequestContext): Promise<void> {
    const response = await request.post(`${FIXTURE_BASE_URL}/fixture/reset`);
    expect(response.ok()).toBe(true);
}

test.beforeEach(async ({ request }) => resetFixture(request));
test.afterEach(async ({ request }) => resetFixture(request));

async function openGrantPanel(page: Page): Promise<Locator> {
    await page.goto(WORKSPACE_DETAIL_URL);
    const panel = page.locator('[data-section="workspace-playtesting-grant"]');
    await expect(panel).toBeVisible();
    return panel;
}

async function readGrant(request: APIRequestContext): Promise<Record<string, unknown> | null> {
    const response = await request.get(
        `${FIXTURE_BASE_URL}/control/operations/list-workspace-playtesting-grant?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`
    );
    expect(response.ok()).toBe(true);
    return ((await response.json()) as { data: { grant: Record<string, unknown> | null } }).data.grant;
}

test("an operator approves the terms the form shows and revokes them with a reason", async ({ page, request }) => {
    const panel = await openGrantPanel(page);
    await expect(panel).toContainText("no playtest can start");
    await panel.getByLabel("Episodes", { exact: true }).fill("3");
    await panel.getByLabel("Time per episode (seconds)").fill("90");
    await panel.getByLabel("Model cost per episode (US dollars)").fill("0.5");
    await panel.getByLabel(/Playing a game already served at a URL/u).check();
    await panel.getByRole("button", { name: APPROVE_LABEL }).click();

    await expect(panel.getByRole("status")).toContainText("The Playtesting grant is approved.");
    await expect(panel.locator('[data-approval-state="active"]')).toContainText("90 seconds");
    await expect(panel.getByRole("button", { name: APPROVE_LABEL })).toHaveCount(0);
    expect(await readGrant(request)).toMatchObject({
        revision: 1,
        inputKinds: ["keyboard", "pointer"],
        allowRunningUrl: true,
        allowRegistryInstall: false,
        evidenceRetentionDays: 14,
        issueReporting: "off",
        limits: {
            episodeCount: 3,
            wallTimeMs: 90_000,
            inputsPerEpisode: 80,
            toolCallsPerEpisode: 200,
            modelCostUsdCentsPerEpisode: 50,
            artifactBytesPerEpisode: 67_108_864,
            launchAttemptsPerEpisode: 2
        }
    });

    await panel.getByText("Revoke grant", { exact: true }).click();
    await panel.getByLabel("Reason").fill("The game is being rewritten.");
    await panel.getByRole("button", { name: "Confirm revocation" }).click();
    await expect(panel.locator('[data-approval-state="revoked"]')).toContainText("The game is being rewritten.");
    await expect(panel.getByRole("button", { name: APPROVE_LABEL })).toBeEnabled();
    expect(await readGrant(request)).toMatchObject({ revision: 2, revocationReason: "The game is being rewritten." });
});

test("an approval against a grant that changed is refused beside the grant in force", async ({ page, request }) => {
    const panel = await openGrantPanel(page);
    const approved = await request.get(`${FIXTURE_BASE_URL}/fixture/visual-readiness?mode=ready`);
    expect(approved.ok()).toBe(true);
    const before = await readGrant(request);

    await panel.getByRole("button", { name: APPROVE_LABEL }).click();

    await expect(panel.locator('[data-control-refusal="conflicted"]')).toBeVisible();
    await expect(panel.locator('[data-approval-state="active"]')).toContainText("grant-fixture-1 · revision 1");
    expect(await readGrant(request)).toEqual(before);
});
