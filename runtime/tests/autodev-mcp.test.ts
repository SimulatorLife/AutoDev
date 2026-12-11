import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CHANGE_ATTRIBUTION_PAGE_DEFAULT, SESSION_EVENTS_PAGE_DEFAULT, SESSION_ITEMS_PAGE_DEFAULT } from "@simulatorlife/autodev-core";
import type { AutoDevelopmentDiagnosticsQuery } from "../src/operations/autodev.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { createScriptedAcpManager, createSeededRoutingPolicy } from "./support/xacpx-ipc.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOOL_NAME_COLLATOR = new Intl.Collator();

type RpcResponse = {
    readonly result?: {
        readonly content?: readonly unknown[];
        readonly isError?: boolean;
        readonly structuredContent?: unknown;
        readonly protocolVersion?: string;
        readonly tools?: readonly {
            readonly name: string;
            readonly annotations?: { readonly readOnlyHint?: boolean };
            readonly inputSchema?: { readonly properties?: Record<string, { readonly default?: unknown }> };
        }[];
    };
};

async function runIncurCli(cli: ReturnType<typeof createAutoDevelopmentCli>, argv: string[]): Promise<string> {
    const chunks: string[] = [];
    const originalWrite = process.stdout.write;
    const previousExitCode = process.exitCode;
    process.stdout.write = ((chunk: string | Uint8Array) => {
        chunks.push(String(chunk));
        return true;
    }) as typeof process.stdout.write;
    try {
        await cli.serve(argv);
    } finally {
        process.stdout.write = originalWrite;
        process.exitCode = previousExitCode;
    }
    return chunks.join("");
}

async function runIncurCliWithExit(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    argv: string[]
): Promise<{ readonly output: string; readonly exitCode: number | null }> {
    const chunks: string[] = [];
    let exitCode: number | null = null;
    await cli.serve(argv, {
        exit: (code) => {
            exitCode = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    return { output: chunks.join(""), exitCode };
}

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

function comparableOperationResult(operation: string, result: unknown): unknown {
    if (operation !== "get-change-attribution" || typeof result !== "object" || result === null || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    const coverage = record.coverage;
    if (typeof coverage !== "object" || coverage === null || Array.isArray(coverage)) return result;
    return { ...record, coverage: { ...coverage, observedAt: "<operation timestamp>" } };
}

function emptyDiagnosticsReport(sessionId: string): Record<string, unknown> {
    return {
        schema: "autodev-session-diagnostics-v3",
        found: false,
        requestedId: sessionId,
        rootSessionId: null,
        clientSurface: null,
        threads: [],
        router: [],
        logs: [],
        live: null,
        efficiency: null,
        aggregates: {
            threadCount: 0,
            totalTokens: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            cacheHitPct: null,
            reasoningPct: null,
            peakInputTokens: 0,
            cacheDrops: 0,
            compactions: 0,
            contextCompactedEvents: 0,
            maxReplacementItems: 0,
            maxReplacementBytes: 0,
            maxReplacementImages: 0,
            responseImageItems: 0,
            maxInitialDeveloperBytes: 0,
            maxInitialDeveloperChars: 0,
            maxInitialDeveloperTokens: null,
            maxSkillsCatalogBytes: 0,
            maxSkillsLoaded: 0,
            skillsByRoot: {},
            uniqueSkillsRead: 0,
            skillReadCounts: {},
            turnsTotal: 0,
            turnsByOutcome: {},
            gapsCount: 0,
            toolCallsTotal: 0,
            toolCallsByName: {},
            toolFailuresTotal: 0,
            toolFailuresByCategory: {},
            preToolUseBlocks: 0,
            routerRequests: 0,
            routerFailures: 0,
            routerSkippedTotal: 0,
            routerSkippedByReason: {},
            routerRetries: 0,
            exhaustionWaits: 0,
            transportErrors: 0,
            providerHops: 0,
            byProvider: {}
        },
        eventsPage: { items: [], total: 0, limit: 50, offset: 0, hasMore: false },
        itemsPage: { items: [], total: 0, limit: 50, offset: 0, hasMore: false }
    };
}

function diagnosticsResult(query: AutoDevelopmentDiagnosticsQuery): Record<string, unknown> {
    if (query.kind === "session") return emptyDiagnosticsReport(query.sessionId);
    if (query.kind === "recent") return { schema: "autodev-session-recent-v1", limit: query.limit, sessions: [] };
    if (query.kind === "scan") {
        return {
            schema: "autodev-session-fleet-scan-v1",
            limit: query.limit,
            sessions: [],
            totals: {
                sessions: 0,
                threads: 0,
                totalTokens: 0,
                inputTokens: 0,
                cachedInputTokens: 0,
                cacheHitPct: null,
                cacheDrops: 0,
                compactions: 0,
                toolFailuresByCategory: {},
                preToolUseReasons: [],
                routerSkippedByReason: []
            }
        };
    }
    return {
        schema: "autodev-session-hook-denials-v1",
        summary: {
            logFile: "",
            sinceDays: query.sinceDays,
            cutoff: "2026-01-01T00:00:00.000Z",
            totalLines: 0,
            preToolUseDenials: 0,
            byPolicy: {},
            byRole: {},
            byReason: [],
            topCommands: []
        }
    };
}

interface McpTestClient {
    request(method: string, params?: unknown): Promise<RpcResponse>;
}

async function connectMcp(cli: ReturnType<typeof createAutoDevelopmentCli>): Promise<McpTestClient> {
    const initResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: "2025-03-26",
                    capabilities: {},
                    clientInfo: { name: "autodev-mcp-test", version: "1.0.0" }
                }
            })
        })
    );
    assert.equal(initResponse.ok, true);
    const initialized = (await initResponse.json()) as RpcResponse;
    const protocolVersion = initialized.result?.protocolVersion ?? "2025-03-26";
    const sessionId = initResponse.headers.get("mcp-session-id");
    await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                "mcp-protocol-version": protocolVersion,
                ...(sessionId ? { "mcp-session-id": sessionId } : {})
            },
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
        })
    );
    let nextId = 2;
    return {
        request: async (method, params) => {
            const response = await cli.fetch(
                new Request("http://autodev.test/mcp", {
                    method: "POST",
                    headers: {
                        accept: "application/json, text/event-stream",
                        "content-type": "application/json",
                        "mcp-protocol-version": protocolVersion,
                        ...(sessionId ? { "mcp-session-id": sessionId } : {})
                    },
                    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, ...(params !== undefined && { params }) })
                })
            );
            return (await response.json()) as RpcResponse;
        }
    };
}

async function mcpToolCall(client: McpTestClient, name: string, args: Record<string, unknown>): Promise<RpcResponse["result"]> {
    const response = await client.request("tools/call", { name, arguments: args });
    return response.result;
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

test("operator-only external workspace mutations are omitted from ordinary MCP instances", async () => {
    const cli = createAutoDevelopmentCli();
    const response = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
        })
    );
    assert.equal(response.status, 200);
    const envelope = (await response.json()) as {
        readonly result?: { readonly tools?: readonly { readonly name?: string }[] };
    };
    const names = envelope.result?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(names.includes("list-external-workspace-admissions"));
    assert.ok(!names.includes("admit-external-workspace"));
    assert.ok(!names.includes("revoke-external-workspace"));
});

test("Incur derives AutoDev MCP tools and validated results from the operation definitions", async (t) => {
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
    const cli = createAutoDevelopmentCli({
        operatorActor: "test-operator",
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
            return diagnosticsResult(query);
        }
    });

    const client = await connectMcp(cli);
    const { result: listedTools } = await client.request("tools/list");
    const mcpOperationNames = listedTools?.tools?.map((tool) => tool.name).sort(TOOL_NAME_COLLATOR.compare) ?? [];
    const specificationResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(specificationResponse.status, 200);
    const specification = (await specificationResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
    };
    const httpOperationNames = Object.keys(specification.paths ?? {})
        .map((route) => route.split("/").filter(Boolean).at(-1) ?? "")
        .sort(TOOL_NAME_COLLATOR.compare);
    assert.deepEqual(mcpOperationNames, httpOperationNames, "Incur publishes the same operation inventory over MCP and HTTP");
    assert.ok(mcpOperationNames.length > 0, "the first-party MCP surface has an operation inventory");
    const diagnosticsOperations = [
        "get-recovery-diagnostics",
        "get-delegated-task-lookup",
        "get-chatgpt-conversation-lookup",
        "get-change-attribution"
    ];
    for (const operation of diagnosticsOperations) {
        assert.ok(mcpOperationNames.includes(operation), `MCP inventory includes ${operation}`);
    }
    const cliHelp = await runIncurCli(cli, ["--help"]);
    for (const operation of diagnosticsOperations) assert.ok(cliHelp.includes(operation), `CLI help includes ${operation}`);

    const recent = await mcpToolCall(client, "list-recent-sessions", { limit: 3 });
    assert.notEqual(recent?.isError, true, JSON.stringify(recent));
    assert.deepEqual(diagnosticQueries, [{ kind: "recent", limit: 3 }]);

    const invalidRecent = await mcpToolCall(client, "list-recent-sessions", { limit: 0 });
    assert.equal(invalidRecent?.isError, true, "MCP validates options against the canonical Incur schema");
    assert.deepEqual(diagnosticQueries, [{ kind: "recent", limit: 3 }], "invalid input never reaches the operation handler");

    const cliOutput = await runIncurCli(cli, ["list-recent-sessions", "--limit", "3", "--json"]);
    const cliEnvelope = JSON.parse(cliOutput) as { readonly data?: unknown };
    const cliData = cliEnvelope.data ?? cliEnvelope;
    assert.deepEqual(cliData, objectResult(recent), "the CLI returns the same operation result as MCP");
    assert.deepEqual(diagnosticQueries[1], { kind: "recent", limit: 3 });

    const apiRecent = await cli.fetch(new Request("http://autodev.test/list-recent-sessions?limit=3"));
    assert.equal(apiRecent.status, 200);
    const apiEnvelope = (await apiRecent.json()) as { readonly data?: unknown };
    assert.deepEqual(apiEnvelope.data, objectResult(recent), "the HTTP API returns the same operation result as MCP");
    assert.deepEqual(diagnosticQueries[2], { kind: "recent", limit: 3 });

    const report = await mcpToolCall(client, "get-session-diagnostics", {
        sessionId: "diag-test",
        includeEfficiency: true,
        includeFailures: true
    });
    assert.notEqual(report?.isError, true, JSON.stringify(report));
    assert.deepEqual(diagnosticQueries[3], {
        kind: "session",
        sessionId: "diag-test",
        includeEfficiency: true,
        includeFailures: true,
        allFailures: false,
        includeItems: false,
        itemsLimit: SESSION_ITEMS_PAGE_DEFAULT,
        itemsOffset: 0,
        includeEvents: false,
        eventsLimit: SESSION_EVENTS_PAGE_DEFAULT,
        eventsOffset: 0,
        changesLimit: CHANGE_ATTRIBUTION_PAGE_DEFAULT,
        changesOffset: 0,
        offline: false
    });

    const listed = await mcpToolCall(client, "list-model-providers", { role: "worker" });
    assert.notEqual(listed?.isError, true, JSON.stringify(listed));
    const inventory = objectResult(listed);
    const codex = (inventory.providers as Array<Record<string, unknown>>).find((provider) => provider.id === "codex");
    assert.ok(codex, "the inventory lists a configured provider");
    assert.equal(typeof codex.enabled, "boolean");
    assert.ok(codex.priorities);
    assert.ok(codex.eligibility);
    assert.ok(codex.discovery);
    assert.doesNotMatch(JSON.stringify(codex), /apiKey|credential|baseUrl|envKey/iu);

    const missingScope = await mcpToolCall(client, "update-provider-routing", { provider: "codex", model: "gpt-6-luna" });
    assert.equal(missingScope?.isError, true, "a model change requires a routing scope or named subagent role");

    const updated = await mcpToolCall(client, "update-provider-routing", {
        provider: "codex",
        scope: "subagent",
        priority: 1,
        model: "gpt-6-luna",
        reasoningEffort: "high"
    });
    assert.notEqual(updated?.isError, true, JSON.stringify(updated));
    const updatedInventory = objectResult(updated);
    const updatedCodex = (updatedInventory.providers as Array<Record<string, unknown>>).find((provider) => provider.id === "codex");
    assert.ok(updatedCodex);
    const subagentPriority = (updatedCodex.priorities as Record<string, { configured: number } | undefined>).subagent;
    assert.ok(subagentPriority);
    assert.equal(subagentPriority.configured, 1);
    assert.equal((updatedCodex.assigned as Record<string, unknown>).model, "gpt-6-luna");
    assert.equal((updatedCodex.assigned as Record<string, unknown>).reasoningEffort, "high");
});

test("canonical diagnostics operations have CLI, MCP, and HTTP execution and validation parity", async (t) => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-operation-parity-"));
    t.after(() => rmSync(codexHome, { recursive: true, force: true }));

    const cli = createAutoDevelopmentCli({
        environment: {
            ...process.env,
            CODEX_HOME: codexHome,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-diagnostics-parity"
        }
    });
    const client = await connectMcp(cli);
    const conversationId = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const taskId = "task-fc1d24ba-803";
    const operations = [
        {
            name: "get-recovery-diagnostics",
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
        {
            name: "get-delegated-task-lookup",
            mcpOptions: { taskId },
            cliArgs: ["--task-id", taskId, "--json"],
            query: { taskId }
        },
        {
            name: "get-chatgpt-conversation-lookup",
            mcpOptions: { conversationId },
            cliArgs: ["--conversation-id", conversationId, "--json"],
            query: { conversationId }
        },
        {
            name: "get-change-attribution",
            mcpOptions: { workspace: "Alpha,Beta" },
            cliArgs: ["--workspace", "Alpha,Beta", "--json"],
            query: { workspace: "Alpha,Beta" }
        }
    ] as const;

    for (const operation of operations) {
        const mcpResult = await mcpToolCall(client, operation.name, operation.mcpOptions);
        assert.notEqual(mcpResult?.isError, true, `${operation.name} MCP execution succeeds`);
        const expected = comparableOperationResult(operation.name, objectResult(mcpResult));

        const cliOutput = await runIncurCli(cli, [operation.name, ...operation.cliArgs]);
        const cliEnvelope = JSON.parse(cliOutput) as { readonly data?: unknown };
        assert.deepEqual(
            comparableOperationResult(operation.name, cliEnvelope.data ?? cliEnvelope),
            expected,
            `${operation.name} CLI output matches MCP`
        );

        const query = new URLSearchParams(operation.query).toString();
        const response = await cli.fetch(new Request(`http://autodev.test/${operation.name}${query.length > 0 ? `?${query}` : ""}`));
        assert.equal(response.status, 200, `${operation.name} HTTP execution succeeds`);
        const httpEnvelope = (await response.json()) as { readonly data?: unknown };
        assert.deepEqual(comparableOperationResult(operation.name, httpEnvelope.data), expected, `${operation.name} HTTP output matches MCP`);
    }

    const invalidMcp = await mcpToolCall(client, "get-delegated-task-lookup", { taskId: "not-a-task" });
    assert.equal(invalidMcp?.isError, true, "MCP rejects invalid task IDs");
    const invalidCli = await runIncurCliWithExit(cli, ["get-delegated-task-lookup", "--task-id", "not-a-task", "--json"]);
    assert.equal(invalidCli.exitCode, 1, "CLI returns a failure exit code for invalid canonical input");
    assert.match(invalidCli.output, /VALIDATION_ERROR/u, "CLI reports the same canonical validation failure");
    const invalidHttp = await cli.fetch(new Request("http://autodev.test/get-delegated-task-lookup?taskId=not-a-task"));
    assert.equal(invalidHttp.status, 400, "HTTP rejects invalid task IDs with a client error");
});

test("Incur generates the HTTP API and OpenAPI contract from the operation definitions", async () => {
    const diagnosticQueries: AutoDevelopmentDiagnosticsQuery[] = [];
    const cli = createAutoDevelopmentCli({
        operatorActor: "test-operator",
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-http-test"
        },
        diagnostics: async (query) => {
            diagnosticQueries.push(query);
            return diagnosticsResult(query);
        }
    });

    const specificationResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(specificationResponse.status, 200);
    const specification = (await specificationResponse.json()) as {
        readonly paths?: Record<
            string,
            Record<
                string,
                {
                    readonly parameters?: readonly {
                        readonly in?: string;
                        readonly name?: string;
                        readonly schema?: { readonly default?: unknown };
                    }[];
                }
            >
        >;
    };
    const client = await connectMcp(cli);
    const { result: toolInventory } = await client.request("tools/list");
    const mcpTools = toolInventory?.tools ?? [];
    const httpOperationNames = Object.keys(specification.paths ?? {})
        .map((route) => route.split("/").filter(Boolean).at(-1) ?? "")
        .sort(TOOL_NAME_COLLATOR.compare);
    assert.deepEqual(
        httpOperationNames,
        mcpTools.map((tool) => tool.name).sort(TOOL_NAME_COLLATOR.compare),
        "OpenAPI and MCP inventories come from the same Incur definitions"
    );
    const recentTool = mcpTools.find((tool) => tool.name === "list-recent-sessions");
    const mcpLimitDefault = recentTool?.inputSchema?.properties?.limit?.default;
    const recentRoute = Object.entries(specification.paths ?? {}).find(
        ([route]) => route.split("/").filter(Boolean).at(-1) === "list-recent-sessions"
    )?.[1];
    assert.deepEqual(Object.keys(recentRoute ?? {}), ["get"], "read operations use their generated HTTP read method");
    assert.equal(recentTool?.annotations?.readOnlyHint, true, "MCP marks the same operation read-only");
    const httpLimitDefault = Object.values(recentRoute ?? {})
        .flatMap((operation) => operation.parameters ?? [])
        .find((parameter) => parameter.in === "query" && parameter.name === "limit")?.schema?.default;
    assert.equal(httpLimitDefault, mcpLimitDefault, "OpenAPI carries the same default as the MCP tool schema");

    const mutationRoute = Object.entries(specification.paths ?? {}).find(
        ([route]) => route.split("/").filter(Boolean).at(-1) === "update-provider-routing"
    )?.[1];
    assert.deepEqual(Object.keys(mutationRoute ?? {}), ["patch"], "mutations use their generated HTTP write method");
    assert.equal(mcpTools.find((tool) => tool.name === "update-provider-routing")?.annotations?.readOnlyHint, false);

    const recent = await cli.fetch(new Request("http://autodev.test/list-recent-sessions?limit=3"));
    assert.equal(recent.status, 200);
    const envelope = (await recent.json()) as { readonly data?: { readonly limit?: number } };
    assert.equal(envelope.data?.limit, 3);
    assert.deepEqual(diagnosticQueries, [{ kind: "recent", limit: 3 }]);

    const session = await cli.fetch(
        new Request(
            "http://autodev.test/get-session-diagnostics?sessionId=diag-http&includeEfficiency=true&includeFailures=true&allFailures=false&includeItems=true&itemsLimit=7&itemsOffset=2&includeEvents=true&eventsLimit=8&eventsOffset=3&changesLimit=9&changesOffset=4&threadId=thread-http&taskScope=task-http&offline=true"
        )
    );
    assert.equal(session.status, 200);
    assert.deepEqual(diagnosticQueries[1], {
        kind: "session",
        sessionId: "diag-http",
        includeEfficiency: true,
        includeFailures: true,
        allFailures: false,
        includeItems: true,
        itemsLimit: 7,
        itemsOffset: 2,
        includeEvents: true,
        eventsLimit: 8,
        eventsOffset: 3,
        changesLimit: 9,
        changesOffset: 4,
        threadId: "thread-http",
        taskScope: "task-http",
        offline: true
    });

    const defaults = await cli.fetch(new Request("http://autodev.test/get-session-diagnostics?sessionId=diag-defaults"));
    assert.equal(defaults.status, 200);
    assert.deepEqual(diagnosticQueries[2], {
        kind: "session",
        sessionId: "diag-defaults",
        includeEfficiency: true,
        includeFailures: false,
        allFailures: false,
        includeItems: false,
        itemsLimit: SESSION_ITEMS_PAGE_DEFAULT,
        itemsOffset: 0,
        includeEvents: false,
        eventsLimit: SESSION_EVENTS_PAGE_DEFAULT,
        eventsOffset: 0,
        changesLimit: CHANGE_ATTRIBUTION_PAGE_DEFAULT,
        changesOffset: 0,
        offline: false
    });

    const invalid = await cli.fetch(new Request("http://autodev.test/list-recent-sessions?limit=0"));
    assert.ok(invalid.status >= 400, "HTTP rejects the same invalid limit as MCP");
    assert.deepEqual(
        diagnosticQueries,
        [
            { kind: "recent", limit: 3 },
            {
                kind: "session",
                sessionId: "diag-http",
                includeEfficiency: true,
                includeFailures: true,
                allFailures: false,
                includeItems: true,
                itemsLimit: 7,
                itemsOffset: 2,
                includeEvents: true,
                eventsLimit: 8,
                eventsOffset: 3,
                changesLimit: 9,
                changesOffset: 4,
                threadId: "thread-http",
                taskScope: "task-http",
                offline: true
            },
            {
                kind: "session",
                sessionId: "diag-defaults",
                includeEfficiency: true,
                includeFailures: false,
                allFailures: false,
                includeItems: false,
                itemsLimit: SESSION_ITEMS_PAGE_DEFAULT,
                itemsOffset: 0,
                includeEvents: false,
                eventsLimit: SESSION_EVENTS_PAGE_DEFAULT,
                eventsOffset: 0,
                changesLimit: CHANGE_ATTRIBUTION_PAGE_DEFAULT,
                changesOffset: 0,
                offline: false
            }
        ],
        "invalid HTTP input never reaches the operation handler"
    );
});

test("Incur operations refuse non-orchestrator or non-repository scopes before coordinator RPC", async () => {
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
        const cli = createAutoDevelopmentCli({
            environment,
            request: async (_socketPath, method) => {
                rpcMethods.push(method);
                return {};
            },
            diagnostics: async () => {
                diagnosticCalls += 1;
                return emptyDiagnosticsReport("diag-test");
            }
        });

        const client = await connectMcp(cli);
        const result = await mcpToolCall(client, "list-model-providers", {});
        assert.equal(result?.isError, true);
        const diagnosticResult = await mcpToolCall(client, "list-recent-sessions", {});
        assert.equal(diagnosticResult?.isError, true);
        assert.deepEqual(rpcMethods, []);
        assert.equal(diagnosticCalls, 0);
    }
});
