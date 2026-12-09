import assert from "node:assert/strict";
import test from "node:test";

import { exactSessionId } from "../src/diagnostics/index.ts";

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
