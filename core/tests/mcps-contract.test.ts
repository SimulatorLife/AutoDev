import assert from "node:assert/strict";
import test from "node:test";

import type { z } from "zod";

import {
    CHATGPT_TUNNEL_SCHEMA_ID,
    chatgptGoalProgressEvaluationSchema,
    chatgptTunnelMutationSchema,
    chatgptTunnelStatusSchema,
    CONTROL_API_MCP_APPLIED_SCHEMA_ID,
    CONTROL_API_MCP_RUNTIME_SCHEMA_ID,
    CONTROL_API_MCPS_SCHEMA_ID,
    CONTROL_API_MCPS_SOURCE,
    controlApiMcpAppliedResponseSchema,
    controlApiMcpRuntimeResponseSchema,
    controlApiMcpServerPatchRequestSchema,
    controlApiMcpsResponseSchema,
    type mcpApprovedCatalogueSchema,
    type mcpServerTransportSchema,
    type mcpTargetOverrideSchema
} from "../src/control-api/mcps.ts";
import type { McpServerApprovedCatalogue, McpServerTransport, McpTargetOverride } from "../src/mcps/types.ts";

const RECONCILIATION = {
    status: {
        convergence: "converged",
        desiredGeneration: "gen-1",
        observedGeneration: "gen-1",
        lastApplyAt: "2026-11-27T08:00:00Z",
        lastObservationAt: "2026-11-27T08:00:01Z",
        lastError: null,
        explanation: "Converged."
    },
    history: []
};

type AreMutuallyAssignable<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;

const MCP_RESOURCE_SCHEMA_TYPE_PARITY: [
    AreMutuallyAssignable<McpServerTransport, z.infer<typeof mcpServerTransportSchema>>,
    AreMutuallyAssignable<McpTargetOverride, z.infer<typeof mcpTargetOverrideSchema>>,
    AreMutuallyAssignable<McpServerApprovedCatalogue, z.infer<typeof mcpApprovedCatalogueSchema>>
] = [true, true, true];

test("MCP resource types exactly match their canonical Control API schemas", () => {
    assert.deepEqual(MCP_RESOURCE_SCHEMA_TYPE_PARITY, [true, true, true]);
});

test("goal progress evaluation has one bounded persisted and operator-view contract", () => {
    const evaluation = {
        recordedAt: "2026-12-20T08:00:00Z",
        revision: 1,
        dispatchId: null,
        outcome: "advanced",
        observedProgress: 2,
        previousProgress: 1,
        consecutiveNoProgress: 0,
        reason: "  Verified workspace mutation  ",
        evidenceKinds: ["workspace_mutation"]
    };

    const tooLongReason = { ...evaluation, reason: "x".repeat(241) };
    const tooManyEvidenceKinds = {
        ...evaluation,
        evidenceKinds: ["workspace_mutation", "delegated_deliverable", "validation_check", "workspace_mutation"]
    };

    assert.equal(chatgptGoalProgressEvaluationSchema.parse(evaluation).reason, "Verified workspace mutation");
    assert.equal(chatgptGoalProgressEvaluationSchema.safeParse(tooLongReason).success, false);
    assert.equal(chatgptGoalProgressEvaluationSchema.safeParse(tooManyEvidenceKinds).success, false);
});

test("mcps, mcp-runtime, mcp-applied, and chatgpt-tunnel schemas enforce full contracts", () => {
    assert.equal(
        controlApiMcpsResponseSchema.safeParse({
            schema: CONTROL_API_MCPS_SCHEMA_ID,
            source: CONTROL_API_MCPS_SOURCE,
            revision: "a".repeat(64),
            readOnly: false,
            valid: true,
            issues: [],
            servers: [
                {
                    name: "lsp",
                    enabled: true,
                    transport: "stdio",
                    targetOverrides: [{ target: "codexcli", enabled: true }],
                    declared: true,
                    roles: ["coder"]
                }
            ],
            gateway: {
                label: "com.autodev.mcp-gateway",
                installed: true,
                ready: true,
                port: 4109,
                readinessUrl: "http://127.0.0.1:4109/readyz",
                generation: "gen-1",
                workspace: "autodev",
                role: "orchestrator",
                roles: ["orchestrator"],
                surfaceUrl: "http://127.0.0.1:4109/chatgpt/mcp",
                reviewed: { lsp: ["goto_definition"] },
                grants: { lsp: ["goto_definition"] },
                error: null
            }
        }).success,
        true
    );

    const baseMcpRuntimePayload = {
        schema: CONTROL_API_MCP_RUNTIME_SCHEMA_ID,
        source: "mcp-gateway",
        publishedAt: "2026-11-28T12:00:00Z",
        inFlight: null,
        nativeTasks: null,
        nativeTaskScopes: null,
        observedServers: 1,
        health: { ready: 1, error: 0, stale: 0, configured: 0, observed: 0 },
        servers: [
            {
                name: "lsp",
                health: "ready",
                lastSeenAt: "2026-11-27T08:00:00Z",
                lastStatus: "ok",
                initAttempts: null,
                toolDiscoveryAttempts: null,
                failures: 0,
                toolCalls: 2,
                averageDurationMs: 12,
                roles: [
                    {
                        role: "coder",
                        health: "ready",
                        lastSeenAt: null,
                        lastStatus: "ok"
                    }
                ],
                tools: [{ name: "goto_definition", count: 2, errors: 0 }]
            }
        ]
    };
    assert.equal(controlApiMcpRuntimeResponseSchema.safeParse(baseMcpRuntimePayload).success, true);
    const sampleNativeTasks = {
        working: 1,
        input_required: 0,
        completed: 2,
        failed: 0,
        cancelled: 0,
        terminal_unknown: 0,
        uncertainBackends: 1
    };
    const sampleNativeTaskScopes = {
        scopes: [
            {
                server: "lsp",
                tool: "goto_definition",
                role: "explorer",
                workspace: "owner/repository",
                sessionId: "session-1",
                status: "working" as const,
                count: 1
            },
            {
                server: "commands",
                tool: "test",
                role: null,
                workspace: null,
                sessionId: null,
                status: "completed" as const,
                count: 1
            }
        ],
        overflowTasks: 1
    };
    assert.equal(
        controlApiMcpRuntimeResponseSchema.safeParse({
            ...baseMcpRuntimePayload,
            nativeTasks: sampleNativeTasks,
            nativeTaskScopes: sampleNativeTaskScopes
        }).success,
        true
    );
    assert.equal(
        controlApiMcpRuntimeResponseSchema.safeParse({
            ...baseMcpRuntimePayload,
            nativeTasks: sampleNativeTasks,
            nativeTaskScopes: null
        }).success,
        false
    );
    assert.equal(
        controlApiMcpRuntimeResponseSchema.safeParse({
            ...baseMcpRuntimePayload,
            nativeTasks: null,
            nativeTaskScopes: sampleNativeTaskScopes
        }).success,
        false
    );
    assert.equal(
        controlApiMcpRuntimeResponseSchema.safeParse({
            ...baseMcpRuntimePayload,
            nativeTasks: sampleNativeTasks,
            nativeTaskScopes: { ...sampleNativeTaskScopes, overflowTasks: 0 }
        }).success,
        false
    );
    assert.equal(
        controlApiMcpRuntimeResponseSchema.safeParse({
            ...baseMcpRuntimePayload,
            nativeTasks: sampleNativeTasks,
            nativeTaskScopes: {
                scopes: [
                    ...sampleNativeTaskScopes.scopes,
                    {
                        server: "lsp",
                        tool: "hover",
                        role: "explorer",
                        workspace: null,
                        sessionId: null,
                        status: "working" as const,
                        count: 1
                    }
                ],
                overflowTasks: 0
            }
        }).success,
        false
    );
    assert.equal(
        controlApiMcpRuntimeResponseSchema.safeParse({
            ...baseMcpRuntimePayload,
            nativeTasks: sampleNativeTasks,
            nativeTaskScopes: {
                scopes: [
                    {
                        ...sampleNativeTaskScopes.scopes[0]!,
                        taskId: "private-handle"
                    },
                    sampleNativeTaskScopes.scopes[1]!
                ],
                overflowTasks: 1
            }
        }).success,
        false
    );
    assert.equal(
        controlApiMcpRuntimeResponseSchema.safeParse({
            ...baseMcpRuntimePayload,
            publishedAt: null,
            nativeTasks: {
                working: 1,
                input_required: 0,
                completed: 0,
                failed: 0,
                cancelled: 0,
                terminal_unknown: 0,
                uncertainBackends: 0
            },
            nativeTaskScopes: {
                scopes: [sampleNativeTaskScopes.scopes[0]!],
                overflowTasks: 0
            }
        }).success,
        false
    );
    assert.equal(
        controlApiMcpRuntimeResponseSchema.safeParse({
            ...baseMcpRuntimePayload,
            nativeTasks: {
                working: -1,
                input_required: 0,
                completed: 0,
                failed: 0,
                cancelled: 0,
                terminal_unknown: 0,
                uncertainBackends: 0
            },
            nativeTaskScopes: { scopes: [], overflowTasks: 0 }
        }).success,
        false
    );

    const serverLaunch = {
        name: "lsp",
        command: "node",
        args: ["server.js"],
        cwd: null,
        url: null,
        bearerTokenEnvVar: null,
        httpHeaderNames: []
    };
    assert.equal(
        controlApiMcpAppliedResponseSchema.safeParse({
            schema: CONTROL_API_MCP_APPLIED_SCHEMA_ID,
            source: "/home/.codex/config.toml",
            declarationSource: CONTROL_API_MCPS_SOURCE,
            target: "codexcli",
            available: true,
            declaredServers: [serverLaunch],
            servers: [serverLaunch],
            reconciliation: RECONCILIATION
        }).success,
        true
    );

    assert.equal(
        chatgptTunnelStatusSchema.safeParse({
            schema: CHATGPT_TUNNEL_SCHEMA_ID,
            revision: "a".repeat(64),
            configured: true,
            enabled: true,
            ready: false,
            roles: ["orchestrator"],
            tunnelId: "tun-1"
        }).success,
        true
    );
    assert.equal(
        chatgptTunnelStatusSchema.safeParse({
            schema: CHATGPT_TUNNEL_SCHEMA_ID,
            revision: "bad",
            configured: true,
            enabled: true,
            ready: false,
            roles: ["orchestrator"],
            tunnelId: null
        }).success,
        false
    );
    const tunnelRevision = "a".repeat(64);
    for (const action of ["disable", "enable", "forget"] as const) {
        assert.equal(chatgptTunnelMutationSchema.safeParse({ action, expectedRevision: tunnelRevision }).success, true);
    }
    assert.equal(
        chatgptTunnelMutationSchema.safeParse({
            action: "rotate",
            expectedRevision: tunnelRevision,
            runtimeKey: "runtime-key"
        }).success,
        true
    );
    assert.equal(chatgptTunnelMutationSchema.safeParse({ action: "rotate", expectedRevision: tunnelRevision }).success, false);
    assert.equal(
        chatgptTunnelMutationSchema.safeParse({ action: "disable", expectedRevision: tunnelRevision, runtimeKey: undefined }).success,
        false
    );
    assert.equal(chatgptTunnelMutationSchema.safeParse({ action: "disable", expectedRevision: "invalid" }).success, false);
    assert.equal(
        chatgptTunnelMutationSchema.safeParse({ action: "disable", expectedRevision: tunnelRevision, runtimeKey: "unexpected" }).success,
        false
    );
    assert.equal(chatgptTunnelMutationSchema.safeParse({ action: "rotate", expectedRevision: tunnelRevision, runtimeKey: "" }).success, false);
    assert.equal(
        chatgptTunnelMutationSchema.safeParse({ action: "rotate", expectedRevision: tunnelRevision, runtimeKey: "x".repeat(4097) }).success,
        false
    );

    assert.equal(
        controlApiMcpServerPatchRequestSchema.safeParse({
            expectedRevision: "a".repeat(64),
            launch: { command: "node", args: ["server.js"], httpHeaders: null }
        }).success,
        true
    );
});
