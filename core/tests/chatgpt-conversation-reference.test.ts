import assert from "node:assert/strict";
import test from "node:test";

import { extractCoordinatorThreadId } from "../src/diagnostics/acp-pins.ts";
import { isChatgptConversationLookup, parseChatgptConversationReference as parse } from "../src/usage/chatgpt-conversation-reference.ts";

const UUID = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

test("normalizes a bare UUID and canonical URLs to one lowercase UUID", () => {
    const expected = { kind: "conversation", uuid: UUID };
    assert.deepEqual(parse(` ${UUID.toUpperCase()} `), {
        ...expected,
        source: "uuid"
    });
    for (const text of [`https://chatgpt.com/c/${UUID}`, `https://chatgpt.com/c/${UUID}/?model=x#frag`, `chatgpt.com/c/${UUID.toUpperCase()}`]) {
        assert.deepEqual(parse(text), { ...expected, source: "url" });
    }
});

test("rejects foreign, insecure and malformed URLs without resolving them", () => {
    for (const text of [
        `https://chat.openai.com/c/${UUID}`,
        `https://chatgpt.com.evil.test/c/${UUID}`,
        ["http:", `//chatgpt.com/c/${UUID}`].join(""),
        `https://user:pw@chatgpt.com/c/${UUID}`,
        `https://chatgpt.com:8443/c/${UUID}`
    ]) {
        assert.deepEqual(parse(text), { kind: "rejected", reason: "foreign-url" });
    }
    for (const text of ["https://chatgpt.com/c/not-a-uuid", `https://chatgpt.com/g/${UUID}`, "https://chatgpt.com/c/", "https://"]) {
        assert.deepEqual(parse(text), {
            kind: "rejected",
            reason: "malformed-url"
        });
    }
});

test("leaves ordinary session ids and digests to exact lookup", () => {
    assert.equal(parse("native:chatgpt:0123456789abcdef01234567"), null);
    assert.equal(parse("session-fixture-a"), null);
    assert.equal(parse(""), null);
});

test("ChatGPT lookup validation accepts verified native digests and managed UUIDs only", () => {
    assert.equal(isChatgptConversationLookup({ status: "resolved", sessionId: "native:chatgpt:0123456789abcdef01234567" }), true);
    assert.equal(isChatgptConversationLookup({ status: "resolved", sessionId: UUID }), true);
    assert.equal(isChatgptConversationLookup({ status: "resolved", sessionId: "untrusted" }), false);
    assert.equal(isChatgptConversationLookup({ status: "pending", expiresAt: "2027-01-02T07:20:00.000Z" }), true);
    assert.equal(isChatgptConversationLookup({ status: "pending", expiresAt: "not-a-date" }), false);
    assert.equal(isChatgptConversationLookup({ status: "pending", expiresAt: "2027-01-02T07:20:00.000Z", sessionId: UUID }), false);
    assert.equal(isChatgptConversationLookup({ status: "unresolved" }), true);
    assert.equal(isChatgptConversationLookup({ status: "conflict" }), true);
});

test("extractCoordinatorThreadId extracts native:chatgpt digest from unbound coordinator handles", () => {
    const digest = "9c8588db9b39cd239509826c";
    assert.equal(extractCoordinatorThreadId(`chatgpt:orchestrator:AutoDev:conversation-${digest}`), `native:chatgpt:${digest}`);
    assert.equal(extractCoordinatorThreadId("chatgpt:orchestrator:AutoDev:jB-se0R9fFtLm_NvWrtnPcZx"), null);
});
