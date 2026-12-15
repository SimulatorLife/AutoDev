import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const knipConfiguration = readFileSync(new URL("../knip.jsonc", import.meta.url), "utf8");

test("Knip tracks Playwright files without importing the runtime config", () => {
    assert.match(knipConfiguration, /"playwright"\s*:\s*false/u);
    assert.match(knipConfiguration, /"e2e\/\*\*\/\*\.spec\.ts"/u);
    for (const fixture of ["control-api-state-proxy", "openlit-usage-fixture", "playtesting-control-api-fixture"]) {
        assert.ok(knipConfiguration.includes(`e2e/${fixture}.ts`), fixture);
    }
});
