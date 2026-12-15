import assert from "node:assert/strict";
import test from "node:test";

import type { UsageFilterSelection } from "@simulatorlife/autodev-core";

import { usageOperationQueryForSelection } from "../src/features/usage/usage-contract.ts";

test("Usage selections map once into the generated operation input", () => {
    const selection: UsageFilterSelection = {
        range: "CUSTOM",
        values: {
            workspace: ["alpha", "beta"],
            provider: ["openai"],
            model: ["gpt-6"],
            agent: ["orchestrator"],
            skill: ["test-coverage"]
        },
        customRange: {
            startDate: "2026-12-01",
            endDate: "2026-12-14"
        }
    };

    assert.deepEqual(usageOperationQueryForSelection(selection, "dashboard-refresh"), {
        scope: "dashboard-refresh",
        range: "CUSTOM",
        workspace: ["alpha", "beta"],
        provider: ["openai"],
        model: ["gpt-6"],
        agent: ["orchestrator"],
        skill: ["test-coverage"],
        startDate: "2026-12-01",
        endDate: "2026-12-14"
    });
});

test("active-session selections use the live operation without historical bounds", () => {
    const selection: UsageFilterSelection = {
        range: "ACTIVE_SESSIONS",
        values: { agent: ["worker"] }
    };
    const query = usageOperationQueryForSelection(selection, "active-sessions-refresh");

    assert.deepEqual(query, {
        scope: "active-sessions-refresh",
        range: "ACTIVE_SESSIONS",
        workspace: [],
        provider: [],
        model: [],
        agent: ["worker"],
        skill: []
    });
    assert.equal("startDate" in query, false);
    assert.equal("endDate" in query, false);
});
