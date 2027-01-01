import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";

import { doesDocumentFitViewport, movingElements, waitForPageContent } from "./acceptance-helpers.ts";

const SESSION_17_URL_PATTERN = /\/playtesting\/sessions\/episode-17\?/u;
const VISUAL_DEBRIEF_EPISODE_ID = "episode-visual-debrief";
const VIEW_FINDINGS_PATTERN = /view=findings/u;
const STEP_2_PATTERN = /step=2/u;
const VISUAL_DEBRIEF_STEP_0_PATTERN = /step=0/u;
const STOP_STEP_3_PATTERN = /step=3/u;
const RETURN_FINDING_1_PATTERN = /returnFinding=finding-[a-f\d]{64}/u;
const PLAYTESTING_FINDINGS_VIEW_PATTERN = /\/playtesting\?view=findings/u;
const SEVERITY_MAJOR_PATTERN = /severity=major/u;
const FINDING_1_ANCHOR_PATTERN = /#finding-finding-[a-f\d]{64}$/u;
const WORKSPACE_DETAIL_URL_PATTERN = /\/workspaces\/fixture\/game$/u;
const VISUAL_BATCH_ID_PATTERN = /^batch-visual-live-\d{3}$/u;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const RUNNING_STATUS = "running";
const COMPLETED_STATUS = "completed";
const CANCELLED_STATUS = "cancelled";
const RUN_STATUS_ATTRIBUTE = "data-status";
const ANALYSIS_STATUS_ATTRIBUTE = "data-analysis-status";
const CANCEL_RUN_ROUTE_PATTERN = /\/api\/playtesting\/runs\/[^/]+\/cancel$/u;
const LIVE_OR_IDLE_FRESHNESS_PATTERN = /live|idle/u;
const VISUAL_DRIVER_UNAVAILABLE_LABEL = "Visual browser driver unavailable";
const LIVE_BATCH_URL_PATTERN = /liveBatch=batch-/u;
const LAST_KNOWN_STATE_PATTERN = /not confirmed current state/iu;
const FILTERS_SUMMARY_PATTERN = /^Filters/u;
const FIXTURE_WORKSPACE_ID = "fixture/game";
const FIXTURE_BASE_URL = `http://127.0.0.1:${process.env.AUTODEV_PLAYTEST_FIXTURE_PORT ?? "4311"}`;
const PLAYTESTING_OVERVIEW_URL = "/playtesting?workspaceId=fixture%2Fgame";
const RUN_STATUS_REGION_NAME = "Playtest run status";
const ACTIVE_RUN_TEST_ID = "playtesting-active-run";
const BATCH_ID_ATTRIBUTE = "data-batch-id";
const ANALYST_PANEL_NAME = "Analyst review";
const START_ANALYST_REVIEW_LABEL = "Start analyst review";
const ANALYST_RUN_TEST_ID = "playtesting-analysis-run";
const PRESSED_ATTRIBUTE = "aria-pressed";
const PRESSED_VALUE = "true";
const FINDINGS_HEADING_NAME = "Findings";
const REVIEW_HYPOTHESIS_TEXT = "The player may not have connected the warning to the blocked action.";
const REVIEW_SUMMARY_TEXT = "Synthetic reviewed session for UI usability only.";
const REVIEW_HYPOTHESES_LABEL = "Hypotheses";
const REVIEW_OBSERVATIONS_LABEL = "Observations";
const REVIEW_RECORDED_HEADING = "What the analyst recorded";
const REVIEW_EVIDENCE_HEADING = "Evidence cited";
const REVIEW_SELECTION_URL_PATTERN = /review=review-fixture-1/u;
const REVIEW_DETAIL_SELECTOR = "[data-review-detail]";
const LAUNCH_FORM_TEST_ID = "playtesting-launch-form";
const LAUNCH_READINESS_TEST_ID = "playtesting-launch-readiness";
const LAUNCH_SUBMIT_SELECTOR = '[data-playtesting-launch-submit="true"]';
const GAME_URL = "http://127.0.0.1:5173/";
const EXPLORE_FOCUS_PATTERN = /visible controls.*do not assume hidden goals/u;
const CAPABILITY_REVISION_PATTERN = /^[a-f\d]{64}$/u;
const RUNS_ENDPOINT_PATH = "/api/playtesting/runs";
const LIVE_SESSION_LINKS_TEST_ID = "playtesting-live-session-links";
const WATCH_SESSION_LINK_NAME = "Watch session";
const PENDING_REQUEST_REGION_NAME = "Pending playtest request";
const REQUEST_ID_ATTRIBUTE = "data-request-id";
const VISUAL_LIVE_BATCH_URL_PATTERN = /liveBatch=batch-visual-live-001/u;

/**
The episode id the fixture gives one assignment of a visual batch.
*/
function visualEpisodeId(batchId: string, index: number): string {
    const key = batchId.replace("batch-", "");
    return `ep-${key}-vis-assign-${key}-${String(index)}`;
}

async function openNewPlaytest(page: Page): Promise<Locator> {
    await page.locator('[data-playtesting-open-dialog="true"]').click();
    const dialog = page.getByTestId("playtesting-new-dialog");
    await expect(dialog).toBeVisible();
    return dialog;
}

/**
Name the game to play and how many episodes, and return the button that starts it.
*/
async function fillLaunch(dialog: Locator, episodes: 1 | 2): Promise<Locator> {
    const form = dialog.getByTestId(LAUNCH_FORM_TEST_ID);
    await expect(form.getByRole("radio", { name: "Game at a URL" })).toBeChecked();
    await form.getByLabel("Game URL").fill(GAME_URL);
    if (episodes === 2) {
        // The disclosure keeps the state a previous launch left it in.
        const count = form.getByLabel("Episodes", { exact: true });
        if (!(await count.isVisible())) await form.getByText("Budgets", { exact: true }).click();
        await count.fill("2");
    }
    const submit = form.locator(LAUNCH_SUBMIT_SELECTOR);
    await expect(submit).toBeEnabled();
    return submit;
}

/**
Launch one visual batch from the overview and return its status row.
*/
async function launchVisualBatch(page: Page, episodes: 1 | 2): Promise<Locator> {
    const submit = await fillLaunch(await openNewPlaytest(page), episodes);
    await submit.click();
    const row = page.getByRole("region", { name: RUN_STATUS_REGION_NAME }).getByTestId(ACTIVE_RUN_TEST_ID).first();
    await expect(row).toBeVisible();
    return row;
}

async function setVisualReadiness(request: APIRequestContext, mode: "ready" | "run" | "complete"): Promise<void> {
    const response = await request.get(`${FIXTURE_BASE_URL}/fixture/visual-readiness?mode=${mode}`);
    expect(response.ok()).toBe(true);
}

async function setEvidenceLoop(request: APIRequestContext, mode: "play" | "complete"): Promise<void> {
    const response = await request.get(`${FIXTURE_BASE_URL}/fixture/evidence-loop?mode=${mode}`);
    expect(response.ok()).toBe(true);
}

test.beforeEach(async ({ request }) => {
    const response = await request.post(`${FIXTURE_BASE_URL}/fixture/reset`);
    expect(response.ok()).toBe(true);
});

test("the persistent Play action remains visible until a workspace is selected", async ({ page }) => {
    await page.goto("/playtesting");
    const play = page.getByRole("button", { name: "Start playtest" });
    await expect(play).toBeVisible();
    await expect(play).toBeDisabled();
    await expect(play).toHaveAttribute("title", "Choose a workspace before starting a playtest");
    await expect(page.getByRole("combobox", { name: "Workspace" })).toBeVisible();
});

test("workspace overview shows the latest result and the blocked visual launch", async ({ page }) => {
    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const viewsNav = page.getByRole("navigation", { name: "Playtesting views" });
    await expect(viewsNav).toBeVisible();
    await expect(viewsNav.getByRole("link", { name: "Overview", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByText("Latest result")).toBeVisible();
    const dialog = await openNewPlaytest(page);
    await expect(page.getByRole("dialog", { name: "New playtest" })).toBeVisible();
    await expect(dialog).toHaveAttribute("aria-labelledby", "playtesting-new-dialog-title");
    const readiness = dialog.getByTestId(LAUNCH_READINESS_TEST_ID);
    await expect(readiness).toContainText(VISUAL_DRIVER_UNAVAILABLE_LABEL);
    await expect(readiness.locator('[data-reason="playtesting-grant-required"]')).toBeVisible();
    await expect(readiness.getByRole("link", { name: "Open the workspace's Playtesting grant" })).toHaveAttribute(
        "href",
        WORKSPACE_DETAIL_URL_PATTERN
    );
    await expect(dialog.getByTestId(LAUNCH_FORM_TEST_ID).locator(LAUNCH_SUBMIT_SELECTOR)).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByText("fixture/game · disabled", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Recent sessions" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Browse all sessions" })).toBeVisible();
    await expect(page.getByText("Batches", { exact: true })).toHaveCount(0);
});

async function expectWithinPhoneViewport(launch: Locator): Promise<void> {
    await expect(launch).toBeInViewport();
    const launchBox = await launch.boundingBox();
    expect(launchBox).not.toBeNull();
    expect(launchBox!.y + launchBox!.height).toBeLessThanOrEqual(844);
}

test("mobile Play dialog keeps the launch action visible and blocked without a grant", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const dialog = await openNewPlaytest(page);
    const launch = dialog.locator(LAUNCH_SUBMIT_SELECTOR);
    await expectWithinPhoneViewport(launch);
    await expect(launch).toBeDisabled();
});

test("mobile Play under a grant keeps the launch action visible", async ({ page, request }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setVisualReadiness(request, "ready");
    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const dialog = await openNewPlaytest(page);
    await expectWithinPhoneViewport(await fillLaunch(dialog, 2));
    expect(await dialog.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(false);
});

test("Play submits the chosen source, player, focus and lowered budgets without starting a game in the synthetic fixture", async ({
    page,
    request
}) => {
    await setVisualReadiness(request, "ready");
    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const dialog = await openNewPlaytest(page);
    await expect(dialog.getByTestId(LAUNCH_READINESS_TEST_ID)).toHaveCount(0);
    const form = dialog.getByTestId(LAUNCH_FORM_TEST_ID);

    // A source Runtime cannot launch is shown with its reason, not hidden.
    await expect(form.getByRole("radio", { name: "Current commit" })).toBeDisabled();
    await expect(form.getByRole("radio", { name: "Working tree" })).toBeDisabled();
    await expect(form.getByTestId("playtesting-launch-source")).toContainText("has no game sandbox");

    // An address the player may not open never reaches Runtime.
    const launch = form.locator(LAUNCH_SUBMIT_SELECTOR);
    await expect(launch).toBeDisabled();
    await form.getByLabel("Game URL").fill("http://games.example.test/");
    await expect(launch).toBeDisabled();
    await fillLaunch(dialog, 2);

    await expect(form.getByRole("radio", { name: "README-informed player" })).toBeDisabled();
    await form.getByRole("radio", { name: "Exploratory stress tester" }).check();
    await form.getByRole("button", { name: "Explore the game" }).click();
    const focus = form.getByLabel("What to focus on (optional)");
    await expect(focus).toHaveValue(EXPLORE_FOCUS_PATTERN);
    await focus.fill("Inspect the setup menu; do not begin a race.");

    // A limit above the grant is refused by name, not clamped.
    const time = form.getByLabel("Time per episode (seconds)");
    await time.fill("61");
    await launch.click();
    await expect(form.getByRole("alert")).toContainText("Time per episode");
    await time.fill("45");

    const submittedRequest = page.waitForRequest((candidate) => candidate.url().includes(RUNS_ENDPOINT_PATH) && candidate.method() === "POST");
    await launch.click();
    const submitted = await submittedRequest;
    const encoded = new URLSearchParams(submitted.postData() ?? "").get("launchRequest");
    const { requestId, capabilityRevision, ...chosen } = JSON.parse(encoded ?? "null") as Record<string, unknown>;
    expect(requestId).toMatch(REQUEST_ID_PATTERN);
    expect(capabilityRevision).toMatch(CAPABILITY_REVISION_PATTERN);
    expect(chosen).toEqual({
        schema: "autodev-playtest-launch-v3",
        workspaceId: FIXTURE_WORKSPACE_ID,
        launchSource: { kind: "url", url: GAME_URL },
        persona: "exploratory-stress-tester",
        areasOfFocus: "Inspect the setup menu; do not begin a race.",
        limits: {
            episodeCount: 2,
            wallTimeMs: 45_000,
            inputsPerEpisode: 10,
            toolCallsPerEpisode: 100,
            modelCostUsdCentsPerEpisode: 100,
            artifactBytesPerEpisode: 67_108_864,
            launchAttemptsPerEpisode: 1
        },
        reproduction: null
    });
    await expect(dialog.getByRole("alert")).toContainText("Synthetic launch request captured; no browser or game was started.");
});

test("visual Play can Watch its exact pending session after a refreshed active-run read", async ({ page, request }) => {
    await setVisualReadiness(request, "run");
    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const dialog = await openNewPlaytest(page);
    const launch = await fillLaunch(dialog, 1);
    await launch.click();

    const expectedEpisodeId = "ep-visual-live-001-vis-assign-visual-live-001-0";
    const liveLinks = page.getByTestId(LIVE_SESSION_LINKS_TEST_ID);
    const watchLink = liveLinks.getByRole("link", {
        name: WATCH_SESSION_LINK_NAME
    });
    await expect(watchLink).toBeVisible();
    const exactHref = await watchLink.getAttribute("href");
    expect(exactHref).not.toBeNull();
    const parsedHref = new URL(exactHref!, page.url());
    expect(parsedHref.pathname).toBe(`/playtesting/sessions/${expectedEpisodeId}`);
    expect(parsedHref.searchParams.get("workspaceId")).toBe(FIXTURE_WORKSPACE_ID);
    expect(parsedHref.searchParams.get("liveBatch")).toBe("batch-visual-live-001");
    await expect(page).toHaveURL(LIVE_BATCH_URL_PATTERN);

    // A hard refresh drops the immediate start receipt; the exact link must
    // reappear from the workspace-scoped active-runs response alone.
    await page.reload();
    const refreshedLink = page.getByTestId(LIVE_SESSION_LINKS_TEST_ID).getByRole("link", { name: WATCH_SESSION_LINK_NAME });
    await expect(refreshedLink).toBeVisible();
    await expect(refreshedLink).toHaveAttribute("href", exactHref!);
    await refreshedLink.click();

    const pending = page.getByTestId("session-pending-state");
    await expect(pending).toBeVisible();
    await expect(pending).toContainText("Session Initializing");
    await expect(pending).toContainText(expectedEpisodeId);
    await expect(pending.getByRole("status", { name: "Waiting for initial frames and telemetry" })).toBeVisible();

    const unavailable = await request.post(`${FIXTURE_BASE_URL}/fixture/readiness?unavailable=on`);
    expect(unavailable.ok()).toBe(true);
    // Run receipts remain readable even when the episode store is unavailable.
    const activeRuns = await request.post(`${FIXTURE_BASE_URL}/control/operations/playtesting/activeRuns`, {
        data: { workspaceId: FIXTURE_WORKSPACE_ID }
    });
    expect(activeRuns.ok()).toBe(true);
    expect(await activeRuns.text()).toContain(expectedEpisodeId);

    await page.reload();
    await expect(page.getByRole("heading", { name: "Playtesting data is unavailable" })).toBeVisible();
    await expect(pending).toHaveCount(0);
});

test("visual session debrief shows what was launched without claiming objective completion", async ({ page }) => {
    await page.goto(`/playtesting/sessions/${VISUAL_DEBRIEF_EPISODE_ID}?workspaceId=${encodeURIComponent(FIXTURE_WORKSPACE_ID)}`);
    const debrief = page.getByTestId("visual-player-debrief");
    await expect(debrief).toBeVisible();
    await expect(debrief).toContainText("Explore the setup menu without starting a race.");
    await expect(debrief).toContainText("Game at a URL · http://127.0.0.1:5173");
    await expect(debrief).toContainText("First-time player");
    await expect(debrief).toContainText("fixture-grant");
    await expect(debrief).toContainText("revision 1");
    await expect(debrief).toContainText("Browser build identity");
    await expect(debrief).toContainText("Unknown");
    await expect(debrief).toContainText("a game played at a URL");
    await expect(debrief).toContainText("Not independently verified");
    await expect(debrief).toContainText("Inspect the setup menu.");
    await expect(debrief).toContainText("Visible setup controls");
    await expect(debrief).toContainText("Starting a race");
    await expect(debrief).toContainText("Stop at the setup menu.");
    await expect(debrief).toContainText("synthetic-fixture-model");
    const frame = page.getByAltText("Captured live visual frame at step 0");
    await expect(frame).toBeVisible();
    await expect(frame).toHaveJSProperty("naturalWidth", 1);
    await expect(page.getByTestId("spectator-analyst-dispatch-form")).toBeVisible();
    const traceLink = debrief.getByRole("link", {
        name: "Open trace step 0"
    });
    await expect(traceLink).toHaveAttribute("href", VISUAL_DEBRIEF_STEP_0_PATTERN);
    await expect(page.getByText("Verified bug", { exact: true })).toHaveCount(0);
});

test("mobile visual player debrief keeps all provenance facts within the viewport", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/playtesting/sessions/${VISUAL_DEBRIEF_EPISODE_ID}?workspaceId=${encodeURIComponent(FIXTURE_WORKSPACE_ID)}`);
    const debrief = page.getByTestId("visual-player-debrief");
    await expect(debrief).toBeVisible();
    await expect(debrief.getByRole("heading", { name: "Player debrief" })).toBeVisible();
    await expect(debrief.locator('[data-debrief-fact="Interpreted objective"]')).toContainText("Inspect the setup menu.");
    await expect(debrief.locator('[data-debrief-fact="Report source"]')).toContainText("synthetic-fixture-model");
    const box = await debrief.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(await debrief.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(false);
});

test("the step scrubber reports a move without sliding under reduced motion", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`/playtesting/sessions/episode-17?workspaceId=${encodeURIComponent(FIXTURE_WORKSPACE_ID)}&step=0`);
    await waitForPageContent(page);
    const scrubber = page.getByTestId("spectator-step-scrubber");
    await expect(scrubber).toContainText("Step 0 of");
    expect((await movingElements(page)).moving).toEqual([]);
    await scrubber.getByRole("link", { name: /next/iu }).first().click();
    await expect(scrubber).toContainText("Step 1 of");
    expect((await movingElements(page)).moving).toEqual([]);
});

test("visual session Analyze dispatch sends the selected session and shows its discovery packet receipt", async ({ page }) => {
    // Intercept the same-origin route so this asserts Console request/receipt UX only.
    let postedBody: string | null = null;
    await page.route("**/api/playtesting/analyses", async (route) => {
        postedBody = route.request().postData() ?? null;
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                kind: "ok",
                data: {
                    schema: "autodev-control-playtesting-analysis-v1",
                    operation: "dispatch",
                    workspaceId: FIXTURE_WORKSPACE_ID,
                    requested: 1,
                    packets: [
                        {
                            episodeId: VISUAL_DEBRIEF_EPISODE_ID,
                            batchId: "batch-visual-debrief",
                            packetId: "packet-visual-debrief-fixture"
                        }
                    ],
                    receipts: [],
                    budget: [],
                    analysis: {
                        analysisId: "analysis-visual-debrief-fixture",
                        analysisKind: "discovery",
                        workspaceId: FIXTURE_WORKSPACE_ID,
                        status: "running",
                        createdAt: "2026-10-16T12:00:00.000Z",
                        finishedAt: null,
                        requestedEpisodeIds: [VISUAL_DEBRIEF_EPISODE_ID],
                        packets: [
                            {
                                episodeId: VISUAL_DEBRIEF_EPISODE_ID,
                                batchId: "batch-visual-debrief",
                                packetId: "packet-visual-debrief-fixture"
                            }
                        ],
                        receipts: [],
                        budget: [],
                        reviews: [],
                        error: null
                    }
                }
            })
        });
    });
    await page.goto(`/playtesting/sessions/${VISUAL_DEBRIEF_EPISODE_ID}?workspaceId=${encodeURIComponent(FIXTURE_WORKSPACE_ID)}`);
    const form = page.getByTestId("spectator-analyst-dispatch-form");
    await expect(form).toBeVisible();
    await form.getByRole("button", { name: "Analyze with Playtest Analyst" }).click();
    await expect(form.getByRole("button", { name: "Analysis Dispatched" })).toBeVisible();
    await expect(form.getByTestId("analyst-dispatch-receipt")).toContainText("Packet: packet-visual-debrief-fixture");
    const requestBody = new URLSearchParams(postedBody ?? "");
    expect(requestBody.get("workspaceId")).toBe(FIXTURE_WORKSPACE_ID);
    expect(JSON.parse(requestBody.get("episodeIds") ?? "null")).toEqual([VISUAL_DEBRIEF_EPISODE_ID]);
});

test("Playtesting overview waits for Data schema readiness before reading results", async ({ page, request }) => {
    const configured = await request.post(`${FIXTURE_BASE_URL}/fixture/readiness?pendingPolls=1`);
    expect(configured.ok()).toBe(true);

    await page.goto(PLAYTESTING_OVERVIEW_URL, { waitUntil: "networkidle" });
    const initialTimeOrigin = await page.evaluate(() => performance.timeOrigin);
    const readinessPanel = page.locator('[data-status="initializing"]');
    await expect(
        readinessPanel.getByRole("heading", {
            name: "Playtesting data is starting up"
        })
    ).toBeVisible();
    await expect(page.getByText("Latest result")).toBeVisible({
        timeout: 20_000
    });
    await expect(readinessPanel).toHaveCount(0);
    expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(initialTimeOrigin);
    expect(new URL(page.url()).searchParams.get("workspaceId")).toBe(FIXTURE_WORKSPACE_ID);
});

test("direct session links wait for Data schema readiness before loading evidence", async ({ page, request }) => {
    const configured = await request.post(`${FIXTURE_BASE_URL}/fixture/readiness?pendingPolls=1`);
    expect(configured.ok()).toBe(true);

    const findingId = "finding-" + "a".repeat(64);
    const sessionUrl = "/playtesting/sessions/episode-17?view=findings&workspaceId=fixture%2Fgame&severity=major&step=2&returnFinding=" + findingId;
    await page.goto(sessionUrl, { waitUntil: "networkidle" });
    const initialTimeOrigin = await page.evaluate(() => performance.timeOrigin);
    const readinessPanel = page.locator('[data-status="initializing"]');
    await expect(
        readinessPanel.getByRole("heading", {
            name: "Playtesting data is starting up"
        })
    ).toBeVisible();
    await expect(page.getByText("Execution status", { exact: true })).toBeVisible({
        timeout: 20_000
    });
    await expect(readinessPanel).toHaveCount(0);
    expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(initialTimeOrigin);
    expect(new URL(page.url()).searchParams.get("workspaceId")).toBe(FIXTURE_WORKSPACE_ID);
});

test("a loop-guard stop opens its unexecuted trace decision with the reason in view", async ({ page }) => {
    await page.goto("/playtesting/sessions/episode-loop-guard?workspaceId=fixture%2Fgame", { waitUntil: "networkidle" });
    const explanation = page.getByTestId("playtesting-truncation-explanation");
    await expect(explanation).toContainText("loop guard stopped at step 3 after the same player-visible state and action repeated");
    await expect(explanation).toContainText("That action was not executed");
    const stopStep = page.locator('[data-playtest-step="3"]');
    await expect(stopStep).toHaveAttribute("aria-current", "step");
    const stepDetails = stopStep.locator('[data-playtest-step-details="3"]');
    await expect(stepDetails).toHaveJSProperty("open", true);
    await expect(stepDetails.locator('[data-playtest-json="true"]')).toHaveJSProperty("open", false);
    await expect(page.getByRole("link", { name: "Inspect stop at step 3" })).toHaveAttribute("href", STOP_STEP_3_PATTERN);
});

test("operator retries unavailable Playtesting schema initialization from the overview", async ({ page, request }) => {
    const configured = await request.post(`${FIXTURE_BASE_URL}/fixture/readiness?unavailable=on`);
    expect(configured.ok()).toBe(true);

    await page.goto(PLAYTESTING_OVERVIEW_URL);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: "Playtesting data is unavailable" })).toBeVisible();
    const initialTimeOrigin = await page.evaluate(() => performance.timeOrigin);
    await page.getByRole("button", { name: "Retry initialization" }).click();
    await expect(page.getByText("Latest result")).toBeVisible({
        timeout: 20_000
    });
    expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(initialTimeOrigin);
    expect(new URL(page.url()).searchParams.get("workspaceId")).toBe(FIXTURE_WORKSPACE_ID);
    await expect(page.getByRole("heading", { name: "Playtesting data is unavailable" })).toHaveCount(0);
});

test("finding witness opens its exact replay step, then Back restores filtered list and anchor", async ({ page }) => {
    await page.goto("/playtesting?view=findings&workspaceId=fixture%2Fgame&severity=major");
    await expect(page.getByRole("heading", { name: "Findings" })).toBeVisible();
    await page.waitForLoadState("networkidle");
    const witnessLink = page.getByRole("link", { name: "Open witness" });
    await witnessLink.hover();
    await page.waitForTimeout(250);
    await witnessLink.click();
    await expect(page).toHaveURL(SESSION_17_URL_PATTERN);
    await expect(page).toHaveURL(VIEW_FINDINGS_PATTERN);
    await expect(page).toHaveURL(STEP_2_PATTERN);
    await expect(page).toHaveURL(RETURN_FINDING_1_PATTERN);
    const sessionStatus = page.getByLabel("Independent session status");
    await expect(sessionStatus.getByText("Execution status", { exact: true })).toBeVisible();
    await expect(sessionStatus.getByText("Game outcome", { exact: true })).toBeVisible();
    // The outcome badge reads the word, not the stored token: "Loss", not
    // "LOSS". Every other badge in the Console is sentence case, and the
    // vocabulary layer owns this one too.
    await expect(sessionStatus.getByText("Loss", { exact: true })).toBeVisible();
    await expect(page.locator('pre[aria-label="Recorded data for step 2"]')).toContainText("event-2");
    const frame = page.getByRole("img", {
        name: "Recorded game frame 1 at step 1"
    });
    await expect(frame).toBeVisible();
    await expect(frame).toHaveJSProperty("naturalWidth", 1);
    const review = page.getByTestId("discovery-analyst-review");
    await expect(review.getByRole("heading", { name: "Visual Discovery Review" })).toBeVisible();
    await expect(review).toContainText("A warning event was recorded at the cited step.");
    await expect(review).toContainText(REVIEW_HYPOTHESIS_TEXT);
    await expect(review).toContainText("The warning may have appeared only after the input it was meant to stop.");
    await expect(review.locator('[data-discovery-evidence="event"]').first()).toBeVisible();
    const backLink = page.getByRole("link", { name: "Back to findings" });
    await backLink.hover();
    await page.waitForTimeout(250);
    await backLink.click();
    await expect(page).toHaveURL(PLAYTESTING_FINDINGS_VIEW_PATTERN);
    await expect(page).toHaveURL(SEVERITY_MAJOR_PATTERN);
    await expect(page).toHaveURL(FINDING_1_ANCHOR_PATTERN);
    await expect(page.locator('[id^="finding-finding-"]')).toBeVisible();
});

test("session List/Grid preference is shareable and restored by Back", async ({ page }) => {
    await page.goto("/playtesting?view=sessions&workspaceId=fixture%2Fgame");
    const firstSession = page.locator('[data-session-row="episode-17"]');
    await expect(firstSession).toContainText("Autonomous visual");
    await expect(firstSession).toContainText("Commit not applicable");
    const list = page.getByRole("button", { name: "List view" });
    const grid = page.getByRole("button", { name: "Grid view" });
    await expect(list).toHaveAttribute(PRESSED_ATTRIBUTE, PRESSED_VALUE);
    await grid.click();
    await expect(grid).toHaveAttribute(PRESSED_ATTRIBUTE, PRESSED_VALUE);
    await expect.poll(() => new URL(page.url()).searchParams.get("layout")).toBe("grid");
    await page.reload();
    await expect(page.getByRole("button", { name: "Grid view" })).toHaveAttribute(PRESSED_ATTRIBUTE, PRESSED_VALUE);
    await page.getByRole("button", { name: "List view" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.has("layout")).toBe(false);
    await page.goBack();
    await expect(page.getByRole("button", { name: "Grid view" })).toHaveAttribute(PRESSED_ATTRIBUTE, PRESSED_VALUE);
    await expect.poll(() => new URL(page.url()).searchParams.get("layout")).toBe("grid");
});

test("mobile session list has no horizontal page overflow and tabs are keyboard navigable", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/playtesting?view=sessions&workspaceId=fixture%2Fgame");
    await page.waitForLoadState("networkidle");
    const width = await page.evaluate(() => ({
        viewport: window.innerWidth,
        document: document.documentElement.scrollWidth
    }));
    expect(width.document).toBeLessThanOrEqual(width.viewport);

    const nav = page.getByRole("navigation", { name: "Playtesting views" });
    const run = nav.getByRole("link", { name: "Overview" });
    await run.focus();
    await page.keyboard.press("Tab");
    await expect(nav.getByRole("link", { name: "Sessions" })).toBeFocused();
    await page.locator("summary").filter({ hasText: FILTERS_SUMMARY_PATTERN }).click();
    await expect(page.getByRole("form", { name: "Playtesting filters" })).toBeVisible();
    const findingsLink = nav.getByRole("link", { name: "Findings" });
    await findingsLink.hover();
    await page.waitForTimeout(250);
    await findingsLink.click();
    await expect(page).toHaveURL(VIEW_FINDINGS_PATTERN);
});

test("visual run start, automatic status watching, and cancellation stay in the Console without document navigation", async ({ page, request }) => {
    await setVisualReadiness(request, "run");
    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const documentTimeOrigin = await page.evaluate(() => performance.timeOrigin);
    const cancelledRun = await launchVisualBatch(page, 2);
    const cancelledBatchId = await cancelledRun.getAttribute(BATCH_ID_ATTRIBUTE);
    expect(cancelledBatchId).toMatch(VISUAL_BATCH_ID_PATTERN);
    await expect(cancelledRun).toContainText("Runtime accepted 2 assignments");
    await expect(cancelledRun.getByText("Running", { exact: true })).toBeVisible();
    const confirmedStatus = await page.evaluate(async (batchId) => {
        const response = await fetch(`/api/playtesting/runs/${encodeURIComponent(batchId)}?workspaceId=fixture%2Fgame`);
        const payload = (await response.json()) as {
            readonly kind?: string;
            readonly data?: { readonly status?: string };
        };
        return {
            httpStatus: response.status,
            runStatus: payload.data?.status
        };
    }, cancelledBatchId ?? "");
    expect(confirmedStatus).toEqual({ httpStatus: 200, runStatus: "running" });

    page.once("dialog", (dialog) => void dialog.accept());
    const cancellation = page.waitForResponse((response) => response.request().method() === "POST" && CANCEL_RUN_ROUTE_PATTERN.test(response.url()));
    await page.getByRole("button", { name: "Cancel batch" }).click();
    const cancellationResponse = await cancellation;
    expect(cancellationResponse.status()).toBe(202);
    // The shared status owner confirms the terminal state without a manual
    // refresh; the transient "requested" notice is not the confirmation.
    await expect(cancelledRun).toHaveAttribute(RUN_STATUS_ATTRIBUTE, CANCELLED_STATUS);
    await expect(cancelledRun.getByText("Cancelled", { exact: true }).first()).toBeVisible();
    const runStatus = page.getByRole("region", { name: RUN_STATUS_REGION_NAME });
    await expect(runStatus.getByText("Cancellation: Operator requested cancellation.", { exact: true })).toBeVisible();

    await setVisualReadiness(request, "complete");
    const completedRun = await launchVisualBatch(page, 2);
    await expect(completedRun).not.toHaveAttribute(BATCH_ID_ATTRIBUTE, cancelledBatchId ?? "");
    const completedBatchId = await completedRun.getAttribute(BATCH_ID_ATTRIBUTE);
    expect(completedBatchId).toMatch(VISUAL_BATCH_ID_PATTERN);
    await expect(completedRun).toHaveAttribute(RUN_STATUS_ATTRIBUTE, COMPLETED_STATUS);
    await expect(completedRun.getByText("Completed", { exact: true }).first()).toBeVisible();
    await expect(completedRun).toHaveAttribute("data-focused", "true");
    await expect(completedRun.getByTestId("playtesting-run-progress")).toBeVisible();
    const assignmentDisclosure = completedRun.getByTestId("playtesting-assignment-outcomes-disclosure");
    await assignmentDisclosure.locator("summary").click();
    const assignmentOutcomes = assignmentDisclosure.getByRole("region", { name: "Assignment outcomes" });
    await expect(assignmentOutcomes).toContainText("Execution state: Completed");
    await expect(assignmentOutcomes).toContainText("Game outcome: Unknown");
    for (const index of [0, 1]) {
        await expect(assignmentOutcomes.getByRole("link", { name: `Open session ${visualEpisodeId(completedBatchId ?? "", index)}` })).toBeVisible();
    }
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentTimeOrigin);
});

test("a Visual retry after a transient not-found reuses the exact request and recovers its Watch session", async ({ page, request }) => {
    await setVisualReadiness(request, "run");
    const failAcknowledgement = await request.post(`${FIXTURE_BASE_URL}/fixture/run-ack-failure?mode=once`);
    expect(failAcknowledgement.ok()).toBe(true);

    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const dialog = await openNewPlaytest(page);
    const launch = await fillLaunch(dialog, 1);
    const postStart = page.waitForRequest((candidate) => candidate.url().includes(RUNS_ENDPOINT_PATH) && candidate.method() === "POST");
    await launch.click();
    const submitted = await postStart;
    const submittedPayload = new URLSearchParams(submitted.postData() ?? "").get("launchRequest");

    let pending = page.getByRole("region", { name: PENDING_REQUEST_REGION_NAME });
    await expect(pending).toBeVisible();
    const requestId = await pending.getAttribute(REQUEST_ID_ATTRIBUTE);
    expect(requestId).toMatch(REQUEST_ID_PATTERN);
    const firstLaunch = JSON.parse(submittedPayload ?? "null") as Record<string, unknown>;
    expect(firstLaunch.requestId).toBe(requestId);
    const firstCount = await request.get(`${FIXTURE_BASE_URL}/fixture/run-count`);
    expect(await firstCount.json()).toEqual({ count: 1 });
    const transientNotFound = await request.post(`${FIXTURE_BASE_URL}/fixture/run-lookup-not-found?mode=once`);
    expect(transientNotFound.ok()).toBe(true);

    await page.reload();
    const restoredDialog = await openNewPlaytest(page);
    pending = restoredDialog.getByRole("region", {
        name: PENDING_REQUEST_REGION_NAME
    });
    await expect(pending).toHaveAttribute(REQUEST_ID_ATTRIBUTE, requestId!);
    const lookupRequest = page.waitForRequest(
        (candidate) => candidate.url().includes("/api/playtesting/runs/by-request") && candidate.method() === "GET"
    );
    await pending.getByRole("button", { name: "Check request status" }).click();
    const lookupResponse = await lookupRequest;
    const lookupResponseUrl = lookupResponse.url();
    expect(new URL(lookupResponseUrl).searchParams.get("requestId")).toBe(requestId);
    await expect(page.getByRole("status")).toContainText("Runtime has no receipt for this requestId. Retrying the exact saved payload is safe.");
    const retryPost = page.waitForRequest((candidate) => candidate.url().includes(RUNS_ENDPOINT_PATH) && candidate.method() === "POST");
    await pending.getByRole("button", { name: "Retry same request" }).click();
    const retried = await retryPost;
    const retriedPayload = new URLSearchParams(retried.postData() ?? "").get("launchRequest");
    const secondLaunch = JSON.parse(retriedPayload ?? "null") as Record<string, unknown>;
    expect(secondLaunch.requestId).toBe(requestId);
    expect(secondLaunch).toEqual(firstLaunch);

    const expectedEpisodeId = "ep-visual-live-001-vis-assign-visual-live-001-0";
    const watchLink = page.getByTestId(LIVE_SESSION_LINKS_TEST_ID).getByRole("link", { name: WATCH_SESSION_LINK_NAME });
    await expect(watchLink).toBeVisible();
    await expect(watchLink).toHaveAttribute("href", new RegExp(String.raw`/playtesting/sessions/${expectedEpisodeId}\?`, "u"));
    await expect(page).toHaveURL(VISUAL_LIVE_BATCH_URL_PATTERN);
    const recoveredCount = await request.get(`${FIXTURE_BASE_URL}/fixture/run-count`);
    expect(await recoveredCount.json()).toEqual({ count: 1 });
});

test("a lost Visual Play acknowledgement recovers an accepted request and Watch session after reload", async ({ page, request }) => {
    await setVisualReadiness(request, "run");
    const failAcknowledgement = await request.post(`${FIXTURE_BASE_URL}/fixture/run-ack-failure?mode=once`);
    expect(failAcknowledgement.ok()).toBe(true);

    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const dialog = await openNewPlaytest(page);
    const launch = await fillLaunch(dialog, 1);
    const postStart = page.waitForRequest((candidate) => candidate.url().includes(RUNS_ENDPOINT_PATH) && candidate.method() === "POST");
    await launch.click();
    const submitted = await postStart;
    const submittedPayload = new URLSearchParams(submitted.postData() ?? "").get("launchRequest");
    const requestId = JSON.parse(submittedPayload ?? "null").requestId as string;

    let pending = page.getByRole("region", { name: PENDING_REQUEST_REGION_NAME });
    await expect(pending).toHaveAttribute(REQUEST_ID_ATTRIBUTE, requestId);
    const firstCount = await request.get(`${FIXTURE_BASE_URL}/fixture/run-count`);
    expect(await firstCount.json()).toEqual({ count: 1 });

    await page.reload();
    const restoredDialog = await openNewPlaytest(page);
    pending = restoredDialog.getByRole("region", {
        name: PENDING_REQUEST_REGION_NAME
    });
    await expect(pending).toHaveAttribute(REQUEST_ID_ATTRIBUTE, requestId);
    const lookupRequest = page.waitForRequest(
        (candidate) => candidate.url().includes("/api/playtesting/runs/by-request") && candidate.method() === "GET"
    );
    await pending.getByRole("button", { name: "Check request status" }).click();
    const lookupResponse = await lookupRequest;
    const lookupResponseUrl = lookupResponse.url();
    expect(new URL(lookupResponseUrl).searchParams.get("requestId")).toBe(requestId);

    const expectedEpisodeId = "ep-visual-live-001-vis-assign-visual-live-001-0";
    const watchLink = page.getByTestId(LIVE_SESSION_LINKS_TEST_ID).getByRole("link", { name: WATCH_SESSION_LINK_NAME });
    await expect(watchLink).toBeVisible();
    await expect(watchLink).toHaveAttribute("href", new RegExp(String.raw`/playtesting/sessions/${expectedEpisodeId}\?`, "u"));
    await expect(page).toHaveURL(VISUAL_LIVE_BATCH_URL_PATTERN);
    const recoveredCount = await request.get(`${FIXTURE_BASE_URL}/fixture/run-count`);
    expect(await recoveredCount.json()).toEqual({ count: 1 });
});

test("operator can start, watch, and analyze a completed session from the same Console flow", async ({ page, request }) => {
    await setVisualReadiness(request, "complete");
    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const runRow = await launchVisualBatch(page, 1);
    const batchId = await runRow.getAttribute(BATCH_ID_ATTRIBUTE);
    expect(batchId).toMatch(VISUAL_BATCH_ID_PATTERN);
    await expect(runRow).toHaveAttribute(RUN_STATUS_ATTRIBUTE, COMPLETED_STATUS);

    const episodeId = visualEpisodeId(batchId ?? "", 0);
    const assignmentDisclosure = runRow.getByTestId("playtesting-assignment-outcomes-disclosure");
    await assignmentDisclosure.locator("summary").click();
    await expect(assignmentDisclosure.getByRole("link", { name: `Open session ${episodeId}` })).toBeVisible();
    await page.goto("/playtesting?view=sessions&workspaceId=fixture%2Fgame");
    await page.getByRole("checkbox", { name: `Include session ${episodeId} in analyst review` }).check();
    await expect(page.getByTestId("playtesting-selection-count")).toHaveText("1 of 4 selected");
    await expect.poll(() => new URL(page.url()).searchParams.get("sessions")).toBe(episodeId);
    const analystPanel = page.getByRole("region", { name: ANALYST_PANEL_NAME });
    await expect(analystPanel).toHaveAttribute("data-selected", "1");
    await analystPanel.getByRole("button", { name: START_ANALYST_REVIEW_LABEL }).click();
    const analystRun = analystPanel.getByTestId(ANALYST_RUN_TEST_ID);
    await expect(analystRun).toHaveAttribute(ANALYSIS_STATUS_ATTRIBUTE, COMPLETED_STATUS);
    const reviewLink = analystRun.getByRole("link", { name: `Open hypothesis review for ${episodeId}` });
    await reviewLink.hover();
    await page.waitForTimeout(250);
    await reviewLink.click();
    await expect(page).toHaveURL(new RegExp(String.raw`/playtesting/sessions/${episodeId}\?`, "u"));
    expect(new URL(page.url()).searchParams.get("workspaceId")).toBe(FIXTURE_WORKSPACE_ID);
    const review = page.getByTestId("discovery-analyst-review");
    await expect(review.getByRole("heading", { name: "Visual Discovery Review" })).toBeVisible();
    await expect(review).toContainText(REVIEW_SUMMARY_TEXT);
});

/**
The live view must be driven by the operator doing nothing, and an unreadable
read must be visible rather than silent. The fixture's run read is switched
off explicitly here so a passing run cannot be explained by the panel never
having polled.
*/
test("live batches appear without operator action, and an unreadable read is stated", async ({ page, request }) => {
    await setVisualReadiness(request, "run");
    await page.goto("/playtesting?workspaceId=fixture/game");
    const statusDisclosure = page.getByTestId("playtesting-run-status-disclosure");
    if (!(await statusDisclosure.evaluate((node) => (node as HTMLDetailsElement).open))) {
        await statusDisclosure.locator("summary").click();
    }
    const panel = page.getByRole("region", { name: RUN_STATUS_REGION_NAME });
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute("data-freshness", LIVE_OR_IDLE_FRESHNESS_PATTERN);

    // No Refresh click: the batch appears because the view polls the owner.
    const batch = await launchVisualBatch(page, 2);
    await expect(batch).toHaveAttribute(RUN_STATUS_ATTRIBUTE, RUNNING_STATUS);
    await expect(batch.getByText("Running", { exact: true }).first()).toBeVisible();

    // The focused batch is address state, so refresh restores it.
    await expect(batch).toHaveAttribute("data-focused", "true");
    await expect(batch.getByTestId("playtesting-run-progress")).toBeVisible();

    // Active status exposes the owner-confirmed request and elapsed budget but
    // does not invent a completion count the Runtime has not published yet.
    await expect(batch).toContainText("Runtime accepted 2 assignments");
    await expect(batch).toContainText("Elapsed");
    await expect(batch).not.toContainText("Assignments succeeded");
    await expect(page).toHaveURL(LIVE_BATCH_URL_PATTERN);
    await page.reload();
    const reloaded = page.getByRole("region", { name: RUN_STATUS_REGION_NAME });
    await expect(reloaded.getByTestId(ACTIVE_RUN_TEST_ID).first()).toHaveAttribute("data-focused", "true");

    // An unreadable read is an explicit state, and the last known frame is
    // labelled as last known rather than badged as current.
    const response = await request.get(`${FIXTURE_BASE_URL}/fixture/runs-read-fail?mode=on`);
    expect(response.ok()).toBe(true);
    try {
        const degraded = page.getByRole("region", { name: RUN_STATUS_REGION_NAME });
        await expect(degraded).toHaveAttribute("data-freshness", "unavailable", {
            timeout: 20_000
        });
        await expect(degraded.getByText(LAST_KNOWN_STATE_PATTERN)).toBeVisible();
        await expect(degraded.getByTestId("playtesting-active-run-lastknown")).toBeVisible();
    } finally {
        await request.get(`${FIXTURE_BASE_URL}/fixture/runs-read-fail?mode=off`);
    }

    // Progress is announced politely and does not move focus.
    await expect(panel.locator("[aria-live='polite']")).toHaveCount(1);
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("HTML");
});

test("Console dispatches analyst work, shows stale status, and links to the persisted review", async ({ page, request }) => {
    await page.goto("/playtesting?view=sessions&workspaceId=fixture%2Fgame&sessions=episode-17");
    const panel = page.getByRole("region", {
        name: ANALYST_PANEL_NAME
    });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading", { name: "Analyze the selected sessions" })).toBeVisible();
    const submit = panel.getByRole("button", {
        name: START_ANALYST_REVIEW_LABEL
    });
    await expect(submit).toBeEnabled();
    await submit.click();

    const run = panel.getByTestId(ANALYST_RUN_TEST_ID).first();
    await expect(run).toHaveAttribute(ANALYSIS_STATUS_ATTRIBUTE, RUNNING_STATUS);
    const statusFailure = await request.get(`${FIXTURE_BASE_URL}/fixture/analyses-read-fail?mode=on`);
    expect(statusFailure.ok()).toBe(true);
    await expect(run).toHaveAttribute(ANALYSIS_STATUS_ATTRIBUTE, "stale", {
        timeout: 10_000
    });
    await expect(run).toContainText("Last known status");
    const statusRecovered = await request.get(`${FIXTURE_BASE_URL}/fixture/analyses-read-fail?mode=off`);
    expect(statusRecovered.ok()).toBe(true);
    await expect(run).toHaveAttribute(ANALYSIS_STATUS_ATTRIBUTE, COMPLETED_STATUS, {
        timeout: 15_000
    });
    const reviewLink = run.getByRole("link", {
        name: "Open hypothesis review for episode-17"
    });
    await expect(reviewLink).toBeVisible();
    await reviewLink.hover();
    await page.waitForTimeout(250);
    await reviewLink.click();
    await expect(page).toHaveURL(SESSION_17_URL_PATTERN);
    const review = page.getByTestId("discovery-analyst-review");
    await expect(review.getByRole("heading", { name: "Visual Discovery Review" })).toBeVisible();
    await expect(review).toContainText(REVIEW_SUMMARY_TEXT);
});

test("sessions selected together are reviewed as one packet, and each links its siblings", async ({ page }) => {
    const sessions = ["episode-visual-debrief", "episode-loop-guard"];
    await page.goto(`/playtesting?view=sessions&workspaceId=fixture%2Fgame&sessions=${encodeURIComponent(sessions.join(","))}`);
    const panel = page.getByRole("region", { name: ANALYST_PANEL_NAME });
    await expect(panel).toHaveAttribute("data-selected", "2");
    await panel.getByRole("button", { name: START_ANALYST_REVIEW_LABEL }).click();
    const run = panel.getByTestId(ANALYST_RUN_TEST_ID).first();
    await expect(run).toHaveAttribute(ANALYSIS_STATUS_ATTRIBUTE, COMPLETED_STATUS, { timeout: 15_000 });
    await run.getByRole("link", { name: "Open hypothesis review for episode-loop-guard" }).click();
    const review = page.getByTestId("discovery-analyst-review");
    const together = review.getByTestId("discovery-review-sessions");
    await expect(together).toContainText("episode-loop-guard (this session)");
    // A cross-session claim's citation opens the session that holds its
    // evidence: the sibling's warning event links to the sibling at its step,
    // and this session's own event links here.
    const siblingEvent = review.locator('[data-discovery-evidence="event"][data-discovery-evidence-session="episode-visual-debrief"]').first();
    await expect(siblingEvent).toHaveAttribute("href", /\/playtesting\/sessions\/episode-visual-debrief\?[^#]*\bstep=1\b/u);
    await expect(siblingEvent).toContainText("episode-visual-debrief");
    await expect(review.locator('[data-discovery-evidence="event"][data-discovery-evidence-session="episode-loop-guard"]').first()).toHaveAttribute(
        "href",
        /\/playtesting\/sessions\/episode-loop-guard\?/u
    );
    await siblingEvent.click();
    await expect(page).toHaveURL(/\/playtesting\/sessions\/episode-visual-debrief\?[^#]*\bstep=1\b/u);
    await expect(page.getByTestId("discovery-analyst-review").getByTestId("discovery-review-sessions")).toContainText(
        "episode-visual-debrief (this session)"
    );
    await page.goBack();
    await page
        .getByTestId("discovery-analyst-review")
        .getByTestId("discovery-review-sessions")
        .getByRole("link", { name: "episode-visual-debrief" })
        .click();
    await expect(page.getByTestId("discovery-analyst-review").getByTestId("discovery-review-sessions")).toContainText(
        "episode-visual-debrief (this session)"
    );
});

test("a selection survives filters, names every session, and is removed by keyboard or touch", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/playtesting?view=sessions&workspaceId=fixture%2Fgame&sessions=episode-visual-debrief,episode-missing");
    await waitForPageContent(page);
    const selected = page.getByRole("list", { name: "Sessions selected for analyst review" });
    // Neither session is in the list above; one can be read by id and the other cannot.
    await expect(selected.locator('[data-selected-session="episode-visual-debrief"]').locator("time")).toHaveCount(1);
    await expect(selected.locator('[data-selected-session="episode-missing"]')).toContainText("could not be read for this session");

    // A session chosen on the page, which the server has not seen, stays through a search.
    await page.getByRole("checkbox", { name: "Include session episode-17 in analyst review" }).check();
    await expect(selected.getByRole("listitem")).toHaveCount(3);
    await page.locator('input[name="q"]').first().fill("episode");
    await page.locator('input[name="q"]').first().press("Enter");
    await expect(page).toHaveURL(/q=episode/u);
    await waitForPageContent(page);
    expect(new URL(page.url()).searchParams.get("sessions")).toBe("episode-visual-debrief,episode-missing,episode-17");
    await expect(selected.getByRole("listitem")).toHaveCount(3);
    await expect(page.locator("[data-session-row='episode-17']").getByRole("checkbox")).toBeChecked();
    expect(await doesDocumentFitViewport(page)).toBe(true);

    // Looking at another view and coming back keeps a change the server has not seen either.
    const latest = page.locator("[data-session-row='episode-17']").getByRole("checkbox");
    await latest.uncheck();
    const views = page.getByRole("navigation", { name: "Playtesting views" });
    await views.getByRole("link", { name: "Findings" }).click();
    await expect(page).toHaveURL(/view=findings/u);
    await waitForPageContent(page);
    expect(new URL(page.url()).searchParams.get("sessions")).toBe("episode-visual-debrief,episode-missing");
    await views.getByRole("link", { name: "Sessions" }).click();
    await expect(page).toHaveURL(/view=sessions/u);
    await waitForPageContent(page);
    await expect(selected.getByRole("listitem")).toHaveCount(2);
    await latest.check();
    await expect(selected.getByRole("listitem")).toHaveCount(3);

    await page.getByRole("button", { name: "Remove session episode-missing from the review" }).focus();
    await page.keyboard.press("Enter");
    await expect(selected.getByRole("listitem")).toHaveCount(2);
    await expect(page.getByRole("group", { name: "Selected sessions" })).toBeFocused();
    await expect.poll(() => new URL(page.url()).searchParams.get("sessions")).toBe("episode-visual-debrief,episode-17");

    await page.getByRole("button", { name: "Clear selection" }).click();
    await expect(page.getByTestId("playtesting-selection-count")).toHaveText("0 of 4 selected");
    await expect.poll(() => new URL(page.url()).searchParams.has("sessions")).toBe(false);
});

test("a search or a view opened in the same moment as a choice keeps that choice", async ({ page }) => {
    await page.goto("/playtesting?view=sessions&workspaceId=fixture%2Fgame");
    await waitForPageContent(page);
    const checkbox = page.getByRole("checkbox", { name: "Include session episode-17 in analyst review" });
    // One task: the router has had no chance to publish the new address.
    const findingsAddress = await checkbox.evaluate(async (element: HTMLInputElement) => {
        element.click();
        await Promise.resolve();
        const links = [...document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Playtesting views"] a')];
        const address = links.find((link) => link.textContent?.includes("Findings"))?.href ?? "";
        const query = document.querySelector<HTMLInputElement>('[data-session-search] input[name="q"], input[name="q"]');
        if (query) query.value = "episode";
        query?.form?.requestSubmit();
        return address;
    });
    expect(new URL(findingsAddress).searchParams.get("sessions")).toBe("episode-17");
    await expect(page).toHaveURL(/q=episode/u);
    expect(new URL(page.url()).searchParams.get("sessions")).toBe("episode-17");
});

test("pressing the review button twice starts one review", async ({ page }) => {
    await page.goto("/playtesting?view=sessions&workspaceId=fixture%2Fgame&sessions=episode-17");
    await waitForPageContent(page);
    let dispatches = 0;
    page.on("request", (request) => {
        if (request.method() === "POST" && request.url().endsWith("/api/playtesting/analyses")) dispatches += 1;
    });
    const panel = page.getByRole("region", { name: ANALYST_PANEL_NAME });
    await panel.getByRole("button", { name: START_ANALYST_REVIEW_LABEL }).dblclick();
    await expect(panel.getByTestId(ANALYST_RUN_TEST_ID).first()).toBeVisible();
    expect(dispatches).toBe(1);
});

test("an oversized shared analyst selection is refused without truncation", async ({ page }) => {
    const oversized = "episode-17,episode-18,episode-19,episode-20,episode-21";
    await page.goto(`/playtesting?view=sessions&workspaceId=fixture%2Fgame&sessions=${encodeURIComponent(oversized)}`);
    const panel = page.getByRole("region", {
        name: ANALYST_PANEL_NAME
    });
    await expect(panel).toHaveAttribute("data-selected", "0");
    await expect(panel.getByTestId("playtesting-selection-invalid-query")).toContainText("Choose at most 4 sessions; nothing was started.");
    await expect(panel.getByRole("button", { name: START_ANALYST_REVIEW_LABEL })).toBeDisabled();
});

test("an analyst hypothesis opens its review as addressable detail under the list", async ({ page }) => {
    await page.goto("/playtesting?view=findings&workspaceId=fixture%2Fgame");
    await expect(page.getByRole("heading", { name: FINDINGS_HEADING_NAME })).toBeVisible();
    await page.waitForLoadState("networkidle");

    // The list shows the analyst's own conclusion, clamped for scanning.
    const hypothesis = page.locator("[data-review-open]").first();
    await expect(hypothesis).toBeVisible();
    await expect(hypothesis).toHaveText(REVIEW_HYPOTHESIS_TEXT);

    await hypothesis.hover();
    await page.waitForTimeout(250);
    await hypothesis.click();

    // The open review is address state: the link is shareable and Back returns
    // to it still open.
    await expect(page).toHaveURL(REVIEW_SELECTION_URL_PATTERN, {
        timeout: 20_000
    });
    const detail = page.locator(REVIEW_DETAIL_SELECTOR);
    await expect(detail).toBeVisible();
    // The detail leads the page: the panel a row opens is on screen, not four
    // thousand pixels under the row that opened it.
    const detailBox = await detail.boundingBox();
    const tableBox = await page.locator("[data-review-open]").first().boundingBox();
    expect(detailBox).not.toBeNull();
    expect(tableBox).not.toBeNull();
    expect(detailBox!.y).toBeLessThan(tableBox!.y);
    await expect(detail).toContainText(REVIEW_HYPOTHESIS_TEXT);
    await expect(detail).toContainText(REVIEW_HYPOTHESES_LABEL);
    await expect(detail).toContainText(REVIEW_OBSERVATIONS_LABEL);
    await expect(detail).toContainText(REVIEW_RECORDED_HEADING);
    await expect(detail).toContainText(REVIEW_SUMMARY_TEXT);
    await expect(detail).toContainText(REVIEW_EVIDENCE_HEADING);

    // A refresh keeps the review open: the selection is in the address, not in
    // a piece of client state that a reload would lose.
    await page.reload();
    await expect(page.locator(REVIEW_DETAIL_SELECTOR)).toBeVisible({
        timeout: 20_000
    });

    // And the close control returns to the list with the selection dropped.
    await page.getByRole("link", { name: "Close review detail" }).click();
    await expect(page).not.toHaveURL(REVIEW_SELECTION_URL_PATTERN, {
        timeout: 20_000
    });
    await expect(page.locator(REVIEW_DETAIL_SELECTOR)).toHaveCount(0);
    await expect(page.locator("[data-review-open]").first()).toBeVisible();
});

test("the overview shows what the analyst concluded, and opens it", async ({ page }) => {
    await page.goto("/playtesting?view=overview&workspaceId=fixture%2Fgame");
    await page.waitForLoadState("networkidle");

    // The overview counted the conclusions and showed none of them. The
    // conclusion is the reason an operator comes to this view, so it is here.
    const conclusions = page.locator("[data-overview-conclusion]");
    await expect(conclusions.first()).toBeVisible();
    await expect(conclusions.first()).toHaveText(REVIEW_HYPOTHESIS_TEXT);

    // It is a link, and it opens the review's own detail rather than a copy of
    // it somewhere else.
    await conclusions.first().click();
    await expect(page).toHaveURL(REVIEW_SELECTION_URL_PATTERN, {
        timeout: 20_000
    });
    await expect(page.locator(REVIEW_DETAIL_SELECTOR)).toBeVisible();
    await expect(page.locator(REVIEW_DETAIL_SELECTOR)).toContainText(REVIEW_HYPOTHESIS_TEXT);
});

test("a hypothesis row keeps its counts and says how to read the review", async ({ page }) => {
    await page.goto("/playtesting?view=findings&workspaceId=fixture%2Fgame");
    await page.waitForLoadState("networkidle");

    const row = page.locator("[data-review-row]").first();
    await expect(row).toBeVisible();
    // The counts are how a reader tells one hypothesis from six, so they are
    // on every row and not only on the rows whose conclusion was short.
    await expect(row).toContainText("Discovery review");
    await expect(row).toContainText("hypothesis");
    // The way into the review is stated.
    await expect(page.locator("[data-review-read]").first()).toBeVisible();
});

/**
The Z4 acceptance loop, played by deterministic stand-ins (the fixture's
player, analyst and replay) with no model or provider: Play a commit snapshot,
Watch it with its launch receipt, read the debrief, ask the analyst for
hypotheses, reproduce the page error the play met, create the finding the
reproduction supports, and read its issue draft.
*/
test("Play, Watch, debrief, analyst hypotheses, reproduction, finding and issue draft run end to end", async ({ page, request }) => {
    await setEvidenceLoop(request, "play");
    await page.goto(PLAYTESTING_OVERVIEW_URL);
    const form = (await openNewPlaytest(page)).getByTestId(LAUNCH_FORM_TEST_ID);
    await form.getByRole("radio", { name: "Current commit" }).check();
    const launch = form.locator(LAUNCH_SUBMIT_SELECTOR);
    await expect(launch).toBeEnabled();
    await launch.click();

    // Watch: the running session shows what Runtime launched.
    const playedEpisodeId = visualEpisodeId("batch-visual-live-001", 0);
    await page.getByTestId(LIVE_SESSION_LINKS_TEST_ID).getByRole("link", { name: WATCH_SESSION_LINK_NAME }).click();
    await expect(page).toHaveURL(new RegExp(String.raw`/playtesting/sessions/${playedEpisodeId}\?`, "u"));
    const receipt = page.getByTestId("launch-receipt");
    await expect(receipt).toBeVisible();
    await expect(receipt.locator('[data-launch-result="ready"]')).toBeVisible();

    // Both actual recorded start times must hydrate into independently operable instant toggles.
    const launchTime = receipt.locator('[data-launch-fact="Launch time"] [data-inline-display-toggle="instant"]');
    const attemptTime = receipt.locator('[data-launch-attempt] [data-inline-display-toggle="instant"]').first();
    await expect(launchTime).toHaveAttribute("data-representation", "relative");
    await expect(attemptTime).toHaveAttribute("data-representation", "relative");
    await launchTime.click();
    await expect(launchTime).toHaveAttribute("data-representation", "local");
    await expect(attemptTime).toHaveAttribute("data-representation", "relative");
    await attemptTime.focus();
    await page.keyboard.press("Enter");
    await expect(attemptTime).toHaveAttribute("data-representation", "local");
    await page.keyboard.press("Space");
    await expect(attemptTime).toHaveAttribute("data-representation", "relative");
    await expect(launchTime).toHaveAttribute("data-representation", "local");

    // The play finishes; session detail shows the debrief and the page error.
    await setEvidenceLoop(request, "complete");
    const activeRuns = await request.post(`${FIXTURE_BASE_URL}/control/operations/playtesting/activeRuns`, {
        data: { workspaceId: FIXTURE_WORKSPACE_ID }
    });
    expect(activeRuns.ok()).toBe(true);
    await page.reload();
    await expect(page.getByTestId("visual-player-debrief")).toBeVisible();
    await expect(page.getByTestId("observational-measures")).toContainText("Uncaught TypeError: lantern is undefined");

    // Analyst hypotheses over the played session. It recorded a page error and
    // nothing has verified it yet, so its row counts no verified finding.
    await page.goto("/playtesting?view=sessions&workspaceId=fixture%2Fgame");
    await expect(page.locator(`[data-session-findings="${playedEpisodeId}"]`)).toHaveText("0 verified findings");
    await page.getByRole("checkbox", { name: `Include session ${playedEpisodeId} in analyst review` }).check();
    const analystPanel = page.getByRole("region", { name: ANALYST_PANEL_NAME });
    await analystPanel.getByRole("button", { name: START_ANALYST_REVIEW_LABEL }).click();
    const analystRun = analystPanel.getByTestId(ANALYST_RUN_TEST_ID);
    await expect(analystRun).toHaveAttribute(ANALYSIS_STATUS_ATTRIBUTE, COMPLETED_STATUS);
    await analystRun.getByRole("link", { name: `Open hypothesis review for ${playedEpisodeId}` }).click();
    await expect(page).toHaveURL(new RegExp(String.raw`/playtesting/sessions/${playedEpisodeId}\?`, "u"));
    const review = page.getByTestId("discovery-analyst-review");
    await expect(review).toContainText(REVIEW_HYPOTHESIS_TEXT);

    // Reproduce the page error: Runtime replays the play on the same snapshot.
    const reproduce = page.getByTestId("reproduce-action");
    await expect(reproduce.getByLabel("Symptom to look for")).toContainText("lantern is undefined");
    await reproduce.getByRole("button", { name: "Reproduce" }).click();
    const replayEpisodeId = visualEpisodeId("batch-visual-live-002", 0);
    await expect(page).toHaveURL(new RegExp(String.raw`/playtesting/sessions/${replayEpisodeId}\?`, "u"));
    const reproduction = page.getByTestId("reproduction");
    await expect(reproduction).toHaveAttribute("data-reproduction-outcome", "reproduced");
    await expect(reproduction.getByRole("link", { name: `episode ${playedEpisodeId}` })).toBeVisible();

    // The reproduced symptom becomes a finding, and its issue draft is ready to review.
    await page.getByTestId("create-finding-action").getByRole("button", { name: "Create finding" }).click();
    const findingLink = page.getByTestId("create-finding-action").getByRole("status");
    await expect(findingLink).toBeVisible();
    await findingLink.click();
    await expect(page).toHaveURL(PLAYTESTING_FINDINGS_VIEW_PATTERN);
    const draft = page.locator('[data-finding-issue-draft="draft"]');
    await expect(draft).toBeVisible();
    await expect(draft.getByRole("button", { name: "Copy issue title" })).toBeVisible();
    await expect(draft.locator("[data-finding-issue-draft-body]")).toContainText("lantern is undefined");
    await expect(draft.locator("[data-finding-issue-draft-body]")).toContainText(replayEpisodeId);

    // The finding cites the played session and its reproduction, so each row
    // now counts it as a verified finding, apart from the analyst's hypotheses.
    await page.goto("/playtesting?view=sessions&workspaceId=fixture%2Fgame");
    for (const episodeId of [playedEpisodeId, replayEpisodeId]) {
        await expect(page.locator(`[data-session-findings="${episodeId}"]`)).toHaveText("1 verified finding");
    }
});
