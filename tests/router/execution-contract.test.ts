import assert from "node:assert/strict";
import test from "node:test";

import {
    doesProviderDeliverRoleMcp,
    type ExecutionContract,
    providerCapabilities,
    roleContract
} from "@simulatorlife/autodev-runtime/shared/execution-contract";

const contract: ExecutionContract = {
    providers: {
        claude: { delegation: "xacpx", permissionMode: "native" },
        "site-only": {
            delegation: "none",
            permissionMode: "upstream",
            mcpIngress: "site-native"
        },
        gateway: {
            delegation: "xacpx",
            permissionMode: "configured",
            mcpIngress: "gateway"
        },
        sealed: {
            delegation: "none",
            permissionMode: "configured",
            mcpIngress: "none"
        }
    },
    roles: {}
};

test("a provider can delegate only when the contract routes it through XACPX", () => {
    assert.equal(providerCapabilities("claude", contract).subagentSpawn, true);
    assert.equal(providerCapabilities("site-only", contract).subagentSpawn, false);
    // A provider the contract does not declare is not granted delegation.
    assert.equal(providerCapabilities("missing", contract).subagentSpawn, false);
});

test("a provider's MCP ingress defaults to local and is read from the contract", () => {
    assert.equal(providerCapabilities("claude", contract).mcpIngress, "local");
    assert.equal(providerCapabilities("site-only", contract).mcpIngress, "site-native");
});

test("a role's MCP surface is delivered only by a transport that can reach it", () => {
    for (const provider of ["claude", "gateway"]) {
        assert.equal(doesProviderDeliverRoleMcp(provider, ["serena", "github"], contract), true);
    }
    // A site-native transport reaches only the servers the site provides.
    assert.equal(doesProviderDeliverRoleMcp("site-only", ["github"], contract), true);
    assert.equal(doesProviderDeliverRoleMcp("site-only", ["github", "serena"], contract), false);
    assert.equal(doesProviderDeliverRoleMcp("sealed", ["github"], contract), false);
});

test("OpenCLI ChatGPT receives its orchestrator and worker MCP surfaces through the shared gateway", () => {
    const provider = "opencli-chatgpt";
    const capabilities = providerCapabilities(provider);
    assert.equal(capabilities.subagentSpawn, true);
    assert.equal(capabilities.mcpIngress, "gateway");

    const orchestrator = roleContract("orchestrator");
    const worker = roleContract("worker");
    assert.ok(orchestrator.mcp.includes("xacpx"));
    assert.equal(doesProviderDeliverRoleMcp(provider, orchestrator.mcp), true);
    assert.equal(doesProviderDeliverRoleMcp(provider, worker.mcp), true);
});
