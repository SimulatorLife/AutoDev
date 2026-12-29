import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { serviceEndpointUrl } from "@simulatorlife/autodev-core";
import {
    createOpencliHealthServer,
    OpencliPassiveDiscoveryUnavailableError,
    processRunner,
    resolveOpencliProxyListener,
    routedSiteTabs
} from "@simulatorlife/autodev-runtime/providers/opencli";
import {
    CHATGPT_MODELS,
    geminiConversationId,
    geminiModelLimit,
    isGeminiModelSelectionFailure,
    isGeminiThinkingSelectionFailure,
    OpencliCommandError,
    opencliOperatorAction,
    parseOpencliOutput,
    replyFromRow
} from "@simulatorlife/autodev-runtime/providers/opencli-turn";
import { ROUTES } from "@simulatorlife/autodev-runtime/router/routing-state";

test("OpenCLI listener configuration uses strict typed ports and hosts", () => {
    assert.deepEqual(resolveOpencliProxyListener({}), { host: "127.0.0.1", port: 4004 });
    assert.deepEqual(resolveOpencliProxyListener({ OPENCLI_PROXY_PORT: "", OPENCLI_PROXY_HOST: "" }), {
        host: "127.0.0.1",
        port: 4004
    });

    const ipv6 = resolveOpencliProxyListener({ OPENCLI_PROXY_PORT: "4005", OPENCLI_PROXY_HOST: "[::1]" });
    assert.equal(ipv6.host, "::1");
    assert.equal(serviceEndpointUrl(ipv6.host, ipv6.port, "/health"), "http://[::1]:4005/health");

    for (const port of ["4100abc", "0x0fa4", "+4004", "4004.0", "0", "65536"]) {
        assert.throws(() => resolveOpencliProxyListener({ OPENCLI_PROXY_PORT: port }), RangeError, port);
    }
    for (const host of ["http://127.0.0.1", "127.0.0.1:4004", "[::1", "bad host"]) {
        assert.throws(() => resolveOpencliProxyListener({ OPENCLI_PROXY_HOST: host }), RangeError, host);
    }
});

test("opencli health server reports liveliness, browser errors, and discovered models without /v1/responses", async () => {
    let isBrowserReady = true;
    const health = createOpencliHealthServer({
        browserHealth: () => (isBrowserReady ? { ready: true, error: null } : { ready: false, error: "Browser Bridge not connected" }),
        run: async ({ args }) => {
            if (args[0] === "gemini" && args[1] === "models") {
                return [{ model: "3.1-pro" }, { model: "3.1-flash" }];
            }
            return [];
        }
    });
    const server = createServer((request, response) => {
        void health.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
        const port = (server.address() as AddressInfo).port;
        const liveOk = await fetch(`http://127.0.0.1:${port}/health/liveliness`);
        assert.equal(liveOk.status, 200);

        const modelsResp = await fetch(`http://127.0.0.1:${port}/v1/models`);
        assert.equal(modelsResp.status, 200);
        const modelsJson = (await modelsResp.json()) as {
            data: { id: string }[];
        };
        assert.ok(modelsJson.data.every((entry) => entry.id !== "opencli-gemini-3.1-pro"));
        assert.ok(modelsJson.data.some((entry) => entry.id === "opencli-chatgpt-balanced"));

        isBrowserReady = false;
        const liveFail = await fetch(`http://127.0.0.1:${port}/health/liveliness`);
        assert.equal(liveFail.status, 503);

        const responsesResp = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
            method: "POST",
            body: "{}"
        });
        assert.equal(responsesResp.status, 404);
    } finally {
        server.close();
    }
});

test("Gemini discovery requires an authenticated explicit check; passive reads never acquire a slot", async () => {
    const requests: string[][] = [];
    let isAvailable = true;
    const token = "fixture-model-discovery-token";
    const health = createOpencliHealthServer({
        roleTurnToken: token,
        run: async ({ args }) => {
            requests.push([...args]);
            if (!isAvailable) throw new OpencliCommandError("Sign in", "AUTH_REQUIRED", 1);
            return [{ model: "3.1-pro" }];
        }
    });
    const server = createServer((request, response) => {
        void health.handle(request, response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
        const port = (server.address() as AddressInfo).port;
        const url = `http://127.0.0.1:${port}/v1/models?provider=opencli-gemini`;
        const check = () => fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}` } });
        assert.equal((await fetch(url)).status, 503);
        assert.equal((await fetch(url, { method: "POST" })).status, 401);
        assert.equal(requests.length, 0);
        const refreshed = await check();
        assert.equal(refreshed.status, 200);
        assert.deepEqual(
            ((await refreshed.json()) as { data: { id: string }[] }).data.map((entry) => entry.id),
            ["opencli-gemini-3.1-pro"]
        );
        assert.equal((await fetch(url)).status, 200);
        assert.equal(requests.length, 1);
        isAvailable = false;
        assert.equal((await check()).status, 401);
        assert.equal((await fetch(url)).status, 503);
        assert.equal(requests.length, 2);
        assert.deepEqual(requests[0], ["gemini", "models", "-f", "json"]);
    } finally {
        await health.close();
        server.close();
    }
});

test("the process runner refuses passive discovery before touching the bridge", async () => {
    let calls = 0;
    const run = processRunner(
        () => ({ command: "opencli", args: [] }),
        { chatgpt: 1, gemini: 1 },
        new Set(),
        async () => {
            calls += 1;
            return { state: "not_connected", detail: "not connected" };
        }
    );
    await assert.rejects(
        run({ args: ["gemini", "models"], signal: AbortSignal.timeout(1000), existingPageOnly: true }),
        OpencliPassiveDiscoveryUnavailableError
    );
    assert.equal(calls, 0);
});

test("routedSiteTabs derive from ROUTES", () => {
    const tabs = routedSiteTabs(ROUTES);
    assert.ok(tabs.chatgpt >= 1);
    assert.ok(tabs.gemini >= 1);
});

test("operator-action failures preserve native errors and never trigger model-selection fallback", () => {
    const missingComposer = "ChatGPT model selection requires a logged-in ChatGPT session with a visible composer.";
    assert.throws(
        () => parseOpencliOutput(JSON.stringify({ ok: false, error: { code: "COMMAND_EXEC", message: missingComposer } }), 1),
        (error: unknown) =>
            error instanceof OpencliCommandError &&
            error.code === "COMMAND_EXEC" &&
            error.message.startsWith(missingComposer) &&
            error.message.includes("confirm the composer is visible")
    );
    for (const error of [
        new OpencliCommandError("Gemini model selection: human verification required", "COMMAND_EXEC", 1),
        new OpencliCommandError("Could not select thinking level", "AUTH_REQUIRED", 1)
    ]) {
        assert.ok(opencliOperatorAction(error));
        assert.equal(isGeminiModelSelectionFailure(error), false);
        assert.equal(isGeminiThinkingSelectionFailure(error), false);
    }
    assert.equal(opencliOperatorAction(new OpencliCommandError("Socket closed", "COMMAND_EXEC", 1)), null);
    assert.throws(
        () =>
            parseOpencliOutput(
                JSON.stringify({
                    ok: false,
                    error: { code: "command_result_unknown", message: "Command result unknown", outcome: "unknown" }
                }),
                1
            ),
        (error: unknown) => error instanceof OpencliCommandError && error.settled === false && error.settlementReason === "cleanup_unverified"
    );
    assert.equal(isGeminiModelSelectionFailure(new OpencliCommandError("Gemini model selection failed", "COMMAND_EXEC", 1)), true);
    assert.equal(isGeminiThinkingSelectionFailure(new OpencliCommandError("Could not select thinking level", "COMMAND_EXEC", 1)), true);
});

test("opencli output parsing, conversation id extraction, and limit helpers behave deterministically", () => {
    assert.deepEqual(parseOpencliOutput('{"ok":true,"data":[{"response":"hello"}]}', 0), [{ response: "hello" }]);
    assert.throws(
        () => parseOpencliOutput('{"ok":false,"error":{"code":"AUTH_REQUIRED","message":"Sign in"}}', 1),
        (error: unknown) => error instanceof OpencliCommandError && error.code === "AUTH_REQUIRED"
    );
    assert.deepEqual(replyFromRow({ response: "done", conversationId: "conv-1" }), { response: "done", conversationId: "conv-1" });
    assert.equal(geminiConversationId("https://gemini.google.com/app/abc123def"), "abc123def");
    assert.ok(CHATGPT_MODELS.includes("balanced"));
    const limited = geminiModelLimit(
        new OpencliCommandError('Gemini model "3.1-pro" is out of usage: Limit resets Nov 9, 9:26 PM', "MODEL_LIMIT", 1),
        Date.UTC(2026, 10, 1, 12, 0, 0)
    );
    assert.ok(limited);
    assert.match(limited.message, /Gemini usage limit reached for 3\.1-pro/u);
    assert.equal(typeof processRunner, "function");
});
