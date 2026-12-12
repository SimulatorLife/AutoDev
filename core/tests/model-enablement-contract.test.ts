import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_MODEL_ENABLEMENT_MODEL_ID_PATTERN,
    CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME,
    controlApiModelEnablementUpdateOptionsSchema
} from "../src/control-api/models.ts";

test("model enablement has one strict, normalized operation contract", () => {
    assert.equal(CONTROL_API_MODEL_ENABLEMENT_UPDATE_OPERATION_NAME, "update-model-enablement");
    assert.deepEqual(controlApiModelEnablementUpdateOptionsSchema.parse({ provider: "Codex", model: "gpt-6-luna", enabled: false }), {
        provider: "codex",
        model: "gpt-6-luna",
        enabled: false
    });
    assert.equal(CONTROL_API_MODEL_ENABLEMENT_MODEL_ID_PATTERN.test("gpt-6-luna"), true);
    assert.equal(controlApiModelEnablementUpdateOptionsSchema.safeParse({ provider: "bad/provider", model: "gpt-6", enabled: true }).success, false);
    assert.equal(controlApiModelEnablementUpdateOptionsSchema.safeParse({ provider: "codex", model: "bad/model", enabled: true }).success, false);
    assert.equal(
        controlApiModelEnablementUpdateOptionsSchema.safeParse({ provider: "codex", model: "gpt-6", enabled: true, extra: "value" }).success,
        false
    );
    assert.equal(controlApiModelEnablementUpdateOptionsSchema.safeParse({ provider: "codex", model: "gpt-6", enabled: "false" }).success, false);
});
