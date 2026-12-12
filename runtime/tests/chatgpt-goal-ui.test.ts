import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
    createGoalContinuationPermits,
    createGoalProbePermits,
    GOAL_CONTINUE_BRIDGE_TOOL,
    GOAL_UI_CLAIM_TOOL,
    GOAL_UI_HTML,
    GOAL_UI_URI
} from "../src/mcp/chatgpt-goal-ui.ts";
import { createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";

function createHostFixture() {
    type Message = Record<string, unknown>;
    let now = 0;
    let timerId = 0;
    const timers = new Map<number, { at: number; callback: () => void }>();
    const script = /<script>([\s\S]*?)<\/script>/u.exec(GOAL_UI_HTML)?.[1];
    assert.ok(script);
    const messages: Message[] = [];
    const extensionMessages: Array<{ extensionId: string; message: Message }> = [];
    const elementText = (id: string) => new RegExp(`id="${id}"[^>]*>([^<]*)<`, "u").exec(GOAL_UI_HTML)?.[1] ?? "";
    const heading = { textContent: elementText("heading") };
    const summary = { textContent: elementText("summary") };
    const status = { textContent: elementText("status") };
    let clickHandler: ((event: { isTrusted: boolean }) => void) | undefined;
    let messageHandler: ((event: { source: unknown; data: Message }) => void) | undefined;
    let globalsHandler: (() => void) | undefined;
    const button = {
        disabled: true,
        hidden: false,
        textContent: elementText("send"),
        addEventListener(name: string, handler: (event: { isTrusted: boolean }) => void) {
            assert.equal(name, "click");
            clickHandler = handler;
        }
    };
    const parent = {
        postMessage(message: Message, targetOrigin: string) {
            assert.equal(targetOrigin, "*");
            messages.push(structuredClone(message));
        }
    };
    const window = {
        openai: undefined as { toolOutput: unknown; toolResponseMetadata?: unknown } | undefined,
        chrome: {
            runtime: {
                sendMessage(extensionId: string, message: Message, callback: (receipt: Message) => void) {
                    extensionMessages.push({ extensionId, message: structuredClone(message) });
                    callback({ accepted: true });
                }
            }
        },
        addEventListener(name: string, handler: (event: { source: unknown; data: Message }) => void) {
            if (name === "message") messageHandler = handler;
            else if (name === "openai:set_globals") globalsHandler = () => handler({ source: parent, data: {} });
            else assert.equal(name, "pagehide");
        }
    };
    runInNewContext(script, {
        parent,
        window,
        Date: { now: () => now, parse: Date.parse },
        setTimeout(callback: () => void, delay: number) {
            const id = ++timerId;
            timers.set(id, { at: now + delay, callback });
            return id;
        },
        clearTimeout(id: number) {
            timers.delete(id);
        },
        document: {
            getElementById(id: string) {
                if (id === "heading") return heading;
                if (id === "summary") return summary;
                if (id === "send") return button;
                return status;
            }
        }
    });
    return {
        heading,
        summary,
        button,
        status,
        messages,
        extensionMessages,
        advance(ms: number, shouldRunTimers = true) {
            now += ms;
            if (!shouldRunTimers) return;
            for (const [id, timer] of timers) {
                if (timer.at > now) continue;
                timers.delete(id);
                timer.callback();
            }
        },
        receive(data: Message, source: unknown = parent) {
            assert.ok(messageHandler);
            messageHandler({ source, data: { jsonrpc: "2.0", ...data } });
        },
        setGlobals(toolOutput: unknown, toolResponseMetadata?: unknown) {
            window.openai = { toolOutput, toolResponseMetadata };
            assert.ok(globalsHandler);
            globalsHandler();
        },
        click(isTrusted = true) {
            assert.ok(clickHandler);
            clickHandler({ isTrusted });
        }
    };
}

const initialized = { id: 1, result: { protocolVersion: "2026-01-26" } };
const renderReady = {
    method: "ui/notifications/tool-result",
    params: { structuredContent: { probeReady: true } }
};

test("pending goal sends only its private matching proof to the pinned browser extension; teardown stops retries", () => {
    const host = createHostFixture();
    host.receive(initialized);
    const expiresAt = new Date(60_000).toISOString();
    const enrollmentId = "a1c355b2-e13b-4f35-9de0-ac7c521a12ac";
    const token = "f".repeat(64);
    const extensionId = "a".repeat(32);
    const structuredContent = { status: "enrollment_pending", enrollment: { state: "awaiting_identity", enrollmentId, expiresAt } };
    const proof = { enrollmentId, token, extensionId, expiresAt };
    const notify = (meta: unknown, source?: unknown) =>
        host.receive(
            {
                method: "ui/notifications/tool-result",
                params: { structuredContent, _meta: meta }
            },
            source
        );
    notify({ autodevEnrollmentProof: proof }, {});
    notify({ autodevEnrollmentProof: { ...proof, enrollmentId: "other" } });
    assert.equal(host.extensionMessages.length, 0);
    notify({ autodevEnrollmentProof: proof });
    assert.deepEqual(host.extensionMessages, [{ extensionId, message: { type: "autodev-enrollment-proof-v1", token, expiresAt } }]);
    assert.equal(host.button.hidden, true);
    host.click();
    host.advance(5000);
    assert.equal(host.extensionMessages.length, 2);
    assert.equal(host.messages.filter((message) => message.method === "ui/message" || message.method === "tools/call").length, 0);
    assert.equal(JSON.stringify(host.messages).includes(token), false);
    host.receive({ method: "ui/resource-teardown", id: 42 });
    host.advance(60_000);
    notify({ autodevEnrollmentProof: proof });
    assert.equal(host.extensionMessages.length, 2);
});

test("pending enrollment widget recovers private proof after the bridge reconnects without another goal request", () => {
    const host = createHostFixture();
    host.receive({ id: 1, result: { protocolVersion: "2026-01-26", hostCapabilities: { serverTools: {} } } });
    const enrollmentId = "a1c355b2-e13b-4f35-9de0-ac7c521a12ac";
    const expiresAt = new Date(60_000).toISOString();
    const enrollment = { state: "awaiting_identity", enrollmentId, expiresAt };
    const proof = { enrollmentId, expiresAt, token: "e".repeat(64), extensionId: "a".repeat(32) };
    host.receive({ method: "ui/notifications/tool-result", params: { structuredContent: { status: "enrollment_pending", enrollment } } });
    assert.equal(host.extensionMessages.length, 0);
    host.advance(10_000);
    assert.deepEqual(host.messages.at(-1)?.params, { name: "workspace__get_goal", arguments: { enrollmentProofFor: enrollmentId } });
    const id = host.messages.at(-1)?.id;
    const reply = { id, result: { structuredContent: { status: "unbound", enrollment }, _meta: { autodevEnrollmentProof: proof } } };
    host.receive({ ...reply, id: 99 });
    assert.equal(host.extensionMessages.length, 0);
    host.receive(reply);
    assert.equal(host.extensionMessages.length, 1);
    assert.equal(
        host.messages.some((message) => message.method === "ui/message"),
        false
    );
    host.receive({ method: "ui/resource-teardown", id: 42 });
    host.advance(60_000);
    assert.equal(host.extensionMessages.length, 1);
});

test("pending enrollment received through ChatGPT host globals retrieves missing private proof after initialization", () => {
    for (const beforeInitialization of [true, false]) {
        const host = createHostFixture();
        const enrollment = {
            state: "awaiting_identity",
            enrollmentId: "a1c355b2-e13b-4f35-9de0-ac7c521a12ac",
            expiresAt: new Date(60_000).toISOString()
        };
        const pending = { status: "enrollment_pending", enrollment };
        const init = { id: 1, result: { protocolVersion: "2026-01-26", hostCapabilities: { serverTools: {} } } };
        if (beforeInitialization) host.setGlobals(pending);
        host.receive(init);
        if (!beforeInitialization) host.setGlobals(pending);
        host.advance(10_000);
        assert.deepEqual(host.messages.at(-1)?.params, {
            name: "workspace__get_goal",
            arguments: { enrollmentProofFor: enrollment.enrollmentId }
        });
        const proof = { enrollmentId: enrollment.enrollmentId, expiresAt: enrollment.expiresAt, token: "e".repeat(64), extensionId: "a".repeat(32) };
        host.receive({
            id: host.messages.at(-1)?.id,
            result: { structuredContent: { status: "unbound", enrollment }, _meta: { autodevEnrollmentProof: proof } }
        });
        assert.deepEqual(host.extensionMessages, [
            {
                extensionId: proof.extensionId,
                message: { type: "autodev-enrollment-proof-v1", token: proof.token, expiresAt: proof.expiresAt }
            }
        ]);
        assert.equal(
            host.messages.some((message) => message.method === "ui/message"),
            false
        );
        host.receive({ method: "ui/resource-teardown", id: 42 });
        host.advance(60_000);
        assert.equal(host.extensionMessages.length, 1);
    }
});

test("goal probe sends exactly one harmless host request after a trusted click", () => {
    const host = createHostFixture();
    assert.equal(host.messages.length, 1);
    assert.equal(host.messages[0]?.method, "ui/initialize");
    host.receive(initialized, {});
    host.receive(renderReady);
    host.click();
    assert.equal(host.button.disabled, true);
    assert.equal(host.messages.length, 1);

    host.receive(initialized);
    assert.equal(host.messages[1]?.method, "ui/notifications/initialized");
    assert.equal(host.button.disabled, true);
    host.receive(renderReady);
    assert.equal(host.button.disabled, false);
    host.click(false);
    assert.equal(host.messages.length, 2);

    host.click();
    host.click();
    assert.equal(host.button.disabled, true);
    assert.deepEqual(host.messages[2], {
        jsonrpc: "2.0",
        id: 2,
        method: "ui/message",
        params: {
            role: "user",
            content: [
                {
                    type: "text",
                    text: "AutoDev MCP Apps transport probe. Reply exactly AUTODEV_GOAL_PROBE_OK. Do not call tools or change any files."
                }
            ]
        }
    });
    assert.equal(host.messages.length, 3);
    host.receive({ id: 2, result: {} });
    assert.match(host.status.textContent, /acknowledged/u);
    host.receive(renderReady);
    host.click();
    assert.equal(host.messages.length, 3);
});

test("goal probe fails closed on failed authorization, host rejection, and teardown", () => {
    const host = createHostFixture();
    host.receive(initialized);
    host.receive({
        ...renderReady,
        params: { isError: true, structuredContent: { probeReady: true } }
    });
    host.click();
    assert.equal(host.button.disabled, true);
    assert.equal(host.messages.length, 2);
    host.receive(renderReady);
    host.click();
    host.receive({ id: 2, result: { isError: true } });
    assert.match(host.status.textContent, /No retry/u);
    host.click();
    assert.equal(host.messages.length, 3);

    const cancelled = createHostFixture();
    cancelled.receive(initialized);
    cancelled.receive(renderReady);
    cancelled.receive({ method: "ui/resource-teardown", id: 42 });
    cancelled.click();
    assert.equal(cancelled.button.disabled, true);
    assert.deepEqual(cancelled.messages[2], {
        jsonrpc: "2.0",
        id: 42,
        result: {}
    });
    assert.equal(cancelled.messages.length, 3);

    const unsupported = createHostFixture();
    unsupported.receive({ id: 1, result: { protocolVersion: "unknown" } });
    unsupported.receive(initialized);
    unsupported.receive(renderReady);
    unsupported.click();
    assert.equal(unsupported.button.disabled, true);
    assert.equal(unsupported.messages.length, 1);
    assert.match(unsupported.status.textContent, /not qualified/u);
});

const automaticReady = {
    method: "ui/notifications/tool-result",
    params: {
        structuredContent: {
            probeReady: true,
            probeMode: "automatic",
            probePermit: "fixture-permit"
        }
    }
};
const toolHost = {
    id: 1,
    result: {
        protocolVersion: "2026-01-26",
        hostCapabilities: { serverTools: {} }
    }
};
const probeId = "12345678-1234-4321-8123-123456789abc";
const authorized = {
    id: 3,
    result: { structuredContent: { probeAuthorized: true, probeId, settlementToken: "fixture-report-token" } }
};

test("no-click probe sends one follow-up carrying its receipt identifier", () => {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive(automaticReady);
    host.receive(automaticReady);
    host.click();
    assert.equal(host.messages.length, 3);
    assert.deepEqual(host.messages[2], {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
            name: "workspace__" + GOAL_UI_CLAIM_TOOL,
            arguments: { permit: "fixture-permit", widgetResourceUri: GOAL_UI_URI }
        }
    });
    host.receive(authorized, {});
    assert.equal(host.messages.length, 3);
    host.receive(authorized);
    host.receive(authorized);
    host.receive(automaticReady);
    host.click();
    assert.equal(host.messages.length, 4);
    assert.deepEqual(host.messages[3], {
        jsonrpc: "2.0",
        id: 2,
        method: "ui/message",
        params: {
            role: "user",
            content: [
                {
                    type: "text",
                    text: `AutoDev MCP Apps no-click transport probe. Reply exactly AUTODEV_GOAL_AUTO_PROBE_OK:${probeId}. Do not call tools or change any files.`
                }
            ]
        }
    });
});

test("a probe claim with an invalid receipt identifier never submits a message", () => {
    for (const invalidId of [undefined, "untrusted probe identifier"]) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive(automaticReady);
        host.receive({
            ...authorized,
            result: { structuredContent: { ...authorized.result.structuredContent, probeId: invalidId } }
        });
        host.receive(authorized);
        assert.equal(
            host.messages.some((message) => message.method === "ui/message"),
            false
        );
        assert.match(host.status.textContent, /Invalid diagnostic identifier/u);
        assert.deepEqual(host.messages.at(-1)?.params, {
            name: "workspace__" + GOAL_UI_CLAIM_TOOL,
            arguments: { settlementToken: "fixture-report-token", outcome: "not_sent" }
        });
    }
});

test("no-click probe reports one bounded bridge outcome without treating it as delivery", () => {
    for (const [outcome, response, ambiguity] of [
        ["acknowledged", { id: 2, result: {} }],
        ["denied", { id: 2, error: { code: -32_000, message: "Message sending denied" } }],
        ["denied", { id: 2, error: { code: -32_000, message: "Invalid message format" } }],
        ["ambiguous", { id: 2, error: { code: -32_001, message: "private host detail" } }, { reason: "rpc_error", rpcErrorCode: -32_001 }],
        ["ambiguous", { id: 2, result: { isError: true, detail: "private host detail" } }, { reason: "host_reported_failure" }],
        ["ambiguous", { id: 2, result: { isError: "true" } }, { reason: "malformed_reply" }],
        ["ambiguous", { id: 2, result: {}, error: { code: -32_000, message: "Message sending denied" } }, { reason: "malformed_reply" }],
        ["ambiguous", { id: 2, result: null }, { reason: "malformed_reply" }]
    ] as const) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive(automaticReady);
        host.receive(authorized);
        host.receive(response);
        assert.doesNotMatch(host.status.textContent, /private host detail/u);
        host.receive({ id: host.messages.at(-1)?.id, result: { structuredContent: { probeOutcomeRecorded: true } } });
        host.receive(response);
        host.advance(30_000);
        host.receive({ method: "ui/resource-teardown", id: 42 });
        assert.deepEqual(
            host.messages.filter((message) => message.method === "tools/call").map((message) => message.params),
            [
                { name: "workspace__" + GOAL_UI_CLAIM_TOOL, arguments: { permit: "fixture-permit", widgetResourceUri: GOAL_UI_URI } },
                {
                    name: "workspace__" + GOAL_UI_CLAIM_TOOL,
                    arguments: { settlementToken: "fixture-report-token", outcome, ...(ambiguity && { ambiguity }) }
                }
            ]
        );
        assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 1);
    }
});

test("a no-click probe retries a lost report reply across gateway restart without another message", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-probe-retry-"));
    let now = 0;
    const open = () => createGoalProbePermits(createChatgptGoalStore(root.path).probeReceipts, () => now);
    const permits = open();
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: null,
        session: null
    };
    const probePermit = permits.issue(scope, null);
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive({
        ...automaticReady,
        params: { structuredContent: { probeReady: true, probeMode: "automatic", probePermit } }
    });
    const claim = permits.claim(scope, probePermit, null);
    assert.ok(claim);
    const { settlementToken } = claim;
    host.receive({ ...authorized, result: { structuredContent: { probeAuthorized: true, ...claim } } });
    const receipt = permits.status(scope.conversationKey, scope.role);
    assert.ok("probeId" in receipt);
    assert.equal(claim.probeId, receipt.probeId);
    const ambiguity = { reason: "rpc_error", rpcErrorCode: -32_001 } as const;
    host.receive({ id: 2, error: { code: ambiguity.rpcErrorCode, message: "Host details" } });
    const firstReport = host.messages.at(-1);
    assert.deepEqual(firstReport?.params, {
        name: "workspace__" + GOAL_UI_CLAIM_TOOL,
        arguments: { settlementToken, outcome: "ambiguous", ambiguity }
    });
    assert.equal(permits.report(scope, settlementToken, null, "ambiguous", ambiguity), true);

    now += 15_000;
    host.advance(15_000);
    const retry = host.messages.at(-1);
    assert.notEqual(retry?.id, firstReport?.id);
    assert.deepEqual(retry?.params, firstReport?.params);
    const restarted = open();
    assert.equal(restarted.report(scope, settlementToken, null, "ambiguous", ambiguity), true);
    assert.equal(restarted.report(scope, settlementToken, null, "ambiguous", { ...ambiguity, rpcErrorCode: -32_002 }), false);
    assert.partialDeepStrictEqual(restarted.status(scope.conversationKey, scope.role), {
        widgetBridgeOutcome: "ambiguous",
        widgetBridgeAmbiguity: ambiguity,
        widgetReportedAt: new Date(0).toISOString(),
        hostDelivery: "not_observed"
    });
    host.receive({ id: retry?.id, result: { structuredContent: { probeOutcomeRecorded: true } } });
    host.advance(60_000);
    assert.equal(host.messages.filter((message) => message.method === "tools/call").length, 3);
    assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 1);
});

test("no-click probe stops on missing capability, denial, timeout or teardown", () => {
    const unsupported = createHostFixture();
    unsupported.receive(initialized);
    unsupported.receive(automaticReady);
    unsupported.receive(authorized);
    unsupported.click();
    assert.equal(unsupported.messages.length, 2);
    for (const reason of ["denial", "timeout", "teardown"] as const) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive(automaticReady);
        if (reason === "denial") {
            host.receive({ id: 3, result: { isError: true } });
        } else if (reason === "timeout") {
            host.advance(15_000);
        } else {
            host.receive({ method: "ui/resource-teardown", id: 42 });
        }
        host.receive(authorized);
        host.receive(automaticReady);
        host.click();
        assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 0);
        assert.equal(host.button.disabled, true);
        const calls = host.messages.filter((message) => message.method === "tools/call");
        if (reason === "denial") {
            assert.equal(calls.length, 1);
        } else {
            assert.equal(calls.length, 2);
            assert.deepEqual(calls[1]?.params, {
                name: "workspace__" + GOAL_UI_CLAIM_TOOL,
                arguments: { settlementToken: "fixture-report-token", outcome: "not_sent" }
            });
        }
    }
});

test("claim failures report distinct safe diagnostic categories without sending", () => {
    const cases = [
        [{ id: 3, error: { code: -32_601, message: "private detail" } }, /Host RPC error \(-32601\)/u],
        [
            { id: 3, result: { isError: true, content: [{ type: "text", text: "A platform conversation identity is required." }] } },
            /Gateway did not receive conversation identity/u
        ],
        [
            {
                id: 3,
                result: { isError: true, content: [{ type: "text", text: "Diagnostic permit is unavailable, expired, or already consumed." }] }
            },
            /Gateway rejected the permit or its binding/u
        ],
        [{ id: 3, result: { isError: true, content: [{ type: "text", text: "private detail" }] } }, /unclassified error/u],
        [{ id: 3, result: {} }, /missing the required authorization result/u]
    ] as const;
    for (const [reply, expected] of cases) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive(automaticReady);
        host.receive(reply);
        assert.match(host.status.textContent, expected);
        assert.match(host.status.textContent, /No message sent\. No retry\./u);
        assert.doesNotMatch(host.status.textContent, /private detail/u);
        host.receive(authorized);
        assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 0);
    }
    const late = createHostFixture();
    late.receive(toolHost);
    late.receive(automaticReady);
    // A suspended widget may receive the reply before its overdue timer runs.
    late.advance(15_000, false);
    late.receive(authorized);
    assert.match(late.status.textContent, /missing or late/u);
    assert.equal(late.messages.filter((message) => message.method === "ui/message").length, 0);
    assert.deepEqual(late.messages.at(-1)?.params, {
        name: "workspace__" + GOAL_UI_CLAIM_TOOL,
        arguments: { settlementToken: "fixture-report-token", outcome: "not_sent" }
    });
});

test("missing acknowledgments settle visibly without sending or retrying", () => {
    const missingClaim = createHostFixture();
    missingClaim.receive(toolHost);
    missingClaim.receive(automaticReady);
    missingClaim.advance(14_999);
    assert.match(missingClaim.status.textContent, /Requesting/u);
    missingClaim.advance(1);
    assert.match(missingClaim.status.textContent, /No message sent. No retry/u);
    assert.equal(missingClaim.messages.length, 3);
    missingClaim.receive(authorized);
    missingClaim.receive(authorized);
    missingClaim.receive(automaticReady);
    missingClaim.click();
    assert.equal(missingClaim.messages.length, 4);
    assert.equal(
        missingClaim.messages.some((message) => message.method === "ui/message"),
        false
    );

    for (const automatic of [false, true]) {
        const host = createHostFixture();
        host.receive(automatic ? toolHost : initialized);
        host.receive(automatic ? automaticReady : renderReady);
        if (automatic) {
            host.advance(14_999);
            host.receive(authorized);
        } else {
            host.click();
        }
        host.advance(1);
        assert.match(host.status.textContent, /awaiting host acknowledgment/u);
        host.advance(14_999);
        assert.match(host.status.textContent, /delivery is unknown. No retry/u);
        host.receive({ id: 2, result: {} });
        host.click();
        assert.match(host.status.textContent, /delivery is unknown/u);
        assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 1);
        if (automatic) {
            assert.deepEqual(host.messages.at(-1)?.params, {
                name: "workspace__" + GOAL_UI_CLAIM_TOOL,
                arguments: { settlementToken: "fixture-report-token", outcome: "ambiguous", ambiguity: { reason: "acknowledgment_timeout" } }
            });
        }
        host.receive({ method: "ui/resource-teardown", id: 42 });
        assert.deepEqual(host.messages.at(-1), { jsonrpc: "2.0", id: 42, result: {} });
    }
});

test("settled message acknowledgments are not overwritten by timers or duplicates", () => {
    for (const acknowledged of [true, false]) {
        const host = createHostFixture();
        host.receive(initialized);
        host.receive(renderReady);
        host.click();
        host.receive({ id: 2, result: acknowledged ? {} : { isError: true } });
        const settled = host.status.textContent;
        assert.match(settled, acknowledged ? /acknowledged/u : /No retry/u);
        host.advance(60_000);
        host.receive({ id: 2, result: acknowledged ? { isError: true } : {} });
        assert.equal(host.status.textContent, settled);
    }
    const late = createHostFixture();
    late.receive(initialized);
    late.receive(renderReady);
    late.click();
    late.advance(15_000, false);
    late.receive({ id: 2, result: {} });
    assert.match(late.status.textContent, /delivery is unknown/u);
});

test("a contradictory claim reply never authorizes submission", () => {
    for (const reply of [
        { ...authorized, error: null },
        { ...authorized, result: { ...authorized.result, isError: null } }
    ]) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive(automaticReady);
        host.receive(reply);
        host.receive(authorized);
        assert.match(host.status.textContent, /No message sent/u);
        assert.equal(host.messages.length, 3);
    }
});

test("malformed message replies leave delivery unknown and cannot be replayed", () => {
    for (const result of [undefined, null, true, [], { isError: null }]) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive(automaticReady);
        host.receive(authorized);
        host.receive({ id: 2, result });
        assert.match(host.status.textContent, /delivery is unknown/u);
        host.receive({ id: 2, result: { isError: false } });
        assert.match(host.status.textContent, /delivery is unknown/u);
        assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 1);
        assert.deepEqual(host.messages.at(-1)?.params, {
            name: "workspace__" + GOAL_UI_CLAIM_TOOL,
            arguments: { settlementToken: "fixture-report-token", outcome: "ambiguous", ambiguity: { reason: "malformed_reply" } }
        });
        assert.equal(host.messages.filter((message) => message.method === "tools/call").length, 2);
    }
});

test("teardown and cancellation preserve whether a message was submitted or acknowledged", () => {
    for (const method of ["ui/resource-teardown", "ui/notifications/tool-cancelled"]) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive(automaticReady);
        host.receive(authorized);
        host.receive({ method, id: 42 });
        host.receive({ id: 2, result: {} });
        assert.match(host.status.textContent, /delivery is unknown/u);
        const report = host.messages.findLast((message) => message.method === "tools/call");
        const reason = method === "ui/resource-teardown" ? "resource_teardown" : "tool_cancelled";
        assert.deepEqual(report?.params, {
            name: "workspace__" + GOAL_UI_CLAIM_TOOL,
            arguments: { settlementToken: "fixture-report-token", outcome: "ambiguous", ambiguity: { reason } }
        });

        const acknowledged = createHostFixture();
        acknowledged.receive(toolHost);
        acknowledged.receive(automaticReady);
        acknowledged.receive(authorized);
        acknowledged.receive({ id: 2, result: { isError: false } });
        assert.match(acknowledged.status.textContent, /acknowledged/u);
        acknowledged.receive({ method, id: 42 });
        assert.match(acknowledged.status.textContent, /acknowledged/u);
    }
});

test("user-confirmed continuation reports unclear delivery as ambiguous", () => {
    for (const reply of [
        { id: 2, result: [] },
        { id: 2, result: { isError: true } },
        { id: 2, error: { code: -32_000, message: "The host lost the submission response" } },
        { method: "ui/resource-teardown", id: 42 }
    ]) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive({
            method: "ui/notifications/tool-result",
            params: {
                structuredContent: {
                    continuationReady: true,
                    dispatchId: "fixture-dispatch",
                    continuationPermit: "fixture-permit",
                    expectedRevision: 3
                }
            }
        });
        host.click();
        host.receive({
            id: 4,
            result: {
                structuredContent: {
                    continuationAuthorized: true,
                    prompt: "Continue the goal.",
                    settlementToken: "claim-owned-token"
                }
            }
        });
        host.receive(reply);
        host.receive({ id: 2, result: {} });
        const toolCalls = host.messages.filter((message) => message.method === "tools/call");
        assert.equal(toolCalls.length, 2);
        assert.partialDeepStrictEqual(toolCalls[1]?.params, {
            name: "workspace__" + GOAL_CONTINUE_BRIDGE_TOOL,
            arguments: {
                action: "settle",
                dispatchId: "fixture-dispatch",
                settlementToken: "claim-owned-token",
                outcome: "ambiguous"
            }
        });
        assert.match(host.status.textContent, /delivery is unknown/u);
    }
});

function continuationWithPendingSettlement() {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive({
        method: "ui/notifications/tool-result",
        params: {
            structuredContent: {
                continuationReady: true,
                dispatchId: "fixture-dispatch",
                continuationPermit: "fixture-permit",
                expectedRevision: 3
            }
        }
    });
    host.click();
    host.receive({
        id: 4,
        result: {
            structuredContent: {
                continuationAuthorized: true,
                prompt: "Continue the goal.",
                settlementToken: "claim-owned-token"
            }
        }
    });
    host.receive({ id: 2, result: {} });
    const reports = () => host.messages.filter((message) => message.method === "tools/call").slice(1);
    const [firstReport] = reports();
    assert.ok(firstReport);
    return { host, firstReport, reports };
}

test("the continuation widget retries only its settlement report when the reply is missing", () => {
    const { host, firstReport, reports } = continuationWithPendingSettlement();
    host.advance(14_999);
    assert.equal(reports().length, 1);
    host.advance(1);
    const [, retry] = reports();
    assert.ok(retry);
    assert.notEqual(retry.id, firstReport.id);
    assert.deepEqual(retry.params, firstReport.params);
    const recorded = { structuredContent: { settled: true, outcome: "acknowledged" } };
    host.receive({ id: firstReport.id, result: recorded });
    host.receive({ id: retry.id, result: { isError: true } });
    host.advance(60_000);
    host.click();
    assert.equal(reports().length, 2);
    assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 1);
    assert.equal(host.status.textContent, "Host acknowledged the continuation request.");
});

test("a settlement receipt, explicit rejection, or teardown ends the widget's report retry", () => {
    for (const reply of [
        { result: { structuredContent: { settled: true, outcome: "acknowledged" } } },
        { result: { isError: true } },
        { method: "ui/resource-teardown", id: 42 },
        { method: "ui/notifications/tool-cancelled" }
    ]) {
        const { host, firstReport, reports } = continuationWithPendingSettlement();
        host.receive({ id: firstReport.id, ...reply });
        host.advance(60_000);
        assert.equal(reports().length, 1);
        assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 1);
    }
});

test("the widget reports uncertainty when both settlement replies are missing", () => {
    const { host, reports } = continuationWithPendingSettlement();
    host.advance(15_000);
    host.advance(15_000);
    host.advance(60_000);
    assert.equal(reports().length, 2);
    assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 1);
    assert.match(host.status.textContent, /Host acknowledged.*Gateway settlement could not be confirmed/u);
});

test("a late continuation claim is cancelled without sending a follow-up", () => {
    const claimReply = {
        id: 4,
        result: {
            structuredContent: {
                continuationAuthorized: true,
                prompt: "Continue the goal.",
                settlementToken: "claim-owned-token"
            }
        }
    };
    const interruptions = [
        (host: ReturnType<typeof createHostFixture>) => host.advance(15_000),
        (host: ReturnType<typeof createHostFixture>) => host.advance(15_000, false),
        (host: ReturnType<typeof createHostFixture>) => host.receive({ method: "ui/resource-teardown", id: 42 }),
        (host: ReturnType<typeof createHostFixture>) => host.receive({ method: "ui/notifications/tool-cancelled" })
    ];
    for (const interrupt of interruptions) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive({
            method: "ui/notifications/tool-result",
            params: {
                structuredContent: {
                    continuationReady: true,
                    dispatchId: "fixture-dispatch",
                    continuationPermit: "fixture-permit",
                    expectedRevision: 3
                }
            }
        });
        host.click();
        interrupt(host);
        host.receive(claimReply, {});
        assert.equal(host.messages.filter((message) => message.method === "tools/call").length, 1);
        host.receive(claimReply);
        host.receive(claimReply);
        host.click();
        assert.equal(
            host.messages.some((message) => message.method === "ui/message"),
            false
        );
        const toolCalls = host.messages.filter((message) => message.method === "tools/call");
        assert.equal(toolCalls.length, 2);
        assert.partialDeepStrictEqual(toolCalls[1]?.params, {
            name: "workspace__" + GOAL_CONTINUE_BRIDGE_TOOL,
            arguments: {
                action: "settle",
                dispatchId: "fixture-dispatch",
                settlementToken: "claim-owned-token",
                outcome: "cancelled"
            }
        });
        assert.match(host.status.textContent, /No message sent/u);
    }
});

test("a widget that receives no successful claim never settles a dispatch", () => {
    const host = createHostFixture();
    host.receive(toolHost);
    host.receive({
        method: "ui/notifications/tool-result",
        params: {
            structuredContent: {
                continuationReady: true,
                dispatchId: "fixture-dispatch",
                continuationPermit: "fixture-permit",
                expectedRevision: 3
            }
        }
    });
    host.click();
    host.receive({ id: 4, result: { isError: true } });
    host.receive({ method: "ui/resource-teardown", id: 42 });
    assert.equal(host.messages.filter((message) => message.method === "tools/call").length, 1);
    assert.equal(
        host.messages.some((message) => message.method === "ui/message"),
        false
    );
});

test("non-ready continuation responses replace probe UI with bounded safe reasons", () => {
    const cases = [
        [
            {
                continuationReady: false,
                continuationTransport: "user_confirmed_only",
                stopped: true,
                stopCode: "user_cancelled",
                message: "private stop payload"
            },
            /Goal was cancelled\./u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "user_confirmed_only",
                stopped: true,
                stopCode: "budget_continuations_exhausted",
                message: "private budget payload"
            },
            /maximum continuation turns reached/u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "user_confirmed_only",
                stopped: true,
                stopCode: "constructor",
                message: "private stop payload"
            },
            /Goal is stopped; continuation is not eligible\./u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "user_confirmed_only",
                stopped: false,
                waitReason: "dispatch_in_flight",
                message: "private dispatch detail"
            },
            /already in flight/u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "user_confirmed_only",
                stopped: false,
                waitReason: "active_work_in_progress",
                message: "private active task summary"
            },
            /Active workspace work is still in progress/u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "user_confirmed_only",
                stopped: false,
                waitReason: "human_input_or_approval_required",
                message: "private approval prompt"
            },
            /Human input or approval is required/u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "user_confirmed_only",
                stopped: false,
                waitReason: "private_wait_code",
                message: "private wait payload"
            },
            /waiting for current work to settle/u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "user_confirmed_only",
                stopped: false,
                requiresReconciliation: true,
                stopCode: "transport_ambiguous",
                message: "private reconciliation detail"
            },
            /reconcile the goal before continuing/u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "user_confirmed_only",
                stopped: false,
                stopCode: "transport_unavailable",
                message: "private automatic rejection detail"
            },
            /transport is unavailable or unqualified/u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "unavailable",
                stopped: false,
                message: "private capacity detail"
            },
            /transport is unavailable or unqualified/u
        ],
        [
            {
                continuationReady: false,
                continuationTransport: "unqualified",
                stopped: false,
                message: "private qualification detail"
            },
            /transport is unavailable or unqualified/u
        ],
        [
            {
                continuationReady: true,
                continuationTransport: "user_confirmed_only",
                expectedRevision: 3
            },
            /missing required authorization details/u
        ]
    ] as const;

    for (const [structuredContent, expectedStatus] of cases) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive({
            method: "ui/notifications/tool-result",
            params: { structuredContent }
        });
        assert.equal(host.heading.textContent, "AutoDev goal continuation");
        assert.doesNotMatch(host.heading.textContent, /probe/iu);
        assert.doesNotMatch(host.summary.textContent, /probe/iu);
        assert.equal(host.button.textContent, "Continue goal");
        assert.equal(host.button.disabled, true);
        assert.doesNotMatch(host.status.textContent, /Connecting/u);
        assert.match(host.status.textContent, expectedStatus);
        assert.doesNotMatch(host.status.textContent, /private/iu);
        assert.doesNotMatch(host.summary.textContent, /private/iu);
        host.click();
        host.receive({
            method: "ui/notifications/tool-result",
            params: {
                structuredContent: {
                    continuationReady: true,
                    dispatchId: "fixture-dispatch",
                    continuationPermit: "fixture-permit",
                    expectedRevision: 3
                }
            }
        });
        host.click();
        assert.equal(host.messages.filter((message) => message.method === "tools/call").length, 0);
        assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 0);
        const settledStatus = host.status.textContent;
        host.receive({ method: "ui/resource-teardown", id: 42 });
        assert.deepEqual(host.messages.at(-1), { jsonrpc: "2.0", id: 42, result: {} });
        assert.equal(host.status.textContent, settledStatus);
    }

    const errorResult = createHostFixture();
    errorResult.receive(toolHost);
    errorResult.receive({
        method: "ui/notifications/tool-result",
        params: {
            isError: true,
            structuredContent: { continuationReady: false, message: "private error detail" }
        }
    });
    assert.equal(errorResult.heading.textContent, "AutoDev goal continuation");
    assert.equal(errorResult.button.disabled, true);
    assert.match(errorResult.status.textContent, /Continuation request returned an error/u);
    assert.doesNotMatch(errorResult.status.textContent, /private error detail/u);

    const missingServerTools = createHostFixture();
    missingServerTools.receive(initialized);
    missingServerTools.receive({
        method: "ui/notifications/tool-result",
        params: {
            structuredContent: {
                continuationReady: true,
                dispatchId: "fixture-dispatch",
                continuationPermit: "fixture-permit",
                expectedRevision: 3,
                goalTitle: "Test goal",
                remainingWorkCount: 2,
                continuationsRemaining: 4
            }
        }
    });
    assert.equal(missingServerTools.heading.textContent, "AutoDev goal continuation");
    assert.equal(missingServerTools.button.textContent, "Continue goal");
    assert.equal(missingServerTools.button.disabled, true);
    assert.doesNotMatch(missingServerTools.status.textContent, /Connecting/u);
    assert.match(missingServerTools.status.textContent, /Host capability unavailable\. No continuation sent\./u);
    missingServerTools.click();
    assert.equal(missingServerTools.messages.filter((message) => message.method === "tools/call").length, 0);
    assert.equal(missingServerTools.messages.filter((message) => message.method === "ui/message").length, 0);
});

test("continuation claim rejections distinguish known causes without raw private payloads", () => {
    const cases = [
        [{ id: 4, error: { code: -32_601, message: "private rpc detail" } }, /Host RPC error \(-32601\)/u],
        [
            { id: 4, result: { isError: true, content: [{ type: "text", text: "A platform conversation identity is required." }] } },
            /Gateway did not receive conversation identity/u
        ],
        [
            { id: 4, result: { isError: true, content: [{ type: "text", text: "A workspace change is in progress; retry after it settles." }] } },
            /Workspace change in progress/u
        ],
        [
            { id: 4, result: { isError: true, content: [{ type: "text", text: "An assigned workspace is required to access goals." }] } },
            /No assigned workspace is bound to this conversation/u
        ],
        [
            {
                id: 4,
                result: { isError: true, content: [{ type: "text", text: "The workspace binding changed during continuation or verification." }] }
            },
            /Workspace binding changed before claim completed/u
        ],
        [
            {
                id: 4,
                result: { isError: true, content: [{ type: "text", text: "Continuation permit is no longer valid for the active goal revision." }] }
            },
            /Goal state or revision changed before claim/u
        ],
        [
            {
                id: 4,
                result: { isError: true, content: [{ type: "text", text: "Continuation permit is unavailable, expired, or already consumed." }] }
            },
            /Continuation permit is unavailable, expired, or already consumed/u
        ],
        [
            { id: 4, result: { isError: true, content: [{ type: "text", text: "Workspace work is still in progress." }] } },
            /Workspace work is still in progress/u
        ],
        [
            { id: 4, result: { isError: true, content: [{ type: "text", text: "Continuation dispatch is no longer pending claim." }] } },
            /Continuation dispatch is no longer pending claim/u
        ],
        [
            { id: 4, result: { isError: true, content: [{ type: "text", text: "private workspace task detail" }] } },
            /Claim tool returned an unclassified error/u
        ],
        [{ id: 4, result: {} }, /Claim response missing the required authorization result/u]
    ] as const;

    for (const [reply, expected] of cases) {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive({
            method: "ui/notifications/tool-result",
            params: {
                structuredContent: {
                    continuationReady: true,
                    dispatchId: "fixture-dispatch",
                    continuationPermit: "fixture-permit",
                    expectedRevision: 3
                }
            }
        });
        assert.equal(host.button.disabled, false);
        assert.equal(host.messages.filter((message) => message.method === "tools/call").length, 0);
        host.click(false);
        assert.equal(host.messages.filter((message) => message.method === "tools/call").length, 0);
        host.click();
        host.receive(reply);
        assert.match(host.status.textContent, expected);
        assert.match(host.status.textContent, /No message sent\. No retry\./u);
        assert.doesNotMatch(host.status.textContent, /private/iu);
        host.receive({
            id: 4,
            result: {
                structuredContent: {
                    continuationAuthorized: true,
                    prompt: "Continue the goal.",
                    settlementToken: "claim-owned-token"
                }
            }
        });
        host.click();
        assert.equal(host.messages.filter((message) => message.method === "tools/call").length, 1);
        assert.equal(host.messages.filter((message) => message.method === "ui/message").length, 0);
    }
});

test("widget resource URI matches the initialized app version", () => {
    const host = createHostFixture();
    const init = host.messages[0] as { params?: { appInfo?: { version?: string } } } | undefined;
    const version = init?.params?.appInfo?.version;
    assert.ok(version);
    assert.equal(GOAL_UI_URI, `ui://autodev/goal-probe-v${version.replaceAll(".", "-")}.html`);
});

test("stale invalidations cannot revoke a newer continuation permit", () => {
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: "/projects/alpha",
        session: "session-alpha"
    };
    const permits = createGoalContinuationPermits();
    const current = permits.issue(scope, "current", 3, "Continue the goal.");
    permits.invalidate(scope, { dispatchId: "old" });
    permits.invalidate(scope, { revision: 2 });
    permits.invalidate({ ...scope, session: "other-session" }, { revision: 3 });
    assert.equal(permits.claim(scope, "current", current, 3)?.prompt, "Continue the goal.");

    const next = permits.issue(scope, "next", 4, "Continue the goal.");
    permits.invalidate(scope, { dispatchId: "next" });
    assert.equal(permits.claim(scope, "next", next, 4), null);
});

test("two widget mounts with the same server permit can submit at most one message", () => {
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: null,
        session: null
    };
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-probe-unit-"));
    const permits = createGoalProbePermits(createChatgptGoalStore(root.path).probeReceipts);
    const probePermit = permits.issue(scope, null);

    const submissions = Array.from({ length: 2 }, () => {
        const host = createHostFixture();
        host.receive(toolHost);
        host.receive({
            method: "ui/notifications/tool-result",
            params: { structuredContent: { probeReady: true, probeMode: "automatic", probePermit } }
        });
        const claim = host.messages.find((message) => message.method === "tools/call");
        assert.deepEqual(claim?.params, {
            name: "workspace__" + GOAL_UI_CLAIM_TOOL,
            arguments: { permit: probePermit, widgetResourceUri: GOAL_UI_URI }
        });
        const probeClaim = permits.claim(scope, probePermit, null);
        host.receive({
            ...authorized,
            result: { structuredContent: { probeAuthorized: probeClaim !== null, ...probeClaim } }
        });
        return host.messages.filter((message) => message.method === "ui/message").length;
    });

    assert.deepEqual(submissions, [1, 0]);
});

test("unbound diagnostic permits never confer workspace access or survive binding changes", () => {
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: null,
        session: null
    };
    const bound = {
        ...scope,
        workspace: "/projects/alpha",
        session: "session-alpha"
    };
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-probe-unit-"));
    const permits = createGoalProbePermits(createChatgptGoalStore(root.path).probeReceipts);
    const permit = permits.issue(scope, null);
    assert.equal(permits.claim(bound, permit, 0), null);
    assert.equal(permits.claim({ ...scope, role: "worker" }, permit, null), null);
    assert.equal(permits.claim(scope, permit, 0), null);
    assert.ok(permits.claim(scope, permit, null));
    assert.equal(permits.claim(scope, permit, null), null);
    assert.throws(() => permits.issue(bound, 0), /recent probe/u);
    const boundPermits = createGoalProbePermits(createChatgptGoalStore(path.join(root.path, "independent-scope")).probeReceipts);
    const boundPermit = boundPermits.issue(bound, 0);
    assert.equal(boundPermits.claim(scope, boundPermit, null), null);
});

test("probe receipts distinguish issued, claimed, expired and unobserved without revealing permits", () => {
    let now = 0;
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-probe-unit-"));
    const openPermits = () => createGoalProbePermits(createChatgptGoalStore(root.path).probeReceipts, () => now);
    const permits = openPermits();
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: null,
        session: null
    };
    const status = () => permits.status(scope.conversationKey, scope.role);
    const notObserved = {
        status: "not_observed",
        hostDelivery: "not_observed",
        widgetBridgeOutcome: "not_observed"
    };
    assert.deepEqual(status(), notObserved);
    const token = permits.issue(scope, null);
    const issued = status();
    assert.ok("probeId" in issued && typeof issued.probeId === "string");
    assert.deepEqual(issued, {
        status: "issued",
        probeId: issued.probeId,
        issuedAt: new Date(0).toISOString(),
        expiresAt: new Date(60_000).toISOString(),
        claimedAt: null,
        hostDelivery: "not_observed",
        widgetBridgeOutcome: "not_observed"
    });
    assert.deepEqual(permits.status(scope.conversationKey, "worker"), notObserved);
    assert.deepEqual(permits.status("other-conversation", scope.role), notObserved);
    now = 20_000;
    const claim = permits.claim(scope, token, null);
    assert.ok(claim);
    assert.equal(claim.probeId, issued.probeId);
    const { settlementToken: reportToken } = claim;
    assert.equal(status().status, "claimed");
    assert.equal(status().widgetBridgeOutcome, "not_observed");
    now = 21_000;
    assert.equal(permits.report(scope, token, null, "acknowledged"), false);
    assert.equal(permits.report({ ...scope, role: "worker" }, reportToken, null, "acknowledged"), false);
    assert.equal(permits.report(scope, reportToken, 1, "acknowledged"), false);
    const restarted = openPermits();
    assert.equal(restarted.report({ ...scope, workspace: "/projects/alpha", session: "session-alpha" }, reportToken, null, "acknowledged"), false);
    assert.equal(restarted.report(scope, reportToken, null, "acknowledged"), true);
    assert.equal(openPermits().report(scope, reportToken, null, "acknowledged"), true);
    assert.equal(permits.report(scope, reportToken, null, "denied"), false);
    assert.equal(status().widgetBridgeOutcome, "acknowledged");
    assert.equal(status().hostDelivery, "not_observed");
    assert.deepEqual(openPermits().status(scope.conversationKey, scope.role), status());
    const operatorReceipts = createChatgptGoalStore(root.path).probeReceipts.listRecent(now);
    assert.deepEqual(operatorReceipts, [
        {
            role: scope.role,
            probeId: issued.probeId,
            issuedAt: new Date(0).toISOString(),
            expiresAt: new Date(60_000).toISOString(),
            claimedAt: new Date(20_000).toISOString(),
            reportExpiresAt: new Date(80_000).toISOString(),
            widgetResourceUri: GOAL_UI_URI,
            widgetBridgeOutcome: "acknowledged",
            widgetReportedAt: new Date(21_000).toISOString(),
            hostDelivery: "not_observed"
        }
    ]);
    assert.deepEqual(createChatgptGoalStore(root.path).probeReceipts.listRecent(11 * 60_000), []);
    const receiptFile = readFileSync(path.join(root.path, "probe-receipts.json"), "utf8");
    assert.equal(receiptFile.includes(token), false);
    assert.equal(receiptFile.includes(reportToken), false);
    assert.equal(receiptFile.includes(scope.conversationKey), false);
    now = 60_000;
    assert.equal(status().status, "claimed");
    assert.equal(permits.claim(scope, token, null), null);
    const next = permits.issue(scope, null);
    assert.equal(restarted.report(scope, reportToken, null, "acknowledged"), false);
    now = 120_000;
    assert.equal(status().status, "expired");
    assert.equal(permits.claim(scope, next, null), null);
    assert.equal(openPermits().status(scope.conversationKey, scope.role).status, "expired");
    now += 10 * 60_000;
    assert.deepEqual(status(), notObserved);
});

test("an empty diagnostic receipt file prevents status, claim and reissue", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-probe-unit-"));
    const permits = createGoalProbePermits(createChatgptGoalStore(root.path).probeReceipts);
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: null,
        session: null
    };
    const token = permits.issue(scope, null);
    truncateSync(path.join(root.path, "probe-receipts.json"));
    const unavailable = /The diagnostic receipt history is unavailable/u;
    assert.throws(() => permits.status(scope.conversationKey, scope.role), unavailable);
    assert.throws(() => permits.claim(scope, token, null), unavailable);
    assert.throws(() => permits.issue(scope, null), unavailable);
});

test("a late claim protects its report window from reissue and capacity eviction", () => {
    let now = 0;
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-probe-report-window-"));
    const openPermits = () => createGoalProbePermits(createChatgptGoalStore(root.path).probeReceipts, () => now);
    const permits = openPermits();
    const scope = {
        conversationKey: "0123456789abcdef01234567",
        role: "orchestrator",
        workspace: null,
        session: null
    };
    const pendingScope = { ...scope, conversationKey: "123450123450123450123450" };
    const permit = permits.issue(scope, null);
    const pendingPermit = permits.issue(pendingScope, null);
    now = 59_000;
    const reportToken = permits.claim(scope, permit, null)?.settlementToken;
    const pendingReport = permits.claim(pendingScope, pendingPermit, null)?.settlementToken;
    assert.ok(reportToken && pendingReport);
    for (let index = 0; index < 254; index++) {
        permits.issue({ ...scope, conversationKey: index.toString(16).padStart(24, "0") }, null);
    }
    now = 60_001;
    const reopened = openPermits();
    assert.throws(() => reopened.issue(scope, null), /bridge report window/u);
    assert.throws(() => reopened.issue({ ...scope, conversationKey: "fedcba9876543210fedcba98" }, null), /permit limit/u);
    assert.partialDeepStrictEqual(reopened.status(scope.conversationKey, scope.role), {
        status: "claimed",
        expiresAt: new Date(60_000).toISOString(),
        reportExpiresAt: new Date(119_000).toISOString()
    });
    assert.equal(permits.report(scope, reportToken, null, "acknowledged"), true);
    assert.equal(reopened.status(scope.conversationKey, scope.role).widgetBridgeOutcome, "acknowledged");
    const next = reopened.issue(scope, null);
    assert.notEqual(next, permit);
    now = 118_999;
    assert.throws(() => reopened.issue(pendingScope, null), /bridge report window/u);
    now++;
    assert.equal(reopened.report(pendingScope, pendingReport, null, "acknowledged"), false);
    assert.notEqual(reopened.issue(pendingScope, null), pendingPermit);
});

test("diagnostic permits are bounded, binding-specific, single-use and generation-scoped", () => {
    let now = 0;
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-probe-unit-"));
    const openPermits = () => createGoalProbePermits(createChatgptGoalStore(root.path).probeReceipts, () => now);
    const permits = openPermits();
    const scope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace: "/projects/alpha",
        session: "session-alpha"
    };
    const permit = permits.issue(scope, 0);
    for (const other of [
        { ...scope, role: "worker" },
        { ...scope, session: "session-beta" },
        { ...scope, workspace: "/projects/beta" },
        { ...scope, conversationKey: "abcdef1234567890abcdef12" }
    ])
        assert.equal(permits.claim(other, permit, 0), null);
    const replacement = openPermits();
    assert.equal(replacement.status(scope.conversationKey, scope.role).status, "invalidated");
    assert.equal(replacement.claim(scope, permit, 0), null);
    assert.throws(() => replacement.issue(scope, 0), /recent probe/u);
    assert.throws(() => permits.issue(scope, 0), /recent probe/u);
    assert.equal(permits.claim(scope, permit, 1), null);
    const reportToken = permits.claim(scope, permit, 0)?.settlementToken;
    assert.ok(reportToken);
    assert.equal(permits.claim(scope, permit, 0), null);
    for (const other of [
        { ...scope, role: "worker" },
        { ...scope, session: "session-beta" },
        { ...scope, workspace: "/projects/beta" },
        { ...scope, conversationKey: "abcdef1234567890abcdef12" }
    ]) {
        assert.equal(replacement.report(other, reportToken, 0, "acknowledged"), false);
    }
    assert.equal(replacement.report(scope, reportToken, 1, "acknowledged"), false);
    assert.throws(() => permits.issue(scope, 0), /recent probe/u);
    now = 60_000;
    const next = permits.issue(scope, 0);
    assert.notEqual(next, permit);
    assert.equal(permits.claim(scope, permit, 0), null);
    now += 60_000;
    assert.equal(permits.claim(scope, next, 0), null);
    for (let index = 0; index < 256; index++) {
        permits.issue({ ...scope, conversationKey: index.toString(16).padStart(24, "0") }, 0);
    }
    assert.throws(() => permits.issue(scope, 0), /permit limit/u);
});
