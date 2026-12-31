import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    AllocationAttemptRejected,
    AllocationUnavailableError,
    loadRoutingConfig,
    RoutingPolicy,
    validateRoutingConfig
} from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";
import { providerModelRouteability } from "@simulatorlife/autodev-runtime/shared/provider-model-routeability";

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

    // Embedding models never serve chat, whichever provider lists them.
    assert.equal(providerModelRouteability("lattice", "embeddings-gemma2-multimodal").status, "unsupported");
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
        () => policy.reserveManagedTurn({ provider: "antigravity-gemini", model: "gemini-retired-1" }, "worker", "worker:1", "sess-retired"),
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
