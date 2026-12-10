import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { AutoDevelopmentDiagnosticsQuery } from "../src/mcp/autodev-diagnostics.ts";
import { createAutoDevelopmentMcpServer } from "../src/mcp/autodev-server.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { createScriptedAcpManager, createSeededRoutingPolicy } from "./support/xacpx-ipc.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOOL_NAME_COLLATOR = new Intl.Collator();

function objectResult(result: unknown): Record<string, unknown> {
    assert.ok(typeof result === "object" && result !== null);
    const structuredContent = (result as { structuredContent?: unknown }).structuredContent;
    if (typeof structuredContent === "object" && structuredContent !== null && !Array.isArray(structuredContent)) {
        return structuredContent as Record<string, unknown>;
    }
    const content = (result as { content?: unknown }).content;
    assert.ok(Array.isArray(content));
    const textBlock = content.find((block: unknown) => typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text");
    assert.ok(typeof textBlock === "object" && textBlock !== null && typeof (textBlock as { text?: unknown }).text === "string");
    return JSON.parse((textBlock as { text: string }).text) as Record<string, unknown>;
}

test("Router provider settings persist one combined change and leave an idempotent replay untouched", () => {
    const policy = createSeededRoutingPolicy();
    let mutationCount = 0;
    policy.setMutationListener(() => {
        mutationCount += 1;
    });

    const update = {
        enabled: false,
        scope: "subagent" as const,
        priority: 1 as const,
        model: "gpt-6-luna",
        reasoningEffort: "high"
    };
    assert.equal(policy.updateProviderSettings("codex", update), true);
    assert.equal(mutationCount, 1);
    assert.equal(policy.isProviderEnabled("codex"), false);
    assert.deepEqual(policy.assignmentFor("codex", "subagent"), {
        priority: 1,
        model: "gpt-6-luna",
        reasoningEffort: "high"
    });

    assert.equal(policy.updateProviderSettings("codex", update), true);
    assert.equal(mutationCount, 1);
    assert.equal(policy.updateProviderSettings("unknown-provider", update), false);
    assert.equal(policy.updateProviderSettings("codex", { agentRole: "orchestrator", model: "gpt-6-luna" }), false);
    assert.equal(mutationCount, 1);

    assert.equal(policy.updateProviderSettings("codex", { agentRole: "worker", model: "gpt-6-luna" }), true);
    assert.equal(policy.agentModelFor("codex", "worker"), "gpt-6-luna");
    assert.equal(mutationCount, 2);
});

test("AutoDev MCP exposes router settings and forwards updates through the XACPX coordinator", async (t) => {
    const temporaryDirectory = createShortTemporaryDirectory("autodev-mcp-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = path.join(temporaryDirectory, `xacpx-${randomUUID().slice(0, 8)}.sock`);
    const coordinatorSession = `autodev-mcp-test-${randomUUID()}`;
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        manager: createScriptedAcpManager(async () => "unused")
    });
    t.after(async () => {
        await orchestration.close();
        rmSync(temporaryDirectory, { recursive: true, force: true });
    });

    const diagnosticQueries: AutoDevelopmentDiagnosticsQuery[] = [];
    const server = createAutoDevelopmentMcpServer({
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession,
            XACPX_ORCHESTRATION_SOCKET: socketPath
        },
        diagnostics: async (query) => {
            diagnosticQueries.push(query);
            return { query, source: "test" };
        }
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "autodev-mcp-test", version: "1.0.0" });

    try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);

        const { tools } = await client.listTools();
        assert.deepEqual(
            tools.map((tool) => tool.name).sort(TOOL_NAME_COLLATOR.compare),
            [
                "compare_session_investigations",
                "get_session_diagnostics",
                "list_hook_denials",
                "list_model_providers",
                "list_recent_sessions",
                "scan_recent_sessions",
                "update_provider_routing"
            ],
            "AutoDev MCP exposes settings and diagnostics, while XACPX owns delegated-child lifecycle"
        );

        const recent = await client.callTool({ name: "list_recent_sessions", arguments: { limit: 3 } });
        assert.notEqual(recent.isError, true, JSON.stringify(recent));
        assert.deepEqual(diagnosticQueries, [{ kind: "recent", limit: 3 }]);

        const report = await client.callTool({
            name: "get_session_diagnostics",
            arguments: { sessionId: "diag-test", includeEfficiency: true, includeFailures: true }
        });
        assert.notEqual(report.isError, true, JSON.stringify(report));
        assert.deepEqual(diagnosticQueries[1], {
            kind: "session",
            sessionId: "diag-test",
            includeEfficiency: true,
            includeFailures: true
        });

        const listed = await client.callTool({ name: "list_model_providers", arguments: { role: "worker" } });
        assert.notEqual(listed.isError, true, JSON.stringify(listed));
        const inventory = objectResult(listed);
        const codex = (inventory.providers as Array<Record<string, unknown>>).find((provider) => provider.id === "codex");
        assert.ok(codex, "the inventory lists a configured provider");
        assert.equal(typeof codex.enabled, "boolean");
        assert.ok(codex.priorities);
        assert.ok(codex.eligibility);
        assert.ok(codex.discovery);
        assert.doesNotMatch(JSON.stringify(codex), /apiKey|credential|baseUrl|envKey/iu);

        const missingScope = await client.callTool({
            name: "update_provider_routing",
            arguments: { provider: "codex", model: "gpt-6-luna" }
        });
        assert.equal(missingScope.isError, true, "a model change requires a routing scope or named subagent role");

        const updated = await client.callTool({
            name: "update_provider_routing",
            arguments: {
                provider: "codex",
                scope: "subagent",
                priority: 1,
                model: "gpt-6-luna",
                reasoningEffort: "high"
            }
        });
        assert.notEqual(updated.isError, true, JSON.stringify(updated));
        const updatedInventory = objectResult(updated);
        const updatedCodex = (updatedInventory.providers as Array<Record<string, unknown>>).find((provider) => provider.id === "codex");
        assert.ok(updatedCodex);
        const subagentPriority = (updatedCodex.priorities as Record<string, { configured: number } | undefined>).subagent;
        assert.ok(subagentPriority);
        assert.equal(subagentPriority.configured, 1);
        assert.equal((updatedCodex.assigned as Record<string, unknown>).model, "gpt-6-luna");
        assert.equal((updatedCodex.assigned as Record<string, unknown>).reasoningEffort, "high");
    } finally {
        await client.close();
        await server.close();
    }
});

test("AutoDev MCP refuses non-orchestrator or non-repository scopes before coordinator RPC", async () => {
    for (const environment of [
        {
            AUTODEV_AGENT_ROLE: "worker",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "unauthorized-worker"
        },
        {
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: path.dirname(REPOSITORY_ROOT),
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "unauthorized-workspace"
        }
    ]) {
        const rpcMethods: string[] = [];
        let diagnosticCalls = 0;
        const server = createAutoDevelopmentMcpServer({
            environment,
            request: async (_socketPath, method) => {
                rpcMethods.push(method);
                return {};
            },
            diagnostics: async () => {
                diagnosticCalls += 1;
                return {};
            }
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "autodev-mcp-scope-test", version: "1.0.0" });
        try {
            await server.connect(serverTransport);
            await client.connect(clientTransport);
            const result = await client.callTool({ name: "list_model_providers", arguments: {} });
            assert.equal(result.isError, true);
            const diagnosticResult = await client.callTool({ name: "list_recent_sessions", arguments: {} });
            assert.equal(diagnosticResult.isError, true);
            assert.deepEqual(rpcMethods, []);
            assert.equal(diagnosticCalls, 0);
        } finally {
            await client.close();
            await server.close();
        }
    }
});
