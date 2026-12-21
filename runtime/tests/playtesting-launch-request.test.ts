import assert from "node:assert/strict";
import test from "node:test";

import { playtestLaunchRequestSchema } from "../src/playtesting/launch-request-schema.ts";
import { visualLaunchRequest } from "./support/playtesting-launch.ts";

test("a complete visual launch request parses", () => {
    assert.deepEqual(playtestLaunchRequestSchema.parse(visualLaunchRequest()), visualLaunchRequest());
    assert.equal(playtestLaunchRequestSchema.safeParse({ ...visualLaunchRequest(), areasOfFocus: null }).success, true);
});

test("every launch field is required", () => {
    for (const field of Object.keys(visualLaunchRequest())) {
        const request = Object.fromEntries(Object.entries(visualLaunchRequest()).filter(([key]) => key !== field));
        assert.equal(playtestLaunchRequestSchema.safeParse(request).success, false, field);
    }
});

test("undeclared fields, unknown modes, and malformed identifiers are rejected", () => {
    for (const overrides of [
        { command: "node game.mjs" },
        { mode: "unknown" },
        { requestId: "contains spaces" },
        { capabilityRevision: "short" },
        { workspaceId: "no-repository" },
        { limits: { ...visualLaunchRequest().limits, undeclared: 1 } }
    ]) {
        assert.equal(playtestLaunchRequestSchema.safeParse({ ...visualLaunchRequest(), ...overrides }).success, false, JSON.stringify(overrides));
    }
});
