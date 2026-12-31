import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";

import { expectNotObserved, waitForPageContent } from "./acceptance-helpers.ts";
import { WORKSPACE_USAGE_FIXTURE } from "./workspace-usage-fixture-contract.ts";

const NOT_OBSERVED = "Unknown";
const FIXTURE_BASE_URL = `http://127.0.0.1:${process.env.AUTODEV_PLAYTEST_FIXTURE_PORT ?? "4311"}`;
const USAGE_FIXTURE_BASE_URL = `http://127.0.0.1:${process.env.AUTODEV_OPENLIT_USAGE_FIXTURE_PORT ?? "4312"}`;
const SCOPE_LABEL = "Usage scope";
const TIME_RANGE_LABEL = "Time range";
const SCOPE_OPTIONS = ["Active sessions", "Last 24 hours", "Last 7 days", "Last 30 days", "Last 90 days", "Custom range"];
const LISTED_ATTEMPT_WORKSPACE = "fixture/listed-attempt";
const LISTED_ATTEMPT_SPAN_ID = "a1a1a1a100000001";
const LOGICAL_REQUESTS = "12";
const UNOBSERVED_DIMENSIONS = ["provider", "model", "agent", "skill"];
const INVALID_RESPONSE_CODE = "autodev_openlit_usage_invalid_response";
const HTTP_ERROR_CODE = "autodev_openlit_usage_http_503";
const UNREACHABLE_CODE = "autodev_openlit_usage_unreachable";
const UNAUTHORIZED_CODE = "autodev_openlit_usage_unauthorized";
const RUNTIME_UNAVAILABLE_CODE = "autodev_control_runtime_unavailable";
const STAT_GRID = "[data-stat-grid]";
const FAILURE_PANEL = "[data-error-code]";
const ERROR_CODE_ATTRIBUTE = "data-error-code";
const ATTEMPTS_PANEL = '[data-feature="usage-recent-attempts"]';

/**
The value of one stat card, found by the card's own title.

A stat card is a `<dl>` whose term is the title and whose description is
the value, so the title is the only thing that names which fact the value
is: the same word appears as a section heading and as a value elsewhere on
this page. The term is not a sibling of the value -- the card puts the
title in its own row, above the value -- so the value is reached through
the card rather than through the term.
*/
function statValue(page: Page, title: string): Locator {
    return page.locator(`dt:text-is("${title}")`).locator("xpath=ancestor::dl[1]//dd/div/span[1]");
}

/**
One stat card whose signal the source did not report.

The absence of a measurement is not a measurement, so the card has to say
which of the two it is rather than showing a number the source never
produced.
*/
async function assertStatIsUnobserved(page: Page, title: string): Promise<void> {
    const value = statValue(page, title);
    await expectNotObserved(value);
    await expect(value).toHaveAttribute("data-stat-unobserved", "true");
}

/**
One filter dimension the source did not report.

The control has to say that the dimension was not observed and cannot be
used, rather than offering an empty list that reads as a filter which found
nothing.
*/
async function assertDimensionIsUnobserved(page: Page, dimension: string): Promise<void> {
    const select = page.locator(`select[name="${dimension}-unobserved"]`);
    await expect(select).toHaveAttribute("data-filter-options-observed", "false");
    await expect(select).toBeDisabled();
    await expect(select.locator("option")).toHaveText([NOT_OBSERVED]);
}

async function setMcpRuntimeState(request: APIRequestContext, state: "ready" | "stale"): Promise<void> {
    const response = await request.post(`${FIXTURE_BASE_URL}/fixture/mcp-runtime/state?state=${state}`);
    expect(response.ok()).toBe(true);
}

async function setUsageFixtureMode(request: APIRequestContext, mode: "normal" | "http_503"): Promise<void> {
    const response = await request.post(`${USAGE_FIXTURE_BASE_URL}/fixture/usage/state?mode=${mode}`);
    expect(response.ok()).toBe(true);
}

/**
Whether the Runtime's live projection answers.

The live scope has to be able to show what a failed read looks like, and the
only way to reach that state is for the Runtime to stop answering. The
fixture is told directly, because the Console has no handle on it.
*/
async function setRuntimeAvailable(request: APIRequestContext, isAvailable: boolean): Promise<void> {
    const response = await request.post(`${FIXTURE_BASE_URL}/fixture/runtime/state?state=${isAvailable ? "observed" : "unavailable"}`);
    expect(response.ok()).toBe(true);
}

test("the scope control names both kinds of selection", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage");

    // The control holds a live-session scope as well as a time range, so a
    // label that promised only a window would misdescribe one of its options.
    const scope = page.getByLabel(SCOPE_LABEL);
    await expect(scope).toBeVisible();
    await expect(scope.locator("option")).toHaveText(SCOPE_OPTIONS);
    await expect(page.getByLabel(TIME_RANGE_LABEL)).toHaveCount(0);
});

test("a partial snapshot shows the measured metric beside the unobserved ones", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage");

    // The source reported one signal, so the page is observed -- but only for
    // that signal.
    await expect(page.locator("[data-usage-observed]")).toHaveAttribute("data-usage-observed", "true");
    await expect(statValue(page, "Logical Routed Requests")).toHaveText(LOGICAL_REQUESTS);

    // The signals the source did not report are absent, not zero. A cost of
    // nothing is not a measured cost of zero, so it reads as not observed.
    await Promise.all(["Estimated Cost", "P95 Latency", "Cache-read Rate"].map((title) => assertStatIsUnobserved(page, title)));
    await expectNotObserved(statValue(page, "Input / Output Tokens"));
    await expect(page.locator(STAT_GRID).getByText("$0.00")).toHaveCount(0);
});

test("the breakdown chart draws the measured breakdown, and agrees with the count", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage");

    // The charts were never drawn in the acceptance: every chart widget answered
    // as unobserved, so a chart that drew the wrong bar, the wrong label or the
    // wrong number would have gone unnoticed. The role breakdown is observed
    // now, and it is read the way a reader reads it.
    const chart = page.getByRole("list", {
        name: "Logical routed requests by agent role"
    });
    await expect(chart).toBeVisible();
    await expect(chart.getByText("orchestrator")).toBeVisible();
    await expect(chart.getByText("worker")).toBeVisible();
    await expect(chart.getByText("7")).toBeVisible();
    await expect(chart.getByText("5")).toBeVisible();

    // And the breakdown adds up to the count beside it. A chart that disagrees
    // with the total it breaks down is two claims, and the reader cannot tell
    // which one is wrong.
    const total = await chart.locator("li").evaluateAll((items) =>
        items.reduce((sum, item) => {
            // The row's own value is its last span; the label and the bar carry no
            // number, and the spans are adjacent, so the row's text runs together.
            const spans = Array.from(item.querySelectorAll("span"));
            const value = spans.at(-1)?.textContent ?? "";
            return sum + Number(value.replaceAll(/[^0-9.]/gu, ""));
        }, 0)
    );
    expect(total).toBe(Number(LOGICAL_REQUESTS));
});

for (const width of [390, 768, 2048]) {
    test(`chart labels remain readable and bars aligned at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto("/usage");

        const chart = page.getByRole("list", { name: "Physical attempts by model" });
        await expect(chart.getByText("claude-sonnet-4-5", { exact: true })).toBeVisible();
        const rows = await chart.locator("li").evaluateAll((items) =>
            items.map((item) => {
                const [label, bar, value] = Array.from(item.children) as [HTMLElement, HTMLElement, HTMLElement];
                const range = document.createRange();
                // Inline links yield multiple Range rectangles even on the same
                // visual line. Measure text fragments and group their vertical
                // positions rather than counting link boxes as additional lines.
                const fragments: DOMRect[] = [];
                const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
                for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
                    range.selectNodeContents(node);
                    fragments.push(...Array.from(range.getClientRects()));
                }
                const rect = label.getBoundingClientRect();
                return {
                    textFits: fragments.every((line) => line.right <= rect.right + 1 && line.bottom <= rect.bottom + 1),
                    lines: new Set(fragments.map((line) => Math.round(line.top))).size,
                    barLeft: bar.getBoundingClientRect().left,
                    barWidth: bar.getBoundingClientRect().width,
                    unusedWidth: item.getBoundingClientRect().right - value.getBoundingClientRect().right
                };
            })
        );
        expect(rows.length).toBeGreaterThan(1);
        for (const row of rows) {
            expect(row.textFits).toBe(true);
            expect(row.barLeft).toBeCloseTo(rows[0]!.barLeft, 0);
            expect(row.barWidth).toBeCloseTo(rows[0]!.barWidth, 0);
            expect(row.barWidth).toBeGreaterThan(0);
            expect(row.unusedWidth).toBeLessThanOrEqual(1);
            if (width === 2048) expect(row.lines).toBe(1);
        }
    });
}

test("the agent launch counters render root and child admission metrics and breakdowns", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage");

    await expect(page.getByRole("heading", { name: "Agent launches", exact: true })).toBeVisible();
    const rootLaunches = page.locator('[data-agent-launches-kind="root"]');
    const childLaunches = page.locator('[data-agent-launches-kind="child"]');
    await expect(rootLaunches.getByRole("heading", { name: "Root agent launches" })).toBeVisible();
    await expect(childLaunches.getByRole("heading", { name: "Child agent delegations" })).toBeVisible();
    await expect(rootLaunches.locator('dt:text-is("Attempted")').locator("xpath=ancestor::dl[1]//dd/div/span[1]")).toHaveText("6");
    await expect(childLaunches.locator('dt:text-is("Attempted")').locator("xpath=ancestor::dl[1]//dd/div/span[1]")).toHaveText("4");
    await expect(page.getByText("dispatch_refused").first()).toBeVisible();
    await expect(page.getByText("concurrency_limit").first()).toBeVisible();

    const launchesByRole = page.getByRole("list", {
        name: "Agent launch attempts by role"
    });
    await expect(launchesByRole).toBeVisible();
    await expect(launchesByRole.getByText("orchestrator")).toBeVisible();
    await expect(launchesByRole.getByText("worker")).toBeVisible();
});

test("the filters tell an observed dimension from an unobserved one", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage");

    // The workspace dimension was reported, so the control offers the value it
    // observed and is usable.
    const workspace = page.locator('select[name="workspace"]');
    await expect(workspace).toHaveAttribute("data-filter-options-observed", "true");
    await expect(workspace.locator("option")).toHaveText(["All", WORKSPACE_USAGE_FIXTURE.workspaceId]);
    // The control shows the name and submits the exact ID the source uses.
    await expect(workspace.locator("option").nth(1)).toHaveAttribute("value", WORKSPACE_USAGE_FIXTURE.projectId);

    // The other dimensions were not reported. Their controls say which of the
    // two they are and cannot be used, instead of offering an empty list that
    // reads as a filter that found nothing.
    await Promise.all(UNOBSERVED_DIMENSIONS.map((dimension) => assertDimensionIsUnobserved(page, dimension)));
});

test("the recent-attempt list says it was not observed", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage");

    const attempts = page.locator(ATTEMPTS_PANEL);
    await expect(attempts).toHaveAttribute("data-trace-list-state", "unavailable");
    await expect(attempts).toContainText("Recent provider attempts are unavailable.");
    // No empty table: an empty table reads as a scope with no attempts in it.
    await expect(attempts.locator("table")).toHaveCount(0);
});

for (const width of [390, 1280]) {
    test(`closing a trace returns to the attempt it was opened from at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(`/usage?range=24H&workspace=${encodeURIComponent(LISTED_ATTEMPT_WORKSPACE)}`);
        await waitForPageContent(page);

        const attempt = page.locator(`[data-usage-trace-span-id="${LISTED_ATTEMPT_SPAN_ID}"]`);
        await attempt.focus();
        await page.keyboard.press("Enter");
        const detail = page.locator('[data-feature="usage-trace-detail"]');
        await expect(detail).toBeVisible();

        // Another span of the same trace, so the selection is no longer the attempt.
        await detail.getByRole("link", { name: /^Inspect span b2b2b2b2/u }).click();
        await expect(page).toHaveURL(new RegExp(`spanId=b2b2b2b2.*attempt=${LISTED_ATTEMPT_SPAN_ID}`, "u"));

        await page.getByRole("link", { name: "Close trace detail" }).focus();
        await page.keyboard.press("Enter");
        await expect(detail).toHaveCount(0);
        await expect(attempt).toBeFocused();
        await expect(attempt).toBeInViewport();
        // The scope the operator had chosen is still the scope.
        expect(new URL(page.url()).searchParams.get("workspace")).toBe(LISTED_ATTEMPT_WORKSPACE);
    });
}

test("closing a trace has somewhere to return to when the metrics were not read", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`/usage?range=7D&spanId=${LISTED_ATTEMPT_SPAN_ID}`);
    await waitForPageContent(page);
    await page.reload();
    await waitForPageContent(page);

    await page.getByRole("link", { name: "Close trace detail" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator('[data-feature="usage-trace-detail"]')).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Recent provider attempts" })).toBeFocused();
    await expect(page.locator(ATTEMPTS_PANEL)).toHaveAttribute("data-trace-list-state", "pending");
    expect(new URL(page.url()).searchParams.get("range")).toBe("7D");
});

test("a response that does not validate leaves no metric cards behind", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage?range=7D");

    const failure = page.locator(FAILURE_PANEL);
    await expect(failure).toHaveAttribute(ERROR_CODE_ATTRIBUTE, INVALID_RESPONSE_CODE);
    await expect(failure).toHaveAttribute("data-status", "unavailable");
    // The scope control stays, because an operator still has to be able to
    // change the scope and read again.
    await expect(page.getByLabel(SCOPE_LABEL)).toBeVisible();
    // Nothing is drawn as if a snapshot had been read.
    await expect(page.locator(STAT_GRID)).toHaveCount(0);
    await expect(page.locator("[data-usage-observed]")).toHaveAttribute("data-usage-observed", "false");
});

test("the four failure kinds are four different failures", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    // The source answered and the answer is unusable.
    await page.goto("/usage?range=7D");
    await expect(page.locator(FAILURE_PANEL)).toHaveAttribute(ERROR_CODE_ATTRIBUTE, INVALID_RESPONSE_CODE);

    // The source answered with a status of its own.
    await page.goto("/usage?range=3M");
    await expect(page.locator(FAILURE_PANEL)).toHaveAttribute(ERROR_CODE_ATTRIBUTE, HTTP_ERROR_CODE);

    // The connection died before the source answered, so there is no status to
    // report and the read failed in transport rather than in the payload.
    await page.goto("/usage?range=1M");
    await expect(page.locator(FAILURE_PANEL)).toHaveAttribute(ERROR_CODE_ATTRIBUTE, UNREACHABLE_CODE);

    // The source refused the server-side credential.
    await page.goto("/usage?range=CUSTOM");
    await expect(page.locator(FAILURE_PANEL)).toHaveAttribute(ERROR_CODE_ATTRIBUTE, UNAUTHORIZED_CODE);
});

test("the Active Sessions scope is its own scope, not a time range", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage?range=ACTIVE_SESSIONS");

    // The live scope has its own heading and its own counters, taken from the
    // Runtime rather than from a telemetry window.
    await expect(page.getByRole("heading", { name: "Active Sessions" })).toBeVisible();
    await expect(statValue(page, "Active Sessions")).toHaveText("3");
    await expect(statValue(page, "Active Subagent Threads")).toHaveText("2");
    await expect(statValue(page, "In-flight Requests")).toHaveText("4");
    await expect(statValue(page, "Router Lifecycle")).toHaveText("Ready");

    // The historical widgets are not on this scope. A live scope that also
    // carried the last window's numbers would be a time range with a different
    // label.
    await expect(page.getByText("Logical Routed Requests")).toHaveCount(0);
    await expect(page.getByText("Recent provider attempts")).toHaveCount(0);

    // The Runtime publishes a count but no per-session identity, so the page
    // says why there is no list instead of drawing an empty one.
    await expect(page.getByText("The Runtime did not report per-session identity; no session list is shown.", { exact: false })).toBeVisible();
});

test("a Runtime that does not answer is not an idle Runtime", async ({ page, request }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setRuntimeAvailable(request, false);
    try {
        await page.goto("/usage?range=ACTIVE_SESSIONS");

        // The read failed, and the page says so with the reason.
        await expect(page.locator(FAILURE_PANEL)).toHaveAttribute(ERROR_CODE_ATTRIBUTE, RUNTIME_UNAVAILABLE_CODE);
        await expect(
            page.getByText(
                "Live session state is unavailable. The Runtime did not report session evidence, so no count is shown; an unavailable read is not an idle Runtime.",
                { exact: false }
            )
        ).toBeVisible();

        // No counter at all: a count of zero would report an idle Runtime that
        // was never observed.
        await expect(page.locator(STAT_GRID)).toHaveCount(0);
        await expect(page.locator('dt:text-is("Active Sessions")')).toHaveCount(0);

        // The scope control stays, so the operator can read a scope that works.
        await expect(page.getByLabel(SCOPE_LABEL)).toBeVisible();
    } finally {
        await setRuntimeAvailable(request, true);
    }
});

test("context compactions show the provider breakdown and mark provider filters not applicable", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage");

    await expect(statValue(page, "Context Compactions")).toHaveText("3");
    const chart = page.getByRole("list", {
        name: "Source-confirmed context compactions by the provider that served them"
    });
    await expect(chart).toBeVisible();
    await expect(chart.getByText("claude")).toBeVisible();
    await expect(chart.getByText("codex")).toBeVisible();

    const total = await chart.locator("li").evaluateAll((items) =>
        items.reduce((sum, item) => {
            const spans = Array.from(item.querySelectorAll("span"));
            const value = spans.at(-1)?.textContent ?? "";
            return sum + Number(value.replaceAll(/[^0-9.]/gu, ""));
        }, 0)
    );
    expect(total).toBe(3);

    await page.goto("/usage?range=24H&provider=claude");
    const scopeWarning = page.locator("[data-context-compaction-scope]");
    await expect(scopeWarning).toHaveAttribute("data-context-compaction-scope", "not-applicable");
    await expect(statValue(page, "Context Compactions")).toHaveText("Not applicable");
});

test("MCP servers distinguish live use, no calls observed, and stale gateway observations", async ({ page, request }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage");

    const table = page.getByRole("region", { name: "MCP servers" }).getByRole("table");
    await expect(table).toBeVisible();
    await expect(table.locator('[data-mcp-usage-state="used"]')).toHaveCount(1);
    await expect(table.locator('[data-mcp-usage-state="no-calls-observed"]')).toHaveCount(1);
    await expect(page.locator("[data-mcp-runtime-stale]")).toHaveCount(0);

    await setMcpRuntimeState(request, "stale");
    try {
        await page.reload();
        await expect(page.locator('[data-mcp-runtime-stale="true"]')).toBeVisible();
        await expect(table.locator('[data-mcp-usage-state="stale"]')).toHaveCount(1);
    } finally {
        await setMcpRuntimeState(request, "ready");
    }
});

test("Usage freshness controls retain a stale snapshot on refresh failure and recover on retry", async ({ page, request }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/usage");

    const bar = page.locator("[data-usage-freshness]");
    await expect(bar).toHaveAttribute("data-usage-freshness", "current");
    await expect(bar.getByText("Updated")).toBeVisible();
    await expect(bar.getByText("Last success")).toBeVisible();

    const toggleButton = bar.locator('[data-button="usage-refresh-toggle"]');
    await toggleButton.click();
    await expect(bar).toHaveAttribute("data-usage-refresh-paused", "true");
    await expect(toggleButton).toHaveText("Resume auto-refresh");
    await toggleButton.click();
    await expect(bar).toHaveAttribute("data-usage-refresh-paused", "false");

    const refreshButton = bar.locator('[data-button="usage-refresh-now"]');
    await setUsageFixtureMode(request, "http_503");
    try {
        await refreshButton.click();
        await expect(bar).toHaveAttribute("data-usage-freshness", "stale");
        await expect(bar.locator('[data-usage-freshness-error="autodev_openlit_usage_http_503"]')).toBeVisible();
        // Retained last-known metrics must remain visible while labeled stale.
        await expect(statValue(page, "Logical Routed Requests")).toHaveText(LOGICAL_REQUESTS);

        await setUsageFixtureMode(request, "normal");
        await refreshButton.click();
        await expect(bar).toHaveAttribute("data-usage-freshness", "current");
        await expect(bar.locator("[data-usage-freshness-error]")).toHaveCount(0);
    } finally {
        await setUsageFixtureMode(request, "normal");
    }
});

test("a cold-cache navigation commits before the telemetry read answers and fills in when it does", async ({ page, request }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // The fixture holds every read filtered to this workspace, so the read is
    // as slow as the test wants it to be: until it is released, it has not
    // answered. The filter value also keys a cache entry no other spec warms.
    const address = `/usage?range=24H&workspace=${encodeURIComponent("fixture/held-read")}`;
    try {
        const started = Date.now();
        await page.goto(address);
        expect(Date.now() - started).toBeLessThan(5000);

        const bar = page.locator("[data-usage-freshness]");
        await expect(bar).toHaveAttribute("data-usage-freshness", "pending");
        await expect(page.locator('[data-usage-telemetry="pending"]')).toBeVisible();
        // Pending is not an empty answer: no metric is drawn, and nothing
        // reads as unavailable or stale while the read is still running.
        await expect(page.locator(STAT_GRID)).toHaveCount(0);
        await expect(page.locator(FAILURE_PANEL)).toHaveCount(0);
        await expect(page.locator("[data-usage-observed]")).toHaveAttribute("data-usage-observed", "false");
        await expect(page.getByLabel(SCOPE_LABEL)).toBeVisible();
    } finally {
        const released = await request.post(`${USAGE_FIXTURE_BASE_URL}/fixture/usage/release`);
        expect(released.ok()).toBe(true);
    }

    await expect(page.locator("[data-usage-observed]")).toHaveAttribute("data-usage-observed", "true");
    await expect(page.locator("[data-usage-freshness]")).toHaveAttribute("data-usage-freshness", "current");
    await expect(page.locator("[data-usage-telemetry]")).toHaveCount(0);
    await expect(statValue(page, "Logical Routed Requests")).toHaveText(LOGICAL_REQUESTS);
    await expect(page).toHaveURL(new RegExp(`${address.replaceAll("?", String.raw`\?`)}$`, "u"));
});
