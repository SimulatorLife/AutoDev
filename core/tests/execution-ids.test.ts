import assert from "node:assert/strict";
import test from "node:test";

import { exactSessionId, exactSessionReference, isExactExecutionReference } from "../src/diagnostics/index.ts";

test("recognises the session id each supported host shows its operator", () => {
    // MiniMax Code shows the session id its own application owns.
    assert.equal(exactSessionId("mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"), "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511");
    // Claude Code and a Codex rollout are both filed under a UUID.
    assert.equal(exactSessionId("6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"), "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d");
    // AutoDev's own delegated sessions and host-native identities are pasted as
    // they stand.
    assert.equal(exactSessionId("child-explorer-4ce742ca"), "child-explorer-4ce742ca");
    assert.equal(
        exactSessionId("native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"),
        "native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"
    );
});

test("trims the id it recognises", () => {
    assert.equal(exactSessionId("  mvs_ccc0f15d0dcd4c649d6bbe15b7a82511  "), "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511");
});

test("refuses text that is not shaped like a session id", () => {
    for (const value of [
        "",
        " ".repeat(3),
        "codex",
        "task-fc1d24ba-803",
        "mvs_",
        "mvs_ccc0f15d0dcd4c649d6bbe15b7a8251",
        "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511x",
        "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4",
        "https://chatgpt.com/c/6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
        "native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511/../secret",
        "child-explorer-4ce742ca/../secret"
    ]) {
        assert.equal(exactSessionId(value), null, value);
    }
});

test("free-form search input is classified as an execution reference from its shape alone", () => {
    for (const reference of [
        "task-fc1d24ba-803",
        "03a18eb6-7f30-451d-9495-124c7495185c",
        "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511",
        "child-explorer-4ce742ca",
        "native:minimax_code:mvs_ccc0f15d0dcd4c649d6bbe15b7a82511",
        "local:orchestrator:01a0ba14-d54c-78f2-9367-3f80e9a8f75f",
        "https://chatgpt.com/c/6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
        // A foreign conversation link is still a reference: it is rejected, never text-searched.
        "https://chat.openai.com/c/6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
    ]) {
        assert.equal(isExactExecutionReference(` ${reference} `), true, reference);
    }
    for (const text of ["", "codex", "owner/repo", "gpt-5", "worker", "process-fallback", "local:"]) {
        assert.equal(isExactExecutionReference(text), false, text);
    }
});

test("an AutoDev session id is an exact session reference only with an identity after its namespace", () => {
    assert.equal(exactSessionReference(" local:orchestrator:abc "), "local:orchestrator:abc");
    assert.equal(exactSessionReference("chatgpt:0123456789abcdef"), "chatgpt:0123456789abcdef");
    assert.equal(exactSessionReference("local:"), null);
    assert.equal(exactSessionReference("task-fc1d24ba-803"), null);
});
