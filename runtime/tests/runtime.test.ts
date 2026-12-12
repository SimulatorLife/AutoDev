import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_AGENT_DETAIL_OPERATION_NAME,
    CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
    CONTROL_API_AGENTS_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_HOOKS_APPLIED_OPERATION_NAME,
    CONTROL_API_HOOKS_OPERATION_NAME,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
    CONTROL_API_PERMISSIONS_OPERATION_NAME,
    CONTROL_API_ROUTING_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME
} from "@simulatorlife/autodev-core";

import {
    CONTROL_API_PATHS,
    getDefaultConcurrencyManager,
    getDefaultExecutionContract,
    getDefaultPersistenceManager,
    getDefaultRouterLifecycle,
    playtesting,
    ROUTES,
    ROUTING_POLICY
} from "../src/index.ts";

test("runtime exports canonical Control API paths", () => {
    assert.equal(CONTROL_API_PATHS.providers, "/control/providers");
    assert.equal(
        `${CONTROL_API_PATHS.operations}/${CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME}`,
        "/control/operations/update-model-enablement"
    );
    assert.equal(CONTROL_API_PATHS.mcps, "/control/mcps");
    assert.equal(CONTROL_API_PATHS.workspaces, "/control/workspaces");
    assert.equal(CONTROL_API_PATHS.operations, "/control/operations");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_AGENTS_OPERATION_NAME}`, "/control/operations/get-agents");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_AGENT_DETAIL_OPERATION_NAME}`, "/control/operations/get-agent-detail");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`, "/control/operations/get-evaluations");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_HOOKS_OPERATION_NAME}`, "/control/operations/get-hooks");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_HOOKS_APPLIED_OPERATION_NAME}`, "/control/operations/get-hooks-applied");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_PERMISSIONS_OPERATION_NAME}`, "/control/operations/get-permissions");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_ROUTING_OPERATION_NAME}`, "/control/operations/get-routing");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_PROMPTS_OPERATION_NAME}`, "/control/operations/get-prompts");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_PROMPT_DETAIL_OPERATION_NAME}`, "/control/operations/get-prompt-detail");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME}`, "/control/operations/list-prompt-versions");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_PROMPT_VERSION_OPERATION_NAME}`, "/control/operations/get-prompt-version");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_SKILLS_OPERATION_NAME}`, "/control/operations/get-skills");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_SKILL_CONTENT_OPERATION_NAME}`, "/control/operations/get-skill-content");
    assert.equal(CONTROL_API_PATHS.playtesting, "/control/playtesting");
    assert.equal(typeof playtesting.runPlaytestEpisode, "function");
    assert.equal(typeof playtesting.RuntimePlaytestStatAnalysis, "function");
});

test("runtime router exports policy and routes", () => {
    assert.ok(ROUTES);
    assert.ok(ROUTING_POLICY);
    assert.ok(typeof getDefaultConcurrencyManager === "function");
    assert.ok(typeof getDefaultExecutionContract === "function");
    assert.ok(typeof getDefaultRouterLifecycle === "function");
    assert.ok(typeof getDefaultPersistenceManager === "function");
});
