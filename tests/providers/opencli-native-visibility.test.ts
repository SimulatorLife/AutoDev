import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const require = createRequire(new URL("../../runtime/package.json", import.meta.url));
const packageRoot = resolve(dirname(require.resolve("@jackwener/opencli")), "../..");
const moduleUrl = (file: string): string => pathToFileURL(resolve(packageRoot, file)).href;

type NativeVisibilityError = Error & { readonly code: string };
type NativeVisibilityErrorConstructor = new () => NativeVisibilityError;

interface ChatgptSendAdapter {
    sendChatGPTMessage: (page: unknown, prompt: string, route: string) => Promise<unknown>;
}

async function loadVisibilityAdapters(): Promise<{
    NativeInputVisibilityError: NativeVisibilityErrorConstructor;
    send: ChatgptSendAdapter["sendChatGPTMessage"];
    ask: (page: unknown, kwargs: Record<string, unknown>) => Promise<unknown>;
}> {
    const guard = (await import(moduleUrl("dist/src/browser/base-page.js"))) as {
        NativeInputVisibilityError: NativeVisibilityErrorConstructor;
    };
    const utilities = (await import(moduleUrl("clis/chatgpt/utils.js"))) as ChatgptSendAdapter;
    const { askCommand } = (await import(moduleUrl("clis/chatgpt/ask.js"))) as {
        askCommand: { func: (page: unknown, kwargs: Record<string, unknown>) => Promise<unknown> };
    };
    return { NativeInputVisibilityError: guard.NativeInputVisibilityError, send: utilities.sendChatGPTMessage, ask: askCommand.func };
}

function assertErrorCode(code: string): (error: unknown) => boolean {
    return (error) => {
        assert.ok(error instanceof Error);
        assert.equal((error as NativeVisibilityError).code, code);
        return true;
    };
}

test("the native visibility guard and the ChatGPT pre-submit boundary preserve typed refusal evidence", async () => {
    const { NativeInputVisibilityError, send, ask } = await loadVisibilityAdapters();
    const hidden = new NativeInputVisibilityError();
    assert.equal(hidden.code, "native_input_hidden");

    let evaluations = 0;
    let nativeDispatches = 0;
    const page = {
        async evaluate(script: string): Promise<unknown> {
            evaluations++;
            assert.ok(!script.includes("button.click();"), "no submission evaluation can follow the refused native input");
            if (script.includes("ready: true")) return { ready: true, x: 1, y: 2 };
            return true;
        },
        nativeClick: async (): Promise<never> => {
            nativeDispatches++;
            throw hidden;
        },
        nativeType: async (): Promise<void> => {
            assert.fail("typing must not follow a refused native click");
        },
        wait: async (): Promise<void> => {}
    };
    await assert.rejects(send(page, "synthetic prompt", "/new"), assertErrorCode("PRE_SUBMIT_NATIVE_INPUT_HIDDEN"));
    assert.equal(nativeDispatches, 1);
    assert.equal(evaluations, 2);

    // Target/model/app preparation also occurs before any possible submission.
    await assert.rejects(
        ask(
            {
                goto: async () => {
                    throw hidden;
                }
            },
            { prompt: "synthetic prompt", new: true, wait: false, timeout: 1 }
        ),
        assertErrorCode("PRE_SUBMIT_NATIVE_INPUT_HIDDEN")
    );
});

test("visibility lost after composer focus still proves the native typing refusal was pre-submit", async () => {
    const { NativeInputVisibilityError, send } = await loadVisibilityAdapters();
    let evaluations = 0;
    const page = {
        async evaluate(script: string): Promise<unknown> {
            evaluations++;
            assert.ok(!script.includes("button.click();"));
            return script.includes("ready: true") ? { ready: true, x: 1, y: 2 } : true;
        },
        nativeClick: async (): Promise<void> => {},
        nativeType: async (): Promise<never> => {
            throw new NativeInputVisibilityError();
        },
        wait: async (): Promise<void> => {}
    };
    await assert.rejects(send(page, "synthetic prompt", "/new"), assertErrorCode("PRE_SUBMIT_NATIVE_INPUT_HIDDEN"));
    assert.equal(evaluations, 3);
});

test("a failure from the submission evaluation does not inherit a pre-submit receipt", async () => {
    const { NativeInputVisibilityError, send } = await loadVisibilityAdapters();
    let submissionAttempts = 0;
    const page = {
        async evaluate(script: string): Promise<unknown> {
            if (script.includes("button.click();")) {
                submissionAttempts++;
                throw new NativeInputVisibilityError();
            }
            if (script.includes("ready: true")) return { ready: true, x: 1, y: 2 };
            return true;
        },
        nativeType: async (): Promise<void> => {},
        wait: async (): Promise<void> => {}
    };
    await assert.rejects(send(page, "synthetic prompt", "/new"), assertErrorCode("command_result_unknown"));
    assert.equal(submissionAttempts, 1);
});
