import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

import runtimeManifest from "../../runtime/package.json" with { type: "json" };

test("router status has no standalone CLI entrypoint", () => {
    assert.equal(Reflect.get(runtimeManifest.exports, "./cli/router-status"), undefined);
    assert.equal(existsSync(new URL("../../runtime/src/cli/router-status.ts", import.meta.url)), false);
});
