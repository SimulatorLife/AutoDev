import assert from "node:assert/strict";
import test from "node:test";

import {
    chatgptLookupResult,
    executionLookupResults,
    isSearchDestinationMatch,
    searchDestinations,
    searchFailureMessage
} from "../src/components/navigation/search-destinations.ts";

test("search indexes canonical providers, models, roles, and workspace records with their real routes", () => {
    const results = searchDestinations({
        providers: { providers: [{ id: "codex" }] } as never,
        models: {
            models: [{ id: "gpt-5", provider: "codex", displayName: "GPT Five" }]
        } as never,
        agents: {
            agents: [{ id: "worker-agent-id", role: "worker" }]
        } as never,
        workspaces: {
            catalogStatus: "valid",
            workspaces: [{ id: "owner/repo" }]
        } as never
    });
    assert.deepEqual(
        results.map(({ type, path }) => [type, path]),
        [
            ["Provider", "/providers/codex"],
            ["Model", "/providers/codex/models/gpt-5"],
            ["Agent role", "/agents/worker-agent-id"],
            ["Workspace", "/workspaces/owner/repo"]
        ]
    );
    assert.equal(isSearchDestinationMatch(results[1]!, "gpt codex"), true);
    assert.equal(isSearchDestinationMatch(results[3]!, "owner repo"), true);
    assert.equal(isSearchDestinationMatch(results[0]!, "PROVIDER CODEX"), true);
    assert.equal(isSearchDestinationMatch(results[2]!, "absent"), false);
});

test("search failure status distinguishes partial and total record-source failures", () => {
    assert.match(searchFailureMessage(["models"]), /^Some search records are unavailable: Models\./u);
    assert.match(
        searchFailureMessage(["configuration", "providers", "models", "agentRoles", "workspaces"]),
        /^Search records are unavailable: search configuration/u
    );
    assert.match(
        searchFailureMessage(["endpoint", "providers", "models", "agentRoles", "workspaces"]),
        /Section results remain available\. Reopen Search to retry\.$/u
    );
});

test("a ChatGPT UUID or canonical URL links to the Usage session lookup, never a guessed session", () => {
    const uuid = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    for (const query of [uuid, `https://chatgpt.com/c/${uuid}`]) {
        const result = chatgptLookupResult(query);
        assert.equal(result?.kind, "lookup");
        assert.equal(result?.kind === "lookup" ? result.path : "", `/usage?${new URLSearchParams({ sessionId: query }).toString()}`);
    }
    assert.equal(chatgptLookupResult("codex"), null);
});

test("a foreign ChatGPT-like URL is rejected rather than searched", () => {
    const result = chatgptLookupResult("https://chat.openai.com/c/6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d");
    assert.equal(result?.kind, "rejected");
});


test("exact task and goal IDs produce distinct Usage destinations without guessing session identity", () => {
    const taskId = "task-fc1d24ba-803";
    const goalId = "03a18eb6-7f30-451d-9495-124c7495185c";
    assert.equal(executionLookupResults(taskId)[0]?.path, "/usage?taskId=" + taskId);
    assert.equal(executionLookupResults(goalId)[0]?.path, "/usage?goalId=" + goalId);
    assert.equal(chatgptLookupResult(goalId)?.kind, "lookup");
    assert.deepEqual(executionLookupResults("task-../secret"), []);
    assert.deepEqual(executionLookupResults("https://chatgpt.com/c/" + goalId), []);
});
