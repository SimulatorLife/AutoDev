import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { parseJsoncObject } from "@simulatorlife/autodev-data/files";

const knipConfig = readFileSync(new URL("../knip.jsonc", import.meta.url), "utf8");

test("Console acceptance resolves the browser CLI through its owning workspace", () => {
    const config = parseJsoncObject(knipConfig) as { workspaces: Record<string, { ignoreBinaries?: string[] }> };
    const root = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const consoleManifest = JSON.parse(readFileSync(new URL("../console/package.json", import.meta.url), "utf8"));
    const workflow = readFileSync(new URL("../.github/workflows/gates.yml", import.meta.url), "utf8");
    assert.ok(consoleManifest.devDependencies["@playwright/test"]);
    assert.equal(root.devDependencies["@playwright/test"], undefined);
    assert.ok(config.workspaces["."]);
    assert.equal(config.workspaces["."].ignoreBinaries, undefined);
    for (const script of ["acceptance:install", "test:acceptance"]) {
        assert.match(consoleManifest.scripts[script], /^playwright /u);
        assert.ok(workflow.includes(`pnpm --filter ${consoleManifest.name} run ${script}`), script);
    }
    assert.ok(consoleManifest.scripts["test:playtesting:browser"].endsWith("pnpm run test:acceptance"));
});

test("the production scan keeps the shared configuration and adds only its own rules", async () => {
    const shared = parseJsoncObject(knipConfig) as { workspaces: Record<string, { entry: string[] }> };
    const { default: production } = await import("../knip.production.ts");
    assert.deepEqual(Object.keys(production.workspaces), Object.keys(shared.workspaces));
    assert.equal(production.ignoreExportsUsedInFile, true);
    assert.ok(shared.workspaces.runtime?.entry.every((entry) => production.workspaces.runtime.entry.includes(entry)));
    const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(scripts["knip:production"], "knip --production --config knip.production.ts");
    assert.equal(scripts.knip, "knip");
});

test("Knip tracks Playwright files without importing the runtime config", () => {
    assert.match(knipConfig, /"playwright"\s*:\s*false/u);
    assert.match(knipConfig, /"e2e\/\*\*\/\*\.spec\.ts"/u);
    for (const fixture of ["control-api-state-proxy", "openlit-usage-fixture", "playtesting-control-api-fixture"]) {
        assert.ok(knipConfig.includes(`e2e/${fixture}.ts`), fixture);
    }
});
