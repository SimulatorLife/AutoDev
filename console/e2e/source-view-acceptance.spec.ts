/**
The JSONC source view of a read-only declaration.

The selector is the one the skills and prompts pages already use, so the
acceptance drives it the same way: the rendered side is what the page is
showing, the raw side is the canonical source with its comments, and
switching is a presentation action that writes nothing.
*/

import { type APIRequestContext, expect, test } from "@playwright/test";
import { CONTROL_API_HOOKS_OPERATION_NAME, CONTROL_API_PERMISSIONS_OPERATION_NAME } from "@simulatorlife/autodev-core";

import { waitForPageContent } from "./acceptance-helpers.ts";

const FIXTURE_BASE_URL = `http://127.0.0.1:${process.env.AUTODEV_PLAYTEST_FIXTURE_PORT ?? "4311"}`;

const cases = [
    {
        path: "/hooks",
        operation: CONTROL_API_HOOKS_OPERATION_NAME,
        // A comment the source holds and a serialization of it would not.
        sourceMarker: "// The hook every target inherits.",
        renderedMarker: "preToolUse"
    },
    {
        path: "/hooks/preToolUse",
        operation: CONTROL_API_HOOKS_OPERATION_NAME,
        sourceMarker: "// The hook every target inherits.",
        renderedMarker: "Declared for"
    },
    {
        path: "/permissions",
        operation: CONTROL_API_PERMISSIONS_OPERATION_NAME,
        sourceMarker: "// The portable policy the session runs under.",
        renderedMarker: "on-request"
    }
] as const;

/**
The revision the service publishes for a resource.

It is the revision the page shows, so the two views of the declaration are
known to describe the same bytes rather than merely the same file.
*/
async function publishedRevision(request: APIRequestContext, operation: string): Promise<string> {
    const response = await request.get(`${FIXTURE_BASE_URL}/control/operations/${operation}`);
    expect(response.ok()).toBe(true);
    const body = (await response.json()) as { readonly data: { readonly revision: string } };
    return body.data.revision;
}

for (const item of cases) {
    test(`${item.path} offers the canonical source beside the rendered declaration`, async ({ page, request }) => {
        await page.setViewportSize({ width: 1280, height: 800 });

        // Switching a view is a presentation action. A read-only declaration has
        // no write, so the page must not post one to switch views.
        const mutations: string[] = [];
        page.on("request", (sent) => {
            if (sent.url().includes("/api/") && sent.method() !== "GET") {
                mutations.push(sent.url());
            }
        });

        await page.goto(item.path);

        // The revision the page names is the revision of the source it shows.
        const revision = await publishedRevision(request, item.operation);
        await expect(
            item.path === "/hooks/preToolUse" ? page.getByText(revision, { exact: true }) : page.getByText(`revision ${revision.slice(0, 12)}`)
        ).toBeVisible();

        const view = page.locator("[data-source-view]");
        await expect(view).toHaveCount(1);
        // The page opens on the rendered side.
        await expect(view.locator("[data-source-rendered]")).toContainText(item.renderedMarker);

        const source = view.getByRole("button", { name: "JSONC", exact: true });
        await source.click();
        await expect(view).toHaveAttribute("data-source-view", "source");
        // The raw view is the canonical source: the comment is in it, and a
        // serialization of the declaration would not carry it.
        await expect(view.getByLabel("Canonical source")).toContainText(item.sourceMarker);
        expect(mutations).toEqual([]);

        // The rendered side is still there to go back to, and going back writes
        // nothing either.
        await view.getByRole("button", { name: "Rendered", exact: true }).click();
        await expect(view).toHaveAttribute("data-source-view", "rendered");
        expect(mutations).toEqual([]);
    });
}


test("canonical permission source copies its exact whitespace and scrolls by keyboard only when needed", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.addInitScript(() => {
        type CopyWindow = Window & { __copiedCode?: string[] };
        const testWindow = window as CopyWindow;
        testWindow.__copiedCode = [];
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
                writeText: async (value: string) => {
                    testWindow.__copiedCode?.push(value);
                }
            }
        });
    });

    await page.goto("/permissions");
    await waitForPageContent(page);

    const view = page.locator("[data-source-view]");
    await view.getByRole("button", { name: "JSONC", exact: true }).click();
    const source = view.locator('pre[aria-label="Canonical source"]');
    await expect(source).toBeVisible();
    await expect
        .poll(() => source.evaluate((element) => element.hasAttribute("tabindex")))
        .toBe(false);

    const displayedText = await source.textContent();
    expect(displayedText).toMatch(/\n[ \t]+/u);
    const copy = view.getByRole("button", { name: "Copy exact permission source", exact: true });
    await expect(copy).toBeVisible();
    await copy.focus();
    await page.keyboard.press("Enter");
    await expect
        .poll(async () => page.evaluate(() => (window as Window & { __copiedCode?: string[] }).__copiedCode ?? []))
        .toEqual([displayedText]);
    await expect(page.getByText("Copied exact permission source.", { exact: true })).toBeVisible();

    const tallSource = Array.from({ length: 300 }, (_, index) =>
        index === 299 ? `final-line-${index + 1} ${"x".repeat(240)}` : `line-${index + 1}\t  value`
    ).join("\n");
    await source.evaluate((element, value) => {
        element.textContent = value;
    }, tallSource);
    await expect
        .poll(() => source.getAttribute("tabindex"))
        .toBe("0");
    await expect
        .poll(() => source.getAttribute("role"))
        .toBe("region");

    await page.keyboard.press("Tab");
    await expect
        .poll(() => source.evaluate((element) => document.activeElement === element))
        .toBe(true);
    const focusRing = await source.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
            color: style.outlineColor,
            offset: style.outlineOffset,
            style: style.outlineStyle,
            width: style.outlineWidth
        };
    });
    expect(focusRing.style).toBe("solid");
    expect(focusRing.width).toBe("2px");
    expect(focusRing.offset).toBe("2px");
    expect(focusRing.color).not.toBe("rgba(0, 0, 0, 0)");

    await page.keyboard.press("End");
    await expect
        .poll(() =>
            source.evaluate((element) => element.scrollTop >= element.scrollHeight - element.clientHeight - 1)
        )
        .toBe(true);
    await expect(source).toContainText("final-line-300");

    const dimensions = await page.evaluate(() => ({
        pageWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth
    }));
    expect(dimensions.pageWidth).toBeLessThanOrEqual(dimensions.viewportWidth);
    const sourceWidth = await source.evaluate((element) => ({
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth
    }));
    expect(sourceWidth.scrollWidth).toBeGreaterThan(sourceWidth.clientWidth);
});
