import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

const root = new URL("../../", import.meta.url);
const trackedFiles = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8"
})
    .split("\0")
    .filter(Boolean)
    .filter((file) => existsSync(join(new URL("../../", import.meta.url).pathname, file)));

const approvedLegacyFiles = new Set([
    ".rulesync/skills/resolve-merge-conflicts/scripts/extract_conflict_context.py",
    // Thin process-dispatch / launchd / OpenLIT shell shims.
    "scripts/bootstrap-repo-exclusions.sh",
    "scripts/ensure-autodev-console.sh",
    "scripts/ensure-autodev-model-router.sh",
    "scripts/ensure-autodev-opencli-proxy.sh",
    "scripts/install.sh",
    "scripts/run-autodev-hook.sh",
    "scripts/run-autodev-mcp.sh",
    "scripts/run-ci-provider.sh",
    "scripts/run-autodev-console.sh",
    "scripts/run-autodev-model-router.sh",
    "scripts/run-autodev-opencli-proxy.sh",
    "scripts/run-provider-agent.sh",
    "config/openlit/assets/clickhouse-init.sh",
    "eslint.config.js",
    // Root release gate and semantic-release config (loaded directly by CI and semantic-release).
    "release-gate.js",
    "release.config.js",
    "scripts/openlit/apply-patches.sh",
    "scripts/openlit/bootstrap-otlp-key.sh",
    "scripts/openlit/bootstrap-secrets.sh",
    "scripts/openlit/build-local.sh",
    "scripts/openlit/down.sh",
    "scripts/openlit/pin-image.sh",
    "scripts/openlit/up.sh",
    // Approved Python playtesting statistics worker (scipy/statsmodels).
    "runtime/src/playtesting/statistics/python_script/__init__.py",
    "runtime/src/playtesting/statistics/python_script/__main__.py",
    "runtime/src/playtesting/statistics/python_script/analysis.py",
    "runtime/src/playtesting/statistics/python_script/library_versions.py",
    // Cross-language synthetic playtesting protocol fixtures (docs/playtesting-target-state.md).
    "runtime/tests/fixtures/playtesting/node-fixture-adapter.mjs",
    "runtime/tests/fixtures/playtesting/node-fixture-game.mjs",
    "runtime/tests/fixtures/playtesting/python-stdio-adapter.py",
    // Vendored upstream library (not first-party implementation).
    "runtime/vendor/jev-playtest-lab/src/core.js",
    "runtime/vendor/jev-playtest-lab/test/core.test.js"
]);

const forbiddenImplementationFiles = trackedFiles.filter((file) => {
    if (approvedLegacyFiles.has(file)) return false;
    return /\.(?:c?js|mjs|py|sh)$/u.test(file);
});

test("first-party implementation inventory uses native TypeScript", { skip: process.env.AUTODEV_ENFORCE_INVENTORY !== "1" }, () => {
    assert.deepEqual(forbiddenImplementationFiles, [], `legacy implementation files remain:\n${forbiddenImplementationFiles.join("\n")}`);
});

test("approved non-TypeScript files remain explicit and bounded", () => {
    assert.deepEqual(
        trackedFiles.filter((file) => /\.(?:c?js|mjs|py|sh)$/u.test(file) && approvedLegacyFiles.has(file)).sort(compareStrings),
        [...approvedLegacyFiles].sort(compareStrings)
    );
});

test("AutoDev standalone OTel Collector sidecar files are not re-tracked", () => {
    // The AutoDev-owned standalone Collector must not return as a replacement
    // sidecar. No replacement file is allowed in any of these locations.
    const removedAutoDevelopmentFiles = [
        "runtime/src/platform/otel-collector.ts",
        "runtime/src/platform/otel-provision.ts",
        "config/otel/collector.yaml",
        "config/otel/collector.version",
        "config/otel/collector-artifacts.json",
        "scripts/otel/ensure-autodev-otel-collector.sh",
        "scripts/otel/provision-autodev-otel-collector.sh",
        "scripts/otel/run-autodev-otel-collector.sh",
        "config/launchagents/com.codex.otel-collector.plist"
    ];
    const trackedSet = new Set(trackedFiles);
    for (const filePath of removedAutoDevelopmentFiles) {
        assert.equal(trackedSet.has(filePath), false, `${filePath} must not be re-tracked as a replacement sidecar source`);
        assert.equal(approvedLegacyFiles.has(filePath), false, `${filePath} must not be re-approved as a legacy Collector source`);
    }
    // No replacement scripts/otel/ or config/otel/ sidecar may be added under
    // those prefixes either.
    for (const file of trackedFiles) {
        assert.equal(file.startsWith("scripts/otel/"), false, `${file} must not be re-tracked under scripts/otel/ as a replacement sidecar`);
        assert.equal(file.startsWith("config/otel/"), false, `${file} must not be re-tracked under config/otel/ as a replacement sidecar`);
    }
});

test("first-party shell scripts do not fall back to NVM", () => {
    const rootPath = new URL("../../", import.meta.url).pathname;
    const shellScripts = trackedFiles.filter((file) => file.startsWith("scripts/") && file.endsWith(".sh"));
    for (const file of shellScripts) {
        const content = readFileSync(join(rootPath, file), "utf8");
        assert.doesNotMatch(content, /\.nvm\//u, `${file} must resolve Node via AUTODEV_NODE_BIN / PNPM_HOME rather than .nvm`);
    }
});
