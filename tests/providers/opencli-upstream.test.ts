import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { opencliPatchFileName, opencliPatchKey, pinnedOpencliVersion } from "@simulatorlife/autodev-runtime/cli/opencli-version";
import { buildOpencliRoleTaskSpec, executeOpencliRoleTurn } from "@simulatorlife/autodev-runtime/providers/opencli-role";
import { geminiModelLimit, OpencliCommandError } from "@simulatorlife/autodev-runtime/providers/opencli-turn";
import { Linter } from "eslint";
import globals from "globals";
import { type Browser, chromium } from "playwright-core";

import { temporaryDirectory } from "../../runtime/tests/support/temporary-directory.ts";

/**
The ChatGPT adapter AutoDev patches: how a prompt reaches the site.

The prompt reaches ChatGPT as an attachment, so the turn needs the page to
show a file input to attach it through. The page does not always keep that
input where the adapter looked first -- it may sit beside the composer, or
in the portal the attach menu opens -- and it mounts the input a moment
after the composer itself is there. A turn that looked once and gave up
died with "file input is missing" (session
01a1c6a9-dc62-7a10-ac7e-a20047d5489d), and the attachment was the only
way the prompt could reach the site.

The adapter is upstream code, patched in this repository
(patches/@jackwener__opencli@<version>.patch, named by opencliPatchFileName), so it is tested against the
installed package: the test fails when the patch and the installed adapter
have drifted apart.
*/

interface UploadResult {
    readonly ok: boolean;
    readonly reason?: string;
}

interface InputLookup {
    readonly ok: boolean;
    readonly reason?: string;
    readonly seen?: number;
    readonly eligible?: number;
}

const require = createRequire(new URL("../../runtime/package.json", import.meta.url));

/**
The patched ChatGPT adapter, as the installed package carries it.
*/
async function chatgptAdapter(): Promise<{
    uploadChatGPTFiles: (page: unknown, filePaths: readonly string[]) => Promise<UploadResult>;
    selectChatGPTModel: (page: unknown, model: string, options?: { readonly navigateToNew?: boolean }) => Promise<{ Status: string; Model: string }>;
    selectChatGPTApp: (page: unknown, app: string) => Promise<{ Status: string; App: string }>;
    chatgptStoredPromptMatches: (storedText: unknown, submittedText: unknown) => boolean;
    chatgptStoredPromptMismatch: (
        storedText: unknown,
        submittedText: unknown
    ) => { storedLength: number; submittedLength: number; storedOffset: number; submittedOffset: number } | null;
    stripChatGPTAppReference: (text: unknown) => string;
    openChatGPTConversation: (page: unknown, value: string) => Promise<string>;
    waitForChatGPTComposer: (page: unknown, timeoutSeconds?: number, expectedRoute?: string | null) => Promise<boolean>;
} | null> {
    let entry: string;
    try {
        entry = require.resolve("@jackwener/opencli");
    } catch {
        // A tree without the package installed has nothing to test.
        return null;
    }
    const file = resolve(dirname(entry), "..", "..", "clis", "chatgpt", "utils.js");
    return (await import(pathToFileURL(file).href)) as {
        uploadChatGPTFiles: (page: unknown, filePaths: readonly string[]) => Promise<UploadResult>;
        selectChatGPTModel: (
            page: unknown,
            model: string,
            options?: { readonly navigateToNew?: boolean }
        ) => Promise<{ Status: string; Model: string }>;
        selectChatGPTApp: (page: unknown, app: string) => Promise<{ Status: string; App: string }>;
        chatgptStoredPromptMatches: (storedText: unknown, submittedText: unknown) => boolean;
        chatgptStoredPromptMismatch: (
            storedText: unknown,
            submittedText: unknown
        ) => { storedLength: number; submittedLength: number; storedOffset: number; submittedOffset: number } | null;
        stripChatGPTAppReference: (text: unknown) => string;
        openChatGPTConversation: (page: unknown, value: string) => Promise<string>;
        waitForChatGPTComposer: (page: unknown, timeoutSeconds?: number, expectedRoute?: string | null) => Promise<boolean>;
    };
}

/**
A page that answers the adapter's two questions: where the file input is,
and whether the attachment chip is ready.
*/
function fakePage(lookups: readonly InputLookup[]) {
    const calls = { input: 0, chip: 0 };
    let attached: readonly string[] = [];
    const page = {
        async evaluate(script: string): Promise<unknown> {
            if (script.includes("acceptsFiles")) {
                const answer = lookups[Math.min(calls.input, lookups.length - 1)];
                calls.input += 1;
                return answer;
            }
            calls.chip += 1;
            return true;
        },
        async sleep(): Promise<void> {},
        async setFileInput(paths: readonly string[]): Promise<void> {
            attached = [...paths];
        }
    };
    return {
        page,
        calls,
        attached: (): readonly string[] => attached
    };
}

function promptFile(): { path: string; cleanup: () => void } {
    const directory = mkdtempSync(resolve(tmpdir(), "autodev-opencli-upstream-"));
    const file = resolve(directory, "turn-test.md");
    writeFileSync(file, "the prompt\n");
    return {
        path: file,
        cleanup: (): void => {
            rmSync(directory, { recursive: true, force: true });
        }
    };
}

test("the stored prompt is matched even when the site escapes what it renders as markdown", async () => {
    // The site stores a user message the way it renders it: the characters it
    // treats as markdown syntax come back backslash-escaped. A role prompt
    // names its MCP servers in backticks, so a byte-exact comparison could
    // never match its own stored turn, and every turn failed with "ChatGPT
    // stored reply belongs to a different prompt or turn".
    const adapter = await chatgptAdapter();
    if (adapter === null) return;
    const { chatgptStoredPromptMatches, chatgptStoredPromptMismatch, stripChatGPTAppReference } = adapter;

    const role = "Make edits with the `filesystem` server's `edit_file` (or `write_file`).";
    assert.equal(
        chatgptStoredPromptMatches("Make edits with the \\`filesystem\\` server's \\`edit_file\\` (or \\`write_file\\`).", role),
        true,
        "the escaped backticks of a role prompt still belong to that prompt"
    );
    const ROCKET_EMOJI = "\u{1F680}";

    assert.equal(
        chatgptStoredPromptMatches(String.raw`Use the \_edit\_ and \*write\* tools.`, "Use the _edit_ and *write* tools."),
        true,
        "escaped emphasis belongs to the prompt that carried it"
    );
    assert.equal(
        chatgptStoredPromptMatches(String.raw`a \slash and a plain one`, String.raw`a \slash and a plain one`),
        true,
        "a backslash the site did not escape is still the submitted one"
    );
    assert.equal(
        chatgptStoredPromptMatches(`ship it ${ROCKET_EMOJI} now`, `ship it ${ROCKET_EMOJI} now`),
        true,
        "a character outside the basic plane is matched by its code units"
    );
    assert.equal(
        chatgptStoredPromptMatches(
            "Make edits with the \\`filesystem\\` server's \\`edit_file\\`.",
            "Make edits with the `filesystem` server's `write_file`."
        ),
        false,
        "a different prompt is not this prompt"
    );
    assert.deepEqual(
        chatgptStoredPromptMismatch("hello, world", "hello world"),
        { storedLength: 12, submittedLength: 11, storedOffset: 5, submittedOffset: 5 },
        "mismatch evidence reports only lengths and offsets, never submitted prompt content"
    );
    assert.equal(chatgptStoredPromptMismatch("same", "same"), null);
    assert.equal(
        stripChatGPTAppReference("[$autodev](app://asdk_app_123)  the task"),
        "the task",
        "the app reference the site stores in front of the prompt is not part of it"
    );
});

test("the file input is looked for again while the page is still mounting it", async () => {
    const adapter = await chatgptAdapter();
    if (adapter === null) return;
    const { uploadChatGPTFiles } = adapter;
    const file = promptFile();
    try {
        const site = fakePage([
            { ok: false, reason: "file input is missing", seen: 1, eligible: 0 },
            { ok: false, reason: "file input is missing", seen: 1, eligible: 0 },
            { ok: true }
        ]);
        const result = await uploadChatGPTFiles(site.page, [file.path]);
        assert.equal(result.ok, true);
        assert.equal(site.calls.input, 3, "the page was asked again while it was still rendering");
        assert.deepEqual([...site.attached()], [file.path], "the prompt was attached through the input the page showed");
    } finally {
        file.cleanup();
    }
});

test("a page that never shows a file input says what it saw", async () => {
    const adapter = await chatgptAdapter();
    if (adapter === null) return;
    const { uploadChatGPTFiles } = adapter;
    const file = promptFile();
    try {
        const site = fakePage([{ ok: false, reason: "file input is missing", seen: 2, eligible: 0 }]);
        const result = await uploadChatGPTFiles(site.page, [file.path]);
        assert.equal(result.ok, false);
        assert.match(result.reason ?? "", /file input is missing \(0 of 2 file input\(s\) on the page accept this file\)/u);
        assert.ok(site.calls.input > 1, "the page was given time to mount its file input");
    } finally {
        file.cleanup();
    }
});

test("inputs that all refuse the file are not waited on like a page still rendering", async () => {
    // ChatGPT stops taking uploads once an account's allowance is spent: its
    // file inputs are all there and none takes the file. Waiting does not bring
    // one back, and every second waited holds the site's only tab.
    const adapter = await chatgptAdapter();
    if (adapter === null) return;
    const { uploadChatGPTFiles } = adapter;
    const file = promptFile();
    try {
        const refusing = fakePage([{ ok: false, reason: "file input is missing", seen: 4, eligible: 0 }]);
        const refused = await uploadChatGPTFiles(refusing.page, [file.path]);
        assert.equal(refused.ok, false);
        assert.match(refused.reason ?? "", /0 of 4 file input\(s\)/u);
        assert.equal(refusing.calls.input, 3);

        // A page that shows no file input at all is given its whole wait.
        const empty = fakePage([{ ok: false, reason: "file input is missing", seen: 0, eligible: 0 }]);
        assert.equal((await uploadChatGPTFiles(empty.page, [file.path])).ok, false);
        assert.equal(empty.calls.input, 9);
    } finally {
        file.cleanup();
    }
});

/**
A ChatGPT composer whose page the browser keeps hidden -- a background tab,
or a covered or minimized window, which is how a machine runs when nobody
is watching it. Its controls behave like the site's: the "+" menu and the
reasoning control open on `pointerdown`, an app row attaches its app as a
mention in the composer on `click`, and the reasoning slider moves on the
arrow keys.
*/
const HIDDEN_CHATGPT_COMPOSER = `<!doctype html><html><body>
<form data-chatgpt-composer>
  <div id="prompt-textarea" contenteditable="true" role="textbox"></div>
  <button id="plus" type="button" aria-label="Add files and more">+</button>
  <button id="effort" type="button" data-selected-reasoning-effort="high" aria-expanded="false">High</button>
</form>
<div id="menu" data-mention-list-scroll-area hidden><button id="app" type="button" data-list-navigation-item>AutoDev</button></div>
<div id="reasoning" hidden><div id="slider" data-reasoning-slider="true" tabindex="0"><div role="slider" style="width:80px;height:8px"></div></div></div>
<script>
  Object.defineProperty(document, "visibilityState", { get: () => "hidden" });
  const order = ["low", "medium", "high", "xhigh"];
  const effort = document.getElementById("effort");
  const reasoning = document.getElementById("reasoning");
  const close = () => { reasoning.hidden = true; effort.setAttribute("aria-expanded", "false"); };
  document.getElementById("plus").addEventListener("pointerdown", () => { document.getElementById("menu").hidden = false; });
  document.getElementById("app").addEventListener("click", () => {
    document.getElementById("menu").hidden = true;
    const mention = document.createElement("span");
    mention.contentEditable = "false";
    mention.setAttribute("app-mention-name", "autodev");
    mention.textContent = "AutoDev";
    document.getElementById("prompt-textarea").append(mention);
  });
  effort.addEventListener("pointerdown", () => {
    const open = effort.getAttribute("aria-expanded") !== "true";
    effort.setAttribute("aria-expanded", String(open));
    reasoning.hidden = !open;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") return close();
    if (document.activeElement !== document.getElementById("slider")) return;
    const index = order.indexOf(effort.dataset.selectedReasoningEffort);
    const next = event.key === "ArrowLeft" ? index - 1 : event.key === "ArrowRight" ? index + 1 : index;
    effort.dataset.selectedReasoningEffort = order[Math.max(0, Math.min(order.length - 1, next))];
  });
</script></body></html>`;

test("the model and the app are chosen on a page the browser keeps hidden, without native input", async () => {
    const adapter = await chatgptAdapter();
    if (adapter === null) return;
    const browser = await headlessChromium();
    if (browser === null) return;
    try {
        const page = await browser.newPage();
        // Served locally: nothing reaches chatgpt.com.
        await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: HIDDEN_CHATGPT_COMPOSER }));
        await page.goto("https://chatgpt.com/new");
        const native = { calls: 0 };
        const refuseNativeInput = async (): Promise<never> => {
            native.calls += 1;
            throw new Error("Native input requires a visible browser page; input was not dispatched.");
        };
        const adapterPage = {
            async evaluate(script: string): Promise<unknown> {
                // The sign-in probe reads the real site's markup; this page is signed in.
                if (script.includes("hasComposer")) return { hasComposer: true, isLoggedIn: true, hasLoginGate: false };
                return page.evaluate(script);
            },
            async goto(): Promise<void> {},
            wait: () => page.waitForTimeout(50),
            sleep: () => page.waitForTimeout(50),
            nativeClick: refuseNativeInput,
            nativeKeyPress: refuseNativeInput
        };

        assert.deepEqual(await adapter.selectChatGPTModel(adapterPage, "balanced"), { Status: "Success", Model: "Balanced" });
        assert.equal(await page.getAttribute("#effort", "data-selected-reasoning-effort"), "medium");
        assert.equal(await page.isHidden("#reasoning"), true, "the reasoning control was closed again");
        assert.deepEqual(await adapter.selectChatGPTModel(adapterPage, "balanced"), { Status: "Already selected", Model: "Balanced" });
        assert.equal(await page.isHidden("#reasoning"), true);

        assert.deepEqual(await adapter.selectChatGPTApp(adapterPage, "AutoDev"), { Status: "Success", App: "AutoDev" });
        assert.equal(await page.locator("#prompt-textarea [app-mention-name]").count(), 1);

        assert.equal(native.calls, 0, "no selection needed native input");
        assert.equal(await page.evaluate("document.visibilityState"), "hidden");
    } finally {
        await browser.close();
    }
});

test("ChatGPT composer readiness unwraps and validates evaluate results", async () => {
    const adapter = await chatgptAdapter();
    assert.ok(adapter, "the patched OpenCLI adapter is installed");
    const pageFor = (result: unknown) => ({
        evaluate: async (): Promise<unknown> => result,
        wait: async (): Promise<void> => {}
    });
    const route = "/c/12345678-1234-1234-1234-123456789012";

    assert.equal(await adapter.waitForChatGPTComposer(pageFor(true), 1, route), true, "raw booleans are supported");
    assert.equal(
        await adapter.waitForChatGPTComposer(pageFor({ session: "fixture", data: true }), 1, route),
        true,
        "Browser Bridge evaluate envelopes are unwrapped"
    );
    await assert.rejects(
        adapter.waitForChatGPTComposer(pageFor({ session: "fixture", data: "true" }), 1, route),
        /ChatGPT composer readiness returned malformed extraction payload/u
    );
});

test(
    "ChatGPT continuation readiness uses the canonical unique visible composer",
    { skip: existsSync(chromium.executablePath()) ? false : "playwright-core Chromium executable is unavailable" },
    async () => {
        const adapter = await chatgptAdapter();
        assert.ok(adapter, "the patched OpenCLI adapter is installed");
        const browser = await headlessChromium();
        assert.ok(browser, "Chromium executable exists and launches");
        try {
            const page = await browser.newPage();
            const id = "12345678-1234-1234-1234-123456789012";
            const url = `https://chatgpt.com/c/${id}`;
            const alternateComposer = `<!doctype html><html><body>
          <div aria-label="Chat with ChatGPT" contenteditable="true" role="textbox" style="width:320px;height:24px"></div>
          <button data-testid="send-button" type="button">Send</button>
          <script>window.submissions = 0; document.querySelector('[data-testid="send-button"]').addEventListener('click', () => window.submissions++);</script>
        </body></html>`;
            await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: alternateComposer }));

            const adapterPage = {
                evaluate: (script: string): Promise<unknown> => page.evaluate(script),
                async goto(target: string): Promise<void> {
                    assert.equal(target, url);
                    await page.goto(target);
                },
                wait: (options: { time?: number }): Promise<void> => page.waitForTimeout((options.time ?? 0) * 1000)
            };

            assert.equal(await adapter.openChatGPTConversation(adapterPage, id), id);
            assert.equal(await adapter.waitForChatGPTComposer(adapterPage, 1, `/c/${id}`), true);

            await page.route("https://chatgpt.com/**", (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: `<div aria-label="Chat with ChatGPT" contenteditable="true" role="textbox" hidden></div>`
                })
            );
            await page.goto(url);
            assert.equal(await adapter.waitForChatGPTComposer(adapterPage, 0.1, `/c/${id}`), false);

            await page.route("https://chatgpt.com/**", (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: `<div aria-label="Chat with ChatGPT" contenteditable="true" role="textbox"></div>
                   <div aria-label="Chat with ChatGPT" contenteditable="true" role="textbox"></div>`
                })
            );
            await page.goto(url);
            assert.equal(await adapter.waitForChatGPTComposer(adapterPage, 0.1, `/c/${id}`), false);

            await page.route("https://chatgpt.com/**", (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: `<a href="/auth/login">Log in</a><main></main>`
                })
            );
            await page.goto(url);
            await assert.rejects(adapter.openChatGPTConversation(adapterPage, id), (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.equal((error as Error & { code?: string }).code, "AUTH_REQUIRED");
                return true;
            });

            await page.route("https://chatgpt.com/**", (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: alternateComposer
                })
            );
            await page.goto("https://chatgpt.com/");
            let gotoCount = 0;
            const currentRoutePage = {
                evaluate: (script: string): Promise<unknown> => page.evaluate(script),
                goto: async (): Promise<void> => {
                    gotoCount += 1;
                },
                wait: (options: { time?: number }): Promise<void> => page.waitForTimeout((options.time ?? 0) * 1000)
            };
            await page.evaluate(`history.replaceState({}, "", "/c/${id}")`);
            assert.equal(await adapter.openChatGPTConversation(currentRoutePage, id), id);
            assert.equal(gotoCount, 0, "an already verified continuation route is not navigated again");

            await page.route("https://chatgpt.com/**", (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: `<!doctype html><html><body><div aria-label="Chat with ChatGPT" contenteditable="true" role="textbox" style="width:320px;height:24px"></div><button data-testid="send-button" type="button">Send</button><script>window.submissions = 0; document.querySelector('[data-testid="send-button"]').addEventListener('click', () => window.submissions++); history.replaceState({}, "", "/c/87654321-4321-4321-4321-210987654321");</script></body></html>`
                })
            );
            await page.goto(url);
            assert.equal(await adapter.waitForChatGPTComposer(adapterPage, 1, `/c/${id}`), false, "a composer on another conversation is not ready");
            await assert.rejects(adapter.openChatGPTConversation(adapterPage, id), /visible, unique composer/u);
            assert.equal(await page.evaluate("window.submissions"), 0, "continuation readiness refusal does not submit");

            await page.route("https://evil.example/**", (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: alternateComposer
                })
            );
            await page.goto(`https://evil.example/c/${id}`);
            assert.equal(await adapter.waitForChatGPTComposer(adapterPage, 1, `/c/${id}`), false, "a composer on an untrusted origin is not ready");
            assert.equal(await page.evaluate("window.submissions"), 0, "untrusted-origin readiness refusal does not submit");

            await page.route("https://chatgpt.com/**", (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: `<!doctype html><html><body><script>setTimeout(() => { const composer = document.createElement('div'); composer.setAttribute('aria-label', 'Chat with ChatGPT'); composer.setAttribute('contenteditable', 'true'); composer.setAttribute('role', 'textbox'); composer.style.cssText = 'width:320px;height:24px'; document.body.append(composer); }, 100);</script></body></html>`
                })
            );
            await page.goto("https://chatgpt.com/");
            assert.equal(await adapter.openChatGPTConversation(adapterPage, id), id, "a delayed supported composer becomes ready");
            assert.equal(await page.locator('[aria-label="Chat with ChatGPT"]').count(), 1);
        } finally {
            await browser.close();
        }
    }
);

test("the installed ChatGPT ask contract exports the shared turn stability interval", async () => {
    const adapter = (await import(pathToFileURL(require.resolve("@jackwener/opencli/chatgpt")).href)) as {
        CHATGPT_STABLE_SECONDS: number;
    };
    assert.equal(adapter.CHATGPT_STABLE_SECONDS, 6);
});

test(
    "the installed ChatGPT ask handler selects its requested model and app in the pinned conversation before a single submission",
    { skip: existsSync(chromium.executablePath()) ? false : "playwright-core Chromium executable is unavailable" },
    async () => {
        const browser = await headlessChromium();
        assert.ok(browser, "Chromium executable exists and launches");
        try {
            const packageEntry = require.resolve("@jackwener/opencli");
            const askModule = resolve(dirname(packageEntry), "..", "..", "clis", "chatgpt", "ask.js");
            const { askCommand } = (await import(pathToFileURL(askModule).href)) as {
                askCommand: { func(page: unknown, arguments_: Record<string, unknown>): Promise<unknown> };
            };
            const page = await browser.newPage();
            const id = "12345678-1234-1234-1234-123456789012";
            const url = "https://chatgpt.com/c/" + id;
            const fixture = HIDDEN_CHATGPT_COMPOSER.replace(
                'id="prompt-textarea" contenteditable="true"',
                'id="prompt-textarea" style="min-height:24px" contenteditable="true"'
            )
                .replace(
                    "</form>",
                    '<button data-testid="send-button" type="button">Send</button><button type="button" id="lookalike">AutoDev</button></form>'
                )
                .replace(
                    "</script>",
                    `document.querySelector('[data-testid="send-button"]').addEventListener("click", () => {
                const composer = document.getElementById("prompt-textarea");
                const message = document.createElement("div");
                message.setAttribute("data-message-author-role", "user");
                message.setAttribute("data-message-id", "new-prompt");
                message.setAttribute("data-app-at-submit", composer.querySelector("[app-mention-name]")?.getAttribute("app-mention-name") || "");
                message.setAttribute("data-effort-at-submit", document.getElementById("effort").dataset.selectedReasoningEffort);
                const content = document.createElement("div");
                content.setAttribute("data-testid", "collapsible-user-message-content");
                const draft = composer.cloneNode(true);
                draft.querySelectorAll('[contenteditable="false"]').forEach(chip => chip.remove());
                content.textContent = draft.textContent;
                message.append(content);
                document.body.append(message);
                composer.replaceChildren();
            });</script>`
                );
            await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: fixture }));
            const adapterPage = {
                evaluate: (script: string): Promise<unknown> => page.evaluate(script),
                goto: async (target: string): Promise<void> => {
                    assert.equal(target, url, "an existing conversation must not be replaced by a fresh chat");
                    await page.goto(target);
                },
                wait: () => page.waitForTimeout(50),
                sleep: () => page.waitForTimeout(50)
            };
            const arguments_ = { prompt: "synthetic test prompt", conversation: id, model: "balanced", app: "AutoDev", wait: false, timeout: 1 };
            const result = await askCommand.func(adapterPage, arguments_);
            assert.deepEqual(result, [{ conversationId: id, conversationUrl: url, tool: "", app: "AutoDev", response: "" }]);
            assert.equal(await page.getAttribute("#effort", "data-selected-reasoning-effort"), "medium");
            const submitted = page.locator('[data-message-id="new-prompt"]');
            assert.equal(await submitted.count(), 1);
            assert.equal(await submitted.getAttribute("data-app-at-submit"), "autodev");
            assert.equal(await submitted.getAttribute("data-effort-at-submit"), "medium");

            const disabled = fixture.replace('data-selected-reasoning-effort="high"', 'data-selected-reasoning-effort="high" data-disabled');
            await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: disabled }));
            await page.goto(url);
            await assert.rejects(askCommand.func(adapterPage, arguments_), (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.equal((error as Error & { code?: string }).code, "PRE_SUBMIT_MODEL_UNAVAILABLE");
                return true;
            });
            assert.equal(await page.locator('[data-message-id="new-prompt"]').count(), 0);
            assert.equal(await page.locator("#prompt-textarea").textContent(), "");

            await page.route("https://chatgpt.com/**", (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: fixture.replace(
                        'id="app" type="button" data-list-navigation-item>AutoDev',
                        'id="app" type="button" data-list-navigation-item>Other'
                    )
                })
            );
            await page.goto(url);
            await assert.rejects(askCommand.func(adapterPage, arguments_), (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.equal((error as Error & { code?: string }).code, "PRE_SUBMIT_REJECTED");
                return true;
            });
            assert.equal(await page.locator('[data-message-id="new-prompt"]').count(), 0);
            assert.equal(await page.locator("#prompt-textarea").textContent(), "");

            await page.route("https://chatgpt.com/**", (route) =>
                route.fulfill({
                    contentType: "text/html",
                    body: fixture.replace('data-reasoning-slider="true" tabindex="0"', 'data-reasoning-slider="true"')
                })
            );
            await page.goto(url);
            await assert.rejects(askCommand.func(adapterPage, arguments_), (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.equal((error as Error & { code?: string }).code, "PRE_SUBMIT_REJECTED");
                // The refusal names the control's state and nothing of the page or the prompt.
                assert.equal(
                    error.message,
                    "Could not focus the ChatGPT reasoning slider (slider row did not take focus; row tabindex none, slider tabindex none, slider visible)."
                );
                return true;
            });
            assert.equal(await page.locator('[data-message-id="new-prompt"]').count(), 0);
            assert.equal(await page.locator("#prompt-textarea").textContent(), "");
        } finally {
            await browser.close();
        }
    }
);

/**
A new ChatGPT chat as the adapter observes it: a submission moves the page to
a provisional `local-chatgpt` route, and the site later replaces that with the
persisted conversation, unless `persisted` is null.
*/
function provisionalChatSite(persisted: string | null) {
    let url = "https://chatgpt.com/new";
    let reads = 0;
    let pendingPrompt = "";
    const submissions: string[] = [];
    const ids: string[] = [];
    const page = {
        async evaluate(script: string): Promise<unknown> {
            if (script === "window.location.href") {
                if (persisted !== null && url.includes("local-chatgpt") && ++reads > 1) url = `https://chatgpt.com/c/${persisted}`;
                return url;
            }
            if (script.includes("return detectGenerating();")) return false;
            if (script.includes("hasComposer")) return { hasComposer: true, isLoggedIn: true, hasLoginGate: false };
            if (script.includes("findSendButton();")) {
                const before = { route: new URL(url).pathname, ids: [...ids], matches: false };
                submissions.push(pendingPrompt);
                ids.push(`message-${submissions.length}`);
                if (before.route === "/new") url = "https://chatgpt.com/c/local-chatgpt:0a1b2c3d-provisional";
                return before;
            }
            if (script.includes("const turns =")) return { route: new URL(url).pathname, ids: [...ids], matches: true };
            if (script.includes("/backend-api/conversation/")) {
                return {
                    text: `reply ${submissions.length}`,
                    finished: true,
                    promptText: submissions.at(-1),
                    promptId: `prompt-${submissions.length}`
                };
            }
            if (script.includes("scrollIntoView")) return { ready: true, x: 1, y: 1 };
            return true;
        },
        async goto(target: string): Promise<void> {
            url = target;
            reads = 0;
        },
        async wait(): Promise<void> {},
        async sleep(): Promise<void> {}
    };
    return {
        page,
        submissions,
        type: (prompt: string): void => {
            pendingPrompt = prompt;
        }
    };
}

type ChatgptCommand = { func(page: unknown, arguments_: Record<string, unknown>): Promise<Record<string, unknown>[]> };

async function chatgptCommand(file: string, name: string): Promise<ChatgptCommand> {
    const directory = resolve(dirname(require.resolve("@jackwener/opencli")), "..", "..", "clis", "chatgpt");
    const loaded = (await import(pathToFileURL(resolve(directory, file)).href)) as Record<string, ChatgptCommand>;
    return loaded[name]!;
}

test("a new ChatGPT conversation is continued under its persisted identity, never the provisional one it was submitted from", async () => {
    const askCommand = await chatgptCommand("ask.js", "askCommand");
    const persisted = "12345678-1234-1234-1234-123456789012";
    const site = provisionalChatSite(persisted);
    const executionId = "8f1f4d0c-9a6b-4d2e-8f3a-1b2c3d4e5f60";
    const turn = buildOpencliRoleTaskSpec({
        executionId,
        role: "explorer",
        provider: "opencli-chatgpt",
        model: "opencli-chatgpt-balanced",
        sessionId: "worker-session",
        coordinatorSession: "coordinator-session",
        workspace: process.cwd(),
        mcpApp: "AutoDev",
        roleBinding: { id: "0b5c2f1e-8d7a-4c3b-9e2f-1a2b3c4d5e6f", challenge: "c".repeat(32) },
        systemPrompt: "",
        task: "Reply exactly PONG."
    });
    const conversations: (string | null)[] = [];
    const reply = await executeOpencliRoleTurn(
        turn,
        async ({ args }) => {
            const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
            site.type(args[2]!);
            conversations.push(option("--conversation") ?? null);
            // Model and app selection are DOM behavior covered above.
            return askCommand.func(site.page, {
                prompt: args[2]!,
                new: option("--new"),
                conversation: option("--conversation"),
                timeout: 10
            });
        },
        AbortSignal.timeout(60_000),
        {
            presentedBy: () => "opaque-platform-session",
            bindingOf: () => ({
                conversationKey: "opaque-platform-session",
                role: "explorer",
                boundAt: new Date().toISOString(),
                delegation: {
                    executionId,
                    workerSession: "worker-session",
                    coordinatorSession: "coordinator-session",
                    workspace: process.cwd()
                }
            }),
            stampExecution: () => true
        }
    );
    assert.deepEqual(conversations, [null, persisted]);
    assert.equal(reply.conversationId, persisted);
    assert.equal(reply.outputText, "reply 2");
    assert.equal(site.submissions.length, 2, "the binding and the task were each submitted exactly once");
});

test("ask-file reports the persisted identity of the conversation it opened", async (t) => {
    const askFileCommand = await chatgptCommand("ask-file.js", "askFileCommand");
    const persisted = "12345678-1234-1234-1234-123456789012";
    const site = provisionalChatSite(persisted);
    const file = resolve(temporaryDirectory(t, "autodev-chatgpt-ask-file-"), "body.md");
    writeFileSync(file, "the body");
    site.type("marker\n\nthe body");
    const rows = await askFileCommand.func(site.page, { prompt: "marker", file, inline: true, new: true, timeout: 10 });
    assert.partialDeepStrictEqual(rows, [{ conversation_id: persisted, conversation_url: `https://chatgpt.com/c/${persisted}` }]);
});

test("a ChatGPT conversation that never persists reports no identity and is not resubmitted", async () => {
    const askCommand = await chatgptCommand("ask.js", "askCommand");
    const site = provisionalChatSite(null);
    site.type("never persisted");
    const originalNow = Date.now;
    let now = originalNow();
    site.page.sleep = async () => {
        now += 2000;
        Date.now = () => now;
    };
    try {
        await assert.rejects(askCommand.func(site.page, { prompt: "never persisted", new: true, timeout: 60 }), /did not create a conversation URL/u);
    } finally {
        Date.now = originalNow;
    }
    assert.equal(site.submissions.length, 1);
});

test("the visible disabled reasoning row refuses the requested model even when its stale effort attribute matches", async () => {
    const adapter = await chatgptAdapter();
    if (adapter === null) return;
    const browser = await headlessChromium();
    if (browser === null) return;
    try {
        const page = await browser.newPage();
        // Live owner-only diagnostic: Instant label, stale medium attribute,
        // visible disabled Power row, hidden slider. No account or chat data.
        const fixture = HIDDEN_CHATGPT_COMPOSER.replace(
            'data-selected-reasoning-effort="high" aria-expanded="false">High',
            'data-selected-reasoning-effort="medium" aria-expanded="false">Instant'
        )
            .replace(
                'data-reasoning-slider="true" tabindex="0"',
                'data-reasoning-slider="true" role="menuitem" aria-label="Power" aria-disabled="true" data-disabled tabindex="-1" style="min-height:24px"'
            )
            .replace(
                '<div role="slider" style="width:80px;height:8px"></div>',
                '<span role="slider" aria-valuemin="0" aria-valuemax="5" aria-valuenow="0" tabindex="-1" style="display:none"></span>'
            );
        await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: fixture }));
        await page.goto("https://chatgpt.com/new");
        const calls = { native: 0 };
        const adapterPage = {
            async evaluate(script: string): Promise<unknown> {
                if (script.includes("hasComposer")) return { hasComposer: true, isLoggedIn: true, hasLoginGate: false };
                return page.evaluate(script);
            },
            async goto(): Promise<void> {},
            wait: () => page.waitForTimeout(50),
            sleep: () => page.waitForTimeout(50),
            nativeClick: async (): Promise<never> => {
                calls.native += 1;
                throw new Error("Native input must not be dispatched");
            },
            nativeKeyPress: async (): Promise<never> => {
                calls.native += 1;
                throw new Error("Native input must not be dispatched");
            }
        };
        for (const model of ["advanced", "balanced"]) {
            await assert.rejects(adapter.selectChatGPTModel(adapterPage, model), (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.equal((error as Error & { code?: string }).code, "MODEL_UNAVAILABLE");
                assert.match(error.message, /model selection.*disabled/u);
                return true;
            });
            assert.equal(await page.getAttribute("#effort", "data-selected-reasoning-effort"), "medium");
        }
        // The same disabled markup hidden from the operator is not proof that
        // the selected model is unavailable.
        await page.route("https://chatgpt.com/**", (route) =>
            route.fulfill({ contentType: "text/html", body: fixture.replace('style="min-height:24px"', 'style="display:none"') })
        );
        await page.goto("https://chatgpt.com/new");
        await assert.rejects(adapter.selectChatGPTModel(adapterPage, "balanced"), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal((error as Error & { code?: string }).code, "COMMAND_EXEC");
            return true;
        });
        assert.equal(calls.native, 0);
    } finally {
        await browser.close();
    }
});

test("the reasoning slider is moved only through one verified row, and a refusal says which state the control was in", async () => {
    const adapter = await chatgptAdapter();
    if (adapter === null) return;
    const browser = await headlessChromium();
    if (browser === null) return;
    try {
        const page = await browser.newPage();
        const row = 'data-reasoning-slider="true" tabindex="0"';
        const thumb = '<div role="slider" style="width:80px;height:8px"></div>';
        const focusableThumb = '<div role="slider" tabindex="0" style="width:80px;height:8px"></div>';
        let body = HIDDEN_CHATGPT_COMPOSER;
        await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body }));
        const adapterPage = {
            async evaluate(script: string): Promise<unknown> {
                if (script.includes("hasComposer")) return { hasComposer: true, isLoggedIn: true, hasLoginGate: false };
                return page.evaluate(script);
            },
            async goto(): Promise<void> {},
            wait: () => page.waitForTimeout(50),
            sleep: () => page.waitForTimeout(50)
        };

        // A focusable thumb inside a programmatically focusable row: the row takes
        // the keys, and the requested effort is read back before it counts.
        body = HIDDEN_CHATGPT_COMPOSER.replace(row, 'data-reasoning-slider="true" tabindex="-1"').replace(thumb, () => focusableThumb);
        await page.goto("https://chatgpt.com/new");
        assert.deepEqual(await adapter.selectChatGPTModel(adapterPage, "balanced"), { Status: "Success", Model: "Balanced" });
        assert.equal(await page.getAttribute("#effort", "data-selected-reasoning-effort"), "medium");
        assert.deepEqual(await adapter.selectChatGPTModel(adapterPage, "balanced"), { Status: "Already selected", Model: "Balanced" });

        const refusals: readonly (readonly [string, RegExp])[] = [
            [
                HIDDEN_CHATGPT_COMPOSER.replace(row, 'data-reasoning-slider="true"').replace(thumb, () => focusableThumb),
                /\(slider row did not take focus; row tabindex none, slider tabindex 0, slider visible\)/u
            ],
            [HIDDEN_CHATGPT_COMPOSER.replace(thumb, '<div style="width:80px;height:8px"></div>'), /\(slider row has no role=slider descendant\)/u],
            [HIDDEN_CHATGPT_COMPOSER.replace(row, 'tabindex="0"'), /\(no slider row is mounted\)/u],
            [HIDDEN_CHATGPT_COMPOSER.replace(row, () => `${row} style="display:none"`), /\(slider row is hidden\)/u],
            [HIDDEN_CHATGPT_COMPOSER.replace(thumb, () => `${thumb}<div ${row}>${thumb}</div>`), /slider is ambiguous/u]
        ];
        for (const [fixture, reason] of refusals) {
            body = fixture;
            await page.goto("https://chatgpt.com/new");
            await assert.rejects(adapter.selectChatGPTModel(adapterPage, "balanced"), (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.equal((error as Error & { code?: string }).code, "COMMAND_EXEC");
                assert.match(error.message, reason);
                return true;
            });
            assert.equal(await page.getAttribute("#effort", "data-selected-reasoning-effort"), "high");
        }
    } finally {
        await browser.close();
    }
});

const CLOSED_MENU_CHATGPT_COMPOSER = `<!doctype html><html><body>
<form data-chatgpt-composer>
  <div id="prompt-textarea" contenteditable="true" role="textbox"></div>
  <button id="plus" type="button" aria-label="Add files and more">+</button>
</form>
<!-- The home page names AutoDev in its suggestion cards. A lookup that reads
     the whole document finds one of them, clicks it, attaches no app at all,
     and then reports that the app "did not switch". -->
<button id="lookalike" type="button">Create an AutoDev reliability tracker</button>
<span id="plus-presses">0</span><span id="lookalike-clicks">0</span>
<script>
  const count = (id) => { const node = document.getElementById(id); node.textContent = String(Number(node.textContent) + 1); };
  document.getElementById("plus").addEventListener("pointerdown", () => count("plus-presses"));
  document.getElementById("lookalike").addEventListener("click", () => count("lookalike-clicks"));
</script></body></html>`;

test("the model is chosen in the conversation that runs the turn, not on a new one", async () => {
    // A follow-up turn continues one conversation. The upstream selector
    // starts a fresh chat for itself, which would send the turn's prompt to a
    // conversation the worker never asked for.
    const adapter = await chatgptAdapter();
    if (adapter === null) return;
    const browser = await headlessChromium();
    if (browser === null) return;
    try {
        const page = await browser.newPage();
        await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: HIDDEN_CHATGPT_COMPOSER }));
        await page.goto("https://chatgpt.com/c/abc123");
        const navigations: string[] = [];
        const adapterPage = {
            async evaluate(script: string): Promise<unknown> {
                if (script.includes("hasComposer")) return { hasComposer: true, isLoggedIn: true, hasLoginGate: false };
                return page.evaluate(script);
            },
            async goto(url: string): Promise<void> {
                navigations.push(url);
            },
            wait: () => page.waitForTimeout(50),
            sleep: () => page.waitForTimeout(50),
            nativeClick: async (): Promise<never> => {
                throw new Error("Native input requires a visible browser page; input was not dispatched.");
            },
            nativeKeyPress: async (): Promise<never> => {
                throw new Error("Native input requires a visible browser page; input was not dispatched.");
            }
        };

        assert.deepEqual(await adapter.selectChatGPTModel(adapterPage, "balanced", { navigateToNew: false }), {
            Status: "Success",
            Model: "Balanced"
        });
        assert.deepEqual(navigations, [], "the conversation the turn runs in was left alone");
        assert.equal(await page.getAttribute("#effort", "data-selected-reasoning-effort"), "medium");
    } finally {
        await browser.close();
    }
});

test("a composer menu that does not open never attaches a look-alike control", async () => {
    const adapter = await chatgptAdapter();
    if (adapter === null) return;
    const browser = await headlessChromium();
    if (browser === null) return;
    try {
        const page = await browser.newPage();
        await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: CLOSED_MENU_CHATGPT_COMPOSER }));
        await page.goto("https://chatgpt.com/new");
        const adapterPage = {
            async evaluate(script: string): Promise<unknown> {
                if (script.includes("hasComposer")) return { hasComposer: true, isLoggedIn: true, hasLoginGate: false };
                return page.evaluate(script);
            },
            async goto(): Promise<void> {},
            wait: () => page.waitForTimeout(50),
            sleep: () => page.waitForTimeout(50),
            nativeClick: async (): Promise<never> => {
                throw new Error("Native input requires a visible browser page; input was not dispatched.");
            },
            nativeKeyPress: async (): Promise<never> => {
                throw new Error("Native input requires a visible browser page; input was not dispatched.");
            }
        };

        await assert.rejects(() => adapter.selectChatGPTApp(adapterPage, "AutoDev"), /composer menu did not open/u);
        assert.equal(await page.locator("#plus-presses").textContent(), "1", "the composer menu was pressed once");
        assert.equal(await page.locator("#lookalike-clicks").textContent(), "0", "no unrelated control was pressed");
        assert.equal(await page.locator("#prompt-textarea [app-mention-name]").count(), 0, "no app was attached");
    } finally {
        await browser.close();
    }
});

/**
The Gemini adapter AutoDev patches: how a thinking level reaches the site.

The site renamed its levels: it offered `standard` and `extended` when
opencli was written, and offers `low`, `medium` and `high` now. A level
the CLI cannot name is a level it cannot select, and `--thinking` with a
name the site does not use fails before the prompt is ever sent.

The adapter is upstream code, patched in this repository
(patches/@jackwener__opencli@<version>.patch, named by opencliPatchFileName), so it is tested against the
installed package: the test fails when the patch and the installed adapter
have drifted apart.
*/
async function geminiAdapter(): Promise<{
    selectGeminiThinking: (page: unknown, thinkingValue: string) => Promise<string>;
    pickerScript: () => string;
} | null> {
    let entry: string;
    try {
        entry = require.resolve("@jackwener/opencli");
    } catch {
        // A tree without the package installed has nothing to test.
        return null;
    }
    const file = resolve(dirname(entry), "..", "..", "clis", "gemini", "utils.js");
    const pickerFile = resolve(dirname(entry), "..", "..", "clis", "gemini", "model-picker.js");
    const [adapter, picker] = await Promise.all([
        import(pathToFileURL(file).href) as Promise<{
            selectGeminiThinking: (page: unknown, thinkingValue: string) => Promise<string>;
        }>,
        import(pathToFileURL(pickerFile).href) as Promise<{ openModelPickerScript: () => string }>
    ]);
    return {
        selectGeminiThinking: adapter.selectGeminiThinking,
        pickerScript: () => picker.openModelPickerScript()
    };
}

/**
A page whose thinking submenu takes a moment to expand.

The items of the submenu are in the DOM before it has expanded, and an
item with no size cannot be clicked: the adapter has to wait for the level
to be visible, not for a fixed half second.
*/
function fakeThinkingPage(options: { readonly matched: string; readonly hiddenProbes?: number }) {
    const calls = { probe: 0, selection: 0 };
    const hidden = options.hiddenProbes ?? 0;
    const page = {
        async evaluate(script: string): Promise<unknown> {
            if (script.includes("window.location.href")) return "https://gemini.google.com/app/1";
            if (script.includes("findModelPicker")) return { ok: true };
            if (script.includes("thinkingToggle")) return true;
            if (script.includes("candidatePatterns")) {
                calls.selection += 1;
                return options.matched;
            }
            calls.probe += 1;
            return calls.probe > hidden;
        },
        async goto(): Promise<void> {},
        async wait(): Promise<void> {},
        async sleep(): Promise<void> {}
    };
    return { page, calls };
}

test("the thinking levels the site offers can be selected", async () => {
    const adapter = await geminiAdapter();
    if (adapter === null) return;
    const { selectGeminiThinking } = adapter;
    for (const level of ["low", "medium", "high"]) {
        const site = fakeThinkingPage({ matched: `${level} Extra thorough` });
        const matched = await selectGeminiThinking(site.page, level);
        assert.equal(matched, `${level} Extra thorough`);
        assert.equal(site.calls.selection, 1);
    }
});

test("the level is waited for while the thinking submenu is still expanding", async () => {
    const adapter = await geminiAdapter();
    if (adapter === null) return;
    const { selectGeminiThinking } = adapter;
    const site = fakeThinkingPage({
        matched: "High Extra thorough",
        hiddenProbes: 3
    });
    const matched = await selectGeminiThinking(site.page, "high");
    assert.equal(matched, "High Extra thorough");
    assert.ok(site.calls.probe > 1, "the adapter looked again while the submenu was still empty");
});

test("the picker is looked for where the site keeps it", async () => {
    // The site labels the composer's picker "Open mode picker, currently
    // <model>" and shows the model without a version ("Flash-Lite High"), so
    // none of the adapter's name patterns matched it: the picker was never
    // found, no menu ever opened, and every listing came back empty. The
    // model's own discovery failed with it, and a turn that asked for a model
    // or a thinking level ran at the model's the site already had.
    const adapter = await geminiAdapter();
    if (adapter === null) return;
    const script = adapter.pickerScript();
    assert.match(script, /model-picker-container/u, "the adapter looks for the composer's own picker");
    assert.match(script, /Open mode picker/u, "the adapter recognises the label the site gives the picker");
    assert.match(script, /mode\[\\s-\]\*picker/u, "the adapter's own name patterns cover the site's label");
});

/**
One of the installed Gemini adapter's modules, or null without the package.
*/
async function geminiModule<T>(file: string): Promise<T | null> {
    let entry: string;
    try {
        entry = require.resolve("@jackwener/opencli");
    } catch {
        return null;
    }
    const url = pathToFileURL(resolve(dirname(entry), "..", "..", "clis", "gemini", file)).href;
    return (await import(url)) as T;
}

interface GeminiModelIdentity {
    geminiModelIdOf: (text: string) => string;
    geminiModelEntry: (item: unknown) => { model: string; limit: string | null } | null;
}

/**
The adapter's model identity, run against picker items made of text parts.

Each part stands for one element of the item that holds text of its own,
the way the page's tree walker reads it.
*/
function geminiModelIdentity(logic: string): GeminiModelIdentity {
    interface FakeItem {
        readonly parts: readonly string[];
    }
    const document = {
        createTreeWalker(root: FakeItem) {
            const nodes = root.parts.map((text) => ({
                nodeValue: text,
                parentElement: { closest: () => null }
            }));
            let index = -1;
            return { nextNode: () => nodes[++index] ?? null };
        }
    };
    // The adapter ships this logic as page-script source.
    const build = new Function("document", "NodeFilter", `${logic}; return { geminiModelIdOf, geminiModelEntry };`) as (
        document: unknown,
        nodeFilter: unknown
    ) => GeminiModelIdentity;
    return build(document, { SHOW_TEXT: 4 });
}

test("a Gemini model's id is its own name, whatever the site writes beside it", async () => {
    // The picker shows each model's name and version in one part and a
    // description in another, and the site rewords the description, moves it
    // before or after the name, and replaces it with "Limit resets ..." while
    // the account is out of usage. An id read from the item's whole text was
    // `4-argon-complex-tasks`, then `code--analysis-4-argon`, then
    // `4-argon-limit-resets-nov-9-926-pm`, and every route that named the
    // model was told it did not exist.
    const utilities = await geminiModule<{
        geminiModelIdentityLogic: () => string;
    }>("utils.js");
    if (utilities === null) return;
    const { geminiModelEntry, geminiModelIdOf } = geminiModelIdentity(utilities.geminiModelIdentityLogic());
    const item = (...parts: string[]) => geminiModelEntry({ parts });

    assert.deepEqual(item("Quick answers", "3.5 Flash-Lite"), {
        model: "3.5-flash-lite",
        limit: null
    });
    assert.deepEqual(item("All-around help", "3.8 Flash"), {
        model: "3.8-flash",
        limit: null
    });
    assert.deepEqual(item("Detailed research", "3.1 Pro"), {
        model: "3.1-pro",
        limit: null
    });
    assert.deepEqual(item("Code & analysis", "4 Argon"), {
        model: "4-argon",
        limit: null
    });
    assert.deepEqual(item("4 Carbon", "Most complex work"), {
        model: "4-carbon",
        limit: null
    });
    // Out of usage, the model keeps its id and says when it comes back.
    assert.deepEqual(item("Limit resets Nov 9, 9:26 PM", "4 Argon"), {
        model: "4-argon",
        limit: "Limit resets Nov 9, 9:26 PM"
    });
    // The thinking levels share the menu and are no model.
    assert.equal(item("Low", "Fast and efficient"), null);
    assert.equal(geminiModelIdOf("Gemini 3.1 Pro"), "3.1-pro");
    assert.equal(geminiModelIdOf("Code & analysis"), "");
});

test("a Gemini model that is out of usage is refused as its usage limit", async () => {
    // `gemini ask --model` on a model the account is out of usage on fails
    // under its own code with the site's text, and the bridge reads that back
    // as the limit with the instant the site named -- not as a model that does
    // not exist.
    const ask = await geminiModule<{
        __test__: {
            geminiModelLimitError: (model: string, limit: string) => Error & { code: string; hint?: string; exitCode: number };
        };
    }>("ask.js");
    if (ask === null) return;
    const refusal = ask.__test__.geminiModelLimitError("4-argon", "Limit resets Nov 9, 9:26 PM");
    assert.equal(refusal.code, "MODEL_LIMIT");
    const limit = geminiModelLimit(
        new OpencliCommandError(`${refusal.message} (${refusal.hint ?? ""})`, refusal.code, refusal.exitCode),
        new Date(2026, 10, 9, 12, 0).getTime()
    );
    assert.equal(limit?.message, `Gemini usage limit reached for 4-argon; resets at ${new Date(2026, 10, 9, 21, 26).toISOString()}`);
});

interface GeminiPageUtilities {
    geminiAppUrl: (path?: string) => string;
    isGeminiAppPath: (pathname: string) => boolean;
    ensureGeminiPage: (page: unknown) => Promise<void>;
}

/**
Run `body` with OPENCLI_GEMINI_ACCOUNT set to `account` (or unset).
*/
async function withGeminiAccount<T>(account: string | null, body: () => Promise<T>): Promise<T> {
    const previous = process.env.OPENCLI_GEMINI_ACCOUNT;
    if (account === null) delete process.env.OPENCLI_GEMINI_ACCOUNT;
    else process.env.OPENCLI_GEMINI_ACCOUNT = account;
    try {
        return await body();
    } finally {
        if (previous === undefined) delete process.env.OPENCLI_GEMINI_ACCOUNT;
        else process.env.OPENCLI_GEMINI_ACCOUNT = previous;
    }
}

/**
A Gemini tab that always shows `url` signed in as `email`: the landing page
an account without the Gemini app is redirected to, whatever is opened.
*/
function geminiTab(url: string) {
    const visited: string[] = [];
    return {
        visited,
        page: {
            evaluate: (script: string) => {
                if (script === "window.location.href") return Promise.resolve(url);
                if (script.includes("SignOutOptions")) return Promise.resolve({ ok: true, name: "", email: "work@example.com" });
                // The unusual-traffic probe: the page is not blocked.
                return Promise.resolve(false);
            },
            goto: (target: string) => {
                visited.push(target);
                return Promise.resolve();
            },
            wait: () => Promise.resolve()
        }
    };
}

test("the Gemini app is opened as the configured Google account", async () => {
    // A browser signed in to several Google accounts opens gemini.google.com/app
    // as its first one. When that is a Workspace account without the Gemini app,
    // the site shows its landing page -- no composer, no model picker -- and
    // every listing failed as "model picker button was not found", which left
    // the provider's model choices disabled in the Console.
    const utilities = await geminiModule<GeminiPageUtilities>("utils.js");
    if (utilities === null) return;
    await withGeminiAccount(null, async () => {
        assert.equal(utilities.geminiAppUrl(), "https://gemini.google.com/app");
    });
    await withGeminiAccount("someone@example.com", async () => {
        assert.equal(utilities.geminiAppUrl(), "https://gemini.google.com/app?authuser=someone%40example.com");
        assert.equal(utilities.geminiAppUrl("/abc123"), "https://gemini.google.com/app/abc123?authuser=someone%40example.com");
    });
    assert.equal(utilities.isGeminiAppPath("/app"), true);
    assert.equal(utilities.isGeminiAppPath("/u/1/app/abc123"), true);
    assert.equal(utilities.isGeminiAppPath("/u/0/"), false);
    assert.equal(utilities.isGeminiAppPath("/"), false);
});

test("a Gemini tab that shows the landing page is a sign-in to fix, not a changed picker", async () => {
    const utilities = await geminiModule<GeminiPageUtilities>("utils.js");
    if (utilities === null) return;
    const tab = geminiTab("https://gemini.google.com/u/0/");
    const failure = await withGeminiAccount(null, async () => {
        try {
            await utilities.ensureGeminiPage(tab.page);
            return null;
        } catch (error: unknown) {
            return error as Error & { code?: string };
        }
    });
    assert.ok(failure, "the landing page is refused");
    assert.equal(failure.code, "AUTH_REQUIRED");
    assert.match(failure.message, /work@example\.com/u);
    assert.match(failure.message, /OPENCLI_GEMINI_ACCOUNT/u);
    assert.deepEqual(tab.visited, ["https://gemini.google.com/app"]);
});

test("a Gemini tab signed in as another account is reopened as the configured one", async () => {
    const utilities = await geminiModule<GeminiPageUtilities>("utils.js");
    if (utilities === null) return;
    const tab = geminiTab("https://gemini.google.com/app");
    const failure = await withGeminiAccount("someone@example.com", async () => {
        try {
            await utilities.ensureGeminiPage(tab.page);
            return null;
        } catch (error: unknown) {
            return error as Error & { code?: string };
        }
    });
    assert.deepEqual(tab.visited, ["https://gemini.google.com/app?authuser=someone%40example.com"]);
    // The browser is not signed in to the configured account, so the tab still
    // shows the other one: that is a sign-in for the operator to make.
    assert.equal(failure?.code, "AUTH_REQUIRED");
    assert.match(failure?.message ?? "", /someone@example\.com/u);
});

interface GeminiSnapshot {
    readonly url: string;
    readonly turns: readonly { Role: string; Text: string }[];
    readonly transcriptLines: readonly string[];
    readonly composerHasText: boolean;
    readonly isGenerating: boolean;
    readonly structuredTurnsTrusted: boolean;
}

interface GeminiReplyUtilities {
    waitForGeminiResponse: (
        page: unknown,
        baseline: {
            snapshot: GeminiSnapshot;
            userAnchorTurn: { Role: string; Text: string } | null;
        },
        promptText: string,
        timeoutSeconds: number
    ) => Promise<string>;
    waitForGeminiSubmission: (page: unknown, before: GeminiSnapshot, timeoutSeconds: number) => Promise<{ reason: string } | null>;
    __test__: { readGeminiSnapshotScript: () => string };
}

const GEMINI_CHAT_URL = "https://gemini.google.com/app/c1f94246f36a5126";
const GEMINI_PROMPT = "# Codex agent turn\n\nReview the codebase.";
/**
What Gemini's side navigation reads as, one line per entry.
*/
const GEMINI_SIDEBAR_LINES = ["Library", "Images", "OpenCLI Provider Optimization Delegation", "# Codex agent turn"];

/**
A Gemini tab whose snapshot reads, poll by poll, as `snapshots`.
*/
function geminiChat(snapshots: readonly GeminiSnapshot[]) {
    let polls = 0;
    return {
        polls: (): number => polls,
        page: {
            evaluate: (script: string) => {
                if (script === "window.location.href") return Promise.resolve(GEMINI_CHAT_URL);
                const snapshot = snapshots[Math.min(polls, snapshots.length - 1)];
                polls += 1;
                return Promise.resolve(snapshot);
            },
            wait: () => Promise.resolve()
        }
    };
}

function geminiSnapshot(turns: GeminiSnapshot["turns"], transcriptLines: readonly string[]): GeminiSnapshot {
    return {
        url: GEMINI_CHAT_URL,
        turns,
        transcriptLines,
        composerHasText: false,
        isGenerating: false,
        structuredTurnsTrusted: true
    };
}

test("a Gemini reply still coming is waited for, not read from the page around it", async () => {
    // A long prompt keeps Gemini quiet for a while after its turn shows. The
    // adapter took two quiet polls as a sign the chat had no structured layout
    // and read the reply from the page's transcript instead -- the side
    // navigation's menu and chat titles. Session
    // 01a1d23e-d01e-77b1-a353-70e46311cda7 ended its root turn on "Gemini New
    // chatLibraryImages...# Codex agent turn" while Gemini's actual reply, a
    // tool call, sat in the chat unread.
    const utilities = await geminiModule<GeminiReplyUtilities>("utils.js");
    if (utilities === null) return;
    const user = { Role: "User", Text: GEMINI_PROMPT };
    const reply = '<tool_call name="exec">\ntext("ok")\n</tool_call>';
    const asked = geminiSnapshot([user], [GEMINI_PROMPT]);
    const thinking = geminiSnapshot([user], [GEMINI_PROMPT, ...GEMINI_SIDEBAR_LINES]);
    const answered = geminiSnapshot([user, { Role: "Assistant", Text: reply }], [GEMINI_PROMPT, ...GEMINI_SIDEBAR_LINES, reply]);
    const chat = geminiChat([thinking, thinking, thinking, thinking, thinking, answered, answered]);
    const response = await utilities.waitForGeminiResponse(chat.page, { snapshot: asked, userAnchorTurn: user }, GEMINI_PROMPT, 60);
    assert.equal(response, reply);
});

test("a Gemini reply being written is reported on the progress descriptor, not on the result", async (t) => {
    // The bridge shows prose as it is written. Each new reading of the reply
    // while Gemini is still generating is one JSON line on the descriptor
    // OPENCLI_PROGRESS_FD names; the result stays the finished reply alone.
    const utilities = await geminiModule<GeminiReplyUtilities>("utils.js");
    if (utilities === null) return;
    const user = { Role: "User", Text: GEMINI_PROMPT };
    const asked = geminiSnapshot([user], [GEMINI_PROMPT]);
    const writing = (text: string): GeminiSnapshot => ({
        ...geminiSnapshot([user, { Role: "Assistant", Text: text }], []),
        isGenerating: true
    });
    const done = geminiSnapshot([user, { Role: "Assistant", Text: "First line.\nSecond line." }], []);
    const chat = geminiChat([geminiSnapshot([user], []), writing("First"), writing("First"), writing("First line.\nSec"), done, done]);
    const directory = temporaryDirectory(t, "autodev-opencli-progress-");
    const file = resolve(directory, "progress");
    const fd = openSync(file, "w");
    const saved = process.env.OPENCLI_PROGRESS_FD;
    process.env.OPENCLI_PROGRESS_FD = String(fd);
    try {
        const response = await utilities.waitForGeminiResponse(chat.page, { snapshot: asked, userAnchorTurn: user }, GEMINI_PROMPT, 60);
        assert.equal(response, "First line.\nSecond line.");
    } finally {
        if (saved === undefined) delete process.env.OPENCLI_PROGRESS_FD;
        else process.env.OPENCLI_PROGRESS_FD = saved;
        closeSync(fd);
    }
    const lines = readFileSync(file, "utf8").trim().split("\n");
    // A reading is reported once, when it changes; the finished reply is the
    // result, not progress.
    assert.deepEqual(
        lines.map((line) => (JSON.parse(line) as { text: string }).text),
        ["First", "First line.\nSec"]
    );
    assert.equal((JSON.parse(lines[0] ?? "{}") as { url: string }).url, GEMINI_CHAT_URL);
});

test("a Gemini reply is not reported when no progress descriptor is named", async () => {
    const utilities = await geminiModule<GeminiReplyUtilities>("utils.js");
    if (utilities === null) return;
    const user = { Role: "User", Text: GEMINI_PROMPT };
    const writing: GeminiSnapshot = {
        ...geminiSnapshot([user, { Role: "Assistant", Text: "Part" }], []),
        isGenerating: true
    };
    const done = geminiSnapshot([user, { Role: "Assistant", Text: "Whole" }], []);
    const saved = process.env.OPENCLI_PROGRESS_FD;
    delete process.env.OPENCLI_PROGRESS_FD;
    try {
        const response = await utilities.waitForGeminiResponse(
            geminiChat([writing, done, done]).page,
            { snapshot: geminiSnapshot([user], []), userAnchorTurn: user },
            GEMINI_PROMPT,
            60
        );
        assert.equal(response, "Whole");
    } finally {
        if (saved !== undefined) process.env.OPENCLI_PROGRESS_FD = saved;
    }
});

test("a Gemini chat's changing sidebar is not taken for the prompt being sent", async () => {
    // A new chat appears in the sidebar under its prompt's first words before
    // the chat shows the prompt's turn. On a page with the structured layout
    // only that turn says the prompt was taken.
    const utilities = await geminiModule<GeminiReplyUtilities>("utils.js");
    if (utilities === null) return;
    const before = geminiSnapshot([{ Role: "User", Text: "an earlier prompt" }], ["an earlier prompt"]);
    const titled = geminiSnapshot(before.turns, ["an earlier prompt", ...GEMINI_SIDEBAR_LINES]);
    const user = { Role: "User", Text: GEMINI_PROMPT };
    const sent = geminiSnapshot([...before.turns, user], ["an earlier prompt", ...GEMINI_SIDEBAR_LINES, GEMINI_PROMPT]);
    const chat = geminiChat([titled, titled, sent]);
    const submitted = await utilities.waitForGeminiSubmission(chat.page, before, 10);
    assert.equal(submitted?.reason, "user_turn");
    assert.equal(chat.polls(), 3);
});

/**
Headless Chromium, or null on a machine without playwright-core's browser.
*/
async function headlessChromium(): Promise<Browser | null> {
    if (!existsSync(chromium.executablePath())) return null;
    return chromium.launch({ headless: true });
}

test("a Gemini transcript is read from the chat, never from the sidebar beside it", async () => {
    // Gemini's <main> holds the side navigation as well as the chat. The
    // transcript was read from all of <main>, and from a detached copy, whose
    // innerText is its textContent: the sidebar came back as one glued line.
    const utilities = await geminiModule<GeminiReplyUtilities>("utils.js");
    if (utilities === null) return;
    // A tree without a Chromium for playwright-core has no page to read.
    const browser = await headlessChromium();
    if (browser === null) return;
    try {
        const page = await browser.newPage();
        await page.setContent(`<!doctype html><html><body><chat-app><main>
      <bard-sidenav><side-navigation-v2>
        <span>Gemini</span><a>New chat</a><a>Library</a><a>Images</a>
        <conversations-list>
          <a href="/app/1">OpenCLI Provider Optimization Delegation</a>
          <a href="/app/2"># Codex agent turn</a>
        </conversations-list>
      </side-navigation-v2></bard-sidenav>
      <chat-window><div class="conversation-container">
        <user-query><div class="query-text">
          <p class="query-text-line"># Codex agent turn</p>
          <p class="query-text-line">Review the codebase.</p>
        </div></user-query>
        <model-response><div class="model-response-text"></div></model-response>
      </div></chat-window>
    </main></chat-app></body></html>`);
        const snapshot = (await page.evaluate(utilities.__test__.readGeminiSnapshotScript())) as GeminiSnapshot;
        assert.deepEqual(snapshot.turns, [{ Role: "User", Text: "# Codex agent turn\nReview the codebase." }]);
        assert.deepEqual(snapshot.transcriptLines, ["# Codex agent turn", "Review the codebase."]);
    } finally {
        await browser.close();
    }
});

/**
The ChatGPT reply reader, as the installed package carries it.
*/
interface ChatGPTReplyUtilities {
    waitForChatGPTResponse: (
        page: unknown,
        prompt: string,
        timeoutSeconds: number,
        options?: {
            expectedConversationId?: string;
            conversationUrl?: string;
            baselinePromptId?: string | null;
        }
    ) => Promise<{ response: string; conversationId: string; conversationUrl: string }>;
    getChatGPTStoredPromptId: (page: unknown) => Promise<string | null>;
    chatgptReplyFromConversation: (conversation: unknown) => {
        text: string;
        finished: boolean;
        promptText: string;
        promptId: string;
    } | null;
}

async function chatgptReplyUtilities(): Promise<ChatGPTReplyUtilities | null> {
    const adapter = (await chatgptAdapter()) as unknown;
    return adapter as ChatGPTReplyUtilities | null;
}

const CHATGPT_CHAT_ID = "6afb4b8e-1520-83ea-9e27-4a42da8e7425";
const CHATGPT_PROMPT = "Read the attached file turn-54834ad80013.md and respond exactly as it instructs.";
/**
What ChatGPT stored as the worker's reply in session 01a1e592-6349-73a2-8d2f-3d8bea217417.
*/
const CHATGPT_STORED_REPLY =
    '<tool_call name="exec">\nconst names = ALL_TOOLS.filter(x => /exec_command/i.test(x.name)).map(x => ({name:x.name})); text(names);\n</tool_call>';
/**
What the page showed of it: the tags gone, the script cut at its first `{`.
*/
const CHATGPT_SHOWN_REPLY = "const names = ALL_TOOLS.filter(x => /exec_command/i.test(x.name)).map(x => (";

/**
A stored conversation shaped like ChatGPT's: the turn's messages hang off
one another by `parent`, and the mapping's key order is not their order.
*/
function storedConversation(
    finalEndTurn: boolean | null,
    replyText = CHATGPT_STORED_REPLY,
    promptText = CHATGPT_PROMPT,
    promptId = "prompt"
): unknown {
    const message = (role: string, contentType: string, parts: unknown, extra: Record<string, unknown> = {}) => ({
        author: { role },
        recipient: "all",
        content: { content_type: contentType, parts },
        ...extra
    });
    const nodes: [string, string | null, unknown][] = [
        ["root", null, null],
        ["system", "root", message("system", "text", [""])],
        [promptId, "system", message("user", "text", [promptText])],
        ["read", promptId, message("tool", "multimodal_text", ["# Codex agent turn"])],
        [
            "thoughts",
            "read",
            {
                author: { role: "assistant" },
                recipient: "all",
                content: { content_type: "thoughts", thoughts: [] }
            }
        ],
        [
            "reply",
            "thoughts",
            message("assistant", "text", [replyText], {
                end_turn: finalEndTurn
            })
        ],
        // An earlier branch of the chat, off the current one.
        ["edited", "system", message("assistant", "text", ["an abandoned reply"], { end_turn: true })]
    ];
    const mapping: Record<string, unknown> = {};
    for (const [id, parent, value] of [...nodes].reverse()) mapping[id] = { id, parent, message: value };
    return { current_node: "reply", mapping };
}

/**
A ChatGPT tab that shows `shown` as the reply and stores `stored`.
The stored reply is read by running the adapter's own page script against
a fetch that serves the session and the conversation.
*/
function chatgptChat(
    shown: string,
    stored: () => Response,
    isGenerating: () => boolean = () => false,
    currentUrl: () => string = () => `https://chatgpt.com/c/${CHATGPT_CHAT_ID}`
) {
    const fetched: string[] = [];
    const fetch = (url: string, init?: { headers?: Record<string, string> }) => {
        fetched.push(url);
        if (url === "/api/auth/session") return Promise.resolve(Response.json({ accessToken: "token" }));
        assert.equal(init?.headers?.authorization, "Bearer token");
        return Promise.resolve(stored());
    };
    return {
        fetched,
        page: {
            sleep: () => Promise.resolve(),
            evaluate: (script: string): Promise<unknown> => {
                if (script === "window.location.href") return Promise.resolve(currentUrl());
                if (script.includes("/backend-api/conversation/"))
                    return (new Function("fetch", `return ${script.trim()}`) as (fetch: unknown) => Promise<unknown>)(fetch);
                if (script.includes("stop-button")) return Promise.resolve(isGenerating());
                return Promise.resolve([
                    { role: "User", text: CHATGPT_PROMPT, html: "" },
                    { role: "Assistant", text: shown, html: "" }
                ]);
            }
        }
    };
}

test("a ChatGPT reply is the one the site stored, not the page's rendering of it", async () => {
    // The page drops what looks like an HTML tag and can stop partway: the
    // worker in session 01a1e592-6349-73a2-8d2f-3d8bea217417 wrote a full
    // <tool_call>, the page showed a tagless script cut at its first `{`, and
    // that fragment ended the worker's turn as its answer.
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const chat = chatgptChat(CHATGPT_SHOWN_REPLY, () => Response.json(storedConversation(true)));
    const reply = await utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 30);
    assert.deepEqual(reply, {
        response: CHATGPT_STORED_REPLY,
        conversationId: CHATGPT_CHAT_ID,
        conversationUrl: `https://chatgpt.com/c/${CHATGPT_CHAT_ID}`
    });
    assert.deepEqual(chat.fetched, ["/api/auth/session", `/backend-api/conversation/${CHATGPT_CHAT_ID}`]);
});

test("a ChatGPT reply whose stored text cannot be read fails instead of using the page's", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const chat = chatgptChat(CHATGPT_SHOWN_REPLY, () => new Response("{}", { status: 404 }));
    await assert.rejects(
        utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 1),
        /stored reply could not be read: conversation fetch status 404/u
    );
});

test("a stored ChatGPT turn is read along its current branch and ends only when the site says so", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    assert.deepEqual(utilities.chatgptReplyFromConversation(storedConversation(true)), {
        text: CHATGPT_STORED_REPLY,
        finished: true,
        promptText: CHATGPT_PROMPT,
        promptId: "prompt"
    });
    assert.deepEqual(utilities.chatgptReplyFromConversation(storedConversation(false)), {
        text: CHATGPT_STORED_REPLY,
        finished: false,
        promptText: CHATGPT_PROMPT,
        promptId: "prompt"
    });
    assert.equal(utilities.chatgptReplyFromConversation({ current_node: null, mapping: {} }), null);
});

test("ChatGPT stored reply progress is written on fd 3, separate from stdout/stderr", async (t) => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const directory = temporaryDirectory(t, "autodev-chatgpt-progress-");
    const file = resolve(directory, "progress");
    const fd = openSync(file, "w");
    const saved = process.env.OPENCLI_PROGRESS_FD;
    let storedReads = 0;
    process.env.OPENCLI_PROGRESS_FD = String(fd);
    try {
        const chat = chatgptChat(CHATGPT_SHOWN_REPLY, () => Response.json(storedConversation(++storedReads > 2)));
        const reply = await utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 30);
        assert.equal(reply.response, CHATGPT_STORED_REPLY);
    } finally {
        if (saved === undefined) delete process.env.OPENCLI_PROGRESS_FD;
        else process.env.OPENCLI_PROGRESS_FD = saved;
        closeSync(fd);
    }
    const records = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { text: string; url: string });
    assert.deepEqual(records, [
        {
            text: CHATGPT_STORED_REPLY,
            url: `https://chatgpt.com/c/${CHATGPT_CHAT_ID}`
        }
    ]);
});

test("ChatGPT publishes changing stored text while generation is still active", async (t) => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const directory = temporaryDirectory(t, "autodev-chatgpt-live-");
    const file = resolve(directory, "progress");
    const fd = openSync(file, "w");
    const saved = process.env.OPENCLI_PROGRESS_FD;
    let reads = 0;
    let activeReads = 0;
    process.env.OPENCLI_PROGRESS_FD = String(fd);
    try {
        const chat = chatgptChat(
            "",
            () => {
                reads += 1;
                const reply = reads === 1 ? "Working.\n" : reads === 2 ? "Working.\nStill working.\n" : "Working.\nStill working.\nDone.";
                return Response.json(storedConversation(reads >= 3, reply));
            },
            () => {
                activeReads += 1;
                return true;
            }
        );
        const reply = await utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 5);
        assert.equal(reply.response, "Working.\nStill working.\nDone.");
        assert.ok(activeReads >= 3, "generation was active on every stored read");
        assert.equal(reads, 3, "partial records were read before end_turn");
    } finally {
        if (saved === undefined) delete process.env.OPENCLI_PROGRESS_FD;
        else process.env.OPENCLI_PROGRESS_FD = saved;
        closeSync(fd);
    }
    const records = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { text: string; url: string });
    assert.deepEqual(
        records.map((record) => record.text),
        ["Working.", "Working.\nStill working.", "Working.\nStill working.\nDone."]
    );
});

test("a repeated ChatGPT prompt waits for a new stored user node", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    let reads = 0;
    const chat = chatgptChat("Repeated", () => {
        reads += 1;
        // The previous completed reply has exactly the same user prompt.
        return Response.json(
            reads === 1
                ? storedConversation(true, "Stale reply", CHATGPT_PROMPT, "old-prompt")
                : storedConversation(true, "New reply", CHATGPT_PROMPT, "new-prompt")
        );
    });
    const reply = await utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 2, { baselinePromptId: "old-prompt" });
    assert.equal(reply.response, "New reply");
    assert.equal(reads, 2, "the completed previous turn must be ignored");
});

test("ChatGPT ignores a known previous stored node while the new turn is generating", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const originalNow = Date.now;
    let now = 0;
    let reads = 0;
    Date.now = () => now;
    try {
        const chat = chatgptChat(
            "",
            () => {
                reads += 1;
                return Response.json(
                    reads <= 8
                        ? storedConversation(true, "Previous answer", "Previous prompt", "old-prompt")
                        : storedConversation(true, "New answer", CHATGPT_PROMPT, "new-prompt")
                );
            },
            () => reads < 8
        );
        chat.page.sleep = async () => {
            now += 2000;
        };
        const result = await utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 120, { baselinePromptId: "old-prompt" });
        assert.equal(result.response, "New answer");
        assert.equal(reads, 9, "never accept or reject the known old reply while the submitted turn is generating");
    } finally {
        Date.now = originalNow;
    }
});

test("ChatGPT still refuses an unchanged baseline once generation has stopped", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const originalNow = Date.now;
    let now = 0;
    Date.now = () => now;
    try {
        const chat = chatgptChat(
            "",
            () => Response.json(storedConversation(true, "Previous answer", CHATGPT_PROMPT, "old-prompt")),
            () => now <= 20_000
        );
        chat.page.sleep = async () => {
            now += 2000;
        };
        await assert.rejects(
            utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 120, { baselinePromptId: "old-prompt" }),
            /stored prompt id did not advance/u
        );
        assert.equal(now, 34_000, "the existing 12-second grace starts only once generation stops");
    } finally {
        Date.now = originalNow;
    }
});

test("the ChatGPT send baseline reads the last persisted user-message ID", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const chat = chatgptChat("", () => Response.json(storedConversation(true, "Prior answer", CHATGPT_PROMPT, "prior-user")));
    assert.equal(await utilities.getChatGPTStoredPromptId(chat.page), "prior-user");
});

test("ChatGPT waits 12 seconds after generation stops before accepting partial text", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const originalNow = Date.now;
    let now = 0;
    let polls = 0;
    Date.now = () => now;
    try {
        const chat = chatgptChat(
            "",
            () => Response.json(storedConversation(false, "Partial.")),
            () => ++polls === 1
        );
        chat.page.sleep = async () => {
            now += 2000;
        };
        const result = await utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 180);
        assert.equal(result.response, "Partial.");
        assert.equal(polls, 7, "fallback waits 12 seconds after generation stops");
    } finally {
        Date.now = originalNow;
    }
});

test("ChatGPT starts an unreadable-storage grace period only after generation stops", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const originalNow = Date.now;
    let now = 0;
    let reads = 0;
    Date.now = () => now;
    try {
        const chat = chatgptChat(
            "",
            () => {
                reads += 1;
                return reads <= 2 ? new Response("pending persistence", { status: 404 }) : Response.json(storedConversation(true, "New answer."));
            },
            () => reads === 0
        );
        chat.page.sleep = async () => {
            now += 20_000;
        };
        const result = await utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 180);
        assert.equal(result.response, "New answer.");
        assert.equal(reads, 3);
    } finally {
        Date.now = originalNow;
    }
});

test("missing conversation IDs fail clearly after a bounded wait", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const originalNow = Date.now;
    let now = 0;
    Date.now = () => now;
    try {
        const chat = chatgptChat(
            "",
            () => Response.json(storedConversation(true)),
            () => true,
            () => "https://chatgpt.com/"
        );
        chat.page.sleep = async () => {
            now += 2000;
        };
        await assert.rejects(utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 120), /did not create a conversation URL/u);
        assert.equal(now, 12_000);
    } finally {
        Date.now = originalNow;
    }
});

test("wrong stored prompts fail in 12 seconds despite an active stop button", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const originalNow = Date.now;
    let now = 0;
    Date.now = () => now;
    try {
        const chat = chatgptChat(
            "",
            () => Response.json(storedConversation(true, "Wrong answer.", CHATGPT_PROMPT + " extra")),
            () => true
        );
        chat.page.sleep = async () => {
            now += 2000;
        };
        await assert.rejects(utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 120), /different prompt or turn/u);
        assert.ok(now <= 14_000);
    } finally {
        Date.now = originalNow;
    }
});

test("ChatGPT rejects a finished stored answer from another conversation", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const otherChat = "00000000-1111-2222-3333-444444444444";
    const chat = chatgptChat(
        "Done",
        () => Response.json(storedConversation(true)),
        () => false,
        () => "https://chatgpt.com/c/" + otherChat
    );
    await assert.rejects(
        utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 2, {
            expectedConversationId: CHATGPT_CHAT_ID
        }),
        /navigated away from the submitted conversation/u
    );
});

test("an incomplete stored answer times out rather than becoming an unreadable-reply error", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const chat = chatgptChat(
        "Still writing",
        () => Response.json(storedConversation(false)),
        () => true
    );
    await assert.rejects(
        utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 0.1),
        (error: unknown) => error instanceof Error && /timed out|timeout/iu.test(error.message)
    );
});

test("literal Markdown space entities at the start of two-space continuation lines match only the submitted indentation", async () => {
    const adapter = await chatgptAdapter();
    assert.ok(adapter, "the patched OpenCLI adapter must be installed");
    const { chatgptStoredPromptMatches, chatgptStoredPromptMismatch } = adapter;
    const prompt = "- Inspect source, tests, documentation,\n  and data flow.\n- Report *only* the result.";
    // The real explorer probe persisted nine exactly two-space continuation
    // lines with its first space encoded as &#x20; and 40 markup escapes.
    const stored = "\\- Inspect source, tests, documentation,\n&#x20; and data flow.\n\\- Report \\*only\\* the result.";
    assert.equal(chatgptStoredPromptMismatch(stored, prompt), null);
    assert.equal(chatgptStoredPromptMatches(stored.replace("data flow", "other data"), prompt), false);
    assert.equal(chatgptStoredPromptMatches("a&#x20; b", "a  b"), false);
    assert.equal(chatgptStoredPromptMatches("line\n&#x20;one", "line\n one"), false);
    assert.equal(chatgptStoredPromptMatches("line\n&#32; two", "line\n  two"), false);
    assert.equal(chatgptStoredPromptMatches("line\n&#x20; two", "line\n&#x20; two"), true);
    assert.equal(chatgptStoredPromptMatches("line\n&amp;#x20; two", "line\n  two"), false);
});

test("the completed stored reply after an indented continuation line is accepted only for the new prompt node", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const prompt = "- First line\n  continuation\nReply exactly AUTHORIZED_PROBE_OK.";
    const stored = "\\- First line\n&#x20; continuation\nReply exactly AUTHORIZED_PROBE_OK.";
    const chat = chatgptChat(
        "AUTHORIZED_PROBE_OK",
        () => Response.json(storedConversation(true, "AUTHORIZED_PROBE_OK", stored, "new-probe-prompt")),
        () => false
    );
    const result = await utilities.waitForChatGPTResponse(chat.page, prompt, 2, {
        expectedConversationId: CHATGPT_CHAT_ID,
        baselinePromptId: "old-probe-prompt"
    });
    assert.equal(result.response, "AUTHORIZED_PROBE_OK");
});

test("the stored reply must belong to the submitted prompt", async () => {
    const utilities = await chatgptReplyUtilities();
    assert.ok(utilities, "the patched OpenCLI adapter must be installed");
    const chat = chatgptChat(
        "Wrong reply",
        () => Response.json(storedConversation(true, "Wrong reply", "A different prompt")),
        () => true
    );
    await assert.rejects(
        utilities.waitForChatGPTResponse(chat.page, CHATGPT_PROMPT, 0.1),
        /different prompt or turn \(stored prompt text differs \(stored_length=\d+, submitted_length=\d+, stored_offset=\d+, submitted_offset=\d+\)\)/u
    );
});

test("every name a patched OpenCLI module uses is defined", () => {
    // The 2.2.0 patch used CHATGPT_STABLE_SECONDS and EmptyResultError without
    // defining or importing them. Both modules still loaded; only the calls
    // that reached those lines failed.
    const repositoryFile = (file: string) => readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), "utf8");
    const version = pinnedOpencliVersion(repositoryFile("runtime/package.json"));
    assert.ok(version, "the Runtime pins an exact OpenCLI version");
    const modules = Array.from(repositoryFile(opencliPatchFileName(version)).matchAll(/^\+\+\+ b\/(.+\.js)$/gmu), (match) => match[1]!);
    assert.ok(modules.length > 0);
    const linter = new Linter();
    const undefinedNames = modules.flatMap((file) =>
        linter
            .verify(
                repositoryFile(`runtime/node_modules/@jackwener/opencli/${file}`),
                { languageOptions: { globals: { ...globals.browser, ...globals.node, ...globals.webextensions } }, rules: { "no-undef": "error" } },
                { filename: file, allowInlineConfig: false }
            )
            .map(({ line, message }) => `${file}:${line} ${message}`)
    );
    assert.deepEqual(undefinedNames, []);
});

test("the pnpm lock references the exact OpenCLI patch SHA256 in all three locations", () => {
    const repositoryFile = (file: string) => readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)));
    const version = pinnedOpencliVersion(repositoryFile("runtime/package.json").toString("utf8"));
    assert.ok(version, "the Runtime pins an exact OpenCLI version");
    const lock = repositoryFile("pnpm-lock.yaml").toString("utf8");
    const digest = createHash("sha256")
        .update(repositoryFile(opencliPatchFileName(version)))
        .digest("hex");
    assert.ok(lock.includes(`'${opencliPatchKey(version)}': ${digest}`), "the patchedDependencies entry must match the patch bytes");
    const importerHash = new RegExp(String.raw`${RegExp.escape(`${version}(patch_hash=`)}([0-9a-f]{64})\)`, "gu");
    const importerHashes = Array.from(lock.matchAll(importerHash), (match) => match[1]);
    assert.deepEqual(importerHashes, [digest, digest]);
});

test("a Gemini reply keeps the line breaks the page shows inside a paragraph", async () => {
    // Gemini's reply panel is `white-space: pre-wrap`: a tool call's script is
    // a paragraph whose line breaks show on screen. Reading it as collapsed
    // whitespace put every script of session 01a1e592-6349-73a2-8d2f-3d8bea217417
    // on one line, so `// @exec: {...}` swallowed the script after it.
    const utilities = await geminiModule<GeminiReplyUtilities>("utils.js");
    if (utilities === null) return;
    const browser = await headlessChromium();
    if (browser === null) return;
    const script =
        '<tool_call name="exec">\n// @exec: {"yield_time_ms": 330000}\nconst r = await tools.exec_command({\n  cmd: "pnpm test:unit"\n});\ntext(r.output);\n</tool_call>';
    try {
        const page = await browser.newPage();
        await page.setContent(`<!doctype html><html><body><chat-window>
      <div class="conversation-container">
        <user-query><div class="query-text"><p class="query-text-line">Run the tests.</p></div></user-query>
        <model-response><div class="model-response-text"><div class="markdown" style="white-space: pre-wrap"><p></p></div></div></model-response>
      </div>
    </chat-window></body></html>`);
        await page.$eval(
            ".markdown p",
            (paragraph, text) => {
                paragraph.textContent = text;
            },
            script
        );
        const snapshot = (await page.evaluate(utilities.__test__.readGeminiSnapshotScript())) as GeminiSnapshot;
        assert.deepEqual(snapshot.turns, [
            { Role: "User", Text: "Run the tests." },
            { Role: "Assistant", Text: script }
        ]);
    } finally {
        await browser.close();
    }
});

/**
The ChatGPT turn journal AutoDev's enrolled-tab continuation observes.
*/
interface ChatGPTTurnUtilities {
    isGenerating: (page: unknown) => Promise<boolean>;
    getChatGPTTurnState: (page: unknown) => Promise<{
        host: string;
        conversationId: string | null;
        lastRole: string | null;
        lastAssistantFinal: boolean;
        lastUserPromptId: string | null;
        composerReady: boolean;
        composerHasDraft: boolean;
        generating: boolean;
        journal: {
            generating: boolean;
            generations: number;
            generationStartedAt: number | null;
            generationEndedAt: number | null;
            stopActivatedAt: number | null;
            humanInputAt: number | null;
        };
    }>;
    setChatGPTAutomatedInput: (page: unknown, isAutomated: boolean) => Promise<boolean>;
}

test("the ChatGPT turn journal sees a rendered stop control, never its collapsed copy, and keeps automated typing apart", async () => {
    const utilities = (await chatgptAdapter()) as unknown as ChatGPTTurnUtilities | null;
    if (utilities === null) return;
    const browser = await headlessChromium();
    if (browser === null) return;
    try {
        const page = await browser.newPage();
        const conversation = "6b119978-6f5c-83e8-950b-a11aa23bc2a2";
        // Served locally: nothing reaches chatgpt.com.
        await page.route("https://chatgpt.com/**", (route) =>
            route.fulfill({
                contentType: "text/html",
                body: `<!doctype html><html><body><main>
        <div data-chatgpt-search-unit-key="t1:user" data-accepted-prompt-id="prompt-1">Name a fruit.</div>
        <div id="answer" data-chatgpt-search-unit-key="t1:assistant" data-final-response="true">Apple.</div>
      </main>
      <form data-chatgpt-composer>
        <div id="prompt-textarea" contenteditable="true"></div>
        <button id="stop" type="button" aria-label="Stop" style="width:0;height:0;padding:0;border:0"></button>
      </form></body></html>`
            })
        );
        await page.goto(`https://chatgpt.com/c/${conversation}`);
        const adapterPage = { evaluate: (script: string) => page.evaluate(script) };
        const settle = () => page.waitForTimeout(250);

        assert.equal(await utilities.isGenerating(adapterPage), false);
        assert.partialDeepStrictEqual(await utilities.getChatGPTTurnState(adapterPage), {
            host: "chatgpt.com",
            conversationId: conversation,
            lastRole: "assistant",
            lastAssistantFinal: true,
            lastUserPromptId: "prompt-1",
            composerReady: true,
            composerHasDraft: false,
            generating: false,
            journal: { generating: false, generations: 0, stopActivatedAt: null }
        });

        // A turn starts: the composer renders its stop control.
        await page.evaluate(`(() => {
      document.querySelector("main").insertAdjacentHTML("beforeend",
        '<div data-chatgpt-search-unit-key="t2:user" data-accepted-prompt-id="prompt-2">Name an animal.</div>' +
        '<div id="streaming" data-chatgpt-search-unit-key="t2:assistant">Ca</div>');
      document.getElementById("stop").setAttribute("style", "width:24px;height:24px");
    })()`);
        await settle();
        assert.equal(await utilities.isGenerating(adapterPage), true);
        const generating = await utilities.getChatGPTTurnState(adapterPage);
        assert.partialDeepStrictEqual(generating, {
            generating: true,
            lastUserPromptId: "prompt-2",
            lastAssistantFinal: false,
            journal: { generating: true, generations: 1 }
        });

        // The human stops it; the site marks the partial answer final.
        await page.click("#stop");
        await page.evaluate(`(() => {
      document.getElementById("stop").setAttribute("style", "width:0;height:0;padding:0;border:0");
      document.getElementById("streaming").setAttribute("data-final-response", "true");
    })()`);
        await settle();
        const stopped = await utilities.getChatGPTTurnState(adapterPage);
        assert.equal(stopped.generating, false);
        assert.equal(stopped.journal.generating, false);
        assert.ok(
            stopped.journal.stopActivatedAt !== null &&
                stopped.journal.generationStartedAt !== null &&
                stopped.journal.stopActivatedAt >= stopped.journal.generationStartedAt
        );
        assert.ok(stopped.journal.generationEndedAt !== null);

        // Automated typing is not human steering; the human's is.
        assert.equal(await utilities.setChatGPTAutomatedInput(adapterPage, true), true);
        await page.click("#prompt-textarea");
        await page.keyboard.type("continue");
        assert.equal((await utilities.getChatGPTTurnState(adapterPage)).journal.humanInputAt, null);
        assert.equal(await utilities.setChatGPTAutomatedInput(adapterPage, false), true);
        await page.keyboard.type(" please");
        const human = await utilities.getChatGPTTurnState(adapterPage);
        assert.equal(human.composerHasDraft, true);
        assert.ok(human.journal.humanInputAt !== null);
    } finally {
        await browser.close();
    }
});
