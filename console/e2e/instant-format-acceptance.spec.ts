import { expect, test } from "@playwright/test";

import { SWEEP_ROUTES, waitForPageContent } from "./acceptance-helpers.ts";

/**
Every moment the Console shows is one Inline Display Toggle.

"When did this happen" used to be answered in seven spellings: `2/11/2026`,
a `toLocaleString()` in the *server's* zone, the raw wire value with its
milliseconds, an ISO date and clock with `Z` on one page and `UTC` on the
next. Now a timestamp reads as relative time ("3 hours ago") and, when
activated, as the full date and time in the operator's own zone
("Nov 19, 2026, 10:30 AM"). UTC belongs to logs, telemetry and storage.

This is a rendering claim, so it is measured where it happens: in the
hydrated browser, on every route, over the text a reader actually sees.

A region marked `data-verbatim` is the exception, and it is marked rather
than assumed: a recorded frame or a stored record is quoted as the machine
wrote it, and reformatting its moments would falsify the record.
*/
test("no route shows a moment in a storage or server-zone spelling", async ({ page }) => {
    const offenders: string[] = [];

    for (const path of SWEEP_ROUTES) {
        await page.goto(path);
        await waitForPageContent(page);

        const found = await page.evaluate(() => {
            const findings: string[] = [];
            // Fixed-width shapes kept apart: one alternation over all of them trips
            // `detect-unsafe-regex`. A bare calendar date (`2026-02-11`) is a date,
            // not a moment, and is allowed.
            const STORAGE_SPELLINGS = [
                /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u,
                /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/u,
                /\d{1,2}\/\d{1,2}\/\d{2,4}/u,
                /\d{2}:\d{2}:\d{2}/u
            ];
            const elements = document.querySelectorAll("main *");
            for (const element of elements) {
                if (element.children.length > 0 || element.closest("[data-verbatim='true']") !== null) continue;
                const text = (element.textContent ?? "").trim();
                if (!text) continue;
                for (const shape of STORAGE_SPELLINGS) {
                    const hit = shape.exec(text);
                    if (hit !== null) findings.push(`${hit[0]} in "${text.slice(0, 60)}"`);
                }
            }
            // Every machine-readable moment is shown through the shared toggle; a
            // calendar date names a day rather than a moment and stays a date.
            const times = document.querySelectorAll("main time[datetime]");
            for (const time of times) {
                if (time.closest("[data-verbatim='true']") !== null || /^\d{4}-\d{2}-\d{2}$/u.test(time.getAttribute("datetime") ?? "")) continue;
                if (time.querySelector("[data-inline-display-toggle='instant']") === null) {
                    findings.push(`<time> without the toggle: "${(time.textContent ?? "").slice(0, 60)}"`);
                }
            }
            return findings;
        });

        for (const finding of found) offenders.push(`${path}: ${finding}`);
    }

    expect(offenders, "a moment is one quantity: the Console renders it through one toggle, whichever page it is on").toEqual([]);
});

test("a timestamp toggles between relative and local time by pointer and keyboard", async ({ page }) => {
    let isFound = false;
    for (const path of SWEEP_ROUTES) {
        await page.goto(path);
        await waitForPageContent(page);
        const toggle = page.locator("main [data-inline-display-toggle='instant']").first();
        if ((await toggle.count()) === 0) continue;
        isFound = true;

        await expect(toggle).toHaveAttribute("data-representation", "relative");
        await expect(toggle).toHaveText(/ ago$|^in /u);
        await expect(toggle).toHaveCSS("cursor", "pointer");
        await expect(toggle).toHaveCSS("text-decoration-style", "dotted");
        await expect(toggle).toHaveAccessibleName(/: .+\. Activate to show local date and time\.$/u);

        await toggle.click();
        await expect(toggle).toHaveAttribute("data-representation", "local");
        // "Nov 19, 2026, 10:30 AM": the full date with its year, in the
        // operator's zone, and never a zone the operator has to convert from.
        await expect(toggle).toHaveText(/^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s[AP]M$/u);
        await expect(toggle).not.toHaveText(/UTC/u);

        await toggle.focus();
        await page.keyboard.press("Enter");
        await expect(toggle).toHaveAttribute("data-representation", "relative");
        await page.keyboard.press("Space");
        await expect(toggle).toHaveAttribute("data-representation", "local");
        break;
    }
    expect(isFound, "at least one route shows a timestamp").toBe(true);
});

test("each known provider quota reset uses the shared interactive timestamp while unknown reset text remains truthful", async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-10-10T00:00:00.000Z"));
    await page.goto("/providers");
    await waitForPageContent(page);
    const quota = page.locator('[data-provider-quota="codex"]');
    const resets = quota.locator("time[datetime] [data-inline-display-toggle='instant']");
    await expect(resets).toHaveCount(2);
    const fiveHour = resets.nth(0);
    const weekly = resets.nth(1);
    await expect(fiveHour).toHaveText("in 5 hours");
    await expect(weekly).toHaveText("in 1 week");
    for (const reset of [fiveHour, weekly]) {
        await expect(reset).toHaveAttribute("data-representation", "relative");
        await expect(reset).toHaveCSS("cursor", "pointer");
        await expect(reset).toHaveCSS("text-decoration-style", "dotted");
    }
    await fiveHour.click();
    await expect(fiveHour).toHaveAttribute("data-representation", "local");
    const expectedLocal = await page.evaluate(() =>
        new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" }).format(new Date("2026-10-10T05:00:00.000Z"))
    );
    await expect(fiveHour).toHaveText(expectedLocal);
    await expect(weekly).toHaveAttribute("data-representation", "relative");
    await weekly.focus();
    await page.keyboard.press("Enter");
    await expect(weekly).toHaveAttribute("data-representation", "local");
    await expect(fiveHour).toHaveAttribute("data-representation", "local");
    await page.keyboard.press("Space");
    await expect(weekly).toHaveText("in 1 week");
    await fiveHour.click();
    await expect(fiveHour).toHaveText("in 5 hours");

    const approximate = page.locator('[data-provider-quota="copilot"]');
    await expect(approximate.getByText("Resets tomorrow")).toBeVisible();
    await expect(approximate.locator("time[datetime]")).toHaveCount(0);
    await expect(approximate.locator("[data-inline-display-toggle='instant']")).toHaveCount(0);
});
