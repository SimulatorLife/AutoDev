import { expect, type Page, test } from "@playwright/test";

import { waitForPageContent } from "./acceptance-helpers.ts";
import { COPY_TEXT_BUTTON_UNRESOLVED_CHATGPT_UUID, COPY_TEXT_BUTTON_VERIFICATION_CHALLENGE } from "./copy-text-button-fixture.ts";

const VERIFICATION_PROMPT = COPY_TEXT_BUTTON_VERIFICATION_CHALLENGE.prompt;

type ClipboardTestWindow = typeof globalThis & {
    __copyValues?: string[];
    __resolveCopyWrites?: Array<() => void>;
};

async function installClipboard(page: Page, mode: "success" | "deferred" | "denied" | "unavailable"): Promise<void> {
    await page.addInitScript((clipboardMode) => {
        const testWindow = globalThis as ClipboardTestWindow;

        if (clipboardMode === "success" || clipboardMode === "deferred") {
            testWindow.__copyValues = [];
            if (clipboardMode === "deferred") testWindow.__resolveCopyWrites = [];
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: {
                    writeText: (value: string): Promise<void> => {
                        testWindow.__copyValues?.push(value);
                        if (clipboardMode === "deferred") {
                            return new Promise<void>((resolve) => {
                                testWindow.__resolveCopyWrites?.push(resolve);
                            });
                        }
                        return Promise.resolve();
                    }
                }
            });
            return;
        }

        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value:
                clipboardMode === "denied"
                    ? {
                          writeText: async () => {
                              throw new DOMException("Clipboard access denied.", "NotAllowedError");
                          }
                      }
                    : undefined
        });
    }, mode);
}
async function openVerificationPrompt(page: Page) {
    await page.route("**/api/mcp-gateway/conversation-verification", async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(COPY_TEXT_BUTTON_VERIFICATION_CHALLENGE)
        });
    });
    await page.goto("/usage?range=24H&sessionId=" + COPY_TEXT_BUTTON_UNRESOLVED_CHATGPT_UUID);
    await waitForPageContent(page);

    const generate = page.getByRole("button", { name: "Verify conversation identity" });
    await expect(generate).toBeVisible();
    await generate.click();

    const copy = page.getByRole("button", { name: "Copy exact verification prompt" });
    const copyLink = page.getByRole("button", { name: "Copy exact conversation link" });
    await expect(copy).toBeVisible();
    await expect(copyLink).toBeVisible();
    return { copy, copyLink };
}

test("clipboard success copies exact text from keyboard and confirms briefly without navigating", async ({ page }) => {
    await installClipboard(page, "success");
    const { copy, copyLink } = await openVerificationPrompt(page);
    const pageUrl = page.url();

    await copy.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText("Copied exact verification prompt.", { exact: true })).toBeVisible();
    await expect.poll(async () => page.evaluate(() => (globalThis as ClipboardTestWindow).__copyValues ?? [])).toEqual([VERIFICATION_PROMPT]);
    expect(page.url()).toBe(pageUrl);

    await copy.focus();
    await page.keyboard.press("Space");
    await expect
        .poll(async () => page.evaluate(() => (globalThis as ClipboardTestWindow).__copyValues ?? []))
        .toEqual([VERIFICATION_PROMPT, VERIFICATION_PROMPT]);

    await copyLink.focus();
    await page.keyboard.press("Enter");
    const conversationLink = new URL("/usage?sessionId=" + COPY_TEXT_BUTTON_UNRESOLVED_CHATGPT_UUID, page.url()).href;
    await expect
        .poll(async () => page.evaluate(() => (globalThis as ClipboardTestWindow).__copyValues ?? []))
        .toEqual([VERIFICATION_PROMPT, VERIFICATION_PROMPT, conversationLink]);
    await expect(page.getByText("Copied exact conversation link.", { exact: true })).toBeVisible();
    await page.waitForTimeout(1900);
    await expect(page.getByText("Copied exact conversation link.", { exact: true })).toHaveCount(0);
    expect(page.url()).toBe(pageUrl);
});

test("out-of-order clipboard writes keep the latest feedback", async ({ page }) => {
    await installClipboard(page, "deferred");
    const { copy, copyLink } = await openVerificationPrompt(page);

    await copy.click();
    await expect.poll(async () => page.evaluate(() => (globalThis as ClipboardTestWindow).__copyValues?.length ?? 0)).toBe(1);

    const conversationLink = new URL("/usage?sessionId=" + COPY_TEXT_BUTTON_UNRESOLVED_CHATGPT_UUID, page.url()).href;
    await copyLink.click();
    await expect.poll(async () => page.evaluate(() => (globalThis as ClipboardTestWindow).__copyValues?.length ?? 0)).toBe(2);
    await expect
        .poll(async () => page.evaluate(() => (globalThis as ClipboardTestWindow).__copyValues ?? []))
        .toEqual([VERIFICATION_PROMPT, conversationLink]);

    await page.evaluate(() => (globalThis as ClipboardTestWindow).__resolveCopyWrites?.[1]?.());
    await expect(page.getByText("Copied exact conversation link.", { exact: true })).toBeVisible();

    await page.evaluate(() => (globalThis as ClipboardTestWindow).__resolveCopyWrites?.[0]?.());
    await expect(page.getByText("Copied exact conversation link.", { exact: true })).toBeVisible();
    await expect(page.getByText("Copied exact verification prompt.", { exact: true })).toHaveCount(0);
});

test("clipboard denial gives a selectable exact-value fallback without navigating", async ({ page }) => {
    await installClipboard(page, "denied");
    const { copy } = await openVerificationPrompt(page);
    const pageUrl = page.url();

    await copy.click();
    await expect(page.getByText("Clipboard unavailable. Select the exact verification prompt below and copy it.", { exact: true })).toBeVisible();
    const fallback = page.getByRole("textbox", { name: "Exact verification prompt for manual copy" });
    await expect(fallback).toHaveValue(VERIFICATION_PROMPT);
    await fallback.focus();
    const selection = await fallback.evaluate((element) => {
        const input = element as HTMLInputElement;
        return [input.selectionStart, input.selectionEnd];
    });
    expect(selection).toEqual([0, VERIFICATION_PROMPT.length]);
    expect(page.url()).toBe(pageUrl);
});

test("missing clipboard API gives the same manual-copy fallback", async ({ page }) => {
    await installClipboard(page, "unavailable");
    const { copy } = await openVerificationPrompt(page);

    await copy.click();
    await expect(page.getByText("Clipboard unavailable. Select the exact verification prompt below and copy it.", { exact: true })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Exact verification prompt for manual copy" })).toHaveValue(VERIFICATION_PROMPT);
});
