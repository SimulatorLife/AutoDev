import assert from "node:assert/strict";
import test from "node:test";

import { runMain } from "@simulatorlife/autodev-runtime/cli";

test("gateway external admission commands are retired in favor of Incur operations", () => {
    assert.throws(() => runMain(["gateway", "external", "list"]), /unsupported gateway command: external/u);
});
