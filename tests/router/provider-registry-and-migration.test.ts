import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    AllocationUnavailableError,
    loadRoutingConfig,
    RoutingPolicy,
    validateRoutingConfig
} from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { migrateLegacyRoutingConfig } from "@simulatorlife/autodev-runtime/router";

function withTempDir(run: (dir: string) => void): void {
    const dir = mkdtempSync(path.join(tmpdir(), "autodev-provider-registry-"));
    try {
        run(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

test("loadRoutingConfig parses JSONC comments and fails closed on missing or invalid files without fallback", () =>
    withTempDir((dir) => {
        const jsoncPath = path.join(dir, "providers.jsonc");
        writeFileSync(
            jsoncPath,
            `// Comment line\n/* Block comment */\n{\n  "providers": {\n    "claude": {\n      "pattern": "^sonnet$",\n      "baseUrl": "acp://claude-agent-acp",\n      "envKey": null,\n    },\n  },\n}\n`
        );
        const loaded = loadRoutingConfig({ CODEX_ROUTER_CONFIG_FILE: jsoncPath });
        assert.equal(loaded.file, jsoncPath);
        assert.deepEqual(Object.keys(loaded.config.providers), ["claude"]);

        const missingPath = path.join(dir, "missing.jsonc");
        assert.throws(() => loadRoutingConfig({ CODEX_ROUTER_CONFIG_FILE: missingPath }));
    }));

test("validateRoutingConfig rejects legacy static model, tier, role, and orchestrator keys", () => {
    const base = {
        providers: {
            claude: {
                pattern: "^sonnet$",
                baseUrl: "acp://claude-agent-acp",
                envKey: null
            }
        }
    };
    assert.doesNotThrow(() => validateRoutingConfig(base));
    for (const forbidden of ["providerGroups", "roles", "orchestrator", "routes"]) {
        assert.throws(
            () => validateRoutingConfig({ ...base, [forbidden]: {} }),
            new RegExp(`must not define static '${forbidden}'`, "u")
        );
    }
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    claude: { ...base.providers.claude, models: { default: "sonnet" } }
                }
            }),
        /must not define static models/u
    );
});

test("fresh installation uses neutral automatic allocation with empty/missing/stale/ambiguous discovery handled safely", () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);

    // 1. Missing/empty discovery: fails closed with explicit unavailable verdict (zero hardcoded fallback).
    assert.throws(
        () => policy.selectSessionCandidate("worker"),
        (error: unknown) =>
            error instanceof AllocationUnavailableError && /no discovered models available/u.test(error.message)
    );

    // 2. Stale discovery: automatic allocation refuses stale unconfirmed snapshots,
    // while explicit operator selections are preserved unchanged.
    policy.setDiscoveredProviderModels(
        "claude",
        [{ id: "claude-sonnet-5-5", displayName: "Sonnet", routeability: { status: "supported" } }],
        { status: "stale" }
    );
    assert.throws(
        () => policy.selectSessionCandidate("worker"),
        (error: unknown) => error instanceof AllocationUnavailableError && /model discovery is stale/u.test(error.message)
    );
    policy.setProviderAssignment("claude", "subagent", { priority: 1, model: "claude-sonnet-5-5" });
    const preserved = policy.selectSessionCandidate("worker");
    assert.equal(preserved.provider, "claude");
    assert.equal(preserved.model, "claude-sonnet-5-5");

    // 3. Reset clears operator preferences back to unset neutral automatic allocation.
    policy.resetProviderOverrides();
    assert.throws(() => policy.selectSessionCandidate("worker"), AllocationUnavailableError);

    // 4. Fresh observed discovery enables automatic selection without config edits.
    policy.setDiscoveredProviderModels(
        "codex",
        [{ id: "gpt-6-luna", displayName: "GPT-6 Luna", routeability: { status: "supported" } }],
        { status: "observed" }
    );
    const autoCandidate = policy.selectSessionCandidate("worker");
    assert.equal(autoCandidate.provider, "codex");
    assert.equal(autoCandidate.model, "gpt-6-luna");
    assert.equal(autoCandidate.reasoningEffort, undefined);

    // 5. Ambiguous unqualified model across overlapping providers fails closed instead of guessing.
    policy.setDiscoveredProviderModels(
        "copilot",
        [{ id: "gpt-6-luna", displayName: "GPT-6 Luna", routeability: { status: "supported" } }],
        { status: "declared" }
    );
    assert.throws(
        () => policy.selectSessionCandidate("worker", { constraints: { model: "gpt-6-luna" } }),
        (error: unknown) => error instanceof AllocationUnavailableError && /ambiguous across multiple providers/u.test(error.message)
    );
    // Explicit provider + model resolves unambiguously.
    const explicit = policy.selectSessionCandidate("worker", { constraints: { provider: "copilot", model: "gpt-6-luna" } });
    assert.equal(explicit.provider, "copilot");
    assert.equal(explicit.model, "gpt-6-luna");
});

test("migrateLegacyRoutingConfig never seeds fresh installs, cleans up legacy symlinks, and migrates customized files atomically", () =>
    withTempDir((dir) => {
        // Fresh installation: no legacy file, no state file created.
        const freshHome = path.join(dir, "fresh");
        mkdirSync(freshHome, { recursive: true });
        const freshResult = migrateLegacyRoutingConfig(freshHome);
        assert.equal(freshResult.migrated, false);
        assert.equal(freshResult.reason, "no_legacy_file");
        assert.equal(existsSync(path.join(freshHome, "codex-router-state.json")), false);

        // Standard symlink installation: removes symlink without importing historical shipped defaults.
        const symlinkHome = path.join(dir, "symlink");
        mkdirSync(symlinkHome, { recursive: true });
        const target = path.join(dir, "shipped-model-routing.json");
        writeFileSync(target, JSON.stringify({ providerGroups: { default: [["claude"]] } }));
        symlinkSync(target, path.join(symlinkHome, "codex-model-routing.json"));
        const symlinkResult = migrateLegacyRoutingConfig(symlinkHome);
        assert.equal(symlinkResult.migrated, false);
        assert.equal(symlinkResult.removedLegacyFile, true);
        assert.equal(symlinkResult.reason, "removed_legacy_symlink");
        assert.equal(existsSync(path.join(symlinkHome, "codex-model-routing.json")), false);
        assert.equal(existsSync(path.join(symlinkHome, "codex-router-state.json")), false);

        // Customized regular legacy file + existing runtime state: preserves existing runtime overrides,
        // imports missing legacy preferences, writes atomically, removes legacy file, and is idempotent.
        const customHome = path.join(dir, "custom");
        mkdirSync(customHome, { recursive: true });
        const statePath = path.join(customHome, "codex-router-state.json");
        const legacyPath = path.join(customHome, "codex-model-routing.json");
        writeFileSync(
            statePath,
            JSON.stringify({
                schema: "autodev-router-persisted-state-v4",
                disabledProviders: ["minimax"],
                providerLimits: { claude: { perSession: 2, acrossSessions: 4 } },
                roleAssignments: {
                    claude: { orchestrator: { priority: 1, model: "claude-opus-5-5", reasoningEffort: "high" } }
                }
            })
        );
        writeFileSync(
            legacyPath,
            JSON.stringify({
                providerGroups: { orchestrator: [["codex"], ["claude"]], default: [["claude"], ["codex"]] },
                providers: {
                    claude: { models: { orchestrator: "sonnet", default: "sonnet", smart: "claude-opus-5-5" } },
                    codex: { models: { orchestrator: "gpt-6-luna", default: "gpt-6-luna" } }
                },
                roles: { default: { tier: "default" }, smart: { tier: "smart" } },
                orchestrator: { alias: "autodev/orchestrator", tier: "orchestrator", reasoningEffort: { claude: "low", codex: "medium" } }
            })
        );
        const migrated = migrateLegacyRoutingConfig(customHome);
        assert.equal(migrated.migrated, true);
        assert.equal(migrated.removedLegacyFile, true);
        assert.equal(existsSync(legacyPath), false);

        const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, any>;
        assert.deepEqual(state.disabledProviders, ["minimax"]);
        assert.deepEqual(state.providerLimits, { claude: { perSession: 2, acrossSessions: 4 } });
        // Existing runtime override wins over legacy file.
        assert.deepEqual(state.roleAssignments.claude.orchestrator, {
            priority: 1,
            model: "claude-opus-5-5",
            reasoningEffort: "high"
        });
        // Missing slots imported from legacy file.
        assert.deepEqual(state.roleAssignments.codex.orchestrator, {
            priority: 1,
            model: "gpt-6-luna",
            reasoningEffort: "medium"
        });
        assert.equal(state.agentModels.claude.smart, "claude-opus-5-5");
        assert.equal(state.routingPolicyMigration.version, 1);

        // Idempotent re-run.
        const rerun = migrateLegacyRoutingConfig(customHome);
        assert.equal(rerun.migrated, false);
        assert.equal(rerun.reason, "no_legacy_file");
    }));
