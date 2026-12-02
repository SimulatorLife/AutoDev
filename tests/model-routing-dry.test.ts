import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  type RoutingConfig,
  RoutingPolicy
} from "@simulatorlife/autodev-runtime/router/routing";
import {
  CONFIGURED_ORCHESTRATOR_MODEL,
  CONFIGURED_SMART_MODEL,
  ROUTING_POLICY
} from "@simulatorlife/autodev-runtime/router/routing-state";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const ROUTING_CONFIG_PATH = join(REPO_ROOT, "config/model-routing.json");

test("config/model-routing.json is the single source of truth for model versions", async () => {
  const raw = await readFile(ROUTING_CONFIG_PATH, "utf8");
  const config = JSON.parse(raw) as RoutingConfig;
  const codexConfig = config.providers.codex;
  assert.ok(codexConfig, "routing config must define the Codex provider");

  // Single-source-of-truth invariants
  assert.equal(
    CONFIGURED_ORCHESTRATOR_MODEL,
    codexConfig.models.orchestrator,
    "CONFIGURED_ORCHESTRATOR_MODEL must match config/model-routing.json"
  );
  assert.equal(
    CONFIGURED_SMART_MODEL,
    codexConfig.models.smart,
    "CONFIGURED_SMART_MODEL must match config/model-routing.json"
  );
  assert.equal(
    ROUTING_POLICY.orchestratorModel,
    codexConfig.models.orchestrator
  );
  assert.equal(ROUTING_POLICY.smartModel, codexConfig.models.smart);
  assert.equal(
    ROUTING_POLICY.configuredModel("codex", "orchestrator"),
    codexConfig.models.orchestrator
  );
  assert.equal(
    ROUTING_POLICY.configuredModel("codex", "smart"),
    codexConfig.models.smart
  );
});

test("changing model in a single config field dynamically propagates through RoutingPolicy without code changes", () => {
  const baseConfig = structuredClone(ROUTING_POLICY.config) as RoutingConfig;
  const codexConfig = baseConfig.providers.codex;
  assert.ok(codexConfig, "routing config must define the Codex provider");

  // Simulate updating the model versions in ONE config file, ONE field each
  const customOrchestrator = "gpt-future-orchestrator-9000";
  const customSmart = "gpt-future-smart-9000";

  codexConfig.models.orchestrator = customOrchestrator;
  codexConfig.models.default = customOrchestrator;
  codexConfig.models.smart = customSmart;

  const dynamicPolicy = new RoutingPolicy(
    baseConfig,
    ROUTING_POLICY.configFile
  );

  // 1. Configured model accessors reflect the new model immediately
  assert.equal(
    dynamicPolicy.configuredModel("codex", "orchestrator"),
    customOrchestrator
  );
  assert.equal(dynamicPolicy.configuredModel("codex", "smart"), customSmart);
  assert.equal(dynamicPolicy.orchestratorModel, customOrchestrator);
  assert.equal(dynamicPolicy.smartModel, customSmart);

  // 2. Role candidates resolve to the new model dynamically
  const orchestratorCandidates = dynamicPolicy.orchestratorCandidates();
  assert.ok(orchestratorCandidates.length > 0);
  assert.equal(orchestratorCandidates[0]!.provider, "codex");
  assert.equal(orchestratorCandidates[0]!.model, customOrchestrator);

  const smartCandidates = dynamicPolicy.roleCandidates("smart");
  const codexSmartCandidate = smartCandidates.find(
    (c) => c.provider === "codex"
  );
  assert.ok(codexSmartCandidate, "codex candidate must exist for smart role");
  assert.equal(codexSmartCandidate.model, customSmart);

  // 3. Concrete models remain available on the explicitly selected provider.
  assert.equal(dynamicPolicy.providerRoute("codex")?.provider, "codex");
  assert.equal(
    dynamicPolicy.isModelAvailableForProvider("codex", customOrchestrator),
    true
  );
  assert.equal(
    dynamicPolicy.isModelAvailableForProvider("codex", customSmart),
    true
  );
});
