import assert from "node:assert/strict";
import test from "node:test";

import * as resourceContext from "../src/telemetry/resource-context/index.ts";

test("resource context exposes its canonical workspace key API", () => {
    assert.deepEqual(
        new Set(Object.keys(resourceContext)),
        new Set(["AUTODEV_WORKSPACE_KEY_HEADER", "OTEL_RESOURCE_ATTRIBUTES_ENV", "safeAutoDevelopmentWorkspaceKey"])
    );
});
