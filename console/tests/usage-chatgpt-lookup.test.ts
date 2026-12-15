import assert from "node:assert/strict";
import test from "node:test";

import { usageViewStateFromSearchParameters } from "../src/lib/server/usage-page-state.ts";

const UUID = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

test("a canonical ChatGPT URL is lookup text, not a session identity", () => {
    const state = usageViewStateFromSearchParameters({
        sessionId: ` https://chatgpt.com/c/${UUID.toUpperCase()} `
    });
    assert.equal(state.sessionId, null);
    assert.deepEqual(state.chatgptReference, {
        kind: "conversation",
        uuid: UUID,
        source: "url"
    });
});

test("a bare UUID keeps exact session lookup and is also flagged as a ChatGPT alias candidate", () => {
    const state = usageViewStateFromSearchParameters({ sessionId: UUID });
    assert.equal(state.sessionId, UUID);
    assert.equal(state.chatgptReference?.kind, "conversation");
});

test("ordinary and foreign inputs are distinguished", () => {
    assert.equal(usageViewStateFromSearchParameters({ sessionId: "native:chatgpt:0123456789abcdef01234567" }).chatgptReference, null);
    assert.deepEqual(usageViewStateFromSearchParameters({ sessionId: `https://evil.test/c/${UUID}` }).chatgptReference, {
        kind: "rejected",
        reason: "foreign-url"
    });
    assert.equal(usageViewStateFromSearchParameters({ sessionId: `https://chat.openai.com/c/${UUID}` }).chatgptReference?.kind, "rejected");
});
