import assert from "node:assert/strict";
import test from "node:test";

import {
    isControlApiSearchResult,
    isSearchDestinationMatch,
    isSearchSource,
    rejectedSearchReference,
    searchFailureMessage
} from "../src/components/navigation/search-destinations.ts";

test("sections match word by word on their name and purpose, in any order", () => {
    const section = { title: "Playtesting", detail: "Run and review playtest sessions" };
    assert.equal(isSearchDestinationMatch(section, "sessions PLAYTEST"), true);
    assert.equal(isSearchDestinationMatch(section, "playtest absent"), false);
});

test("search status distinguishes sources that could not be searched from an unavailable search", () => {
    assert.equal(searchFailureMessage(["models"]), "Some sources could not be searched: Models. Section results remain available.");
    assert.match(searchFailureMessage(["configuration"]), /^Search is unavailable: search configuration\./u);
    assert.match(searchFailureMessage(["endpoint"]), /^Search is unavailable: search service\./u);
});

test("only canonical search results and sources are accepted from the search endpoint", () => {
    assert.equal(isSearchSource("agentRoles"), true);
    assert.equal(isSearchSource("records"), false);
    assert.equal(
        isControlApiSearchResult({ kind: "goal", id: "g", title: "G", detail: "Goal", consolePath: "/usage?goalId=g", matchType: "exact" }),
        true
    );
    assert.equal(isControlApiSearchResult({ kind: "goal", id: "g", title: "G", detail: "Goal", consolePath: "/usage", matchType: "fuzzy" }), false);
});

test("a foreign or non-conversation link is rejected with a reason instead of being searched", () => {
    assert.match(rejectedSearchReference("https://chat.openai.com/c/6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d") ?? "", /^Only canonical/u);
    assert.equal(rejectedSearchReference("https://chatgpt.com/c/6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"), null);
    for (const query of ["codex", "task-fc1d24ba-803", "mvs_ccc0f15d0dcd4c649d6bbe15b7a82511"]) {
        assert.equal(rejectedSearchReference(query), null, query);
    }
});
