import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { migrateLegacyRoutingConfig } from "@simulatorlife/autodev-runtime/router";
import {
    AllocationAttemptRejected,
    AllocationUnavailableError,
    loadRoutingConfig,
    RoutingPolicy,
    validateRoutingConfig
} from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { providerModelRouteability } from "@simulatorlife/autodev-runtime/shared/provider-model-ids";

function withTemporaryDirectory(run: (directory: string) => void): void {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-provider-registry-"));
    try {
        run(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

test("loadRoutingConfig parses JSONC comments and fails closed on missing or invalid files without fallback", () =>
    withTemporaryDirectory((directory) => {
        const jsoncPath = path.join(directory, "providers.jsonc");
        writeFileSync(
            jsoncPath,
            `// Comment line\n/* Block comment */\n{\n  "providers": {\n    "claude": {\n      "baseUrl": "acp://claude-agent-acp",\n      "envKey": null,\n    },\n  },\n}\n`
        );
        const loaded = loadRoutingConfig({ CODEX_ROUTER_CONFIG_FILE: jsoncPath });
        assert.equal(loaded.file, jsoncPath);
        assert.deepEqual(Object.keys(loaded.config.providers), ["claude"]);

        const missingPath = path.join(directory, "missing.jsonc");
        assert.throws(() => loadRoutingConfig({ CODEX_ROUTER_CONFIG_FILE: missingPath }));
    }));

test("validateRoutingConfig rejects legacy static keys, model regexes, and unknown/dynamic keys", () => {
    const base = {
        providers: {
            claude: {
                baseUrl: "acp://claude-agent-acp",
                envKey: null
            }
        }
    };
    assert.doesNotThrow(() => validateRoutingConfig(base));
    for (const forbidden of ["providerGroups", "roles", "orchestrator", "routes"]) {
        assert.throws(() => validateRoutingConfig({ ...base, [forbidden]: {} }), new RegExp(`must not define static '${forbidden}'`, "u"));
    }
    assert.throws(() => validateRoutingConfig({ ...base, unknownTopLevel: true }), /unknown top-level key 'unknownTopLevel'/u);
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    claude: { ...base.providers.claude, models: { default: "sonnet" } }
                }
            }),
        /must not define static models/u
    );
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    claude: { ...base.providers.claude, pattern: "^sonnet$" }
                }
            }),
        /must not define static model regex 'pattern'/u
    );
    assert.throws(
        () =>
            validateRoutingConfig({
                providers: {
                    claude: { ...base.providers.claude, priority: 1 }
                }
            }),
        /unknown or dynamic key 'priority'/u
    );
});

test("adapter-owned routeability accepts fresh new IDs and enforces transport/capability invariants", () => {
    // Fresh novel IDs never fail merely because their name is new.
    assert.equal(providerModelRouteability("claude", "anthropic-next-9").status, "supported");
    assert.equal(providerModelRouteability("codex", "frontier-reasoner-2027").status, "supported");
    assert.equal(providerModelRouteability("minimax", "m4-turbo-preview").status, "supported");
    assert.equal(providerModelRouteability("lattice", "fresh-chat-model-v2").status, "supported");
    assert.equal(providerModelRouteability("antigravity-gemini", "gemini-9-ultra").status, "supported");
    assert.equal(providerModelRouteability("antigravity-claude-gpt", "new-agy-vendor-high").status, "supported");

    // Shared Antigravity partition stays disjoint.
    assert.equal(providerModelRouteability("antigravity-gemini", "claude-opus-5-5-high").status, "unsupported");
    assert.equal(providerModelRouteability("antigravity-claude-gpt", "gemini-3.8-flash-high").status, "unsupported");

    // Lattice excludes embedding models.
    assert.equal(providerModelRouteability("lattice", "pylon-embeddinggemma-2-aerodimaris-q8").status, "unsupported");
    assert.equal(providerModelRouteability("lattice", "text-embedding-v3").status, "unsupported");

    // Copilot upstream limitation: only declared models or native default alias.
    assert.equal(providerModelRouteability("copilot", "copilot").status, "supported");
    assert.equal(providerModelRouteability("copilot", "gpt-6-luna").status, "supported");
    assert.equal(providerModelRouteability("copilot", "undeclared-copilot-model").status, "unsupported");

    // OpenCLI transport prefix invariant.
    assert.equal(providerModelRouteability("opencli-chatgpt", "opencli-chatgpt-new-tier").status, "supported");
    assert.equal(providerModelRouteability("opencli-chatgpt", "opencli-gemini-4-argon").status, "unsupported");
});

test("fresh exhaustive missing/retired IDs are rejected in selection AND shared admission while stale preferences/pins are preserved", async () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);

    // 1. Missing/empty discovery: fails closed with explicit unavailable verdict (zero hardcoded fallback).
    assert.throws(
        () => policy.selectSessionCandidate("worker"),
        (error: unknown) => error instanceof AllocationUnavailableError && /no discovered models available/u.test(error.message)
    );

    // 2. Stale discovery: automatic allocation refuses stale unconfirmed snapshots,
    // while explicit operator selections and session pins are preserved safely.
    policy.setDiscoveredProviderModels("claude", [{ id: "claude-sonnet-5-5", displayName: "Sonnet", routeability: { status: "supported" } }], {
        status: "stale"
    });
    assert.throws(
        () => policy.selectSessionCandidate("worker"),
        (error: unknown) => error instanceof AllocationUnavailableError && /model discovery is stale/u.test(error.message)
    );
    policy.setProviderAssignment("claude", "subagent", { priority: 1, model: "claude-sonnet-5-5" });
    const preserved = policy.selectSessionCandidate("worker");
    assert.equal(preserved.provider, "claude");
    assert.equal(preserved.model, "claude-sonnet-5-5");
    assert.equal(policy.admissionBlocker({ provider: "claude", model: "claude-sonnet-5-5" }), null);

    const stalePin = {
        sessionId: "sess-stale",
        role: "worker",
        provider: "claude",
        model: "claude-sonnet-5-5",
        reasoningEffort: null
    };
    assert.equal(policy.selectSessionCandidate("worker", { pinned: stalePin }).model, "claude-sonnet-5-5");

    // 3. Fresh exhaustive listing omits retired exact ID: rejected in selection,
    // pinned selection, AND shared admission.
    policy.setDiscoveredProviderModels(
        "antigravity-gemini",
        [{ id: "gemini-9-fresh", displayName: "Gemini 9 Fresh", routeability: { status: "supported" } }],
        { status: "observed", exhaustive: true }
    );
    policy.setProviderAssignment("antigravity-gemini", "subagent", { priority: 1, model: "gemini-retired-1" });
    assert.throws(
        () => policy.selectSessionCandidate("worker", { constraints: { provider: "antigravity-gemini", model: "gemini-retired-1" } }),
        AllocationUnavailableError
    );
    assert.throws(
        () =>
            policy.selectSessionCandidate("worker", {
                pinned: {
                    sessionId: "sess-retired",
                    role: "worker",
                    provider: "antigravity-gemini",
                    model: "gemini-retired-1",
                    reasoningEffort: null
                }
            }),
        AllocationUnavailableError
    );
    const blocker = policy.admissionBlocker({ provider: "antigravity-gemini", model: "gemini-retired-1" });
    assert.ok(blocker && /does not offer 'gemini-retired-1'/u.test(blocker));
    await assert.rejects(
        () => policy.reserveManagedTurn({ provider: "antigravity-gemini", model: "gemini-retired-1" }, "worker:1", "sess-retired"),
        AllocationAttemptRejected
    );

    // 4. Reset clears operator preferences back to unset neutral automatic allocation.
    policy.resetProviderOverrides();
    policy.setDiscoveredProviderModels("antigravity-gemini", [], { status: "unavailable" });
    assert.throws(() => policy.selectSessionCandidate("worker"), AllocationUnavailableError);

    // 5. Fresh observed discovery with novel model ID enables automatic selection without config edits.
    policy.setDiscoveredProviderModels(
        "codex",
        [{ id: "novel-frontier-9", displayName: "Novel Frontier 9", routeability: { status: "supported" } }],
        { status: "observed" }
    );
    const autoCandidate = policy.selectSessionCandidate("worker");
    assert.equal(autoCandidate.provider, "codex");
    assert.equal(autoCandidate.model, "novel-frontier-9");
    assert.equal(autoCandidate.reasoningEffort, undefined);

    // 6. Ambiguous unqualified model across overlapping providers fails closed instead of guessing.
    policy.setDiscoveredProviderModels("codex", [{ id: "gpt-6-luna", displayName: "GPT-6 Luna", routeability: { status: "supported" } }], {
        status: "stale"
    });
    policy.setDiscoveredProviderModels("copilot", [{ id: "gpt-6-luna", displayName: "GPT-6 Luna", routeability: { status: "supported" } }], {
        status: "declared"
    });
    assert.throws(
        () => policy.selectSessionCandidate("worker", { constraints: { model: "gpt-6-luna" } }),
        (error: unknown) => error instanceof AllocationUnavailableError && /ambiguous across multiple providers/u.test(error.message)
    );
    const explicit = policy.selectSessionCandidate("worker", { constraints: { provider: "copilot", model: "gpt-6-luna" } });
    assert.equal(explicit.provider, "copilot");
    assert.equal(explicit.model, "gpt-6-luna");
});

test("neutral allocation is not biased by model count", () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
    // Disable all providers except two peers in the neutral band.
    for (const provider of policy.providerIds()) {
        if (provider !== "claude" && provider !== "codex") {
            policy.setProviderEnabled(provider, false);
        }
    }
    // Claude advertises 20 models; Codex advertises only 1 model.
    policy.setDiscoveredProviderModels(
        "claude",
        Array.from({ length: 20 }, (_, index) => ({
            id: `claude-model-${String(index).padStart(2, "0")}`,
            displayName: null,
            routeability: { status: "supported" as const }
        })),
        { status: "observed" }
    );
    policy.setDiscoveredProviderModels("codex", [{ id: "codex-only-1", displayName: null, routeability: { status: "supported" } }], {
        status: "observed"
    });

    // Across deterministic draws, first-pick is ~50/50 (not 20:1) AND the second
    // candidate in the list is always the peer provider rather than claude's 2nd model.
    let claudeFirst = 0;
    let codexFirst = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
        let state = seed >>> 0;
        const rng = () => {
            state = (state + 0x6d_2b_79_f5) >>> 0;
            let t = state;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
        };
        const candidates = policy.scopeCandidates("subagent", rng);
        if (candidates[0]!.provider === "claude") claudeFirst += 1;
        else codexFirst += 1;
        assert.notEqual(
            candidates[0]!.provider,
            candidates[1]!.provider,
            "peer provider must be tried before exhausting extra models on one provider"
        );
    }
    assert.ok(claudeFirst >= 70 && claudeFirst <= 130, `expected balanced selection, got claude=${claudeFirst}, codex=${codexFirst}`);
    assert.ok(codexFirst >= 70 && codexFirst <= 130, `expected balanced selection, got claude=${claudeFirst}, codex=${codexFirst}`);
});

test("migrateLegacyRoutingConfig preserves settings safely, handles symlinks, avoids P1 promotion, and fails closed on errors", () =>
    withTemporaryDirectory((directory) => {
        // 1. Fresh installation: no legacy file, no state file created.
        const freshHome = path.join(directory, "fresh");
        mkdirSync(freshHome, { recursive: true });
        const freshResult = migrateLegacyRoutingConfig(freshHome);
        assert.equal(freshResult.ok, true);
        assert.equal(freshResult.migrated, false);
        assert.equal(freshResult.reason, "no_legacy_file");
        assert.equal(existsSync(path.join(freshHome, "codex-router-state.json")), false);

        // 2. Standard shipped symlink (`.../config/model-routing.json`): removes symlink without importing defaults.
        const shippedSymlinkHome = path.join(directory, "shipped-symlink");
        const fakeRepositoryConfig = path.join(directory, "repo", "config");
        mkdirSync(shippedSymlinkHome, { recursive: true });
        mkdirSync(fakeRepositoryConfig, { recursive: true });
        const shippedTarget = path.join(fakeRepositoryConfig, "model-routing.json");
        writeFileSync(shippedTarget, JSON.stringify({ providerGroups: { default: [["claude"]] } }));
        symlinkSync(shippedTarget, path.join(shippedSymlinkHome, "codex-model-routing.json"));
        const shippedResult = migrateLegacyRoutingConfig(shippedSymlinkHome, { repositoryRoot: path.join(directory, "repo") });
        assert.equal(shippedResult.ok, true);
        assert.equal(shippedResult.migrated, false);
        assert.equal(shippedResult.removedLegacyFile, true);
        assert.equal(shippedResult.reason, "removed_legacy_symlink");
        assert.equal(existsSync(path.join(shippedSymlinkHome, "codex-model-routing.json")), false);
        assert.equal(existsSync(path.join(shippedSymlinkHome, "codex-router-state.json")), false);

        // 3. Arbitrary user symlink to custom file: does NOT blindly unlink; migrates target and preserves target file.
        const customSymlinkHome = path.join(directory, "custom-symlink");
        mkdirSync(customSymlinkHome, { recursive: true });
        const userConfig = path.join(directory, "user", "config");
        mkdirSync(userConfig, { recursive: true });
        const userDotfile = path.join(userConfig, "model-routing.json");
        writeFileSync(
            userDotfile,
            JSON.stringify({
                providerGroups: { default: [["claude"]] },
                providers: { claude: { models: { default: "sonnet" } } }
            })
        );
        symlinkSync(userDotfile, path.join(customSymlinkHome, "codex-model-routing.json"));
        const customSymlinkResult = migrateLegacyRoutingConfig(customSymlinkHome, {
            knownProviders: new Set(["claude", "codex"]),
            repositoryRoot: path.join(directory, "repo")
        });
        assert.equal(customSymlinkResult.ok, true);
        assert.equal(customSymlinkResult.migrated, true);
        assert.equal(existsSync(userDotfile), true, "user symlink target must never be deleted");
        assert.equal(existsSync(path.join(customSymlinkHome, "codex-model-routing.json")), false);

        // 4. Broken arbitrary user symlink: fails closed and retains symlink.
        const brokenSymlinkHome = path.join(directory, "broken-symlink");
        mkdirSync(brokenSymlinkHome, { recursive: true });
        const brokenLink = path.join(brokenSymlinkHome, "codex-model-routing.json");
        symlinkSync(path.join(directory, "nonexistent-custom.json"), brokenLink);
        const brokenResult = migrateLegacyRoutingConfig(brokenSymlinkHome);
        assert.equal(brokenResult.ok, false);
        assert.equal(brokenResult.reason, "unreadable_legacy_file");
        assert.equal(lstatSync(brokenLink).isSymbolicLink(), true, "broken custom symlink must be retained");
        assert.ok(brokenResult.diagnostic && brokenResult.diagnostic.length > 0);

        // 5. Unreadable/invalid existing state file: fails closed without overwriting state or removing legacy file.
        const badStateHome = path.join(directory, "bad-state");
        mkdirSync(badStateHome, { recursive: true });
        const badStatePath = path.join(badStateHome, "codex-router-state.json");
        const badStateLegacy = path.join(badStateHome, "codex-model-routing.json");
        writeFileSync(badStatePath, "{corrupt json");
        writeFileSync(badStateLegacy, JSON.stringify({ providerGroups: { default: [["claude"]] } }));
        const badStateResult = migrateLegacyRoutingConfig(badStateHome);
        assert.equal(badStateResult.ok, false);
        assert.equal(badStateResult.reason, "invalid_state_file");
        assert.equal(readFileSync(badStatePath, "utf8"), "{corrupt json", "existing state must not be overwritten");
        assert.equal(existsSync(badStateLegacy), true, "legacy file must be retained on failure");

        // 6. Custom connectivity in legacy `routes`: fails closed and retains legacy file.
        const customRouteHome = path.join(directory, "custom-route");
        mkdirSync(customRouteHome, { recursive: true });
        const customRouteLegacy = path.join(customRouteHome, "codex-model-routing.json");
        writeFileSync(
            customRouteLegacy,
            JSON.stringify({
                routes: { lattice: { baseUrl: "https://private-proxy.example.com/v1" } },
                providerGroups: { default: [["lattice"]] }
            })
        );
        const customRouteResult = migrateLegacyRoutingConfig(customRouteHome, {
            shippedProviders: ROUTING_POLICY.config.providers
        });
        assert.equal(customRouteResult.ok, false);
        assert.equal(customRouteResult.reason, "unrepresentable_legacy_config");
        assert.match(customRouteResult.diagnostic ?? "", /baseUrl/u);
        assert.equal(existsSync(customRouteLegacy), true);

        // 7. Distinct per-tier `providerGroups`: fails closed rather than silently dropping tier policy.
        const customTierHome = path.join(directory, "custom-tier");
        mkdirSync(customTierHome, { recursive: true });
        const customTierLegacy = path.join(customTierHome, "codex-model-routing.json");
        writeFileSync(
            customTierLegacy,
            JSON.stringify({
                providerGroups: { default: [["claude"]], smart: [["codex"]] }
            })
        );
        const customTierResult = migrateLegacyRoutingConfig(customTierHome, { knownProviders: new Set(["claude", "codex"]) });
        assert.equal(customTierResult.ok, false);
        assert.equal(customTierResult.reason, "unrepresentable_legacy_config");
        assert.match(customTierResult.diagnostic ?? "", /providerGroups\.smart/u);
        assert.equal(existsSync(customTierLegacy), true);

        // 8. Customized regular legacy file + existing runtime state:
        //    - preserves existing runtime overrides, limits, disabledProviders, disabledOrchestratorProviders
        //    - omitted providers from providerGroups become "disabled", NEVER priority 1
        //    - writes with 0o600 permissions and is idempotent on crash/retry
        const customHome = path.join(directory, "custom");
        mkdirSync(customHome, { recursive: true });
        const statePath = path.join(customHome, "codex-router-state.json");
        const legacyPath = path.join(customHome, "codex-model-routing.json");
        writeFileSync(
            statePath,
            JSON.stringify({
                schema: "autodev-router-persisted-state-v4",
                disabledProviders: ["minimax"],
                disabledSubagentProviders: ["copilot"],
                providerLimits: { claude: { perSession: 2, acrossSessions: 4 } },
                roleAssignments: {
                    claude: { orchestrator: { priority: 1, model: "claude-opus-5-5", reasoningEffort: "high" } }
                }
            })
        );
        const legacyContent = JSON.stringify({
            providerGroups: { orchestrator: [["codex"], ["claude"]], default: [["claude"], ["codex"]] },
            providers: {
                claude: { models: { orchestrator: "sonnet", default: "sonnet", smart: "claude-opus-5-5" } },
                codex: { models: { orchestrator: "gpt-6-luna", default: "gpt-6-luna" } },
                minimax: { models: { default: "MiniMax-M3" } }
            },
            roles: { default: { tier: "default" }, smart: { tier: "smart" } },
            orchestrator: {
                alias: "autodev/orchestrator",
                tier: "orchestrator",
                reasoningEffort: { claude: "low", codex: "medium", minimax: "high" }
            }
        });
        writeFileSync(legacyPath, legacyContent);
        const migrated = migrateLegacyRoutingConfig(customHome, {
            knownProviders: new Set(["claude", "codex", "minimax", "copilot"])
        });
        assert.equal(migrated.ok, true);
        assert.equal(migrated.migrated, true);
        assert.equal(migrated.removedLegacyFile, true);
        assert.equal(existsSync(legacyPath), false);
        assert.equal(statSync(statePath).mode & 0o777, 0o600, "persisted state must have owner-only 0o600 permissions");

        const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, any>;
        assert.deepEqual(state.disabledProviders, ["minimax"]);
        assert.deepEqual(state.providerLimits, { claude: { perSession: 2, acrossSessions: 4 } });
        assert.deepEqual(state.roleAssignments.claude.orchestrator, {
            priority: 1,
            model: "claude-opus-5-5",
            reasoningEffort: "high"
        });
        assert.deepEqual(state.roleAssignments.codex.orchestrator, {
            priority: 1,
            model: "gpt-6-luna",
            reasoningEffort: "medium"
        });
        // Omitted from orchestrator & default providerGroups => disabled, NEVER priority 1!
        assert.deepEqual(state.roleAssignments.minimax.orchestrator, {
            priority: "disabled",
            model: null,
            reasoningEffort: "high"
        });
        assert.deepEqual(state.roleAssignments.minimax.subagent, {
            priority: "disabled",
            model: "MiniMax-M3"
        });
        // Preserved disabledSubagentProviders from old runtime state.
        assert.deepEqual(state.roleAssignments.copilot.subagent, {
            priority: "disabled",
            model: null
        });
        assert.equal(state.agentModels.claude.smart, "claude-opus-5-5");
        assert.equal(state.routingPolicyMigration.version, 1);

        // Simulate crash between atomicWriteSync and unlinkSync: re-placing exact same legacy file is idempotent.
        writeFileSync(legacyPath, legacyContent);
        const retry = migrateLegacyRoutingConfig(customHome, {
            knownProviders: new Set(["claude", "codex", "minimax", "copilot"])
        });
        assert.equal(retry.ok, true);
        assert.equal(retry.reason, "already_migrated");
        assert.equal(existsSync(legacyPath), false);

        // Re-placing a DIFFERENT legacy file after migration fails closed with migration_conflict.
        writeFileSync(legacyPath, JSON.stringify({ providerGroups: { default: [["codex"]] } }));
        const conflict = migrateLegacyRoutingConfig(customHome, {
            knownProviders: new Set(["claude", "codex", "minimax", "copilot"])
        });
        assert.equal(conflict.ok, false);
        assert.equal(conflict.reason, "migration_conflict");
        assert.equal(existsSync(legacyPath), true);

        // Clean up permission-restricted test if run as non-root.
        const unreadableHome = path.join(directory, "unreadable-state");
        mkdirSync(unreadableHome, { recursive: true });
        const unreadableState = path.join(unreadableHome, "codex-router-state.json");
        const unreadableLegacy = path.join(unreadableHome, "codex-model-routing.json");
        writeFileSync(unreadableState, JSON.stringify({ schema: "autodev-router-persisted-state-v4" }));
        writeFileSync(unreadableLegacy, JSON.stringify({ providerGroups: { default: [["claude"]] } }));
        chmodSync(unreadableState, 0o000);
        try {
            if (process.getuid?.() !== 0) {
                const unreadableResult = migrateLegacyRoutingConfig(unreadableHome);
                assert.equal(unreadableResult.ok, false);
                assert.equal(unreadableResult.reason, "unreadable_state_file");
                assert.equal(existsSync(unreadableLegacy), true);
            }
        } finally {
            chmodSync(unreadableState, 0o600);
        }

        // 9. Digest-less migration marker fails closed with migration_conflict (never blindly deletes legacy file).
        const noDigestHome = path.join(directory, "no-digest");
        mkdirSync(noDigestHome, { recursive: true });
        writeFileSync(
            path.join(noDigestHome, "codex-router-state.json"),
            JSON.stringify({
                schema: "autodev-router-persisted-state-v4",
                routingPolicyMigration: { version: 1, migratedAt: "2026-01-01T00:00:00.000Z" }
            })
        );
        const noDigestLegacy = path.join(noDigestHome, "codex-model-routing.json");
        writeFileSync(noDigestLegacy, JSON.stringify({ providerGroups: { default: [["claude"]] } }));
        const noDigestResult = migrateLegacyRoutingConfig(noDigestHome);
        assert.equal(noDigestResult.ok, false);
        assert.equal(noDigestResult.reason, "migration_conflict");
        assert.equal(existsSync(noDigestLegacy), true);

        // 10. Unrecognized top-level key or unreferenced custom tier model fails closed (zero silent data loss).
        const unknownKeyHome = path.join(directory, "unknown-top-key");
        mkdirSync(unknownKeyHome, { recursive: true });
        const unknownKeyLegacy = path.join(unknownKeyHome, "codex-model-routing.json");
        writeFileSync(unknownKeyLegacy, JSON.stringify({ customOperatorPolicy: true, providerGroups: { default: [["claude"]] } }));
        const unknownKeyResult = migrateLegacyRoutingConfig(unknownKeyHome);
        assert.equal(unknownKeyResult.ok, false);
        assert.equal(unknownKeyResult.reason, "unrepresentable_legacy_config");
        assert.equal(existsSync(unknownKeyLegacy), true);

        const unmappedTierHome = path.join(directory, "unmapped-tier");
        mkdirSync(unmappedTierHome, { recursive: true });
        const unmappedTierLegacy = path.join(unmappedTierHome, "codex-model-routing.json");
        writeFileSync(
            unmappedTierLegacy,
            JSON.stringify({
                providerGroups: { default: [["claude"]] },
                providers: { claude: { models: { default: "sonnet", bespoke: "claude-opus-5-5" } } }
            })
        );
        const unmappedTierResult = migrateLegacyRoutingConfig(unmappedTierHome, { knownProviders: new Set(["claude"]) });
        assert.equal(unmappedTierResult.ok, false);
        assert.equal(unmappedTierResult.reason, "unrepresentable_legacy_config");
        assert.match(unmappedTierResult.diagnostic ?? "", /bespoke/u);
        assert.equal(existsSync(unmappedTierLegacy), true);
    }));

test("RoutingPolicy.restoreRuntimeState preserves legacy disabledOrchestratorProviders/disabledSubagentProviders without a legacy file", () => {
    const policy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
    policy.restoreRuntimeState({
        disabledOrchestratorProviders: ["codex"],
        disabledSubagentProviders: ["minimax"],
        roleAssignments: {
            claude: { orchestrator: { priority: 1, model: "claude-opus-5-5" } }
        }
    });
    assert.deepEqual(policy.assignmentFor("codex", "orchestrator"), { priority: "disabled", model: null });
    assert.deepEqual(policy.assignmentFor("minimax", "subagent"), { priority: "disabled", model: null });
    assert.deepEqual(policy.assignmentFor("claude", "orchestrator"), { priority: 1, model: "claude-opus-5-5" });
});
