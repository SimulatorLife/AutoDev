import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_AGENTS_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_HOOKS_OPERATION_NAME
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
    assert.equal(CONTROL_API_PATHS.models, "/control/models");
    assert.equal(CONTROL_API_PATHS.mcps, "/control/mcps");
    assert.equal(CONTROL_API_PATHS.skills, "/control/skills");
    assert.equal(CONTROL_API_PATHS.permissions, "/control/permissions");
    assert.equal(CONTROL_API_PATHS.prompts, "/control/prompts");
    assert.equal(CONTROL_API_PATHS.workspaces, "/control/workspaces");
    assert.equal(CONTROL_API_PATHS.routing, "/control/routing");
    assert.equal(CONTROL_API_PATHS.operations, "/control/operations");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_AGENTS_OPERATION_NAME}`, "/control/operations/get-agents");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_EVALUATIONS_OPERATION_NAME}`, "/control/operations/get-evaluations");
    assert.equal(`${CONTROL_API_PATHS.operations}/${CONTROL_API_HOOKS_OPERATION_NAME}`, "/control/operations/get-hooks");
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
