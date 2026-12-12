import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
    SESSION_EVENTS_PAGE_DEFAULT,
    SESSION_ITEMS_PAGE_DEFAULT
} from "@simulatorlife/autodev-core";
import { Cli, Mcp, Schema, z } from "incur";

import { getControlApiProviderModelDiscoverySnapshot, setControlApiProviderModelDiscoverySource } from "../src/control-api/model-catalog.ts";
import { createProviderRoutingRpcHandler } from "../src/control-api/provider-routing-mutations.ts";
import { type AutoDevelopmentDiagnosticsQuery, createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { RouterPersistence, setDefaultPersistenceManager } from "../src/router/persistence/index.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { providerControlCatalogRpcRequestSchema } from "../src/shared/provider-catalog-rpc.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { requestXacpxOrchestration } from "../src/xacpx/orchestration-client.ts";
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
            readonly inputSchema?: Record<string, unknown> & {
                readonly properties?: Record<string, Record<string, unknown> & { readonly default?: unknown }>;
            };
            readonly outputSchema?: Record<string, unknown>;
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

const OPERATOR_ONLY_CONVERSATION_WORKSPACE_MUTATIONS = [
    "begin-chatgpt-conversation-verification",
    "update-workspace-catalog-entry",
    "admit-external-workspace",
    "revoke-external-workspace",
    "update-github-workflow-enablement",
    "update-github-managed-job-enablement"
] as const;

function operationNamesFromHelp(output: string): string[] {
    const marker = "Commands:\n";
    const markerIndex = output.indexOf(marker);
    assert.notEqual(markerIndex, -1, "Incur CLI help includes its operation inventory");
    const commands = output.slice(markerIndex + marker.length).split(/\r?\n\r?\n/u, 1)[0] ?? "";
    const names = commands
        .split(/\r?\n/u)
        .map((line) => /^ {2}(\S+)\s{2,}/u.exec(line)?.[1])
        .filter((name): name is string => name !== undefined)
        .sort(TOOL_NAME_COLLATOR.compare);
    assert.ok(names.length > 0, "Incur CLI help exposes operation names");
    return names;
}

interface CanonicalOperationMapping {
    readonly cliPath: readonly string[];
    readonly httpPath: string;
    readonly mcpName: string;
    readonly command: Record<string, unknown>;
    readonly mcpTool: Mcp.ToolEntry;
}

function canonicalOperationMappings(cli: ReturnType<typeof createAutoDevelopmentCli>): CanonicalOperationMapping[] {
    const commands = Cli.toCommands.get(cli);
    assert.ok(commands, "Incur CLI exposes its canonical command tree");
    const toolsByCommand = new Map<unknown, Mcp.ToolEntry>();
    for (const tool of Mcp.collectTools(commands, [])) toolsByCommand.set(tool.command, tool);

    const mappings: CanonicalOperationMapping[] = [];
    const addCommand = (entry: Record<string, unknown>, segments: readonly string[]): void => {
        const mcpTool = toolsByCommand.get(entry);
        if (mcpTool === undefined) return;
        mappings.push({
            cliPath: [...segments],
            httpPath: segments.length === 0 ? "/" : `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`,
            mcpName: mcpTool.name,
            command: entry,
            mcpTool
        });
    };
    const visitCommands = (entries: ReadonlyMap<string, unknown>, prefix: readonly string[]): void => {
        for (const [name, value] of entries) {
            if (!value || typeof value !== "object") continue;
            const entry = value as Record<string, unknown>;
            if (entry.mcp === false || "_alias" in entry || "_fetch" in entry) continue;

            const segments = [...prefix, ...name.split(/\s+/u).filter(Boolean)];
            if (entry._group === true) {
                if (entry.root && typeof entry.root === "object") addCommand(entry.root as Record<string, unknown>, segments);
                if (entry.commands instanceof Map) visitCommands(entry.commands as ReadonlyMap<string, unknown>, segments);
            } else {
                addCommand(entry, segments);
            }
        }
    };
    visitCommands(commands, []);
    return mappings;
}

async function assertOperationInventory(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    paths: readonly string[],
    mcpNames: readonly string[]
): Promise<void> {
    const mappings = canonicalOperationMappings(cli);
    const expectedHttpPaths = mappings.map((mapping) => mapping.httpPath);
    const expectedMcpNames = mappings.map((mapping) => mapping.mcpName);
    const expectedCliPaths = new Set(mappings.map((mapping) => mapping.cliPath.join("/")));
    const cliGroupPaths = new Set<string>();
    for (const mapping of mappings) {
        for (let index = 1; index < mapping.cliPath.length; index += 1) {
            cliGroupPaths.add(mapping.cliPath.slice(0, index).join("/"));
        }
    }

    assert.equal(new Set(expectedHttpPaths).size, expectedHttpPaths.length, "canonical HTTP operation paths are unique");
    assert.equal(new Set(expectedMcpNames).size, expectedMcpNames.length, "canonical MCP operation names are unique");
    assert.deepEqual(
        [...paths].sort(TOOL_NAME_COLLATOR.compare),
        expectedHttpPaths.sort(TOOL_NAME_COLLATOR.compare),
        "generated OpenAPI paths match canonical Incur command paths"
    );
    assert.deepEqual(
        [...mcpNames].sort(TOOL_NAME_COLLATOR.compare),
        expectedMcpNames.sort(TOOL_NAME_COLLATOR.compare),
        "MCP tools map one to one to canonical Incur commands"
    );

    const exposedCliPaths: string[] = [];
    const visitedGroups = new Set<string>();
    const collectCliPaths = async (prefix: readonly string[]): Promise<void> => {
        const prefixKey = prefix.join("/");
        if (visitedGroups.has(prefixKey)) return;
        visitedGroups.add(prefixKey);
        const commandNames = operationNamesFromHelp(await runIncurCli(cli, [...prefix, "--help"]));
        for (const commandName of commandNames) {
            const commandPath = [...prefix, commandName];
            const commandKey = commandPath.join("/");
            if (expectedCliPaths.has(commandKey)) exposedCliPaths.push(commandKey);
            if (cliGroupPaths.has(commandKey)) await collectCliPaths(commandPath);
        }
    };
    await collectCliPaths([]);
    assert.deepEqual(
        exposedCliPaths.sort(TOOL_NAME_COLLATOR.compare),
        [...expectedCliPaths].sort(TOOL_NAME_COLLATOR.compare),
        "recursive CLI help exposes each canonical command path, including nested groups"
    );

    const mappingPairs = new Set(mappings.map((mapping) => `${mapping.httpPath} -> ${mapping.mcpName}`));
    assert.equal(mappingPairs.size, mappings.length, "nested HTTP paths and custom MCP names retain a unique canonical mapping");
}

type OperationZodType = z.ZodType & {
    safeParse(value: unknown): { readonly success: boolean };
};

type OperationZodObject = OperationZodType & {
    readonly shape: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOperationZodType(value: unknown): value is OperationZodType {
    return isRecord(value) && typeof value.safeParse === "function";
}

function isOperationZodObject(value: unknown): value is OperationZodObject {
    return isRecord(value) && typeof value.safeParse === "function" && isRecord(value.shape);
}

function operationInputSchemas(mapping: CanonicalOperationMapping, globals: unknown): OperationZodObject[] {
    const schemas: OperationZodObject[] = [];
    for (const [name, value] of [
        ["args", mapping.command.args],
        ["options", mapping.command.options]
    ] as const) {
        if (value === undefined) continue;
        assert.ok(isOperationZodObject(value), mapping.mcpName + " " + name + " must be a Zod object schema");
        schemas.push(value);
    }
    if (globals !== undefined) {
        assert.ok(isOperationZodObject(globals), mapping.mcpName + " global inputs must be a Zod object schema");
        schemas.push(globals);
    }
    return schemas;
}

function operationInputContract(schemas: readonly OperationZodObject[]): Record<string, unknown> {
    const properties: Record<string, unknown> = {};
    const required = new Set<string>();
    let strict = false;
    for (const schema of schemas) {
        const jsonSchema = Schema.toJsonSchema(schema, { io: "input" });
        Object.assign(properties, isRecord(jsonSchema.properties) ? jsonSchema.properties : {});
        if (Array.isArray(jsonSchema.required)) {
            for (const name of jsonSchema.required) if (typeof name === "string") required.add(name);
        }
        strict ||= jsonSchema.additionalProperties === false;
    }
    return {
        type: "object",
        properties,
        ...(required.size > 0 && { required: [...required].sort(TOOL_NAME_COLLATOR.compare) }),
        ...(strict && { additionalProperties: false })
    };
}

function operationInputContractFromOpenApi(operation: Record<string, unknown>): Record<string, unknown> {
    const properties: Record<string, unknown> = {};
    const required = new Set<string>();
    const parameters = operation.parameters;
    if (Array.isArray(parameters)) {
        for (const value of parameters) {
            if (!isRecord(value) || (value.in !== "path" && value.in !== "query") || typeof value.name !== "string") continue;
            properties[value.name] = isRecord(value.schema) ? value.schema : {};
            if (value.required === true) required.add(value.name);
        }
    }
    const requestBody = isRecord(operation.requestBody) ? operation.requestBody : undefined;
    const content = isRecord(requestBody?.content) ? requestBody.content : undefined;
    const jsonBody = isRecord(content?.["application/json"]) ? content["application/json"] : undefined;
    const bodySchema = isRecord(jsonBody?.schema) ? jsonBody.schema : undefined;
    Object.assign(properties, isRecord(bodySchema?.properties) ? bodySchema.properties : {});
    if (Array.isArray(bodySchema?.required)) {
        for (const name of bodySchema.required) if (typeof name === "string") required.add(name);
    }
    return {
        type: "object",
        properties,
        ...(required.size > 0 && { required: [...required].sort(TOOL_NAME_COLLATOR.compare) })
    };
}

function operationOutputDataSchema(operation: Record<string, unknown>): Record<string, unknown> {
    const responses = isRecord(operation.responses) ? operation.responses : undefined;
    const success = isRecord(responses?.["200"]) ? responses["200"] : undefined;
    const content = isRecord(success?.content) ? success.content : undefined;
    const json = isRecord(content?.["application/json"]) ? content["application/json"] : undefined;
    const envelope = isRecord(json?.schema) ? json.schema : undefined;
    const properties = isRecord(envelope?.properties) ? envelope.properties : undefined;
    return isRecord(properties?.data) ? properties.data : {};
}

function resolveJsonSchemaReference(reference: string, root: Record<string, unknown>, components: Record<string, unknown> | undefined): unknown {
    if (!reference.startsWith("#/")) return undefined;
    const segments = reference
        .slice(2)
        .split("/")
        .map((segment) => segment.replace(/~1/gu, "/").replace(/~0/gu, "~"));
    let current: unknown = root;
    if (segments[0] === "components" && segments[1] === "schemas") {
        current = components;
        segments.splice(0, 2);
    }
    for (const segment of segments) {
        if (!isRecord(current)) return undefined;
        current = current[segment];
    }
    return current;
}

function comparableJsonSchema(
    schema: unknown,
    root: Record<string, unknown>,
    components?: Record<string, unknown>,
    references = new Set<string>()
): unknown {
    if (Array.isArray(schema)) return schema.map((entry) => comparableJsonSchema(entry, root, components, references));
    if (!isRecord(schema)) return schema;

    const reference = schema.$ref;
    if (typeof reference === "string") {
        const target = resolveJsonSchemaReference(reference, root, components);
        if (target !== undefined) {
            if (references.has(reference)) return { autodevRecursiveReference: true };
            return comparableJsonSchema(target, root, components, new Set([...references, reference]));
        }
    }

    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(schema)) {
        if (key === "$schema" || key === "$defs" || key === "definitions") continue;
        normalized[key] =
            key === "required" && Array.isArray(value)
                ? [...value].sort((left, right) => String(left).localeCompare(String(right)))
                : comparableJsonSchema(value, root, components, references);
    }
    return normalized;
}

function invalidInputCandidate(schemas: readonly OperationZodObject[]): Record<string, unknown> | undefined {
    const rejects = (input: Record<string, unknown>) => schemas.some((schema) => !schema.safeParse(input).success);
    const missingRequiredInput: Record<string, unknown> = {};
    if (rejects(missingRequiredInput)) return missingRequiredInput;
    const unknownInput = { autodevInvalidOperationParity: true };
    if (rejects(unknownInput)) return unknownInput;
    return undefined;
}

function invalidCliArguments(input: Record<string, unknown>): string[] {
    return Object.entries(input).flatMap(([name, value]) => {
        const flagName = name.replace(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase());
        return ["--" + flagName, typeof value === "string" ? value : JSON.stringify(value)];
    });
}

function createOperationRequest(path: string, method: string, input: Record<string, unknown>): Request {
    const upperMethod = method.toUpperCase();
    const queryInput = method === "get" || method === "delete";
    const url = new URL(path, "http://autodev.test");
    if (queryInput) {
        for (const [name, value] of Object.entries(input)) {
            url.searchParams.set(name, typeof value === "string" ? value : JSON.stringify(value));
        }
        return new Request(url, { method: upperMethod });
    }
    return new Request(url, {
        method: upperMethod,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input)
    });
}

function comparableOperationResult(operation: string, result: unknown): unknown {
    if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    if (
        operation === CONTROL_API_PROMPT_DETAIL_OPERATION_NAME ||
        operation === CONTROL_API_SKILL_CONTENT_OPERATION_NAME ||
        operation === CONTROL_API_PROVIDERS_OPERATION_NAME ||
        operation === CONTROL_API_PROVIDER_MODELS_OPERATION_NAME ||
        operation === CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME
    ) {
        return normalizeOperationObservationTimes(record);
    }
    if (operation === "list-workspace-catalog") {
        const reconciliation = record.reconciliation;
        if (typeof reconciliation !== "object" || reconciliation === null || Array.isArray(reconciliation)) return result;
        const status = (reconciliation as Record<string, unknown>).status;
        if (typeof status !== "object" || status === null || Array.isArray(status)) return result;
        return {
            ...record,
            reconciliation: {
                ...reconciliation,
                status: { ...status, lastObservationAt: "<workspace observation timestamp>" }
            }
        };
    }
    if (operation !== "get-change-attribution") return result;
    const coverage = record.coverage;
    if (typeof coverage !== "object" || coverage === null || Array.isArray(coverage)) return result;
    return { ...record, coverage: { ...coverage, observedAt: "<operation timestamp>" } };
}

function normalizeOperationObservationTimes(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalizeOperationObservationTimes);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
            key,
            key === "lastObservationAt" && typeof entry === "string" ? "<operation observation timestamp>" : normalizeOperationObservationTimes(entry)
        ])
    );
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
    request(method: string, parameters?: unknown): Promise<RpcResponse>;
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
                ...(sessionId && { "mcp-session-id": sessionId })
            },
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
        })
    );
    let nextId = 2;
    return {
        request: async (method, parameters) => {
            const response = await cli.fetch(
                new Request("http://autodev.test/mcp", {
                    method: "POST",
                    headers: {
                        accept: "application/json, text/event-stream",
                        "content-type": "application/json",
                        "mcp-protocol-version": protocolVersion,
                        ...(sessionId && { "mcp-session-id": sessionId })
                    },
                    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, ...(parameters !== undefined && { params: parameters }) })
                })
            );
            return (await response.json()) as RpcResponse;
        }
    };
}

async function mcpToolCall(client: McpTestClient, name: string, arguments_: Record<string, unknown>): Promise<RpcResponse["result"]> {
    const response = await client.request("tools/call", { name, arguments: arguments_ });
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

test("operator-only workspace and conversation tools are omitted from ordinary MCP instances", async () => {
    const cli = createAutoDevelopmentCli();
    const client = await connectMcp(cli);
    const { result } = await client.request("tools/list");
    const names = result?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(result);
    assert.ok(names.includes("list-external-workspace-admissions"));
    assert.ok(names.includes("list-workspace-catalog"));
    for (const name of OPERATOR_ONLY_CONVERSATION_WORKSPACE_MUTATIONS) {
        assert.ok(!names.includes(name), `ordinary MCP omits operator-only mutation ${name}`);
    }
    assert.ok(!names.includes("list-chatgpt-conversation-aliases"));
});

async function assertCanonicalOperationSurface(cli: ReturnType<typeof createAutoDevelopmentCli>, client: McpTestClient): Promise<void> {
    const { result: listedTools } = await client.request("tools/list");
    assert.ok(listedTools);
    const mcpOperationNames = listedTools.tools?.map((tool) => tool.name).sort(TOOL_NAME_COLLATOR.compare) ?? [];
    const specificationResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(specificationResponse.status, 200);
    const specification = (await specificationResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
    };
    const httpOperationPaths = Object.keys(specification.paths ?? {});
    await assertOperationInventory(cli, httpOperationPaths, mcpOperationNames);
    assert.ok(mcpOperationNames.length > 0, "the first-party MCP surface has an operation inventory");
    const modelCatalogTool = listedTools.tools?.find((tool) => tool.name === "get-model-catalog");
    const controlApiContractTool = listedTools.tools?.find((tool) => tool.name === "get-control-api-contract");
    assert.equal(controlApiContractTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(controlApiContractTool?.inputSchema?.properties, {}, "the contract operation has no input parameters");
    assert.deepEqual(Object.keys(specification.paths?.["/get-control-api-contract"] ?? {}), ["get"]);
    assert.equal(modelCatalogTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(modelCatalogTool?.inputSchema?.properties, {}, "the Core model catalog contract has no operation-specific inputs");
    assert.deepEqual(Object.keys(specification.paths?.["/get-model-catalog"] ?? {}), ["get"]);
    const cliHelp = await runIncurCli(cli, ["--help"]);
    assert.match(cliHelp, /Commands:\n/u, "operator CLI help exposes the root command inventory");
    for (const operation of OPERATOR_ONLY_CONVERSATION_WORKSPACE_MUTATIONS) {
        assert.ok(mcpOperationNames.includes(operation), `operator MCP exposes ${operation}`);
    }
    const diagnosticsOperations = [
        "get-runtime-status",
        "get-qualification-status",
        "get-control-api-contract",
        "get-recovery-diagnostics",
        "get-delegated-task-lookup",
        "get-chatgpt-conversation-lookup",
        "get-change-attribution",
        "list-workspace-catalog",
        "update-workspace-catalog-entry",
        "list-chatgpt-conversation-aliases",
        "begin-chatgpt-conversation-verification",
        "get-github-workflows"
    ];
    for (const operation of diagnosticsOperations) {
        assert.ok(mcpOperationNames.includes(operation), `MCP inventory includes ${operation}`);
    }
    assert.equal(mcpOperationNames.includes("list-chatgpt-conversation-aliases"), true);
    assert.equal(mcpOperationNames.includes("begin-chatgpt-conversation-verification"), true);
    assert.equal(listedTools.tools?.find((tool) => tool.name === "list-chatgpt-conversation-aliases")?.annotations?.readOnlyHint, true);
    assert.equal(listedTools.tools?.find((tool) => tool.name === "begin-chatgpt-conversation-verification")?.annotations?.readOnlyHint, false);
    assert.equal(listedTools.tools?.find((tool) => tool.name === "list-workspace-catalog")?.annotations?.readOnlyHint, true);
    assert.equal(listedTools.tools?.find((tool) => tool.name === "get-qualification-status")?.annotations?.readOnlyHint, true);
    assert.equal(listedTools.tools?.find((tool) => tool.name === "update-workspace-catalog-entry")?.annotations?.readOnlyHint, false);
}

async function assertConversationVerification(client: McpTestClient): Promise<void> {
    const aliases = await mcpToolCall(client, "list-chatgpt-conversation-aliases", {});
    assert.notEqual(aliases?.isError, true, JSON.stringify(aliases));
    assert.deepEqual(objectResult(aliases), []);

    const invalidVerification = await mcpToolCall(client, "begin-chatgpt-conversation-verification", {
        conversationId: "https://evil.example/c/not-a-conversation"
    });
    assert.equal(invalidVerification?.isError, true, "MCP validates the canonical conversation-reference schema");

    const verification = await mcpToolCall(client, "begin-chatgpt-conversation-verification", {
        conversationId: "6b16ca76-a258-43ea-8f02-000000000808"
    });
    assert.notEqual(verification?.isError, true, JSON.stringify(verification));
    const verificationData = objectResult(verification);
    assert.equal(verificationData.mode, "manual");
    assert.equal(verificationData.browserConversationId, "6b16ca76-a258-43ea-8f02-000000000808");
    assert.match(String(verificationData.prompt), /\[AutoDev session verification\]/u);
}

async function assertRecentSessionParity(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    client: McpTestClient,
    diagnosticQueries: AutoDevelopmentDiagnosticsQuery[]
): Promise<void> {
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
}

async function assertSessionDiagnostics(client: McpTestClient, diagnosticQueries: AutoDevelopmentDiagnosticsQuery[]): Promise<void> {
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
}

async function assertProviderRouting(client: McpTestClient): Promise<void> {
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
    const updatedRole = objectResult(updated);
    assert.equal(updatedRole.provider, "codex");
    assert.equal(updatedRole.role, "subagent");
    assert.equal(updatedRole.priority, 1);
    assert.equal(updatedRole.model, "gpt-6-luna");
    assert.equal(updatedRole.reasoningEffort, "high");
}

test("Incur derives AutoDev MCP tools and validated results from the operation definitions", async (t) => {
    const temporaryDirectory = createShortTemporaryDirectory("autodev-mcp-", DAEMON_SOCKET_RESERVED_BYTES);
    const codexHome = createShortTemporaryDirectory("autodev-mcp-chatgpt-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = path.join(temporaryDirectory, `xacpx-${randomUUID().slice(0, 8)}.sock`);
    const coordinatorSession = `autodev-mcp-test-${randomUUID()}`;
    const manager = new XacpxSessionManager();
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        manager,
        updateProviderRouting: createProviderRoutingRpcHandler((role) => manager.providerInventory(role))
    });
    const previousProviderDiscovery = getControlApiProviderModelDiscoverySnapshot();
    const previousCodexAssignment = ROUTING_POLICY.assignmentFor("codex", "subagent");
    const previousCodexModels = ROUTING_POLICY.discoveredModels()
        .filter((entry) => entry.provider === "codex")
        .map(({ id, displayName, routeability }) => ({ id, displayName, routeability }));
    const discoveredCodexModel = {
        id: "gpt-6-luna",
        displayName: null,
        routeability: { status: "supported" as const }
    };
    let persistCalls = 0;
    const stateFile = path.join(codexHome, "router-state.json");
    const originalPersistence = setDefaultPersistenceManager(
        new RouterPersistence({
            stateFile,
            getSnapshot: () => {
                persistCalls += 1;
                return { ...ROUTING_POLICY.runtimeState() };
            }
        })
    );
    t.after(async () => {
        await orchestration.close();
        setControlApiProviderModelDiscoverySource(previousProviderDiscovery ? () => previousProviderDiscovery : null);
        ROUTING_POLICY.setDiscoveredProviderModels("codex", previousCodexModels);
        if (previousCodexAssignment) ROUTING_POLICY.setProviderAssignment("codex", "subagent", previousCodexAssignment);
        else ROUTING_POLICY.clearProviderAssignment("codex", "subagent");
        setDefaultPersistenceManager(originalPersistence);
        rmSync(temporaryDirectory, { recursive: true, force: true });
        rmSync(codexHome, { recursive: true, force: true });
    });
    setControlApiProviderModelDiscoverySource(() => ({
        schema: "autodev-control-provider-model-discovery-v2",
        source: "runtime-provider-discovery",
        providers: [
            {
                provider: "codex",
                discovery: {
                    status: "observed",
                    source: "fixture provider listing",
                    observedAt: "2026-12-11T00:00:00.000Z",
                    lastAttemptAt: "2026-12-11T00:00:00.000Z",
                    models: [discoveredCodexModel]
                }
            }
        ]
    }));
    ROUTING_POLICY.setDiscoveredProviderModels("codex", [discoveredCodexModel]);

    const diagnosticQueries: AutoDevelopmentDiagnosticsQuery[] = [];
    const cli = createAutoDevelopmentCli({
        operatorActor: "test-operator",
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession,
            CODEX_HOME: codexHome,
            XACPX_ORCHESTRATION_SOCKET: socketPath
        },
        diagnostics: async (query) => {
            diagnosticQueries.push(query);
            return diagnosticsResult(query);
        }
    });

    const client = await connectMcp(cli);
    await assertCanonicalOperationSurface(cli, client);
    await assertConversationVerification(client);
    await assertRecentSessionParity(cli, client, diagnosticQueries);
    await assertSessionDiagnostics(client, diagnosticQueries);
    await assertProviderRouting(client);
    assert.equal(persistCalls, 1, "the Router persists the mutation exactly once");
    const agentCli = createAutoDevelopmentCli({
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: `agent-${coordinatorSession}`,
            XACPX_ORCHESTRATION_SOCKET: socketPath
        }
    });
    const agentClient = await connectMcp(agentCli);
    const agentUpdate = await mcpToolCall(agentClient, "update-provider-routing", {
        provider: "codex",
        scope: "subagent",
        priority: 2
    });
    assert.notEqual(agentUpdate?.isError, true, JSON.stringify(agentUpdate));
    const agentInventory = objectResult(agentUpdate);
    const codex = (agentInventory.providers as Array<Record<string, unknown>>).find((provider) => provider.id === "codex");
    assert.ok(codex);
    assert.equal(ROUTING_POLICY.assignmentFor("codex", "subagent")?.priority, 2);
    assert.equal(ROUTING_POLICY.assignmentFor("codex", "subagent")?.model, "gpt-6-luna");
    assert.equal(persistCalls, 2, "an admitted MCP frontend uses the same owner without a separate local write");

    // A separate frontend process has no Router persistence owner. This is the
    // installed MCP failure mode, which same-process fixtures used to mask.
    const frontend = await promisify(execFile)(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            `import { createAutoDevelopmentCli } from "./runtime/src/operations/autodev.ts";
             await createAutoDevelopmentCli().serve(["update-provider-routing", "--provider", "codex", "--scope", "subagent", "--priority", "3", "--json"]);`
        ],
        {
            cwd: REPOSITORY_ROOT,
            env: {
                ...process.env,
                AUTODEV_AGENT_ROLE: "orchestrator",
                AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
                AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
                AUTODEV_XACPX_COORDINATOR_SESSION: `external-${coordinatorSession}`,
                XACPX_ORCHESTRATION_SOCKET: socketPath
            },
            timeout: 20_000
        }
    );
    assert.ok(frontend.stdout.includes("codex"), frontend.stdout);
    assert.equal(ROUTING_POLICY.assignmentFor("codex", "subagent")?.priority, 3);
    assert.equal(ROUTING_POLICY.assignmentFor("codex", "subagent")?.model, "gpt-6-luna");
    assert.equal(persistCalls, 3, "a real separate frontend persists only through the Router IPC owner");
    const savedState = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    assert.deepEqual(savedState.roleAssignments, ROUTING_POLICY.runtimeState().roleAssignments);

    const foreignCoordinator = `foreign-${coordinatorSession}`;
    await requestXacpxOrchestration(socketPath, "coordinator.register_external", {
        coordinatorSession: foreignCoordinator,
        workspace: codexHome
    });
    await assert.rejects(
        requestXacpxOrchestration(socketPath, "provider.update", {
            coordinatorSession: foreignCoordinator,
            provider: "codex",
            scope: "subagent",
            priority: 1
        }),
        /require the AutoDev repository coordinator/u
    );
    assert.equal(persistCalls, 3, "a foreign workspace cannot persist Router configuration");
});

test("canonical read operations have CLI, MCP, and HTTP execution and validation parity", async (t) => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-operation-parity-"));
    const temporaryDirectory = createShortTemporaryDirectory("mcat-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = path.join(temporaryDirectory, `xacpx-${randomUUID().slice(0, 8)}.sock`);
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        discoveryOnly: true,
        manager: createScriptedAcpManager(async () => "unused")
    });
    t.after(async () => {
        await orchestration.close();
        rmSync(codexHome, { recursive: true, force: true });
        rmSync(temporaryDirectory, { recursive: true, force: true });
    });

    const cli = createAutoDevelopmentCli({
        environment: {
            ...process.env,
            CODEX_HOME: codexHome,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-diagnostics-parity",
            XACPX_ORCHESTRATION_SOCKET: socketPath
        }
    });
    const client = await connectMcp(cli);
    const conversationId = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const taskId = "task-fc1d24ba-803";
    const promptVersions = objectResult(await mcpToolCall(client, CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME, { name: "dry", limit: 1 }));
    const promptVersion = (promptVersions.versions as Array<{ readonly versionHash: string }>)[0];
    assert.ok(promptVersion?.versionHash, "the canonical command has a committed prompt version for parity");
    assert.deepEqual(providerControlCatalogRpcRequestSchema.parse({ coordinatorSession: "autodev-diagnostics-parity" }), {
        coordinatorSession: "autodev-diagnostics-parity"
    });
    assert.throws(() => providerControlCatalogRpcRequestSchema.parse({ coordinatorSession: "autodev-diagnostics-parity", extra: true }));

    const operations = [
        {
            name: "get-model-catalog",
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
        {
            name: CONTROL_API_PROVIDERS_OPERATION_NAME,
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
        {
            name: CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
        {
            name: CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME,
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
        {
            name: CONTROL_API_PROMPTS_OPERATION_NAME,
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
        {
            name: CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
            mcpOptions: { name: "dry" },
            cliArgs: ["--name", "dry", "--json"],
            query: { name: "dry" }
        },
        {
            name: CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
            mcpOptions: { name: "dry", offset: 0 },
            cliArgs: ["--name", "dry", "--offset", "0", "--json"],
            query: { name: "dry", offset: "0" }
        },
        {
            name: CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
            mcpOptions: { name: "dry", versionHash: promptVersion.versionHash },
            cliArgs: ["--name", "dry", "--version-hash", promptVersion.versionHash, "--json"],
            query: { name: "dry", versionHash: promptVersion.versionHash }
        },
        {
            name: CONTROL_API_SKILLS_OPERATION_NAME,
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
        {
            name: CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
            mcpOptions: { name: "lsp-mcp-server" },
            cliArgs: ["--name", "lsp-mcp-server", "--json"],
            query: { name: "lsp-mcp-server" }
        },
        {
            name: "get-control-api-contract",
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
        {
            name: "get-runtime-status",
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
        {
            name: "list-workspace-catalog",
            mcpOptions: {},
            cliArgs: ["--json"],
            query: {}
        },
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

    const invalidPromptPageMcp = await mcpToolCall(client, CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME, {
        name: "dry",
        limit: 0
    });
    assert.equal(invalidPromptPageMcp?.isError, true, "MCP rejects an out-of-range prompt page before reading history");
    const invalidPromptPageCli = await runIncurCliWithExit(cli, [
        CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
        "--name",
        "dry",
        "--limit",
        "0",
        "--json"
    ]);
    assert.equal(invalidPromptPageCli.exitCode, 1, "CLI rejects the same prompt page");
    assert.match(invalidPromptPageCli.output, /VALIDATION_ERROR/u);
    const invalidPromptPageHttp = await cli.fetch(new Request(`http://autodev.test/${CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME}?name=dry&limit=0`));
    assert.equal(invalidPromptPageHttp.status, 400, "HTTP rejects the same prompt page");

    const strictUnknownMcp = await mcpToolCall(client, CONTROL_API_SKILLS_OPERATION_NAME, { unexpected: true });
    assert.equal(strictUnknownMcp?.isError, true, "MCP rejects unknown catalog input");
    const strictUnknownHttp = await cli.fetch(new Request(`http://autodev.test/${CONTROL_API_SKILLS_OPERATION_NAME}?unexpected=true`));
    assert.equal(strictUnknownHttp.status, 400, "HTTP rejects unknown catalog input");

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
    await assertOperationInventory(
        cli,
        Object.keys(specification.paths ?? {}),
        mcpTools.map((tool) => tool.name)
    );
    const recentTool = mcpTools.find((tool) => tool.name === "list-recent-sessions");
    const mcpLimitDefault = recentTool?.inputSchema?.properties?.limit?.default;
    const recentRoute = Object.entries(specification.paths ?? {}).find(
        ([route]) => route.split("/").findLast((segment) => segment.length > 0) === "list-recent-sessions"
    )?.[1];
    assert.deepEqual(Object.keys(recentRoute ?? {}), ["get"], "read operations use their generated HTTP read method");
    assert.equal(recentTool?.annotations?.readOnlyHint, true, "MCP marks the same operation read-only");
    const httpLimitDefault = Object.values(recentRoute ?? {})
        .flatMap((operation) => operation.parameters ?? [])
        .find((parameter) => parameter.in === "query" && parameter.name === "limit")?.schema?.default;
    assert.equal(httpLimitDefault, mcpLimitDefault, "OpenAPI carries the same default as the MCP tool schema");

    const mutationRoute = Object.entries(specification.paths ?? {}).find(
        ([route]) => route.split("/").findLast((segment) => segment.length > 0) === "update-provider-routing"
    )?.[1];
    assert.deepEqual(Object.keys(mutationRoute ?? {}), ["patch"], "mutations use their generated HTTP write method");
    assert.equal(mcpTools.find((tool) => tool.name === "update-provider-routing")?.annotations?.readOnlyHint, false);
    const workspaceCatalogUpdateRoute = Object.entries(specification.paths ?? {}).find(
        ([route]) => route.split("/").findLast((segment) => segment.length > 0) === "update-workspace-catalog-entry"
    )?.[1];
    assert.deepEqual(Object.keys(workspaceCatalogUpdateRoute ?? {}), ["patch"]);
    assert.equal(mcpTools.find((tool) => tool.name === "update-workspace-catalog-entry")?.annotations?.readOnlyHint, false);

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

test("all canonical operation schemas and safe validation failures match across CLI, MCP, and OpenAPI", async () => {
    const cli = createAutoDevelopmentCli({
        operatorActor: "schema-parity-operator",
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-operation-schema-parity"
        }
    });
    const mappings = canonicalOperationMappings(cli);
    assert.ok(mappings.length > 0, "the Incur command tree has first-party operations");

    const handlerExecutions: string[] = [];
    for (const mapping of mappings) {
        assert.equal(typeof mapping.command.run, "function", mapping.mcpName + " has one canonical execution handler");
        mapping.command.run = () => {
            handlerExecutions.push(mapping.mcpName);
            throw new Error("operation handler ran before invalid-input validation");
        };
    }

    const openApiResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(openApiResponse.status, 200);
    const specification = (await openApiResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
        readonly components?: { readonly schemas?: Record<string, unknown> };
    };
    const client = await connectMcp(cli);
    const { result: inventory } = await client.request("tools/list");
    const mcpTools = inventory?.tools ?? [];
    const toolsByName = new Map(mcpTools.map((tool) => [tool.name, tool]));
    await assertOperationInventory(
        cli,
        Object.keys(specification.paths ?? {}),
        mcpTools.map((tool) => tool.name)
    );

    const globalSchema = Cli.toGlobals.get(cli)?.schema;
    const components = specification.components?.schemas;
    const skippedValidation: string[] = [];
    let invalidCases = 0;

    for (const mapping of mappings) {
        const apiPath = specification.paths?.[mapping.httpPath];
        assert.ok(apiPath, mapping.mcpName + " has a generated OpenAPI operation at " + mapping.httpPath);
        const apiOperations = Object.entries(apiPath).filter(([method]) => ["delete", "get", "patch", "post"].includes(method));
        assert.equal(apiOperations.length, 1, mapping.mcpName + " has one generated HTTP method");
        const [method, operationValue] = apiOperations[0]!;
        assert.ok(isRecord(operationValue), mapping.mcpName + " has an OpenAPI operation definition");
        const apiOperation = operationValue as Record<string, unknown>;
        const mcpTool = toolsByName.get(mapping.mcpName);
        assert.ok(mcpTool?.inputSchema, mapping.mcpName + " is present in MCP tools/list");

        const inputSchemas = operationInputSchemas(mapping, globalSchema);
        const canonicalInput = operationInputContract(inputSchemas);
        assert.deepEqual(
            comparableJsonSchema(mcpTool.inputSchema, mcpTool.inputSchema),
            comparableJsonSchema(canonicalInput, canonicalInput),
            mapping.mcpName + " MCP input schema matches its CLI Zod definition"
        );
        const apiInput = operationInputContractFromOpenApi(apiOperation);
        const expectedApiInput = {
            type: canonicalInput.type,
            properties: canonicalInput.properties,
            ...(Array.isArray(canonicalInput.required) && { required: canonicalInput.required })
        };
        assert.deepEqual(
            comparableJsonSchema(apiInput, canonicalInput, components),
            comparableJsonSchema(expectedApiInput, canonicalInput, components),
            mapping.mcpName + " OpenAPI parameters/body match its CLI Zod definition"
        );

        const outputSchema = mapping.command.output;
        assert.ok(isOperationZodType(outputSchema), mapping.mcpName + " declares its canonical output Zod schema");
        const canonicalOutput = Schema.toJsonSchema(outputSchema, { io: "output" });
        const mcpOutput = mcpTool.outputSchema;
        if (canonicalOutput.type === "object") {
            assert.ok(mcpOutput, mapping.mcpName + " exposes its object output schema through MCP");
            assert.deepEqual(
                comparableJsonSchema(mcpOutput, mcpOutput),
                comparableJsonSchema(canonicalOutput, canonicalOutput),
                mapping.mcpName + " MCP output schema matches its CLI Zod definition"
            );
        } else {
            assert.equal(mcpOutput, undefined, mapping.mcpName + " omits the non-object MCP output schema");
        }
        const apiOutput = operationOutputDataSchema(apiOperation);
        assert.deepEqual(
            comparableJsonSchema(apiOutput, apiOutput, components),
            comparableJsonSchema(canonicalOutput, canonicalOutput),
            mapping.mcpName + " OpenAPI response data matches its CLI Zod definition"
        );

        const invalidInput = invalidInputCandidate(inputSchemas);
        if (!invalidInput) {
            skippedValidation.push(mapping.mcpName);
            continue;
        }

        const cliResult = await runIncurCliWithExit(cli, [...mapping.cliPath, ...invalidCliArguments(invalidInput), "--json"]);
        assert.notEqual(cliResult.exitCode, 0, mapping.mcpName + " rejects invalid CLI input");
        assert.equal(handlerExecutions.length, 0, mapping.mcpName + " CLI validation stops before execution");

        const mcpResult = await mcpToolCall(client, mapping.mcpName, invalidInput);
        assert.equal(mcpResult?.isError, true, mapping.mcpName + " rejects invalid MCP input");
        assert.equal(handlerExecutions.length, 0, mapping.mcpName + " MCP validation stops before execution");

        const httpResponse = await cli.fetch(createOperationRequest(mapping.httpPath, method, invalidInput));
        assert.equal(httpResponse.status, 400, mapping.mcpName + " rejects invalid HTTP input");
        assert.equal(handlerExecutions.length, 0, mapping.mcpName + " HTTP validation stops before execution");
        invalidCases += 1;
    }

    assert.ok(invalidCases > 0, "invalid-input parity exercises operations with a schema-derived rejection case");
    assert.equal(handlerExecutions.length, 0, "no operation handler or mutation ran during validation checks");
    assert.equal(invalidCases + skippedValidation.length, mappings.length, "every operation is tested or explicitly classified");
});
