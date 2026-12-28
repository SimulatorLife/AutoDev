import assert from "node:assert/strict";
import test from "node:test";

import { CONTROL_API_OPERATION_HISTORY_OUTCOMES } from "@simulatorlife/autodev-core";

import { operationHistoryEntrySchema } from "../src/control-api/shared.ts";

test("operation history outcomes have one canonical vocabulary", () => {
    assert.deepEqual(CONTROL_API_OPERATION_HISTORY_OUTCOMES, ["ok", "denied", "error"]);

    const entry = {
        action: "provider-role.updated",
        resource: "provider/claude",
        timestamp: "2026-01-01T00:00:00.000Z",
        actor: null,
        reason: null,
        changes: {
            desiredGeneration: null,
            observedGeneration: null,
            restartRequired: false
        }
    };

    for (const outcome of CONTROL_API_OPERATION_HISTORY_OUTCOMES) {
        assert.equal(operationHistoryEntrySchema.safeParse({ ...entry, outcome }).success, true);
    }
    assert.equal(operationHistoryEntrySchema.safeParse({ ...entry, outcome: "cancelled" }).success, false);
});
