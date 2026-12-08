import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { RoutingPolicy, validateRoutingConfig } from "@simulatorlife/autodev-runtime/router/routing";
import { ROUTING_POLICY } from "@simulatorlife/autodev-runtime/router/routing-state";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const PROVIDERS_CONFIG_PATH = join(REPO_ROOT, "config/providers.jsonc");

const REQUIRED_HEADER_INVARIANTS = [
    "Zero hardcoded model names in routing configuration.",
    "Zero predefined model tiers or provider priority groups.",
    "Zero static agent-to-model assignments.",
    "Zero static reasoning-effort assignments.",
    "No duplicated provider registries.",
    "Automatic model discovery.",
    "Persistent, dynamically editable user preferences.",
    "Consistent routing across CLI, ChatGPT web, XACPX and other supported clients.",
    "Provider-neutral, quota-aware allocation.",
    "No configuration-file edits required when models are released, renamed or retired."
] as const;

test("config/providers.jsonc is a minimal static JSONC provider registry with documented invariants", async () => {
    const raw = await readFile(PROVIDERS_CONFIG_PATH, "utf8");
    for (const invariant of REQUIRED_HEADER_INVARIANTS) {
        assert.ok(raw.includes(invariant), `config/providers.jsonc header must state invariant: ${invariant}`);
    }

    const parsed = parseJsoncObject(raw, PROVIDERS_CONFIG_PATH);
    const config = validateRoutingConfig(parsed);
    assert.ok(Object.keys(config.providers).length > 0, "provider registry must define providers");
    assert.deepEqual(Object.keys(parsed), ["providers"], "provider registry must contain only the providers block");

    for (const [provider, entry] of Object.entries(config.providers)) {
        assert.equal("models" in (entry as unknown as Record<string, unknown>), false, `${provider} must not carry static models`);
        assert.equal("pattern" in (entry as unknown as Record<string, unknown>), false, `${provider} must not carry static model regexes`);
        assert.ok(entry.baseUrl.length > 0, `${provider} must define a baseUrl`);
    }
});

test("newly discovered models propagate dynamically through RoutingPolicy without config edits", () => {
    const dynamicPolicy = new RoutingPolicy(structuredClone(ROUTING_POLICY.config), ROUTING_POLICY.configFile);
    const futureModel = "gpt-future-9000";

    dynamicPolicy.setDiscoveredProviderModels("codex", [{ id: futureModel, displayName: "GPT Future 9000", routeability: { status: "supported" } }], {
        status: "observed"
    });

    const orchestratorCandidates = dynamicPolicy.orchestratorCandidates();
    assert.ok(orchestratorCandidates.some((candidate) => candidate.provider === "codex" && candidate.model === futureModel));

    const smartCandidates = dynamicPolicy.roleCandidates("smart");
    assert.ok(smartCandidates.some((candidate) => candidate.provider === "codex" && candidate.model === futureModel));
    assert.equal(dynamicPolicy.isModelAvailableForProvider("codex", futureModel), true);
});
