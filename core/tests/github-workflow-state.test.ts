/**
The GitHub Actions workflow state vocabulary Core owns.

The states the Actions API reports and the subset a write may change are one
list in Core, so the Control API contract, the Runtime and the Console read
the same words: a state Core knows is published as it is, a state outside the
vocabulary is never guessed at, and a deleted workflow is not mutable.
*/
import assert from "node:assert/strict";
import test from "node:test";

import {
    GITHUB_WORKFLOW_MUTABLE_STATES,
    GITHUB_WORKFLOW_STATES,
    githubWorkflowKnownStateSchema,
    githubWorkflowMutableStateSchema,
    githubWorkflowStateSchema,
    isGithubWorkflowKnownState,
    isGithubWorkflowMutableState
} from "../src/github/workflow-state.ts";

test("Core knows every state the GitHub Actions API reports", () => {
    assert.deepEqual([...GITHUB_WORKFLOW_STATES], ["active", "disabled_manually", "disabled_inactivity", "deleted"]);
    for (const state of GITHUB_WORKFLOW_STATES) {
        assert.equal(githubWorkflowKnownStateSchema.safeParse(state).success, true, state);
        assert.equal(isGithubWorkflowKnownState(state), true, state);
    }
});

test("a state outside the vocabulary is never guessed at", () => {
    for (const state of ["unknown", "unavailable", "paused", ""]) {
        assert.equal(githubWorkflowKnownStateSchema.safeParse(state).success, false, state);
        assert.equal(isGithubWorkflowKnownState(state), false, state);
    }
    assert.equal(isGithubWorkflowKnownState(undefined), false);
});

test("a deleted workflow is known but not mutable", () => {
    assert.equal(isGithubWorkflowKnownState("deleted"), true);
    assert.equal(isGithubWorkflowMutableState("deleted"), false);
    assert.equal(githubWorkflowMutableStateSchema.safeParse("deleted").success, false);
    assert.equal(githubWorkflowStateSchema.safeParse("deleted").success, true);
});

test("every mutable state is a known state", () => {
    assert.deepEqual([...GITHUB_WORKFLOW_MUTABLE_STATES], ["active", "disabled_manually", "disabled_inactivity"]);
    for (const state of GITHUB_WORKFLOW_MUTABLE_STATES) {
        assert.equal(isGithubWorkflowKnownState(state), true, state);
        assert.equal(isGithubWorkflowMutableState(state), true, state);
        assert.equal(githubWorkflowMutableStateSchema.safeParse(state).success, true, state);
    }
});

test("a workflow carries a known state or unknown", () => {
    assert.equal(githubWorkflowStateSchema.safeParse("active").success, true);
    assert.equal(githubWorkflowStateSchema.safeParse("deleted").success, true);
    assert.equal(githubWorkflowStateSchema.safeParse("unknown").success, true);
    assert.equal(githubWorkflowStateSchema.safeParse("unavailable").success, false);
    assert.equal(githubWorkflowStateSchema.safeParse("paused").success, false);
});
