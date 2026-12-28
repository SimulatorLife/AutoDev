import assert from "node:assert/strict";
import test from "node:test";

import {
    availableGrantSelection,
    canReuseReviewedPolicy,
    computePolicyDigest,
    missingRequiredTools,
    missingRequiredXacpxTools,
    previousGrantSelection,
    REQUIRED_XACPX_PEER_TOOLS,
    unavailableServers,
    unavailableServersMessage
} from "../src/platform/mcp-gateway-policy-review.ts";

const EXPECTED_REQUIRED_XACPX_TOOLS = [
    "delegate_request",
    "delegate_batch",
    "provider_eligibility",
    "task_get",
    "task_list",
    "task_watch",
    "task_cancel",
    ...REQUIRED_XACPX_PEER_TOOLS,
    "agent_list",
    "agent_send",
    "agent_message_get"
] as const;

test("review identity changes with the installed generation and workspace", () => {
    const digest = (generation: string, workspace: string) =>
        computePolicyDigest("orchestrator", "{}", "{}", { xacpx: { command: "fixture" } }, {}, "sha256:fixture", generation, workspace);
    const first = digest("/home/.codex/.src-a", "/project");
    assert.match(first, /^[a-f0-9]{64}$/u);
    assert.equal(first, digest("/home/.codex/.src-a", "/project"));
    assert.notEqual(first, digest("/home/.codex/.src-b", "/project"));
    assert.notEqual(first, digest("/home/.codex/.src-a", "/other-project"));
});

test("a required server's missing review cannot become a permanent cache hit", () => {
    const role = "orchestrator";
    const policyFile = "/project/permissions.jsonc";
    const policyDigest = "fixture";
    const required = ["xacpx"];
    const degraded = {
        role,
        policyFile,
        policyDigest,
        reviewed: { filesystem: ["read_text_file"] }
    };
    const reusable = (prior: Parameters<typeof canReuseReviewedPolicy>[0]) => canReuseReviewedPolicy(prior, role, policyFile, policyDigest, required);
    assert.equal(reusable(undefined), false);
    assert.equal(reusable(degraded), false);
    assert.equal(reusable({ ...degraded, reviewed: { ...degraded.reviewed, xacpx: [] } }), false);
    const complete = {
        ...degraded,
        reviewed: { ...degraded.reviewed, xacpx: ["delegate_request"] }
    };
    assert.equal(reusable(complete), true);
    assert.equal(reusable({ ...complete, policyDigest: "changed" }), false);
    assert.equal(reusable({ ...complete, policyFile: "/other/policy" }), false);
    assert.equal(reusable({ ...complete, role: "worker" }), false);
    assert.equal(canReuseReviewedPolicy(degraded, role, policyFile, policyDigest, []), true);
});

test("approved operation discovery must not silently narrow the required inventory", () => {
    const required = ["list-model-providers", "update-provider-routing"];
    assert.deepEqual(missingRequiredTools(required, undefined), required);
    assert.deepEqual(missingRequiredTools(required, [required[0]!]), [required[1]]);
    assert.deepEqual(missingRequiredTools(required, [...required, "get-router-status"]), []);
    assert.deepEqual(missingRequiredTools([], undefined), []);
});

test("delegation requires the complete native XACPX task and peer lifecycle", () => {
    assert.deepEqual(missingRequiredXacpxTools(undefined), EXPECTED_REQUIRED_XACPX_TOOLS);
    assert.deepEqual(missingRequiredXacpxTools(["task_watch"]), [
        "delegate_request",
        "delegate_batch",
        "provider_eligibility",
        "task_get",
        "task_list",
        "task_cancel",
        ...REQUIRED_XACPX_PEER_TOOLS,
        "agent_list",
        "agent_send",
        "agent_message_get"
    ]);
    assert.deepEqual(missingRequiredXacpxTools([...EXPECTED_REQUIRED_XACPX_TOOLS, "provider_list"]), []);
    for (const tool of EXPECTED_REQUIRED_XACPX_TOOLS) {
        assert.deepEqual(missingRequiredXacpxTools(EXPECTED_REQUIRED_XACPX_TOOLS.filter((name) => name !== tool)), [tool]);
    }
});

test("default grants follow review; an existing narrow grant remains explicit", () => {
    const reviewed = { xacpx: ["delegate_request", "task_watch"] };
    const base = {
        role: "orchestrator",
        policyFile: "/project/permissions.jsonc",
        reviewed,
        grants: { xacpx: ["task_watch", "delegate_request"] }
    };
    assert.equal(previousGrantSelection(undefined, base.role, base.policyFile), undefined);
    assert.equal(previousGrantSelection(base, base.role, base.policyFile), undefined);
    const narrowed = { ...base, grants: { xacpx: ["delegate_request"] } };
    assert.deepEqual(previousGrantSelection(narrowed, base.role, base.policyFile), narrowed.grants);
    assert.equal(previousGrantSelection(narrowed, "worker", base.policyFile), undefined);
});

test("explicit selection survives temporarily missing tools and never gains new tools", () => {
    const selection = {
        filesystem: ["read_text_file"],
        xacpx: ["delegate_request"]
    };
    const reduced = { filesystem: ["read_text_file"] };
    assert.deepEqual(availableGrantSelection(selection, reduced), reduced);
    const state = {
        role: "orchestrator",
        policyFile: "/project/permissions.jsonc",
        reviewed: reduced,
        grants: reduced,
        grantSelection: selection
    };
    const persisted = previousGrantSelection(state, state.role, state.policyFile);
    assert.deepEqual(persisted, selection);
    assert.deepEqual(
        availableGrantSelection(persisted!, {
            filesystem: ["read_text_file", "write_file"],
            xacpx: ["delegate_request", "task_watch", "task_get"],
            commands: ["test"]
        }),
        selection
    );
    assert.deepEqual(availableGrantSelection(selection, {}), {});
});

test("a server the role holds but whose credential is missing is reported", () => {
    const catalogue = {
        context7: { url: "https://mcp.context7.com/mcp", bearer_token_env_var: "CONTEXT7_API_KEY" },
        exa: { url: "https://mcp.exa.ai/mcp", bearer_token_env_var: "EXA_API_KEY" },
        filesystem: { command: "bash" }
    };
    const configured = new Set(["CONTEXT7_API_KEY"]);
    const unavailable = unavailableServers({
        catalogue,
        roleAllowedServers: new Set(["context7", "exa"]),
        requiredSecretNames: (server: string, descriptor: Record<string, unknown>) => {
            if (descriptor.url === undefined) return [];
            return typeof descriptor.bearer_token_env_var === "string" ? [descriptor.bearer_token_env_var] : [];
        },
        hasSecret: (name: string) => configured.has(name)
    });
    // Only the server the role grants and whose credential is missing is
    // reported: a server the role does not hold is not the gateway's problem.
    assert.deepEqual(unavailable.keys().toArray(), ["exa"]);
    assert.deepEqual(unavailable.get("exa"), ["EXA_API_KEY"]);
    const message = unavailableServersMessage("docs-researcher", new Map([["exa", ["EXA_API_KEY"]]]));
    assert.match(message, /MCP gateway \(docs-researcher\)/u);
    assert.match(message, /exa \(needs EXA_API_KEY\)/u);
    assert.match(message, /local credential lookup failure, not an upstream authentication check/u);
    // The message names the credential, never its value.
    assert.doesNotMatch(message, /Bearer|secret-value/iu);
});
