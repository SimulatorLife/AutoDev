import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
    CHANGE_ATTRIBUTION_PAGE_DEFAULT,
    chatgptTunnelMutationSchema,
    CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSION_OPERATION_NAME,
    CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROMPTS_OPERATION_NAME,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
    CONTROL_API_SKILLS_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME,
    controlApiWorkspacePatchResponseSchema,
    PLAYTESTS_ANALYST_ROLE,
    playtestVisualEpisodeRecordId,
    SESSION_EVENTS_PAGE_DEFAULT,
    SESSION_ITEMS_PAGE_DEFAULT,
    trimOperationHistory,
    USAGE_OPERATION_RANGES
} from "@simulatorlife/autodev-core";
import { Cli, Mcp, Schema, z } from "incur";

import { createOperationsCliContext } from "../src/cli/operation-context.ts";
import {
    getControlApiProviderModelDiscoverySnapshot,
    readControlApiModelCatalog,
    setControlApiProviderModelDiscoverySource
} from "../src/control-api/model-catalog.ts";
import { historyForResource } from "../src/control-api/operation-audit.ts";
import { readControlApiProviderCatalogSnapshot } from "../src/control-api/provider-catalog.ts";
import { createProviderRoutingRpcHandler } from "../src/control-api/provider-routing-mutations.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { updateRouterSettings } from "../src/control-api/router-settings.ts";
import { readControlApiRoutingView } from "../src/control-api/routing-view.ts";
import { readRouterRuntimeStatus } from "../src/control-api/runtime-status.ts";
import { type AutoDevelopmentDiagnosticsQuery, createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { createAutoDevelopmentControlCli } from "../src/operations/control-api.ts";
import { WORKSPACE_CATALOG_AUDIT_RESOURCE } from "../src/operations/workspace-catalog.ts";
import { type WorkspaceGoalOperationsContext } from "../src/operations/workspace-goals.ts";
import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { playtestMcpSessionProvider } from "../src/playtesting/mcp-main.ts";
import { type PlaytestingRepositoryOps, type PlaytestMcpSession, type PlaytestRunControl } from "../src/playtesting/run-control.ts";
import { COOLDOWNS } from "../src/router/cooldown/index.ts";
import { getRouterStatus } from "../src/router/http.ts";
import { RouterPersistence, setDefaultPersistenceManager } from "../src/router/persistence/index.ts";
import { ROUTING_POLICY } from "../src/router/routing-state.ts";
import { providerControlCatalogRpcRequestSchema } from "../src/shared/provider-catalog-rpc.ts";
import { ROUTER_SETTINGS_UPDATE_RPC_METHOD } from "../src/shared/router-settings-contract.ts";
import { readScopedTaskEvidence, SCOPED_TASK_EVIDENCE_ENV } from "../src/shared/scoped-task-evidence.ts";
import { createShortTemporaryDirectory, DAEMON_SOCKET_RESERVED_BYTES } from "../src/shared/short-temporary-directory.ts";
import { WORKSPACE_GOAL_TOOL_NAMES } from "../src/shared/tool-names.ts";
import { openXacpxCoordinatorJournal, type XacpxCoordinatorCheckpoint, xacpxCoordinatorJournalDirectory } from "../src/xacpx/coordinator-journal.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { requestXacpxOrchestration } from "../src/xacpx/orchestration-client.ts";
import { startXacpxOrchestrationIpcServer } from "../src/xacpx/orchestration-ipc.ts";
import { makeRequest, responseBody, responseRecorder, withControlApiCredential } from "./support/control-api-harness.ts";
import { localIpcEndpoint } from "./support/ipc-endpoint.ts";
import { EXECUTION_PARITY_FIXTURE_GROUPS } from "./support/operation-execution-parity-fixtures.ts";
import { readyPlaytestingCapabilities } from "./support/playtesting-grant.ts";
import { visualLaunchRequest } from "./support/playtesting-launch.ts";
import { visualBatchRecord, visualEpisodeRecord } from "./support/playtesting-visual-records.ts";
import { createScriptedAcpManager, createSeededRoutingPolicy } from "./support/xacpx-ipc.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOOL_NAME_COLLATOR = new Intl.Collator();
const SCHEMA_METADATA_KEYS = new Set(["$schema", "$defs", "definitions"]);
const OBSERVATION_TIME_OPERATIONS = new Set<string>([
    CONTROL_API_PROMPT_DETAIL_OPERATION_NAME,
    CONTROL_API_SKILL_CONTENT_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDER_VERSIONS_OPERATION_NAME
]);
const NULL_REJECTING_PROPERTY_TYPES = new Set(["boolean", "array", "object"]);
const PLAYTEST_ANALYST_OPERATIONS = new Set(["playtest.prepareReview", "playtest.submitDiscoveryReview"]);

type McpToolSummary = {
    readonly name: string;
    readonly annotations?: { readonly readOnlyHint?: boolean };
    readonly inputSchema?: Record<string, unknown> & {
        readonly properties?: Record<string, Record<string, unknown> & { readonly default?: unknown }>;
    };
    readonly outputSchema?: Record<string, unknown>;
};

type RpcResponse = {
    readonly result?: {
        readonly content?: readonly unknown[];
        readonly isError?: boolean;
        readonly structuredContent?: unknown;
        readonly protocolVersion?: string;
        readonly tools?: readonly McpToolSummary[];
    };
};

function assertToolReadOnlyHint(tools: readonly McpToolSummary[], name: string, isExpected: boolean): void {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.equal(tool?.annotations?.readOnlyHint, isExpected);
}

async function isResolvedAsTrue(promise: Promise<unknown>): Promise<boolean> {
    await promise;
    return true;
}

async function isResolvedAsFalse(promise: Promise<unknown>): Promise<boolean> {
    await promise;
    return false;
}

async function runIncurCli(cli: ReturnType<typeof createAutoDevelopmentCli>, argv: string[]): Promise<string> {
    const result = await runIncurCliWithExit(cli, argv);
    assert.equal(result.exitCode ?? 0, 0, result.output);
    return result.output;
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
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME,
    "update-workspace-catalog-entry",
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

interface CanonicalHttpOperationMapping {
    readonly cliPath: readonly string[];
    readonly httpPath: string;
    readonly command: Record<string, unknown>;
}

function canonicalHttpOperationMappings(cli: ReturnType<typeof createAutoDevelopmentCli>): CanonicalHttpOperationMapping[] {
    const commands = Cli.toCommands.get(cli);
    assert.ok(commands, "Incur CLI exposes its canonical command tree");

    const mappings: CanonicalHttpOperationMapping[] = [];
    const addCommand = (entry: Record<string, unknown>, segments: readonly string[]): void => {
        mappings.push({
            cliPath: [...segments],
            httpPath: segments.length === 0 ? "/" : `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`,
            command: entry
        });
    };
    const visitCommands = (entries: ReadonlyMap<string, unknown>, prefix: readonly string[]): void => {
        for (const [name, value] of entries) {
            if (!value || typeof value !== "object") continue;
            const entry = value as Record<string, unknown>;
            if ("_alias" in entry || "_fetch" in entry) continue;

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
    const httpMappings = canonicalHttpOperationMappings(cli);
    const mcpMappings = canonicalOperationMappings(cli);
    const expectedHttpPaths = httpMappings.map((mapping) => mapping.httpPath);
    const expectedMcpNames = mcpMappings.map((mapping) => mapping.mcpName);
    const expectedCliPaths = new Set(httpMappings.map((mapping) => mapping.cliPath.join("/")));
    const cliGroupPaths = new Set<string>();
    for (const mapping of httpMappings) {
        for (let index = 1; index < mapping.cliPath.length; index += 1) {
            cliGroupPaths.add(mapping.cliPath.slice(0, index).join("/"));
        }
    }

    assert.equal(new Set(expectedHttpPaths).size, expectedHttpPaths.length, "canonical HTTP operation paths are unique");
    assert.equal(new Set(expectedMcpNames).size, expectedMcpNames.length, "canonical MCP operation names are unique");
    const expectedHttpPathSet = new Set(expectedHttpPaths);
    const httpMappingsByCliPath = new Map(httpMappings.map((mapping) => [mapping.cliPath.join("/"), mapping]));
    for (const mapping of mcpMappings) {
        assert.ok(expectedHttpPathSet.has(mapping.httpPath), mapping.mcpName + " MCP operation has a canonical HTTP definition");
        const canonical = httpMappingsByCliPath.get(mapping.cliPath.join("/"));
        assert.ok(canonical, mapping.mcpName + " MCP operation resolves to its canonical CLI definition");
        assert.equal(mapping.command, canonical.command, mapping.mcpName + " CLI, MCP and HTTP share one Incur command definition");
        assert.equal(mapping.command.run, canonical.command.run, mapping.mcpName + " retains one execution handler across surfaces");
    }
    assert.deepEqual(
        [...paths].sort(TOOL_NAME_COLLATOR.compare),
        expectedHttpPaths.sort(TOOL_NAME_COLLATOR.compare),
        "generated OpenAPI paths match every canonical Incur command, including MCP-hidden operations"
    );
    assert.deepEqual(
        [...mcpNames].sort(TOOL_NAME_COLLATOR.compare),
        expectedMcpNames.sort(TOOL_NAME_COLLATOR.compare),
        "MCP tools map one to one to the MCP-authorized subset of canonical Incur commands"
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
        "recursive CLI help exposes each canonical command path, including MCP-hidden operations and nested groups"
    );

    const mappingPairs = new Set(mcpMappings.map((mapping) => `${mapping.httpPath} -> ${mapping.mcpName}`));
    assert.equal(mappingPairs.size, mcpMappings.length, "nested HTTP paths and custom MCP names retain a unique canonical mapping");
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

function canonicalMcpOutput(result: unknown, outputSchema: OperationZodType): unknown {
    assert.ok(isRecord(result), "MCP tool call returns a result object");
    const candidates: unknown[] = [];
    const structuredContent = result.structuredContent;
    if (structuredContent !== undefined) {
        candidates.push(structuredContent);
        if (isRecord(structuredContent) && Object.hasOwn(structuredContent, "result")) {
            candidates.push(structuredContent.result);
        }
    }

    const content = result.content;
    if (Array.isArray(content)) {
        const textBlock = content.find((block: unknown) => isRecord(block) && block.type === "text" && typeof block.text === "string");
        if (isRecord(textBlock)) {
            try {
                const parsed = JSON.parse(textBlock.text as string) as unknown;
                candidates.push(parsed);
                if (isRecord(parsed) && Object.hasOwn(parsed, "result")) candidates.push(parsed.result);
            } catch {
                // Non-JSON MCP text, such as an appended suggestion, is not structured operation data.
            }
        }
    }

    const validCandidates = candidates.filter((candidate) => outputSchema.safeParse(candidate).success);
    assert.ok(validCandidates.length > 0, "MCP exposes operation data matching its canonical output schema");
    for (const candidate of validCandidates.slice(1)) {
        assert.deepEqual(candidate, validCandidates[0], "MCP structured content and text agree after protocol normalization");
    }
    return validCandidates[0];
}

function operationInputSchemas(command: Record<string, unknown>, operationName: string, globals: unknown): OperationZodObject[] {
    const schemas: OperationZodObject[] = [];
    for (const [name, value] of [
        ["args", command.args],
        ["options", command.options]
    ] as const) {
        if (value === undefined) continue;
        assert.ok(isOperationZodObject(value), operationName + " " + name + " must be a Zod object schema");
        schemas.push(value);
    }
    if (globals !== undefined) {
        assert.ok(isOperationZodObject(globals), operationName + " global inputs must be a Zod object schema");
        schemas.push(globals);
    }
    return schemas;
}

function operationInputContract(schemas: readonly OperationZodObject[]): Record<string, unknown> {
    const properties: Record<string, unknown> = {};
    const required = new Set<string>();
    let isStrict = false;
    for (const schema of schemas) {
        const jsonSchema = Schema.toJsonSchema(schema, { io: "input" });
        Object.assign(properties, isRecord(jsonSchema.properties) ? jsonSchema.properties : {});
        if (Array.isArray(jsonSchema.required)) {
            for (const name of jsonSchema.required) if (typeof name === "string") required.add(name);
        }
        isStrict ||= jsonSchema.additionalProperties === false;
    }
    return {
        type: "object",
        properties,
        ...(required.size > 0 && {
            required: [...required].sort(TOOL_NAME_COLLATOR.compare)
        }),
        ...(isStrict && { additionalProperties: false })
    };
}

function collectOpenApiParameterContract(parameters: unknown, properties: Record<string, unknown>, required: Set<string>): void {
    if (Array.isArray(parameters)) {
        for (const value of parameters) {
            if (!isRecord(value) || (value.in !== "path" && value.in !== "query") || typeof value.name !== "string") continue;
            properties[value.name] = isRecord(value.schema) ? value.schema : {};
            if (value.required === true) required.add(value.name);
        }
    }
}

function collectOpenApiBodyContract(
    operation: Record<string, unknown>,
    properties: Record<string, unknown>,
    required: Set<string>,
    components: Record<string, unknown> | undefined
): {
    readonly supportsObjectSchema: boolean;
    readonly additionalProperties?: unknown;
} {
    const requestBody = isRecord(operation.requestBody) ? operation.requestBody : undefined;
    const content = isRecord(requestBody?.content) ? requestBody.content : undefined;
    const jsonBody = isRecord(content?.["application/json"]) ? content["application/json"] : undefined;
    const bodySchema = isRecord(jsonBody?.schema) ? jsonBody.schema : undefined;
    const normalizedBodySchema = bodySchema === undefined ? undefined : comparableJsonSchema(bodySchema, {}, components);
    const normalizedBody = isRecord(normalizedBodySchema) ? normalizedBodySchema : undefined;
    Object.assign(properties, isRecord(normalizedBody?.properties) ? normalizedBody.properties : {});
    if (Array.isArray(normalizedBody?.required)) {
        for (const name of normalizedBody.required) if (typeof name === "string") required.add(name);
    }
    return {
        supportsObjectSchema:
            normalizedBody !== undefined &&
            (normalizedBody.type === "object" || isRecord(normalizedBody.properties) || Object.hasOwn(normalizedBody, "additionalProperties")),
        ...(normalizedBody !== undefined &&
            Object.hasOwn(normalizedBody, "additionalProperties") && {
                additionalProperties: normalizedBody.additionalProperties
            })
    };
}

function operationInputContractFromOpenApi(
    operation: Record<string, unknown>,
    components: Record<string, unknown> | undefined
): {
    readonly contract: Record<string, unknown>;
    readonly supportsObjectSchema: boolean;
} {
    const properties: Record<string, unknown> = {};
    const required = new Set<string>();
    collectOpenApiParameterContract(operation.parameters, properties, required);
    const body = collectOpenApiBodyContract(operation, properties, required, components);
    return {
        contract: {
            type: "object",
            properties,
            ...(required.size > 0 && {
                required: [...required].sort(TOOL_NAME_COLLATOR.compare)
            }),
            ...(Object.hasOwn(body, "additionalProperties") && {
                additionalProperties: body.additionalProperties
            })
        },
        supportsObjectSchema: body.supportsObjectSchema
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
    let current: unknown = undefined;
    if (reference.startsWith("#/")) {
        current = root;
        const segments = reference
            .slice(2)
            .split("/")
            .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
        if (segments[0] === "components" && segments[1] === "schemas") {
            current = components;
            segments.splice(0, 2);
        }
        for (const segment of segments) {
            if (!isRecord(current)) {
                current = undefined;
                break;
            }
            current = current[segment];
        }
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

    let current: unknown = schema;
    let currentReferences = references;
    while (true) {
        if (Array.isArray(current)) return current.map((entry) => comparableJsonSchema(entry, root, components, currentReferences));
        if (!isRecord(current)) return current;

        const reference = current.$ref;
        if (typeof reference !== "string") break;
        const target = resolveJsonSchemaReference(reference, root, components);
        if (target === undefined) break;
        if (currentReferences.has(reference)) return { autodevRecursiveReference: true };
        currentReferences = new Set([...currentReferences, reference]);
        current = target;
    }

    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(current)) {
        if (SCHEMA_METADATA_KEYS.has(key)) continue;
        normalized[key] =
            key === "required" && Array.isArray(value)
                ? [...value].toSorted((left, right) => TOOL_NAME_COLLATOR.compare(String(left), String(right)))
                : comparableJsonSchema(value, root, components, currentReferences);
    }
    return normalized;
}

function isOutputSchemaBranchObject(schema: unknown, root: Record<string, unknown>): boolean {
    const normalized = comparableJsonSchema(schema, root);
    if (!isRecord(normalized)) return false;
    if (normalized.type === "object" || isRecord(normalized.properties)) return true;
    if (Array.isArray(normalized.allOf)) return normalized.allOf.some((branch) => isOutputSchemaBranchObject(branch, root));
    const union = normalized.oneOf ?? normalized.anyOf;
    return Array.isArray(union) && union.length > 0 && union.every((branch) => isOutputSchemaBranchObject(branch, root));
}

function assertMcpOutputSchemaParity(
    canonicalSchema: Record<string, unknown>,
    listedSchema: Record<string, unknown>,
    operationName: string,
    protocolVersion: string
): void {
    const canonical = comparableJsonSchema(canonicalSchema, canonicalSchema);
    const listed = comparableJsonSchema(listedSchema, listedSchema);
    assert.ok(isRecord(canonical) && isRecord(listed), operationName + " output schemas are JSON Schema objects");

    if (protocolVersion === "2025-03-26") {
        if (!isOutputSchemaBranchObject(canonical, canonicalSchema)) {
            assert.deepEqual(
                listed,
                {
                    type: "object",
                    properties: { result: canonical },
                    required: ["result"]
                },
                operationName + " 2025 MCP projects its canonical non-object output under result"
            );
            return;
        }
        assert.equal(listed.type, "object", operationName + " 2025 MCP output schemas have an object root");
    }
    if (canonical.type === undefined && listed.type === "object") {
        const branches = canonical.oneOf ?? canonical.anyOf;
        assert.ok(Array.isArray(branches) && branches.length > 0, operationName + " has a composed output schema");
        assert.ok(
            branches.every((branch) => isOutputSchemaBranchObject(branch, canonicalSchema)),
            operationName + " output union branches all satisfy MCP's object-root contract"
        );
        const { type: _listedRootType, ...listedComposition } = listed;
        assert.deepEqual(listedComposition, canonical, operationName + " MCP's object root preserves the canonical union");
        return;
    }
    assert.deepEqual(listed, canonical, operationName + " MCP output schema matches its canonical Zod definition");
}

interface InvalidOperationInput {
    readonly input: Record<string, unknown>;
    readonly cliArguments: readonly string[];
}

function invalidPropertyValues(property: Record<string, unknown>): unknown[] {
    const values: unknown[] = [];
    if (Array.isArray(property.enum)) {
        values.push("__invalid_operation_parity__");
    } else if (property.type === "string") {
        if (typeof property.minLength === "number" && property.minLength > 0) values.push("");
        if (typeof property.maxLength === "number") values.push("x".repeat(property.maxLength + 1));
        values.push("__invalid_operation_parity__");
    } else if (property.type === "integer" || property.type === "number") {
        values.push(-1, 0.5);
        if (typeof property.minimum === "number") values.push(property.minimum - 1);
        if (typeof property.maximum === "number") values.push(property.maximum + 1);
    } else if (typeof property.type === "string" && NULL_REJECTING_PROPERTY_TYPES.has(property.type)) {
        values.push(null);
    } else {
        values.push(null, "__invalid_operation_parity__", {}, []);
    }
    return values;
}

function invalidInputCandidate(schemas: readonly OperationZodObject[]): InvalidOperationInput | undefined {
    const isRejected = (input: Record<string, unknown>) => schemas.some((schema) => !schema.safeParse(input).success);
    const candidates: InvalidOperationInput[] = [
        { input: {}, cliArguments: [] },
        {
            input: { autodevInvalidOperationParity: true },
            cliArguments: ["--autodev-invalid-operation-parity", "true"]
        }
    ];

    for (const schema of schemas) {
        const jsonSchema = Schema.toJsonSchema(schema, { io: "input" });
        if (!isRecord(jsonSchema.properties)) continue;
        for (const [name, property] of Object.entries(jsonSchema.properties)) {
            if (!isRecord(property)) continue;
            for (const value of invalidPropertyValues(property)) {
                candidates.push({
                    input: { [name]: value },
                    cliArguments: [
                        "--" + name.replaceAll(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase()),
                        typeof value === "string" ? value : (JSON.stringify(value) ?? "undefined")
                    ]
                });
            }
        }
    }

    return candidates.find((candidate) => isRejected(candidate.input));
}

function createOperationRequest(routePath: string, method: string, input: Record<string, unknown>): Request {
    const upperMethod = method.toUpperCase();
    const isQueryInput = method === "get" || method === "delete";
    const url = new URL(routePath, "http://autodev.test");
    if (isQueryInput) {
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
    if (OBSERVATION_TIME_OPERATIONS.has(operation)) {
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
                status: {
                    ...status,
                    lastObservationAt: "<workspace observation timestamp>"
                }
            }
        };
    }
    if (operation !== "get-change-attribution") return result;
    const coverage = record.coverage;
    if (typeof coverage !== "object" || coverage === null || Array.isArray(coverage)) return result;
    return {
        ...record,
        coverage: { ...coverage, observedAt: "<operation timestamp>" }
    };
}

function normalizeOperationObservationTimes(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalizeOperationObservationTimes);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
            key,
            typeof entry === "string" && (key === "lastApplyAt" || key === "timestamp")
                ? "<operation application timestamp>"
                : typeof entry === "string" && (key === "lastObservationAt" || key === "observedAt")
                  ? "<operation observation timestamp>"
                  : normalizeOperationObservationTimes(entry)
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
        delegation: {
            coverage: "not_covered",
            delegationCalls: null,
            delegationCallsByTool: {},
            taskWatchCalls: null,
            orchestratorMcpCalls: null,
            inlineMcpCalls: null,
            tasks: []
        },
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
            toolCallsCoverage: "not_covered",
            toolCallsTotal: null,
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
        eventsPage: {
            items: [],
            total: 0,
            limit: 50,
            offset: 0,
            hasMore: false
        },
        itemsPage: {
            items: [],
            total: 0,
            limit: 50,
            offset: 0,
            hasMore: false
        }
    };
}

function diagnosticsResult(query: AutoDevelopmentDiagnosticsQuery): Record<string, unknown> {
    if (query.kind === "session") return emptyDiagnosticsReport(query.sessionId);
    if (query.kind === "recent")
        return {
            schema: "autodev-session-recent-v1",
            limit: query.limit,
            sessions: []
        };
    if (query.kind === "scan") {
        return {
            schema: "autodev-session-fleet-scan-v2",
            limit: query.limit,
            sessions: [],
            totals: {
                sessions: 0,
                rolloutSessionsObserved: 0,
                tokenSessionsObserved: 0,
                routerSessionsObserved: 0,
                threads: null,
                totalTokens: null,
                inputTokens: null,
                cachedInputTokens: null,
                cacheHitPct: null,
                cacheDrops: null,
                compactions: null,
                toolFailuresByCategory: null,
                preToolUseReasons: null,
                routerSkippedByReason: null,
                delegation: {
                    sessionsObserved: 0,
                    sessionsDelegating: null,
                    delegationCalls: null,
                    taskWatchCalls: null,
                    orchestratorMcpCalls: null,
                    inlineMcpCalls: null,
                    delegatedTasks: 0,
                    tasksByStatus: {},
                    failedTasksByKind: {}
                }
            }
        };
    }
    return {
        schema: "autodev-session-hook-denials-v2",
        summary: {
            logFile: "",
            sinceDays: query.sinceDays,
            cutoff: "2026-01-01T00:00:00.000Z",
            totalLines: 0,
            preToolUseDenials: 0,
            byPolicy: {},
            byRole: {},
            byReason: [],
            topCommands: [],
            coverage: {
                status: "complete",
                fileBytes: 0,
                startOffset: 0,
                endOffset: 0,
                scannedBytes: 0,
                oversizedLines: 0,
                reasons: []
            }
        }
    };
}

interface McpTestClient {
    readonly protocolVersion: string;
    request(method: string, parameters?: unknown, requestId?: number, signal?: AbortSignal): Promise<RpcResponse>;
}

async function connectMcp(cli: ReturnType<typeof createAutoDevelopmentCli>): Promise<McpTestClient> {
    const initResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json"
            },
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
            body: JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/initialized"
            })
        })
    );
    const requestHeaders = {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": protocolVersion,
        ...(sessionId && { "mcp-session-id": sessionId })
    };
    let nextId = 2;
    const send = (message: Record<string, unknown>, signal?: AbortSignal) =>
        cli.fetch(
            new Request("http://autodev.test/mcp", {
                method: "POST",
                headers: requestHeaders,
                body: JSON.stringify(message),
                signal: signal ?? null
            })
        );
    return {
        protocolVersion,
        request: async (method, parameters, requestId, signal) => {
            const id = requestId ?? nextId++;
            if (requestId !== undefined) nextId = Math.max(nextId, requestId + 1);
            const response = await send(
                {
                    jsonrpc: "2.0",
                    id,
                    method,
                    ...(parameters !== undefined && { params: parameters })
                },
                signal
            );
            return (await response.json()) as RpcResponse;
        }
    };
}

async function mcpToolCall(client: McpTestClient, name: string, arguments_: Record<string, unknown>): Promise<RpcResponse["result"]> {
    const response = await client.request("tools/call", {
        name,
        arguments: arguments_
    });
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
    assert.equal(
        policy.updateProviderSettings("codex", {
            agentRole: "orchestrator",
            model: "gpt-6-luna"
        }),
        false
    );
    assert.equal(mutationCount, 1);

    assert.equal(
        policy.updateProviderSettings("codex", {
            agentRole: "worker",
            model: "gpt-6-luna"
        }),
        true
    );
    assert.equal(policy.agentModelFor("codex", "worker"), "gpt-6-luna");
    assert.equal(mutationCount, 2);
});

test("operator-only workspace and conversation tools are omitted from ordinary MCP instances", async () => {
    const cli = createAutoDevelopmentCli();
    const client = await connectMcp(cli);
    const { result } = await client.request("tools/list");
    const names = result?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(result);
    assert.ok(names.includes("list-workspace-catalog"));
    for (const name of OPERATOR_ONLY_CONVERSATION_WORKSPACE_MUTATIONS) {
        assert.ok(!names.includes(name), `ordinary MCP omits operator-only mutation ${name}`);
    }
    assert.ok(!names.includes("list-chatgpt-conversation-aliases"));
});

async function assertCanonicalOperationSurface(cli: ReturnType<typeof createAutoDevelopmentCli>, client: McpTestClient): Promise<void> {
    const { result: listedTools } = await client.request("tools/list");
    assert.ok(listedTools);
    const tools = listedTools.tools ?? [];
    const mcpOperationNames = tools.map((tool) => tool.name).sort(TOOL_NAME_COLLATOR.compare);
    const specificationResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(specificationResponse.status, 200);
    const specification = (await specificationResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
    };
    const httpOperationPaths = Object.keys(specification.paths ?? {});
    const canonicalMcpNames = new Set(canonicalOperationMappings(cli).map((mapping) => mapping.mcpName));
    await assertOperationInventory(cli, httpOperationPaths, mcpOperationNames);
    assert.ok(mcpOperationNames.length > 0, "the first-party MCP surface has an operation inventory");
    const modelCatalogTool = tools.find((tool) => tool.name === "get-model-catalog");
    const controlApiContractTool = tools.find((tool) => tool.name === "get-control-api-contract");
    assert.equal(controlApiContractTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(controlApiContractTool?.inputSchema?.properties, {}, "the contract operation has no input parameters");
    assert.deepEqual(Object.keys(specification.paths?.["/get-control-api-contract"] ?? {}), ["get"]);
    assert.equal(modelCatalogTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(modelCatalogTool?.inputSchema?.properties, {}, "the Core model catalog contract has no operation-specific inputs");
    assert.deepEqual(Object.keys(specification.paths?.["/get-model-catalog"] ?? {}), ["get"]);
    const cliHelp = await runIncurCli(cli, ["--help"]);
    assert.match(cliHelp, /Commands:\n/u, "operator CLI help exposes the root command inventory");
    for (const operation of OPERATOR_ONLY_CONVERSATION_WORKSPACE_MUTATIONS) {
        assert.equal(
            mcpOperationNames.includes(operation),
            canonicalMcpNames.has(operation),
            `MCP exposure for ${operation} follows the canonical authorization policy`
        );
    }
    const diagnosticsOperations = [
        "get-runtime-status",
        "get-qualification-status",
        "get-control-api-contract",
        "get-recovery-diagnostics",
        "get-delegated-task-lookup",
        "list-delegated-tasks",
        "get-chatgpt-conversation-lookup",
        "get-change-attribution",
        "list-workspace-catalog",
        CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME,
        CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME,
        "update-workspace-catalog-entry",
        "list-chatgpt-conversation-aliases",
        "begin-chatgpt-conversation-verification",
        "get-github-workflows"
    ];
    for (const operation of diagnosticsOperations) {
        assert.equal(
            mcpOperationNames.includes(operation),
            canonicalMcpNames.has(operation),
            `MCP inventory exposure for ${operation} matches its canonical definition`
        );
    }
    for (const [operation, readOnly] of [
        ["list-chatgpt-conversation-aliases", true],
        ["begin-chatgpt-conversation-verification", false],
        ["list-workspace-catalog", true],
        ["get-qualification-status", true],
        [CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME, false],
        [CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, false],
        ["update-workspace-catalog-entry", false]
    ] as const) {
        if (canonicalMcpNames.has(operation)) assertToolReadOnlyHint(tools, operation, readOnly);
    }
}

async function assertConversationVerification(cli: ReturnType<typeof createAutoDevelopmentCli>, client: McpTestClient): Promise<void> {
    const aliases = await mcpToolCall(client, "list-chatgpt-conversation-aliases", {});
    assert.notEqual(aliases?.isError, true, JSON.stringify(aliases));
    const aliasMapping = canonicalOperationMappings(cli).find((mapping) => mapping.mcpName === "list-chatgpt-conversation-aliases");
    assert.ok(aliasMapping);
    assert.ok(isOperationZodType(aliasMapping.command.output));
    const canonicalAliasOutput = Schema.toJsonSchema(aliasMapping.command.output, { io: "output" });
    assert.equal(canonicalAliasOutput.type, "array", "the canonical operation returns an array");
    const { result: listedTools } = await client.request("tools/list");
    const listedAliasTool = listedTools?.tools?.find((tool) => tool.name === aliasMapping.mcpName);
    assert.ok(listedAliasTool, "the 2025 MCP tools/list includes the authorized alias operation");
    assert.notEqual(listedAliasTool.outputSchema?.type, "array", "the 2025 MCP tools/list does not publish a non-object root schema");
    if (listedAliasTool.outputSchema) {
        assertMcpOutputSchemaParity(canonicalAliasOutput, listedAliasTool.outputSchema, aliasMapping.mcpName, client.protocolVersion);
    }
    assert.ok(isRecord(aliases?.structuredContent), "the 2025 MCP transport projects a non-object result into an object");
    assert.deepEqual(Object.keys(aliases.structuredContent), ["result"], "the legacy MCP result wrapper is protocol-owned");
    assert.deepEqual(
        canonicalMcpOutput(aliases, aliasMapping.command.output),
        [],
        "the operation result is unwrapped only when it matches the canonical Zod output schema"
    );

    const invalidVerification = await mcpToolCall(client, "begin-chatgpt-conversation-verification", {
        conversationId: "https://evil.example/c/not-a-conversation"
    });
    assert.equal(invalidVerification?.isError, true, "MCP validates the canonical conversation-reference schema");

    const verification = await mcpToolCall(client, "begin-chatgpt-conversation-verification", {
        conversationId: "6b16ca76-a258-43ea-8f02-000000000808"
    });
    assert.notEqual(verification?.isError, true, JSON.stringify(verification));
    const verificationMapping = canonicalOperationMappings(cli).find((mapping) => mapping.mcpName === "begin-chatgpt-conversation-verification");
    assert.ok(verificationMapping);
    assert.ok(isOperationZodType(verificationMapping.command.output));
    const verificationData = canonicalMcpOutput(verification, verificationMapping.command.output) as Record<string, unknown>;
    assert.equal(verificationData.mode, "manual");
    assert.equal(verificationData.browserConversationId, "6b16ca76-a258-43ea-8f02-000000000808");
    assert.match(String(verificationData.prompt), /\[AutoDev session verification\]/u);
}

async function assertRecentSessionParity(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    client: McpTestClient,
    diagnosticQueries: AutoDevelopmentDiagnosticsQuery[]
): Promise<void> {
    const recent = await mcpToolCall(client, "list-recent-sessions", {
        limit: 3
    });
    assert.notEqual(recent?.isError, true, JSON.stringify(recent));
    assert.deepEqual(diagnosticQueries, [{ kind: "recent", limit: 3 }]);

    const invalidRecent = await mcpToolCall(client, "list-recent-sessions", {
        limit: 0
    });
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

async function assertSessionDiagnostics(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    client: McpTestClient,
    diagnosticQueries: AutoDevelopmentDiagnosticsQuery[]
): Promise<void> {
    const operation = EXECUTION_PARITY_FIXTURE_GROUPS["session diagnostics parity"]![0]!;
    const input = {
        sessionId: "diag-test",
        includeEfficiency: true,
        includeFailures: true
    };
    const report = await mcpToolCall(client, operation, input);
    assert.notEqual(report?.isError, true, JSON.stringify(report));
    const expected = objectResult(report);

    const cliArguments = Object.entries(input).flatMap(([name, value]) => [
        "--" + name.replaceAll(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase()),
        typeof value === "string" ? value : JSON.stringify(value)
    ]);
    const cliOutput = await runIncurCli(cli, [operation, ...cliArguments, "--json"]);
    const cliEnvelope = JSON.parse(cliOutput) as { readonly data?: unknown };
    assert.deepEqual(cliEnvelope.data ?? cliEnvelope, expected, "CLI returns the same session diagnostics as MCP");

    const query = new URLSearchParams(Object.fromEntries(Object.entries(input).map(([name, value]) => [name, String(value)]))).toString();
    const httpResponse = await cli.fetch(new Request("http://autodev.test/" + operation + "?" + query));
    assert.equal(httpResponse.status, 200);
    const httpEnvelope = (await httpResponse.json()) as { readonly data?: unknown };
    assert.deepEqual(httpEnvelope.data, expected, "HTTP returns the same session diagnostics as MCP");

    const expectedQuery = {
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
    };
    assert.deepEqual(diagnosticQueries[3], expectedQuery, "MCP input reaches the canonical handler");
    assert.deepEqual(diagnosticQueries[4], expectedQuery, "CLI input reaches the canonical handler");
    assert.deepEqual(diagnosticQueries[5], expectedQuery, "HTTP input reaches the canonical handler");
}

async function assertProviderRouting(client: McpTestClient): Promise<void> {
    const listed = await mcpToolCall(client, "list-model-providers", {
        role: "worker"
    });
    assert.notEqual(listed?.isError, true, JSON.stringify(listed));
    const inventory = objectResult(listed);
    const codex = (inventory.providers as Array<Record<string, unknown>>).find((provider) => provider.id === "codex");
    assert.ok(codex, "the inventory lists a configured provider");
    assert.equal(typeof codex.enabled, "boolean");
    assert.ok(codex.priorities);
    assert.ok(codex.eligibility);
    assert.ok(codex.discovery);
    assert.doesNotMatch(JSON.stringify(codex), /apiKey|credential|baseUrl|envKey/iu);

    COOLDOWNS.cooldownProvider("codex", { failureClass: "upstream_error" });
    try {
        const held = objectResult(await mcpToolCall(client, "list-model-providers", { role: "worker" }));
        const eligibility = (held.providers as Array<{ id: string; eligibility: { cooldown?: { failureClass: string; scope: string } } }>).find(
            (provider) => provider.id === "codex"
        )?.eligibility;
        assert.equal(eligibility?.cooldown?.failureClass, "upstream_error", "the inventory says why the provider is held");
        assert.equal(eligibility?.cooldown?.scope, "provider");
    } finally {
        COOLDOWNS.clear("codex");
    }

    const missingScope = await mcpToolCall(client, "update-provider-routing", {
        provider: "codex",
        model: "gpt-6-luna"
    });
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

    const inventoryResult = await mcpToolCall(client, "update-provider-routing", {
        provider: "codex",
        scope: "subagent",
        model: "gpt-6-luna"
    });
    assert.notEqual(inventoryResult?.isError, true, JSON.stringify(inventoryResult));
    const updatedInventory = objectResult(inventoryResult);
    assert.equal(typeof updatedInventory.observedAt, "string");
    assert.ok(Array.isArray(updatedInventory.providers), "general routing updates return the Runtime provider inventory");
}

test("repository-scoped but non-operator MCP cannot read unrestricted session diagnostics", async () => {
    const reads: AutoDevelopmentDiagnosticsQuery[] = [];
    const cli = createAutoDevelopmentCli({
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "scoped-diagnostics-unverified"
        },
        diagnostics: async (query) => {
            reads.push(query);
            return diagnosticsResult(query);
        }
    });
    const client = await connectMcp(cli);
    const operations: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["get-session-diagnostics", { sessionId: "unrelated-session", includeItems: true, includeEvents: true, includeFailures: true }],
        ["list-recent-sessions", { limit: 3 }],
        ["get-recent-session-scan", { limit: 3 }],
        ["list-hook-denials", { sinceDays: 7 }],
        ["get-session-investigation-comparison", { beforeSessionId: "unrelated-before", afterSessionId: "unrelated-after" }],
        ["get-recovery-diagnostics", {}],
        ["get-runtime-status", {}],
        ["get-qualification-status", {}],
        ["get-mcp-runtime", {}],
        ["get-change-attribution", { limit: 1 }],
        ["search", { query: "unrelated" }],
        ["get-usage", { scope: "active-sessions-refresh" }],
        ["get-chatgpt-goal-status", {}],
        ["list-chatgpt-goal-probes", {}],
        ["get-chatgpt-goal-receipt", { recordKey: "a".repeat(64) }],
        ["get-chatgpt-conversation-lookup", { conversationId: "6a3f0b1c-1111-4222-8333-444455556666" }]
    ];
    for (const [name, options] of operations) {
        const result = await mcpToolCall(client, name, options);
        assert.equal(result?.isError, true, name);
        assert.match(JSON.stringify(result), /diagnostics.*authoriz|authoriz.*diagnostics/iu, name);
    }
    assert.deepEqual(reads, [], "an unverified scope must never reach the unrestricted diagnostics reader");
    const http = await cli.fetch(new Request("http://autodev.test/list-recent-sessions?limit=3"));
    assert.notEqual(http.status, 200);
    const local = await runIncurCliWithExit(cli, ["list-recent-sessions", "--limit", "3", "--json"]);
    assert.equal(typeof local.exitCode, "number");
    assert.notEqual(local.exitCode, 0);
    assert.match(local.output, /diagnostics.*authoriz|authoriz.*diagnostics/iu);
    assert.deepEqual(reads, [], "changing the invocation transport cannot grant diagnostic authority");
});

test("only a trusted MCP-launch scope can look up its retained task evidence", async (t) => {
    const temporaryDirectory = path.join(tmpdir(), "autodev-scoped-task-mcp-");
    const codexHome = realpathSync(mkdtempSync(temporaryDirectory));
    t.after(() => rmSync(codexHome, { recursive: true, force: true }));
    const workspace = realpathSync(REPOSITORY_ROOT);
    const coordinatorSession = "chatgpt:orchestrator:fixture:scoped-task-session";
    const taskId = "task-fc1d24ba-803";
    const admittedAt = "2026-12-01T00:00:00.000Z";
    const scope = { coordinatorSession, workspace, conversationDigest: "a".repeat(64), admittedAt };
    const root = xacpxCoordinatorJournalDirectory(codexHome);
    const nativeRoot = path.join(codexHome, "native-fixture");
    const sessionsRoot = path.join(nativeRoot, "sessions");
    mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
    const thread = "01a2c352-ea80-7fd0-9b12-bb0a91b6f52b";
    const transcriptFile = path.join(sessionsRoot, "rollout-fixture-" + thread + ".jsonl");
    const createdAt = "2026-12-01T00:00:01.000Z";
    const terminalAt = "2026-12-01T00:00:10.000Z";
    const legacyId = "task-fc1d24ba-806";
    const transcript =
        [
            { timestamp: "2026-12-01T00:00:02.000Z", type: "session_meta", payload: { id: thread, cwd: workspace } },
            { timestamp: "2026-12-01T00:00:03.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "PRIVATE_TURN" } },
            {
                timestamp: "2026-12-01T00:00:04.000Z",
                type: "event_msg",
                payload: {
                    type: "token_count",
                    info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3, total_tokens: 13 } }
                }
            },
            {
                timestamp: "2026-12-01T00:00:05.000Z",
                type: "event_msg",
                payload: { type: "task_complete", turn_id: "PRIVATE_TURN", last_agent_message: "PRIVATE NATIVE RESULT" }
            }
        ]
            .map((row) => JSON.stringify(row))
            .join("\n") + "\n";
    writeFileSync(transcriptFile, transcript, { mode: 0o600 });
    const workerSession = "child-worker-1234abcd";
    const denial = (time: string, session: string, policy: string, role = "worker", origin = "runtime") =>
        JSON.stringify({
            time,
            event: "PreToolUse",
            decision: "deny",
            policy,
            session,
            role,
            origin,
            reason: "PRIVATE REASON",
            commandHead: "PRIVATE COMMAND"
        });
    mkdirSync(path.join(codexHome, "hooks"), { recursive: true });
    writeFileSync(
        path.join(codexHome, "hooks", "hooks.log"),
        [
            denial("2026-12-01T00:00:00.500Z", workerSession, "git-publication"),
            denial("2026-12-01T00:00:03.000Z", workerSession, "read-only"),
            denial("2026-12-01T00:00:03.500Z", "PRIVATE_OTHER_SESSION", "read-only"),
            denial("2026-12-01T00:00:04.000Z", workerSession, "file-surface"),
            denial("2026-12-01T00:00:04.100Z", thread, "file-surface"),
            denial("2026-12-01T00:00:04.200Z", workerSession, "file-surface", "explorer"),
            denial("2026-12-01T00:00:04.300Z", workerSession, "file-surface", "worker", "unmanaged"),
            denial("2026-12-01T00:00:05.000Z", workerSession, "read-only"),
            denial("2026-12-01T00:00:10.000Z", workerSession, "read-only")
        ].join("\n") + "\n"
    );
    for (const [session, id, conversation] of [
        [coordinatorSession, taskId, scope.conversationDigest],
        ["foreign-coordinator", "task-fc1d24ba-804", "b".repeat(64)]
    ] as const) {
        const journal = openXacpxCoordinatorJournal(root, session, workspace);
        try {
            const snapshot: XacpxCoordinatorCheckpoint = {
                version: 1,
                coordinatorSession: session,
                workspaceRoot: workspace,
                createdAt: admittedAt,
                mayHaveExecuted: false,
                recoveryTickets: [],
                groups: [],
                peers: [],
                messages: [],
                tasks: [
                    {
                        taskId: id,
                        sourceHandle: session,
                        sourceKind: "coordinator" as const,
                        coordinatorSession: session,
                        workerSession,
                        workspace,
                        cwd: workspace,
                        targetAgent: "codex",
                        role: "worker",
                        task: "PRIVATE PROMPT",
                        status: "completed" as const,
                        ephemeralWorkerSession: true,
                        summary: "PRIVATE SUMMARY",
                        resultText: "PRIVATE OUTPUT",
                        createdAt,
                        updatedAt: terminalAt,
                        eventSeq: 2,
                        events: [
                            { seq: 1, at: createdAt, type: "created" as const, status: "running" as const },
                            { seq: 2, at: terminalAt, type: "status_changed" as const, status: "completed" as const }
                        ],
                        provenance: { operationId: "12345678-1234-4123-8123-123456789abc", operationIndex: 0, admittedAt, conversation, goal: null }
                    }
                ]
            };
            if (session === coordinatorSession) {
                const firstTask = snapshot.tasks[0]!;
                assert.ok(firstTask.provenance);
                snapshot.tasks.push({
                    ...firstTask,
                    taskId: legacyId,
                    workerSession: "child-worker-5678abcd",
                    provenance: { ...firstTask.provenance, operationIndex: 1 }
                });
            }
            journal.save(snapshot);
            if (session === coordinatorSession)
                journal.recordTaskNativeCodexOrigin(snapshot.tasks[0]!, {
                    version: 1,
                    provider: "codex",
                    transport: "acp",
                    adapterVersion: "2.16.1",
                    nativeThreadId: thread,
                    cwd: workspace,
                    nativeRoot,
                    rolloutPath: transcriptFile
                });
        } finally {
            journal.close();
        }
    }
    const environment = {
        CODEX_HOME: codexHome,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: workspace,
        AUTODEV_INTERNAL_REPO_ROOT: workspace,
        AUTODEV_XACPX_COORDINATOR_SESSION: coordinatorSession,
        [SCOPED_TASK_EVIDENCE_ENV]: JSON.stringify(scope)
    };
    const untrusted = createAutoDevelopmentCli({ environment });
    const denied = await mcpToolCall(await connectMcp(untrusted), "get-delegated-task-lookup", { taskId });
    assert.equal(denied?.isError, true, "the ordinary factory must not infer authority merely from environment");
    const scopedTaskEvidence = readScopedTaskEvidence(environment);
    assert.ok(scopedTaskEvidence);
    const cli = createAutoDevelopmentCli({ environment, scopedTaskEvidence });
    const client = await connectMcp(cli);
    const own = objectResult(await mcpToolCall(client, "get-delegated-task-lookup", { taskId }));
    assert.equal(own.status, "resolved");
    assert.doesNotMatch(JSON.stringify(own), /PRIVATE (PROMPT|SUMMARY|OUTPUT)/u);
    assert.equal(own.diagnostics, undefined, "plain lifecycle lookup remains unchanged");
    const diagnostic = objectResult(await mcpToolCall(client, "get-delegated-task-lookup", { taskId, includeDiagnostics: true }));
    if (process.platform === "win32") {
        assert.deepEqual(diagnostic.diagnostics, { coverage: "unavailable", metrics: null });
    } else {
        assert.equal((diagnostic.diagnostics as { coverage: string }).coverage, "observed");
        assert.equal((diagnostic.diagnostics as { metrics: { usage: { totalTokens: number } } }).metrics.usage.totalTokens, 13);
    }
    assert.doesNotMatch(JSON.stringify(diagnostic), /PRIVATE|native-fixture|rollout-fixture|01a2c352/u);
    if (process.platform !== "win32") {
        assert.deepEqual(diagnostic.hookDenials, { coverage: "partial", byPolicy: { "read-only": 2, "file-surface": 1 } });
    }
    const list = objectResult(await mcpToolCall(client, "list-delegated-tasks", { limit: 1 }));
    assert.equal(list.total, 2, "the total counts this coordinator's own tasks, not the cut list");
    assert.deepEqual(list.byStatus, { completed: 2 });
    assert.equal((list.tasks as unknown[]).length, 1);
    const everyOwnTask = JSON.stringify(objectResult(await mcpToolCall(client, "list-delegated-tasks", {})));
    assert.match(everyOwnTask, new RegExp(legacyId, "u"));
    assert.doesNotMatch(everyOwnTask, /PRIVATE|task-fc1d24ba-804|foreign-coordinator|events/u);
    const untrustedClient = await connectMcp(untrusted);
    const untrustedList = await mcpToolCall(untrustedClient, "list-delegated-tasks", {});
    assert.equal(untrustedList?.isError, true);
    const laterAdmission = createAutoDevelopmentCli({
        environment,
        scopedTaskEvidence: { ...scopedTaskEvidence, admittedAt: "2026-12-02T00:00:00.000Z" }
    });
    const laterClient = await connectMcp(laterAdmission);
    const laterList = objectResult(await mcpToolCall(laterClient, "list-delegated-tasks", {}));
    assert.deepEqual(laterList, { total: 0, byStatus: {}, tasks: [] }, "a later binding does not inherit the earlier one's tasks");
    const operator = createAutoDevelopmentCli({ environment, fullDiagnosticsAccess: true });
    const operatorClient = await connectMcp(operator);
    const everyList = objectResult(await mcpToolCall(operatorClient, "list-delegated-tasks", {}));
    assert.equal(everyList.total, 3, "the operator reads every coordinator's tasks");
    const legacy = objectResult(await mcpToolCall(client, "get-delegated-task-lookup", { taskId: legacyId, includeDiagnostics: true }));
    assert.deepEqual(legacy.diagnostics, { coverage: "unavailable", metrics: null });
    const untrustedMetrics = await mcpToolCall(await connectMcp(untrusted), "get-delegated-task-lookup", { taskId, includeDiagnostics: true });
    assert.equal(untrustedMetrics?.isError, true);
    for (const foreign of ["task-fc1d24ba-804", "task-fc1d24ba-805"]) {
        assert.deepEqual(objectResult(await mcpToolCall(client, "get-delegated-task-lookup", { taskId: foreign })), { status: "unresolved" });
        assert.deepEqual(objectResult(await mcpToolCall(client, "get-delegated-task-lookup", { taskId: foreign, includeDiagnostics: true })), {
            status: "unresolved"
        });
    }
    const http = await cli.fetch(new Request(`http://autodev.test/get-delegated-task-lookup?taskId=${taskId}`));
    assert.notEqual(http.status, 200);
    const command = await runIncurCliWithExit(cli, ["get-delegated-task-lookup", "--task-id", taskId, "--json"]);
    assert.notEqual(command.exitCode, 0);
});

test("local CLI factory grants full diagnostics only outside a gateway scope", async () => {
    const local = createOperationsCliContext({}, REPOSITORY_ROOT);
    assert.equal(local.fullDiagnosticsAccess, true);
    assert.equal(local.operatorActor, "cli");
    const gateway = createOperationsCliContext(local.environment, REPOSITORY_ROOT);
    assert.equal(gateway.fullDiagnosticsAccess, false);
    assert.equal(gateway.operatorActor, null);
    const partial = createOperationsCliContext({ AUTODEV_AGENT_ROLE: "orchestrator" }, REPOSITORY_ROOT);
    assert.equal(partial.fullDiagnosticsAccess, false);
    const cli = createAutoDevelopmentCli({
        ...local,
        diagnostics: async (query) => diagnosticsResult(query)
    });
    const result = await runIncurCli(cli, ["list-recent-sessions", "--limit", "3", "--json"]);
    assert.match(result, /autodev-session-recent-v1/u);
});

test("CLI parity captures only Incur output without replacing the test runner stdout", async () => {
    const originalStdoutWrite = process.stdout.write;
    let observedStdoutWrite: typeof originalStdoutWrite | undefined;
    const query = { kind: "recent", limit: 3 } as const;
    const cli = createAutoDevelopmentCli({
        fullDiagnosticsAccess: true,
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "isolated-cli-output"
        },
        diagnostics: async (input) => {
            observedStdoutWrite = process.stdout.write;
            assert.deepEqual(input, query);
            return diagnosticsResult(input);
        }
    });
    const output = await runIncurCli(cli, ["list-recent-sessions", "--limit", "3", "--json"]);
    assert.equal(observedStdoutWrite, originalStdoutWrite, "the operation must not intercept unrelated process stdout writes");
    const envelope = JSON.parse(output) as { readonly data?: unknown };
    assert.deepEqual(envelope.data ?? envelope, diagnosticsResult(query));
});

test("Incur derives AutoDev MCP tools and validated results from the operation definitions", async (t) => {
    const temporaryDirectory = createShortTemporaryDirectory("autodev-mcp-", DAEMON_SOCKET_RESERVED_BYTES);
    const codexHome = createShortTemporaryDirectory("autodev-mcp-chatgpt-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = localIpcEndpoint(temporaryDirectory, `xacpx-${randomUUID().slice(0, 8)}.sock`);
    const coordinatorSession = `autodev-mcp-test-${randomUUID()}`;
    const manager = new XacpxSessionManager();
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        manager,
        readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
        readModelCatalog: readControlApiModelCatalog,
        updateProviderRouting: createProviderRoutingRpcHandler((role) => manager.providerInventory(role)),
        updateRouterSettings
    });
    const previousProviderDiscovery = getControlApiProviderModelDiscoverySnapshot();
    const previousCodexAssignment = ROUTING_POLICY.assignmentFor("codex", "subagent");
    const previousCodexLimits = ROUTING_POLICY.limitsFor("codex");
    const previousCodexModels = ROUTING_POLICY.discoveredModels()
        .filter((entry) => entry.provider === "codex")
        .map(({ id, displayName, routeability }) => ({
            id,
            displayName,
            routeability
        }));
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
        if (previousCodexLimits) ROUTING_POLICY.setProviderLimits("codex", previousCodexLimits);
        else ROUTING_POLICY.clearProviderLimits("codex");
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
        fullDiagnosticsAccess: true,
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
    await assertConversationVerification(cli, client);
    await assertRecentSessionParity(cli, client, diagnosticQueries);
    await assertSessionDiagnostics(cli, client, diagnosticQueries);
    await assertProviderRouting(client);
    assert.equal(persistCalls, 2, "the Router persists each provider mutation exactly once");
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
    assert.equal(persistCalls, 3, "an admitted MCP frontend uses the same owner for its provider mutation");

    // A separate frontend process has no Router persistence owner. This is the
    // installed MCP failure mode, which same-process fixtures used to mask.
    const frontend = await promisify(execFile)(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            // A command that has answered must exit. If something keeps it
            // running, its error output names what, before the bound below ends it.
            `import { createAutoDevelopmentCli } from "./runtime/src/operations/autodev.ts";
             await createAutoDevelopmentCli().serve(["update-provider-routing", "--provider", "codex", "--scope", "subagent", "--priority", "3", "--json"]);
             setTimeout(() => console.error("still running:", process.getActiveResourcesInfo().join(", ")), 10_000).unref();`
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
            // Loading the full operation tree and contacting the IPC owner can
            // exceed 20 seconds on hosted Windows; keep the subprocess bounded.
            timeout: 60_000
        }
    );
    assert.ok(frontend.stdout.includes("codex"), frontend.stdout);
    assert.equal(ROUTING_POLICY.assignmentFor("codex", "subagent")?.priority, 3);
    assert.equal(ROUTING_POLICY.assignmentFor("codex", "subagent")?.model, "gpt-6-luna");
    assert.equal(persistCalls, 4, "a real separate frontend persists only through the Router IPC owner");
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
    await assert.rejects(
        requestXacpxOrchestration(socketPath, ROUTER_SETTINGS_UPDATE_RPC_METHOD, {
            coordinatorSession: foreignCoordinator,
            operatorActor: "test-operator",
            update: { operation: "update-provider-limits", options: { provider: "codex", perSession: 1 } }
        }),
        /require the AutoDev repository coordinator/u
    );
    assert.equal(persistCalls, 4, "a foreign workspace cannot persist Router configuration");

    const limited = objectResult(await mcpToolCall(agentClient, "update-provider-limits", { provider: "codex", perSession: 2, acrossSessions: 5 }));
    assert.deepEqual(limited.agentLimits, { perSession: 2, acrossSessions: 5 });
    assert.equal(limited.actor, `agent-${coordinatorSession}`, "an agent's change is recorded under its own session");
    const raised = objectResult(await mcpToolCall(agentClient, "update-provider-limits", { provider: "codex", acrossSessions: null }));
    assert.deepEqual(raised.agentLimits, { perSession: 2, acrossSessions: null }, "an omitted limit keeps its value");
    assert.deepEqual(ROUTING_POLICY.limitsFor("codex"), { perSession: 2, acrossSessions: null });
    assert.equal(persistCalls, 6);
    for (const rejected of [{ provider: "codex" }, { provider: "codex", perSession: 0 }, { provider: "no-such-provider", perSession: 1 }]) {
        const refusal = await mcpToolCall(agentClient, "update-provider-limits", rejected);
        assert.equal(refusal?.isError, true, `${JSON.stringify(rejected)} is refused`);
    }
    assert.equal(persistCalls, 6, "a refused limit change saves nothing");

    for (const update of [
        { operation: "reset-provider-settings", options: { confirm: true } },
        { operation: "refresh-provider", options: { provider: "codex" } },
        { operation: "update-provider-host", options: { provider: "codex", host: null } },
        { operation: "update-runtime-concurrency", options: { maxConcurrentThreadsPerSession: 2 } },
        { operation: "update-model-enablement", options: { provider: "codex", model: "gpt-6-luna", enabled: false } },
        { operation: "update-agent-enablement", options: { role: "worker", enabled: false, expectedRevision: "0".repeat(64) } }
    ]) {
        await assert.rejects(
            requestXacpxOrchestration(socketPath, ROUTER_SETTINGS_UPDATE_RPC_METHOD, { coordinatorSession: `agent-${coordinatorSession}`, update }),
            { code: "autodev_control_api_forbidden" },
            `${update.operation} is refused without an operator`
        );
    }
    assert.equal(persistCalls, 6);

    // The operator's command runs in a process of its own here too, so the
    // Router's policy changes only because the command reached the Router.
    await promisify(execFile)(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            `import { createAutoDevelopmentCli } from "./runtime/src/operations/autodev.ts";
             await createAutoDevelopmentCli({ operatorActor: "test-operator" }).serve(["update-model-enablement", "--provider", "codex", "--model", "gpt-6-luna", "--enabled", "false", "--json"]);`
        ],
        {
            cwd: REPOSITORY_ROOT,
            env: {
                ...process.env,
                AUTODEV_AGENT_ROLE: "orchestrator",
                AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
                AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
                AUTODEV_XACPX_COORDINATOR_SESSION: `operator-${coordinatorSession}`,
                XACPX_ORCHESTRATION_SOCKET: socketPath
            },
            timeout: 60_000
        }
    );
    assert.equal(ROUTING_POLICY.isModelEnabled("codex", "gpt-6-luna"), false, "the operator's command changed the running Router");
    assert.equal(persistCalls, 7);
    ROUTING_POLICY.setModelEnabled("codex", "gpt-6-luna", true);

    await orchestration.close();
    const unanswered = await mcpToolCall(agentClient, "update-provider-limits", { provider: "codex", perSession: 9 });
    assert.equal(unanswered?.isError, true, "a limit change fails when the Router does not answer");
    assert.deepEqual(ROUTING_POLICY.limitsFor("codex"), { perSession: 2, acrossSessions: null }, "the caller's process never applies it itself");
});

test("canonical read operations have CLI, MCP, and HTTP execution and validation parity", async (t) => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-operation-parity-"));
    const temporaryDirectory = createShortTemporaryDirectory("mcat-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = localIpcEndpoint(temporaryDirectory, `xacpx-${randomUUID().slice(0, 8)}.sock`);
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        discoveryOnly: true,
        manager: createScriptedAcpManager(async () => "unused"),
        readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
        readModelCatalog: readControlApiModelCatalog,
        readRuntimeStatus: () => readRouterRuntimeStatus({ CODEX_HOME: codexHome })
    });
    t.after(async () => {
        await orchestration.close();
        rmSync(codexHome, { recursive: true, force: true });
        rmSync(temporaryDirectory, { recursive: true, force: true });
    });

    const cli = createAutoDevelopmentCli({
        fullDiagnosticsAccess: true,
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
    const promptVersions = objectResult(
        await mcpToolCall(client, CONTROL_API_PROMPT_VERSIONS_OPERATION_NAME, {
            name: "dry",
            limit: 1
        })
    );
    const promptVersion = (promptVersions.versions as Array<{ readonly versionHash: string }>)[0];
    assert.ok(promptVersion?.versionHash, "the canonical command has a committed prompt version for parity");
    assert.deepEqual(
        providerControlCatalogRpcRequestSchema.parse({
            coordinatorSession: "autodev-diagnostics-parity"
        }),
        {
            coordinatorSession: "autodev-diagnostics-parity"
        }
    );
    assert.throws(() =>
        providerControlCatalogRpcRequestSchema.parse({
            coordinatorSession: "autodev-diagnostics-parity",
            extra: true
        })
    );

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
            name: "list-delegated-tasks",
            mcpOptions: { limit: 5 },
            cliArgs: ["--limit", "5", "--json"],
            query: { limit: "5" }
        },
        {
            name: "get-chatgpt-conversation-lookup",
            mcpOptions: { conversationId },
            cliArgs: ["--conversation-id", conversationId, "--json"],
            query: { conversationId }
        },
        {
            name: "search",
            mcpOptions: { query: "task-fc1d24ba-803" },
            cliArgs: ["--query", "task-fc1d24ba-803", "--json"],
            query: { query: "task-fc1d24ba-803" }
        },
        {
            name: "get-change-attribution",
            mcpOptions: { workspace: "Alpha,Beta" },
            cliArgs: ["--workspace", "Alpha,Beta", "--json"],
            query: { workspace: "Alpha,Beta" }
        }
    ] as const;
    assert.deepEqual(
        operations.map((operation) => operation.name).sort(TOOL_NAME_COLLATOR.compare),
        [...EXECUTION_PARITY_FIXTURE_GROUPS["autodev-mcp read parity"]!].sort(TOOL_NAME_COLLATOR.compare),
        "the catalog read execution fixtures match their inventory group"
    );

    for (const operation of operations) {
        const mcpResult = await mcpToolCall(client, operation.name, operation.mcpOptions);
        assert.notEqual(mcpResult?.isError, true, `${operation.name} MCP execution succeeds`);
        const operationMapping = canonicalOperationMappings(cli).find((mapping) => mapping.mcpName === operation.name);
        assert.ok(operationMapping, `${operation.name} belongs to the canonical operation inventory`);
        assert.ok(isOperationZodType(operationMapping.command.output), `${operation.name} declares its output contract`);
        const expected = comparableOperationResult(operation.name, canonicalMcpOutput(mcpResult, operationMapping.command.output));

        const cliOutput = await runIncurCli(cli, [operation.name, ...operation.cliArgs]);
        const cliEnvelope = JSON.parse(cliOutput) as {
            readonly data?: unknown;
        };
        assert.deepEqual(
            comparableOperationResult(operation.name, cliEnvelope.data ?? cliEnvelope),
            expected,
            `${operation.name} CLI output matches MCP`
        );

        const query = new URLSearchParams(operation.query).toString();
        const response = await cli.fetch(new Request(`http://autodev.test/${operation.name}${query.length > 0 ? `?${query}` : ""}`));
        assert.equal(response.status, 200, `${operation.name} HTTP execution succeeds`);
        const httpEnvelope = (await response.json()) as {
            readonly data?: unknown;
        };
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

    const invalidMcp = await mcpToolCall(client, "get-delegated-task-lookup", {
        taskId: "not-a-task"
    });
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
        fullDiagnosticsAccess: true,
        operatorActor: "test-operator",
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-http-test"
        },
        diagnostics: async (query, options) => {
            assert.equal(options?.includeNativeTranscript, query.kind === "session");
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
    const envelope = (await recent.json()) as {
        readonly data?: { readonly limit?: number };
    };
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

    const privateOption = await cli.fetch(
        new Request("http://autodev.test/get-session-diagnostics?sessionId=diag-http&includeNativeTranscript=false")
    );
    assert.equal(privateOption.status, 400, "native transcript acquisition is not a public query option");
    assert.equal(diagnosticQueries.length, 2);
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

test("usage-efficiency delegates diagnostics guidance to the canonical executable operation workflow", async () => {
    const command = readFileSync(path.join(REPOSITORY_ROOT, ".rulesync", "commands", "autodev-usage-efficiency.md"), "utf8");
    const skill = readFileSync(path.join(REPOSITORY_ROOT, ".rulesync", "skills", "autodev-session-diagnostics", "SKILL.md"), "utf8");
    assert.match(command, /autodev-session-diagnostics/u);
    assert.doesNotMatch(command, /(?:pnpm autodev|node \.rulesync\/skills)\s/u, "the workflow owns executable examples only once");

    const prefix = "pnpm autodev -- operations ";
    const examples = skill
        .split("\n")
        .filter((line) => line.startsWith(prefix))
        .map((line) => line.slice(prefix.length).trim().split(/\s+/u));
    assert.deepEqual(
        examples.map(([operation]) => operation),
        [
            "list-recent-sessions",
            "get-recent-session-scan",
            "get-session-diagnostics",
            "list-hook-denials",
            "get-session-investigation-comparison",
            "list-delegated-tasks",
            "get-router-status"
        ]
    );
    const cli = createAutoDevelopmentCli();
    for (const [operation, ...arguments_] of examples) {
        assert.ok(operation);
        const help = await runIncurCli(cli, [operation, "--help"]);
        assert.ok(help.includes(operation), `documented operation ${operation} must exist`);
        const flags = arguments_.filter((argument) => argument.startsWith("--"));
        for (const flag of flags) {
            assert.ok(help.includes(flag), `${operation} must support documented option ${flag}`);
        }
    }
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

const CREDENTIAL = {
    token: "operation-parity-test-token",
    viewers: "operation-parity-viewer",
    operators: "operation-parity-operator"
};

test("get-usage executes and validates through CLI, MCP, and the authenticated gateway", async (t) => {
    assert.deepEqual(EXECUTION_PARITY_FIXTURE_GROUPS["Usage operation parity"], ["get-usage"]);
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-usage-operation-parity-"));
    t.after(() => {
        rmSync(codexHome, { recursive: true, force: true });
    });
    const cli = createAutoDevelopmentCli({
        fullDiagnosticsAccess: true,
        environment: {
            CODEX_HOME: codexHome,
            AUTODEV_OPENLIT_USAGE_TOKEN: "",
            AUTODEV_OPENLIT_SECRET_FILE: "",
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT
        }
    });
    const client = await connectMcp(cli);
    const { result: toolInventory } = await client.request("tools/list");
    const usageTool = toolInventory?.tools?.find((tool) => tool.name === "get-usage");
    const rangeSchema = usageTool?.inputSchema?.properties?.range;
    assert.deepEqual(rangeSchema?.enum, USAGE_OPERATION_RANGES, "MCP publishes the canonical Usage range enum");
    assert.equal(rangeSchema?.default, "24H", "MCP publishes the canonical Usage range default");

    const help = await runIncurCli(cli, ["get-usage", "--help"]);
    assert.match(help, /--range/u, "CLI help includes the generated range option");
    assert.match(help, /default[^\n]*24H|24H[^\n]*default/iu, "CLI help publishes the Usage default");

    const operationMapping = canonicalOperationMappings(cli).find((mapping) => mapping.mcpName === "get-usage");
    assert.ok(operationMapping, "get-usage belongs to the generated operation inventory");
    const openApiResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(openApiResponse.status, 200);
    const openApi = (await openApiResponse.json()) as {
        readonly paths?: Record<
            string,
            {
                readonly get?: {
                    readonly parameters?: readonly {
                        readonly in?: string;
                        readonly name?: string;
                        readonly schema?: { readonly default?: unknown; readonly enum?: readonly unknown[] };
                    }[];
                };
            }
        >;
    };
    const rangeParameter = openApi.paths?.[operationMapping.httpPath]?.get?.parameters?.find(
        (parameter) => parameter.in === "query" && parameter.name === "range"
    );
    assert.deepEqual(rangeParameter?.schema?.enum, USAGE_OPERATION_RANGES, "OpenAPI publishes the canonical Usage range enum");
    assert.equal(rangeParameter?.schema?.default, "24H", "OpenAPI publishes the canonical Usage range default");

    const input = { scope: "workspace-requests" };

    const mcpResult = await mcpToolCall(client, "get-usage", input);
    assert.notEqual(mcpResult?.isError, true, "MCP executes the canonical Usage operation");
    const expected = objectResult(mcpResult);
    assert.equal(expected.scope, "workspace-requests");
    assert.deepEqual(expected.source, { kind: "unavailable" }, "the isolated Runtime environment has no Usage credential");

    const cliResult = await runIncurCli(cli, ["get-usage", "--scope", "workspace-requests", "--json"]);
    const cliEnvelope = JSON.parse(cliResult) as { readonly data?: unknown };
    assert.deepEqual(cliEnvelope.data ?? cliEnvelope, expected, "CLI returns the same canonical Usage result as MCP");

    const invalidMcp = await mcpToolCall(client, "get-usage", { scope: "invalid" });
    assert.equal(invalidMcp?.isError, true, "MCP rejects an invalid Usage scope");
    const invalidCli = await runIncurCliWithExit(cli, ["get-usage", "--scope", "invalid", "--json"]);
    assert.equal(invalidCli.exitCode, 1, "CLI rejects the same invalid Usage scope");
    assert.match(invalidCli.output, /VALIDATION_ERROR/u);

    await withControlApiCredential(CREDENTIAL, async () => {
        const operationPath = CONTROL_API_OPERATIONS_PATH + "/get-usage";
        const request = makeRequest("GET", operationPath + "?scope=workspace-requests");
        Object.assign(request.headers, {
            authorization: "Bearer operation-parity-test-token",
            "x-autodev-actor": "operation-parity-viewer"
        });
        const response = responseRecorder();
        const handled = await didHandleControlApiRequest(request, response, operationPath, {
            repositoryRoot: REPOSITORY_ROOT,
            codexHome,
            operationsCliFactory: () => cli
        });
        assert.equal(handled, true, "the authenticated Control API gateway handles get-usage");
        assert.equal(response.statusCode, 200);
        const body = responseBody(response);
        assert.deepEqual(body?.data, expected, "authenticated HTTP returns the same canonical Usage result");

        const invalidRequest = makeRequest("GET", operationPath + "?scope=invalid");
        Object.assign(invalidRequest.headers, {
            authorization: "Bearer operation-parity-test-token",
            "x-autodev-actor": "operation-parity-viewer"
        });
        const invalidResponse = responseRecorder();
        const invalidHandled = await didHandleControlApiRequest(invalidRequest, invalidResponse, operationPath, {
            repositoryRoot: REPOSITORY_ROOT,
            codexHome,
            operationsCliFactory: () => cli
        });
        assert.equal(invalidHandled, true);
        assert.equal(invalidResponse.statusCode, 400, "authenticated HTTP rejects the same invalid Usage scope");
    });
});

test("get-usage detail scopes have CLI, MCP, and authenticated HTTP parity", async (t) => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-usage-detail-parity-"));
    t.after(() => {
        rmSync(codexHome, { recursive: true, force: true });
    });
    const cli = createAutoDevelopmentCli({
        fullDiagnosticsAccess: true,
        environment: {
            CODEX_HOME: codexHome,
            AUTODEV_OPENLIT_USAGE_TOKEN: "",
            AUTODEV_OPENLIT_SECRET_FILE: "",
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT
        }
    });
    const client = await connectMcp(cli);
    const { result: inventory } = await client.request("tools/list");
    const usageTool = inventory?.tools?.find((tool) => tool.name === "get-usage");
    assert.ok(usageTool, "all three scoped reads are part of the canonical Incur tool");
    assert.deepEqual(usageTool.inputSchema?.properties?.sortDirection?.enum, ["desc", "asc"]);
    assert.equal(usageTool.inputSchema?.properties?.sortDirection?.default, "desc");
    assert.equal(usageTool.inputSchema?.properties?.limit?.default, 50);
    assert.equal(usageTool.inputSchema?.properties?.offset?.default, 0);
    const usageScopeValues = usageTool.inputSchema?.properties?.scope?.enum as readonly unknown[] | undefined;
    assert.ok(
        ["session-spans", "goal-usage", "trace-detail"].every((scope) => usageScopeValues?.includes(scope)),
        "MCP publishes all scoped Usage choices from one definition"
    );

    const help = await runIncurCli(cli, ["get-usage", "--help"]);
    assert.match(help, /--session-id/u);
    assert.match(help, /--goal-id/u);
    assert.match(help, /--span-id/u);
    assert.match(help, /--sort-direction/u);

    const operationMapping = canonicalOperationMappings(cli).find((mapping) => mapping.mcpName === "get-usage");
    assert.ok(operationMapping);
    const openApiResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(openApiResponse.status, 200);
    const openApi = (await openApiResponse.json()) as {
        readonly paths?: Record<
            string,
            {
                readonly get?: {
                    readonly parameters?: readonly {
                        readonly in?: string;
                        readonly name?: string;
                        readonly schema?: {
                            readonly default?: unknown;
                            readonly enum?: readonly unknown[];
                            readonly maximum?: number;
                            readonly minimum?: number;
                            readonly pattern?: string;
                        };
                    }[];
                };
            }
        >;
    };
    const parameters = openApi.paths?.[operationMapping.httpPath]?.get?.parameters ?? [];
    const parameterNames = new Set(parameters.filter((parameter) => parameter.in === "query").map((parameter) => parameter.name));
    for (const parameterName of ["sessionId", "goalId", "spanId", "limit", "offset", "sortDirection"]) {
        assert.ok(parameterNames.has(parameterName), `OpenAPI publishes ${parameterName}`);
    }
    const parameter = (name: string) => parameters.find((candidate) => candidate.in === "query" && candidate.name === name)?.schema;
    assert.equal(parameter("limit")?.default, 50);
    assert.equal(parameter("limit")?.maximum, 200);
    assert.equal(parameter("offset")?.default, 0);
    assert.deepEqual(parameter("sortDirection")?.enum, ["desc", "asc"]);

    const operationPath = CONTROL_API_OPERATIONS_PATH + "/get-usage";
    const scopeInputs = [
        { scope: "session-spans", sessionId: "local:usage-session" },
        { scope: "goal-usage", goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3" },
        { scope: "goal-usage", goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3", sessionId: "local:usage-session" },
        { scope: "trace-detail", spanId: "0123456789abcdef" }
    ] as const;
    const cliArgumentsFor = (input: Readonly<Record<string, string>>) =>
        Object.entries(input).flatMap(([name, value]) => ["--" + name.replaceAll(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase()), value]);
    const httpUrlFor = (input: Readonly<Record<string, string>>) => {
        const queryParameters = new URLSearchParams(input);
        return operationPath + "?" + queryParameters.toString();
    };

    await withControlApiCredential(CREDENTIAL, async () => {
        for (const input of scopeInputs) {
            const expected = objectResult(await mcpToolCall(client, "get-usage", input));
            assert.equal(expected.scope, input.scope);
            assert.deepEqual(expected.result, { kind: "not-configured" }, "the isolated Runtime has no telemetry credential");

            const cliOutput = await runIncurCli(cli, ["get-usage", ...cliArgumentsFor(input), "--json"]);
            const cliEnvelope = JSON.parse(cliOutput) as { readonly data?: unknown };
            assert.deepEqual(cliEnvelope.data ?? cliEnvelope, expected, `CLI matches MCP for ${input.scope}`);

            const request = makeRequest("GET", httpUrlFor(input));
            Object.assign(request.headers, {
                authorization: "Bearer operation-parity-test-token",
                "x-autodev-actor": "operation-parity-viewer"
            });
            const response = responseRecorder();
            const handled = await didHandleControlApiRequest(request, response, operationPath, {
                repositoryRoot: REPOSITORY_ROOT,
                codexHome,
                operationsCliFactory: () => cli
            });
            assert.equal(handled, true);
            assert.equal(response.statusCode, 200);
            assert.deepEqual(responseBody(response)?.data, expected, `authenticated HTTP matches MCP for ${input.scope}`);
        }

        const invalidInputs = [
            { scope: "session-spans", sessionId: "process-fallback" },
            { scope: "goal-usage", goalId: "not-a-goal" },
            { scope: "goal-usage", goalId: "45ea1579-ef8a-4706-a3d9-b251e65fccd3", sessionId: "process-fallback" },
            { scope: "trace-detail", spanId: "not-a-span-id" },
            { scope: "trace-detail", spanId: "0123456789abcdef", sessionId: "local:usage-session" }
        ] as const;
        for (const input of invalidInputs) {
            const invalidMcp = await mcpToolCall(client, "get-usage", input);
            assert.equal(invalidMcp?.isError, true, `MCP rejects invalid ${input.scope} input`);

            const invalidCli = await runIncurCliWithExit(cli, ["get-usage", ...cliArgumentsFor(input), "--json"]);
            assert.equal(invalidCli.exitCode, 1, `CLI rejects invalid ${input.scope} input`);
            assert.match(invalidCli.output, /VALIDATION_ERROR/u);

            const invalidRequest = makeRequest("GET", httpUrlFor(input));
            Object.assign(invalidRequest.headers, {
                authorization: "Bearer operation-parity-test-token",
                "x-autodev-actor": "operation-parity-viewer"
            });
            const invalidResponse = responseRecorder();
            const invalidHandled = await didHandleControlApiRequest(invalidRequest, invalidResponse, operationPath, {
                repositoryRoot: REPOSITORY_ROOT,
                codexHome,
                operationsCliFactory: () => cli
            });
            assert.equal(invalidHandled, true);
            assert.equal(invalidResponse.statusCode, 400, `authenticated HTTP rejects invalid ${input.scope} input`);
        }
    });
});

test("defaultable read-only handlers execute with parity through CLI, MCP, and the authenticated gateway", async (t) => {
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-read-operation-parity-"));
    const temporaryDirectory = createShortTemporaryDirectory("mcat-", DAEMON_SOCKET_RESERVED_BYTES);
    const socketPath = localIpcEndpoint(temporaryDirectory, `xacpx-${randomUUID().slice(0, 8)}.sock`);
    const orchestration = await startXacpxOrchestrationIpcServer({
        socketPath,
        repositoryRoot: REPOSITORY_ROOT,
        discoveryOnly: true,
        manager: createScriptedAcpManager(async () => "unused"),
        readProviderCatalogSnapshot: readControlApiProviderCatalogSnapshot,
        readModelCatalog: readControlApiModelCatalog,
        readRoutingView: () => readControlApiRoutingView(Date.now()),
        readRuntimeStatus: () => readRouterRuntimeStatus({ CODEX_HOME: codexHome })
    });
    const routerStatus = getRouterStatus();
    const routerStatusServer = createServer((request, response) => {
        if (request.method !== "GET" || request.url !== "/status") {
            response.writeHead(404).end();
            return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(routerStatus));
    });
    await new Promise<void>((resolve) => routerStatusServer.listen(0, "127.0.0.1", resolve));
    const routerAddress = routerStatusServer.address();
    assert.ok(routerAddress && typeof routerAddress !== "string");
    t.after(async () => {
        await new Promise<void>((resolve, reject) => routerStatusServer.close((error) => (error ? reject(error) : resolve())));
        await orchestration.close();
        rmSync(codexHome, { recursive: true, force: true });
        rmSync(temporaryDirectory, { recursive: true, force: true });
    });

    const playtestingOptions = {
        sessionProvider: playtestMcpSessionProvider({
            workspaceId: "owner/game",
            role: "root",
            actor: "operation-parity-operator",
            taskId: "task-operation-parity",
            runId: "run-operation-parity",
            repositoryRoot: null
        }),
        playtestRunControl: {
            getCapabilities: async () => readyPlaytestingCapabilities("owner/game"),
            listActiveRuns: async () => []
        } as unknown as PlaytestRunControl,
        playtestRepository: {
            listEpisodes: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            }),
            listFindings: async () => ({
                rows: [],
                total: 0,
                nextCursor: null
            })
        } as unknown as PlaytestingRepositoryOps
    };
    const cli = createAutoDevelopmentCli({
        fullDiagnosticsAccess: true,
        operatorActor: "operation-parity-operator",
        environment: {
            ...process.env,
            CODEX_HOME: codexHome,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-read-operation-parity",
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: String(routerAddress.port),
            XACPX_ORCHESTRATION_SOCKET: socketPath
        },
        diagnostics: async (query) => diagnosticsResult(query),
        evaluationRepository: {
            listEvaluations: async () => ({ results: [], total: 0 })
        },
        playtestingOptions
    });
    const client = await connectMcp(cli);
    const openApiResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(openApiResponse.status, 200);
    const specification = (await openApiResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
    };
    const globalSchema = Cli.toGlobals.get(cli)?.schema;
    const mappings = canonicalOperationMappings(cli);
    // Findings requires a registered workspace fixture, covered by the Playtesting operation parity suite.
    // The execution list is defaultable by schema, but it requires an authenticated owner fixture supplied by the dedicated lifecycle parity suite.
    const executableReadOperations = mappings.filter(
        (mapping) =>
            mapping.mcpName !== "playtest.findings" &&
            mapping.mcpName !== "execution_list" &&
            mapping.mcpTool.annotations?.readOnlyHint === true &&
            operationInputSchemas(mapping.command, mapping.mcpName, globalSchema).every((schema) => schema.safeParse({}).success)
    );
    assert.ok(executableReadOperations.length > 0, "the canonical registry has defaultable read-only operations");
    await withControlApiCredential(CREDENTIAL, async () => {
        for (const mapping of executableReadOperations) {
            const mcpResult = await mcpToolCall(client, mapping.mcpName, {});
            assert.notEqual(mcpResult?.isError, true, mapping.mcpName + " MCP handler execution succeeds: " + JSON.stringify(mcpResult));
            assert.ok(isOperationZodType(mapping.command.output), mapping.mcpName + " declares its canonical output contract");
            const expected = normalizeOperationObservationTimes(
                comparableOperationResult(mapping.mcpName, canonicalMcpOutput(mcpResult, mapping.command.output))
            );

            const cliOutput = await runIncurCli(cli, [...mapping.cliPath, "--json"]);
            const cliEnvelope = JSON.parse(cliOutput) as {
                readonly data?: unknown;
            };
            assert.deepEqual(
                normalizeOperationObservationTimes(comparableOperationResult(mapping.mcpName, cliEnvelope.data ?? cliEnvelope)),
                expected,
                mapping.mcpName + " CLI executes the same canonical handler result"
            );

            const pathItem = specification.paths?.[mapping.httpPath];
            assert.ok(pathItem, mapping.mcpName + " is present in generated OpenAPI");
            const methods = Object.keys(pathItem).filter((method) => ["delete", "get", "patch", "post"].includes(method));
            assert.equal(methods.length, 1, mapping.mcpName + " has one generated HTTP method");
            const method = methods[0]!;
            assert.ok(["get", "post"].includes(method), mapping.mcpName + " uses a generated read-only HTTP method");
            const requestPath = CONTROL_API_OPERATIONS_PATH + mapping.httpPath;
            const gatewayRequest = makeRequest(method.toUpperCase(), requestPath, method === "get" ? undefined : {});
            Object.assign(gatewayRequest.headers, {
                authorization: "Bearer operation-parity-test-token",
                "x-autodev-actor": "operation-parity-operator"
            });
            const gatewayResponse = responseRecorder();
            const handled = await didHandleControlApiRequest(gatewayRequest, gatewayResponse, requestPath, {
                repositoryRoot: REPOSITORY_ROOT,
                codexHome,
                operationsCliFactory: () => cli
            });
            assert.equal(handled, true, mapping.mcpName + " is served by the authenticated Control API gateway");
            assert.equal(
                gatewayResponse.statusCode,
                200,
                mapping.mcpName + " authenticated HTTP handler execution succeeds: " + gatewayResponse.body
            );
            const gatewayResult = responseBody(gatewayResponse);
            assert.ok(gatewayResult, mapping.mcpName + " gateway returns its JSON result");
            assert.deepEqual(
                normalizeOperationObservationTimes(comparableOperationResult(mapping.mcpName, gatewayResult.data)),
                expected,
                mapping.mcpName + " authenticated HTTP returns the same canonical handler result"
            );
        }
    });
});

test("Playtesting run lifecycle and review handlers execute with parity across CLI, MCP, and authenticated HTTP", async (t) => {
    const workspaceId = "owner/game";
    const batchId = "batch-operation-parity";
    const assignmentId = "visual-assignment-parity";
    const episodeId = playtestVisualEpisodeRecordId(batchId, assignmentId);
    const fixedTime = "2026-10-17T12:00:00.000Z";
    const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-playtest-operation-parity-"));
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    t.after(() => {
        if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousCodexHome;
        rmSync(codexHome, { recursive: true, force: true });
    });

    const visualBatch = visualBatchRecord({
        workspaceId,
        batchId,
        assignmentIds: [assignmentId],
        areasOfFocus: "Inspect race setup choices."
    });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr0sAAAAASUVORK5CYII=", "base64");
    const artifactsRoot = path.join(codexHome, "playtesting", "artifacts");
    mkdirSync(artifactsRoot, { recursive: true });
    const artifacts = new PlaytestArtifactStore({
        rootDirectory: artifactsRoot,
        workspaceId
    });
    const frameReference = artifacts.writeArtifact({
        artifactId: "frame-operation-parity",
        mediaType: "image/png",
        bytes: png
    }).reference;
    const traceReference = artifacts.writeWindow({
        artifactId: "trace-operation-parity",
        entries: [
            {
                step: 0,
                phaseId: "race-setup",
                revisionBefore: 0,
                revisionAfter: 1,
                observationVisibility: "visual-only",
                visibleObservation: {
                    capturedAt: fixedTime,
                    viewport: {
                        width: 1280,
                        height: 720,
                        deviceScaleFactor: 1
                    },
                    privacyState: "clear",
                    controls: [
                        {
                            controlId: "btn-stage",
                            role: "button",
                            name: "Stage 1",
                            bounds: { x: 20, y: 20, width: 120, height: 40 },
                            enabled: true,
                            focused: false
                        }
                    ],
                    warnings: [],
                    phase: "race-setup",
                    progress: null
                },
                legalActionIds: ["btn-stage"],
                selectedActionId: "btn-stage",
                preActionPrediction: {
                    intention: "Inspect the visible stage choice.",
                    predictedVisibleEffect: "The stage choice remains visible.",
                    reasonCode: "explore"
                },
                authoritativeOutcome: {
                    status: "dispatched",
                    actionKind: "activate-control",
                    observationId: "observation-operation-parity",
                    actionDetail: { controlId: "btn-stage" },
                    dispatchedAt: "2026-10-17T12:00:02.000Z",
                    receiptAt: "2026-10-17T12:00:02.001Z",
                    refusalReason: null
                },
                events: [],
                frameRefs: [
                    {
                        kind: "frame",
                        id: frameReference.artifactId,
                        step: 0,
                        frameIndex: 0
                    }
                ]
            }
        ]
    }).reference;
    const episode = visualEpisodeRecord({
        workspaceId,
        batchId,
        assignmentId,
        overrides: {
            trace: { kind: "replay-segment", id: traceReference.artifactId },
            frames: [{ kind: "frame", id: frameReference.artifactId, step: 0, frameIndex: 0 }]
        }
    });

    let activeOperation = "";
    let latestDiscoveryReview: unknown = null;
    const repository = {
        getEpisode: async () => episode,
        getBatch: async () => visualBatch,
        getLatestDiscoveryReviewForEpisode: async () => latestDiscoveryReview,
        insertDiscoveryReview: async (review: unknown) => {
            latestDiscoveryReview = review;
        },
        listEpisodes: async () => ({
            rows: [episode],
            total: 1,
            nextCursor: null
        }),
        listFindings: async () => ({ rows: [], total: 0, nextCursor: null })
    } as unknown as PlaytestingRepositoryOps;

    const runReceipt = {
        batchId: "batch-started-operation-parity",
        assignmentCount: 1,
        assignmentIds: [assignmentId],
        sessions: [{ assignmentId, episodeId: "episode-started-operation-parity" }],
        createdAt: fixedTime,
        status: "running"
    };
    let activeRole = "root";
    let activeSurface = "";
    const executionSurfaces = new Map<string, Set<string>>();
    const markExecution = (): void => {
        if (!activeOperation || !activeSurface) return;
        const surfaces = executionSurfaces.get(activeOperation) ?? new Set<string>();
        surfaces.add(activeSurface);
        executionSurfaces.set(activeOperation, surfaces);
    };
    const sessionProvider = {
        current: async (): Promise<PlaytestMcpSession> => {
            markExecution();
            return {
                workspaceId,
                role: activeRole,
                actor: "operation-parity-operator",
                taskId: "task-operation-parity",
                runId: "run-operation-parity",
                repositoryRoot: REPOSITORY_ROOT,
                ...(activeRole === PLAYTESTS_ANALYST_ROLE && {
                    analysisId: "analysis-operation-parity",
                    selectedEpisodeIds: [episodeId]
                })
            };
        }
    };
    const playtestRunControl = {
        getCapabilities: async () => ({
            workspaceId,
            workspaceEnabled: true,
            workspaceCatalog: "valid"
        }),
        listActiveRuns: async () => [],
        startRun: async () => runReceipt,
        lookupRunByRequest: async (_session: unknown, _workspaceId: string, requestId: string) => ({
            requestId,
            state: "accepted",
            batchId: runReceipt.batchId,
            assignmentCount: runReceipt.assignmentCount,
            assignmentIds: runReceipt.assignmentIds,
            sessions: runReceipt.sessions,
            createdAt: fixedTime,
            status: "running"
        }),
        waitForRun: async (_session: unknown, _workspaceId: string, requestedBatchId: string) => ({
            batchId: requestedBatchId,
            status: "running",
            cancellationReason: null,
            result: null,
            error: null
        }),
        cancelRun: async (_session: unknown, _workspaceId: string, requestedBatchId: string) => ({
            batchId: requestedBatchId,
            cancellationRequested: true
        })
    } as unknown as PlaytestRunControl;

    const previousEnvironment = {
        role: process.env.AUTODEV_AGENT_ROLE,
        workspace: process.env.AUTODEV_MCP_WORKSPACE,
        repoRoot: process.env.AUTODEV_INTERNAL_REPO_ROOT,
        coordinatorSession: process.env.AUTODEV_XACPX_COORDINATOR_SESSION
    };
    const environment = {
        ...process.env,
        CODEX_HOME: codexHome,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-playtest-operation-parity"
    };
    const cli = createAutoDevelopmentCli({
        fullDiagnosticsAccess: true,
        operatorActor: "operation-parity-operator",
        environment,
        diagnostics: async (query) => diagnosticsResult(query),
        evaluationRepository: {
            listEvaluations: async () => ({ results: [], total: 0 })
        },
        playtestingOptions: {
            sessionProvider,
            playtestRunControl,
            playtestRepository: repository
        }
    });
    const restoredEnvironment = {
        AUTODEV_AGENT_ROLE: previousEnvironment.role,
        AUTODEV_MCP_WORKSPACE: previousEnvironment.workspace,
        AUTODEV_INTERNAL_REPO_ROOT: previousEnvironment.repoRoot,
        AUTODEV_XACPX_COORDINATOR_SESSION: previousEnvironment.coordinatorSession
    };
    t.after(() => {
        for (const [name, value] of Object.entries(restoredEnvironment)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });

    const client = await connectMcp(cli);
    const openApiResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(openApiResponse.status, 200);
    const specification = (await openApiResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
    };
    activeRole = PLAYTESTS_ANALYST_ROLE;
    activeSurface = "fixture";
    const preparedPacketResult = await mcpToolCall(client, "playtest.prepareReview", { episodeIds: [episodeId] });
    assert.notEqual(preparedPacketResult?.isError, true, "the visual fixture prepares a discovery packet");
    const prepared = objectResult(preparedPacketResult);
    const preparedPacket = prepared.packet as Record<string, unknown>;
    const preparedArtifact = prepared.packetArtifact as Record<string, unknown>;
    assert.equal(typeof preparedPacket.packetId, "string");
    assert.equal(typeof preparedArtifact.artifactId, "string");
    assert.equal(typeof preparedArtifact.sha256, "string");
    activeOperation = "";
    activeSurface = "";

    const frameEvidence = [
        {
            kind: "frame",
            id: frameReference.artifactId,
            step: 0,
            frameIndex: 0
        }
    ];
    const discoverySubmission = {
        episodeIds: [episodeId],
        packetId: preparedPacket.packetId,
        packetArtifactId: preparedArtifact.artifactId,
        packetSha256: preparedArtifact.sha256,
        chronologicalSummary: "The visible race setup displayed a stage selection that remained on screen.",
        observations: [
            {
                hypothesisId: "observation-operation-parity",
                status: "hypothesis",
                text: "The race setup displayed a selectable Stage 1 button.",
                evidenceRefs: frameEvidence
            }
        ],
        interpretations: [
            {
                hypothesisId: "interpretation-operation-parity",
                status: "not-observed",
                text: "The selected stage did not visibly advance to the race.",
                evidenceRefs: frameEvidence
            }
        ],
        alternativeExplanations: [],
        crossSessionContext: [],
        experiments: []
    };
    const operationInputs: Readonly<Record<string, Record<string, unknown>>> = {
        "playtest.run": {
            launchRequest: visualLaunchRequest({ workspaceId, requestId: "operation-parity-run", capabilityRevision: "d".repeat(64) })
        },
        "playtest.lookupRequest": { requestId: "operation-parity-request" },
        "playtest.wait": { batchId: runReceipt.batchId, waitMs: 0 },
        "playtest.cancel": { batchId: runReceipt.batchId },
        "playtest.readEpisode": { episodeId },
        "playtest.readWindow": {
            episodeId,
            artifactId: traceReference.artifactId,
            fromStep: 0,
            toStep: 0
        },
        "playtest.prepareReview": { episodeIds: [episodeId] },
        "playtest.submitDiscoveryReview": discoverySubmission
    };
    assert.deepEqual(
        Object.keys(operationInputs).sort(TOOL_NAME_COLLATOR.compare),
        [...EXECUTION_PARITY_FIXTURE_GROUPS["playtesting lifecycle"]!].sort(TOOL_NAME_COLLATOR.compare),
        "Playtesting lifecycle fixtures match their inventory group"
    );
    const structuredInputOperations = new Set(["playtest.run", "playtest.submitDiscoveryReview"]);
    const cliConfigPath = path.join(codexHome, "playtesting-operation-parity-config.json");
    const cliArgumentsFor = (input: Record<string, unknown>): string[] =>
        Object.entries(input).flatMap(([name, value]) => {
            const option = "--" + name.replaceAll(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase());
            if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
                return value.flatMap((entry) => [option, entry]);
            }
            return [option, typeof value === "string" ? value : JSON.stringify(value)];
        });
    const cliArgumentsForOperation = (mapping: CanonicalOperationMapping, input: Record<string, unknown>): string[] => {
        if (!structuredInputOperations.has(mapping.mcpName)) return cliArgumentsFor(input);
        let config: Record<string, unknown> = { options: input };
        for (const command of [...mapping.cliPath].reverse()) {
            config = { commands: { [command]: config } };
        }
        writeFileSync(cliConfigPath, JSON.stringify(config), "utf8");
        return ["--config", cliConfigPath];
    };
    const callAuthenticatedHttp = async (mapping: CanonicalOperationMapping, input: Record<string, unknown>) => {
        const pathItem = specification.paths?.[mapping.httpPath];
        assert.ok(pathItem, mapping.mcpName + " has a generated OpenAPI operation");
        const methods = Object.keys(pathItem).filter((method) => ["delete", "get", "patch", "post"].includes(method));
        assert.equal(methods.length, 1, mapping.mcpName + " has one generated HTTP method");
        const method = methods[0]!;
        const isQueryMethod = method === "get" || method === "delete";
        const query = new URLSearchParams(
            Object.fromEntries(Object.entries(input).map(([name, value]) => [name, typeof value === "string" ? value : JSON.stringify(value)]))
        ).toString();
        const requestPath = CONTROL_API_OPERATIONS_PATH + mapping.httpPath;
        const requestUrl = requestPath + (isQueryMethod && query.length > 0 ? "?" + query : "");
        const gatewayRequest = makeRequest(method.toUpperCase(), requestUrl, isQueryMethod ? undefined : input);
        Object.assign(gatewayRequest.headers, {
            authorization: "Bearer operation-parity-test-token",
            "x-autodev-actor": "operation-parity-operator"
        });
        const gatewayResponse = responseRecorder();
        const handled = await didHandleControlApiRequest(gatewayRequest, gatewayResponse, requestPath, {
            repositoryRoot: REPOSITORY_ROOT,
            codexHome,
            operationsCliFactory: () => cli
        });
        assert.equal(handled, true, mapping.mcpName + " is served by the authenticated gateway");
        return {
            status: gatewayResponse.statusCode,
            body: responseBody(gatewayResponse)
        };
    };

    const executionMappings = canonicalOperationMappings(cli).filter((mapping) => Object.hasOwn(operationInputs, mapping.mcpName));
    assert.deepEqual(
        executionMappings.map((mapping) => mapping.mcpName).sort(TOOL_NAME_COLLATOR.compare),
        Object.keys(operationInputs).sort(TOOL_NAME_COLLATOR.compare),
        "every lifecycle parity fixture names one canonical MCP operation"
    );
    const deferredReadMappings = new Set(["playtest.readEpisode", "playtest.readWindow"]);
    const executionOrder = [...executionMappings].sort(
        (left, right) => Number(deferredReadMappings.has(left.mcpName)) - Number(deferredReadMappings.has(right.mcpName))
    );
    await withControlApiCredential(CREDENTIAL, async () => {
        for (const mapping of executionOrder) {
            const input = operationInputs[mapping.mcpName];
            assert.ok(input, mapping.mcpName + " has a canonical execution fixture");
            activeOperation = mapping.mcpName;
            activeRole = PLAYTEST_ANALYST_OPERATIONS.has(mapping.mcpName) ? PLAYTESTS_ANALYST_ROLE : "root";

            activeSurface = "MCP";
            const mcpResult = await mcpToolCall(client, mapping.mcpName, input);
            assert.notEqual(mcpResult?.isError, true, mapping.mcpName + " MCP handler execution succeeds: " + JSON.stringify(mcpResult));
            const expected = normalizeOperationObservationTimes(comparableOperationResult(mapping.mcpName, objectResult(mcpResult)));

            activeSurface = "CLI";
            const cliResult = await runIncurCliWithExit(cli, [...mapping.cliPath, ...cliArgumentsForOperation(mapping, input), "--json"]);
            const cliEnvelope = JSON.parse(cliResult.output) as {
                readonly data?: unknown;
            };
            assert.deepEqual(
                normalizeOperationObservationTimes(comparableOperationResult(mapping.mcpName, cliEnvelope.data ?? cliEnvelope)),
                expected,
                mapping.mcpName + " CLI returns the same canonical handler result"
            );

            activeSurface = "HTTP";
            const httpResult = await callAuthenticatedHttp(mapping, input);
            assert.equal(
                httpResult.status,
                200,
                mapping.mcpName + " authenticated HTTP handler execution succeeds: " + JSON.stringify(httpResult.body)
            );
            assert.ok(isRecord(httpResult.body), mapping.mcpName + " gateway returns its JSON result");
            assert.deepEqual(
                normalizeOperationObservationTimes(comparableOperationResult(mapping.mcpName, httpResult.body.data)),
                expected,
                mapping.mcpName + " authenticated HTTP returns the same canonical handler result"
            );
            assert.deepEqual(
                [...(executionSurfaces.get(mapping.mcpName) ?? [])].toSorted(TOOL_NAME_COLLATOR.compare),
                ["CLI", "HTTP", "MCP"],
                mapping.mcpName + " executes on CLI, MCP, and authenticated HTTP"
            );
        }
    });
});

test("workspace catalog writes preserve CLI and MCP parity while authenticated DELETE parses generated query input", async (t) => {
    const temporaryRoots: string[] = [];
    t.after(() => {
        for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
    });

    const createFixture = async () => {
        const workspaceRoot = mkdtempSync(path.join(tmpdir(), "autodev-workspace-write-parity-"));
        const codexHome = mkdtempSync(path.join(tmpdir(), "autodev-workspace-write-home-"));
        temporaryRoots.push(workspaceRoot, codexHome);
        const cli = createAutoDevelopmentCli({
            operatorActor: "operation-parity-operator",
            environment: {
                ...process.env,
                CODEX_HOME: codexHome,
                AUTODEV_AGENT_ROLE: "orchestrator",
                AUTODEV_MCP_WORKSPACE: workspaceRoot,
                AUTODEV_INTERNAL_REPO_ROOT: workspaceRoot,
                AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-workspace-write-parity"
            }
        });
        const client = await connectMcp(cli);
        const mappings = canonicalOperationMappings(cli);
        const upsert = mappings.find((mapping) => mapping.mcpName === CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME);
        const remove = mappings.find((mapping) => mapping.mcpName === CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME);
        const update = mappings.find((mapping) => mapping.mcpName === "update-workspace-catalog-entry");
        assert.ok(upsert, "the canonical registry includes workspace catalog upsert");
        assert.ok(remove, "the canonical registry includes workspace catalog removal");
        assert.ok(update, "the canonical registry includes workspace catalog update");
        return { cli, client, workspaceRoot, codexHome, upsert, remove, update };
    };

    const callGateway = async (
        fixture: Awaited<ReturnType<typeof createFixture>>,
        mapping: CanonicalOperationMapping,
        input: Record<string, unknown>,
        actor: string
    ) => {
        const openApiResponse = await fixture.cli.fetch(new Request("http://autodev.test/openapi.json"));
        assert.equal(openApiResponse.status, 200);
        const specification = (await openApiResponse.json()) as {
            readonly paths?: Record<string, Record<string, unknown>>;
        };
        const pathItem = specification.paths?.[mapping.httpPath];
        assert.ok(pathItem, mapping.mcpName + " has a generated OpenAPI operation");
        const methods = Object.keys(pathItem).filter((method) => ["delete", "get", "patch", "post"].includes(method));
        assert.equal(methods.length, 1, mapping.mcpName + " has one generated HTTP method");
        const method = methods[0]!;
        const operation = pathItem[method];
        assert.ok(isRecord(operation), mapping.mcpName + " has an OpenAPI operation definition");
        const isQueryMethod = !isRecord(operation.requestBody);
        if (mapping.mcpName === CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME) {
            assert.equal(method, "delete", "workspace catalog removal keeps its generated DELETE method");
            assert.equal(Object.hasOwn(operation, "requestBody"), false, "DELETE input remains in the generated query string");
            const parameters = Array.isArray(operation.parameters) ? operation.parameters : [];
            assert.deepEqual(
                parameters
                    .map((parameter) => (isRecord(parameter) ? String(parameter.name) + ":" + String(parameter.in) : "invalid"))
                    .toSorted(TOOL_NAME_COLLATOR.compare),
                ["expectedRevision:query", "workspaceId:query"],
                "OpenAPI declares all removal inputs as DELETE query parameters"
            );
        }
        const query = new URLSearchParams(
            Object.fromEntries(
                Object.entries(input).map(([name, value]) => [name, typeof value === "string" ? value : (JSON.stringify(value) ?? "null")])
            )
        ).toString();
        const requestPath = CONTROL_API_OPERATIONS_PATH + mapping.httpPath;
        const requestUrl = requestPath + (isQueryMethod && query.length > 0 ? "?" + query : "");
        const gatewayRequest = makeRequest(method.toUpperCase(), requestUrl, isQueryMethod ? undefined : input);
        Object.assign(gatewayRequest.headers, {
            authorization: "Bearer operation-parity-test-token",
            "x-autodev-actor": actor
        });
        const gatewayResponse = responseRecorder();
        const handled = await didHandleControlApiRequest(gatewayRequest, gatewayResponse, requestPath, {
            repositoryRoot: fixture.workspaceRoot,
            codexHome: fixture.codexHome,
            operationsCliFactory: () => fixture.cli
        });
        assert.equal(handled, true, mapping.mcpName + " is served by the Control API gateway");
        return {
            status: gatewayResponse.statusCode,
            body: responseBody(gatewayResponse),
            method,
            requestUrl
        };
    };

    const comparable = (name: string, value: unknown) => normalizeOperationObservationTimes(comparableOperationResult(name, value));

    const upsertInput = {
        expectedRevision: null,
        entry: { id: "owner/parity" }
    };

    const upsertMcpFixture = await createFixture();
    const upsertMcpResult = await mcpToolCall(upsertMcpFixture.client, CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, upsertInput);
    assert.notEqual(upsertMcpResult?.isError, true, "MCP executes the canonical workspace catalog upsert");
    const expectedUpsert = comparable(CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, objectResult(upsertMcpResult));

    const upsertHttpFixture = await createFixture();
    await withControlApiCredential(CREDENTIAL, async () => {
        const response = await callGateway(upsertHttpFixture, upsertHttpFixture.upsert, upsertInput, "operation-parity-operator");
        assert.equal(response.status, 200, "an authenticated operator can upsert a workspace catalog entry");
        assert.ok(response.body);
        assert.deepEqual(
            comparable(CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, response.body.data),
            expectedUpsert,
            "authenticated HTTP returns the same canonical upsert result as MCP"
        );
    });

    const upsertCliFixture = await createFixture();
    const upsertCliConfig = upsertCliFixture.upsert.cliPath.reduceRight<Record<string, unknown>>(
        (commandConfig, commandName) => ({ commands: { [commandName]: commandConfig } }),
        { options: upsertInput }
    );
    const upsertCliConfigPath = path.join(upsertCliFixture.workspaceRoot, "workspace-catalog-cli-config.json");
    writeFileSync(upsertCliConfigPath, JSON.stringify(upsertCliConfig), { mode: 0o600 });
    const upsertCliOutput = await runIncurCli(upsertCliFixture.cli, [...upsertCliFixture.upsert.cliPath, "--config", upsertCliConfigPath, "--json"]);
    const upsertCliEnvelope = JSON.parse(upsertCliOutput) as { readonly data?: unknown };
    assert.deepEqual(
        comparable(CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, upsertCliEnvelope.data ?? upsertCliEnvelope),
        expectedUpsert,
        "CLI executes the same canonical workspace catalog upsert through Incur's JSON config input"
    );

    const upsertViewerFixture = await createFixture();
    await withControlApiCredential(CREDENTIAL, async () => {
        const response = await callGateway(upsertViewerFixture, upsertViewerFixture.upsert, upsertInput, "operation-parity-viewer");
        assert.equal(response.status, 403, "the authenticated gateway rejects workspace catalog upsert from a viewer");
    });

    const removeInputs: Array<{
        fixture: Awaited<ReturnType<typeof createFixture>>;
        expected: unknown;
    }> = [];
    for (const label of ["cli", "mcp", "http"]) {
        const fixture = await createFixture();
        const seed = await mcpToolCall(fixture.client, CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, upsertInput);
        assert.notEqual(seed?.isError, true, "MCP seeds the workspace catalog through its canonical upsert operation");
        const seededWorkspace = objectResult(seed);
        assert.equal(typeof seededWorkspace.revision, "string");
        const expectedRevision = seededWorkspace.revision as string;
        const input = { workspaceId: "owner/parity", expectedRevision };
        let observed: unknown;

        if (label === "cli") {
            const output = await runIncurCli(fixture.cli, [
                ...fixture.remove.cliPath,
                "--workspace-id",
                input.workspaceId,
                "--expected-revision",
                input.expectedRevision,
                "--json"
            ]);
            const envelope = JSON.parse(output) as { readonly data?: unknown };
            observed = envelope.data ?? envelope;
        } else if (label === "mcp") {
            const result = await mcpToolCall(fixture.client, CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME, input);
            assert.notEqual(result?.isError, true, "MCP executes the canonical workspace catalog removal");
            observed = objectResult(result);
        } else {
            await withControlApiCredential(CREDENTIAL, async () => {
                const response = await callGateway(fixture, fixture.remove, input, "operation-parity-operator");
                assert.equal(
                    response.status,
                    200,
                    "an authenticated operator can remove a workspace catalog entry: " +
                        JSON.stringify({
                            body: response.body,
                            method: response.method,
                            requestUrl: response.requestUrl
                        })
                );
                assert.ok(response.body);
                observed = response.body.data;
            });
        }

        removeInputs.push({
            fixture,
            expected: comparable(CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME, observed)
        });
    }
    assert.deepEqual(removeInputs[1]?.expected, removeInputs[0]?.expected, "MCP removal matches CLI execution");
    assert.deepEqual(removeInputs[2]?.expected, removeInputs[0]?.expected, "authenticated HTTP removal matches CLI execution");

    const removeViewerFixture = await createFixture();
    const removeSeed = await mcpToolCall(removeViewerFixture.client, CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, upsertInput);
    assert.notEqual(removeSeed?.isError, true);
    const removeSeedResult = objectResult(removeSeed);
    assert.equal(typeof removeSeedResult.revision, "string");
    await withControlApiCredential(CREDENTIAL, async () => {
        const response = await callGateway(
            removeViewerFixture,
            removeViewerFixture.remove,
            {
                workspaceId: "owner/parity",
                expectedRevision: removeSeedResult.revision as string
            },
            "operation-parity-viewer"
        );
        assert.equal(response.status, 403, "the authenticated gateway rejects workspace catalog removal from a viewer");
    });

    const updateInputs: Array<{ readonly expected: unknown }> = [];
    for (const label of ["cli", "mcp", "http"]) {
        const fixture = await createFixture();
        const seed = await mcpToolCall(fixture.client, CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, upsertInput);
        assert.notEqual(seed?.isError, true, "MCP seeds the workspace catalog before updating its canonical configuration");
        const seededWorkspace = objectResult(seed);
        assert.equal(typeof seededWorkspace.revision, "string");
        // A CLI instance targets an isolated repository, but all three
        // interfaces deliberately share this process's bounded audit ring.
        // Snapshot the catalog history after the fixture's successful seed.
        const priorHistory = historyForResource(WORKSPACE_CATALOG_AUDIT_RESOURCE);
        const input = {
            workspaceId: "owner/parity",
            expectedRevision: seededWorkspace.revision as string,
            enabled: false
        };
        let observed: unknown;

        if (label === "cli") {
            const output = await runIncurCli(fixture.cli, [
                ...fixture.update.cliPath,
                "--workspace-id",
                input.workspaceId,
                "--expected-revision",
                input.expectedRevision,
                "--enabled",
                "false",
                "--json"
            ]);
            const envelope = JSON.parse(output) as { readonly data?: unknown };
            observed = envelope.data ?? envelope;
        } else if (label === "mcp") {
            const result = await mcpToolCall(fixture.client, "update-workspace-catalog-entry", input);
            assert.notEqual(result?.isError, true, "MCP executes the canonical workspace catalog update");
            observed = objectResult(result);
        } else {
            await withControlApiCredential(CREDENTIAL, async () => {
                const response = await callGateway(fixture, fixture.update, input, "operation-parity-operator");
                assert.equal(response.status, 200, "an authenticated operator can update a workspace catalog entry");
                assert.ok(response.body);
                observed = response.body.data;
            });
        }
        const patch = controlApiWorkspacePatchResponseSchema.parse(observed);
        const { history, status } = patch.reconciliation;
        assert.ok(status.lastApplyAt, label + " reports the successful application timestamp");
        assert.deepEqual(
            history,
            trimOperationHistory([
                {
                    action: "update_workspace_catalog_entry",
                    actor: "operation-parity-operator",
                    resource: "/control/workspaces/owner/parity",
                    outcome: "ok",
                    reason: null,
                    timestamp: status.lastApplyAt,
                    changes: { desiredGeneration: null, observedGeneration: null, restartRequired: false }
                },
                ...priorHistory
            ]),
            label + " prepends exactly its successful update to the existing bounded catalog history"
        );
        updateInputs.push({
            expected: comparable("update-workspace-catalog-entry", {
                ...patch,
                reconciliation: { status, history: history.slice(0, 1) }
            })
        });
    }
    assert.deepEqual(updateInputs[1]?.expected, updateInputs[0]?.expected, "MCP workspace catalog update matches CLI execution");
    assert.deepEqual(updateInputs[2]?.expected, updateInputs[0]?.expected, "authenticated HTTP workspace catalog update matches CLI execution");
});

function assertReadWindowInputContract(canonicalInput: Record<string, unknown>, options: unknown): void {
    const properties: unknown = canonicalInput.properties;
    assert.ok(isRecord(properties), "playtest.readWindow has a generated input property schema");
    for (const name of ["fromStep", "toStep"] as const) {
        const propertySchema: unknown = properties[name];
        assert.ok(isRecord(propertySchema), "playtest.readWindow " + name + " is in the generated input schema");
        assert.equal(propertySchema.type, "integer", "playtest.readWindow " + name + " keeps its integer JSON Schema type");
        assert.equal(propertySchema.minimum, 0, "playtest.readWindow " + name + " keeps its non-negative range");
        assert.equal(propertySchema.maximum, Number.MAX_SAFE_INTEGER, "playtest.readWindow " + name + " keeps the safe-integer JSON Schema maximum");
    }
    assert.ok(isOperationZodObject(options), "playtest.readWindow has a canonical options schema");
    const requiredWindowInput = {
        episodeId: "episode-schema-parity",
        artifactId: "trace-schema-parity",
        fromStep: "0",
        toStep: "1"
    };
    assert.equal(
        options.safeParse(requiredWindowInput).success,
        true,
        "playtest.readWindow accepts numeric query and argv strings through its canonical Zod schema"
    );
    for (const name of ["fromStep", "toStep"] as const) {
        assert.equal(
            options.safeParse({ ...requiredWindowInput, [name]: "" }).success,
            false,
            "playtest.readWindow rejects an empty " + name + " instead of coercing it to zero"
        );
    }
}

async function assertReadWindowRejectsBlankSteps(
    cli: ReturnType<typeof createAutoDevelopmentCli>,
    client: McpTestClient,
    mapping: CanonicalOperationMapping,
    method: string,
    handlerExecutions: string[]
): Promise<void> {
    for (const invalidField of ["fromStep", "toStep"] as const) {
        const blankInput = {
            episodeId: "episode-blank-window-step",
            artifactId: "trace-blank-window-step",
            fromStep: invalidField === "fromStep" ? "" : "0",
            toStep: invalidField === "toStep" ? "" : "0"
        };
        const blankCliResult = await runIncurCliWithExit(cli, [
            ...mapping.cliPath,
            "--episode-id",
            blankInput.episodeId,
            "--artifact-id",
            blankInput.artifactId,
            "--from-step",
            blankInput.fromStep,
            "--to-step",
            blankInput.toStep,
            "--json"
        ]);
        assert.notEqual(blankCliResult.exitCode, 0, "playtest.readWindow CLI rejects empty " + invalidField);
        assert.equal(handlerExecutions.length, 0, "playtest.readWindow CLI rejects empty " + invalidField + " before execution");

        const blankMcpResult = await mcpToolCall(client, mapping.mcpName, blankInput);
        assert.equal(blankMcpResult?.isError, true, "playtest.readWindow MCP rejects empty " + invalidField);
        assert.equal(handlerExecutions.length, 0, "playtest.readWindow MCP rejects empty " + invalidField + " before execution");

        const blankHttpResponse = await cli.fetch(createOperationRequest(mapping.httpPath, method, blankInput));
        assert.equal(blankHttpResponse.status, 400, "playtest.readWindow HTTP rejects empty " + invalidField);
        assert.equal(handlerExecutions.length, 0, "playtest.readWindow HTTP rejects empty " + invalidField + " before execution");
    }
}

test("conversation-scoped goals mount only with trusted context and share CLI, MCP, and OpenAPI inventory", async () => {
    const goalToolNames = new Set<string>(WORKSPACE_GOAL_TOOL_NAMES);
    const contextlessCli = createAutoDevelopmentCli();
    const contextlessGoals = canonicalOperationMappings(contextlessCli).filter((mapping) => goalToolNames.has(mapping.mcpName));
    assert.deepEqual(contextlessGoals, [], "the contextless CLI and generic HTTP factory omit conversation-bound goal operations");

    const contextlessOpenApiResponse = await contextlessCli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(contextlessOpenApiResponse.status, 200);
    const contextlessOpenApi = (await contextlessOpenApiResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
    };
    assert.equal(
        Object.keys(contextlessOpenApi.paths ?? {}).some((openApiPath) => openApiPath.startsWith("/workspace-goals/")),
        false,
        "generic HTTP/OpenAPI omits goal commands until trusted conversation context is available"
    );

    const contextFreeControlCli = createAutoDevelopmentControlCli({ environment: {} });
    assert.deepEqual(
        canonicalOperationMappings(contextFreeControlCli).filter((mapping) => goalToolNames.has(mapping.mcpName)),
        [],
        "the context-free Control API MCP inventory omits conversation-bound goal operations"
    );
    const contextFreeControlOpenApiResponse = await contextFreeControlCli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(contextFreeControlOpenApiResponse.status, 200);
    const contextFreeControlOpenApi = (await contextFreeControlOpenApiResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
    };
    assert.equal(
        Object.keys(contextFreeControlOpenApi.paths ?? {}).some((openApiPath) => openApiPath.startsWith("/workspace-goals/")),
        false,
        "the context-free Control API omits conversation-bound goal operations from HTTP/OpenAPI"
    );

    const workspaceGoals: WorkspaceGoalOperationsContext = {
        role: "orchestrator",
        control: {} as WorkspaceGoalOperationsContext["control"],
        conversationKey: () => "trusted-goal-surface-fixture"
    };
    const contextfulCli = createAutoDevelopmentCli({ workspaceGoals });
    const contextfulGoals = canonicalOperationMappings(contextfulCli).filter((mapping) => goalToolNames.has(mapping.mcpName));
    assert.deepEqual(
        contextfulGoals.map((mapping) => mapping.mcpName).sort(TOOL_NAME_COLLATOR.compare),
        [...EXECUTION_PARITY_FIXTURE_GROUPS["workspace goals"]!].sort(TOOL_NAME_COLLATOR.compare),
        "the contextful CLI registers all five canonical goal operations as MCP tools"
    );

    const contextfulOpenApiResponse = await contextfulCli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(contextfulOpenApiResponse.status, 200);
    const contextfulOpenApi = (await contextfulOpenApiResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
    };
    const contextfulHttpPaths = new Set(Object.keys(contextfulOpenApi.paths ?? {}));
    for (const mapping of contextfulGoals) {
        assert.ok(mapping.cliPath.length > 1, mapping.mcpName + " is mounted under the workspace-goals CLI group");
        assert.ok(contextfulHttpPaths.has(mapping.httpPath), mapping.mcpName + " is generated in OpenAPI from the same command");
        assert.equal(typeof mapping.mcpTool.inputSchema, "object", mapping.mcpName + " exposes its canonical MCP input schema");
    }

    const client = await connectMcp(contextfulCli);
    await assertCanonicalOperationSurface(contextfulCli, client);
});

test("every canonical operation has an execution parity fixture or an explicit context boundary", () => {
    const environment = {
        ...process.env,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-execution-parity-inventory"
    };
    const operationContext = {
        operatorActor: "execution-parity-inventory-operator",
        environment
    };
    const contextlessCli = createAutoDevelopmentCli(operationContext);
    const contextlessMappings = canonicalOperationMappings(contextlessCli);
    const goalToolNames = new Set<string>(WORKSPACE_GOAL_TOOL_NAMES);
    const operationNamesForCli = (cli: ReturnType<typeof createAutoDevelopmentCli>): string[] => {
        const mcpNamesByCliPath = new Map(canonicalOperationMappings(cli).map((mapping) => [mapping.cliPath.join("/"), mapping.mcpName]));
        return canonicalHttpOperationMappings(cli).map((mapping) => mcpNamesByCliPath.get(mapping.cliPath.join("/")) ?? mapping.cliPath.join("."));
    };
    const workspaceGoals: WorkspaceGoalOperationsContext = {
        role: "orchestrator",
        control: {} as WorkspaceGoalOperationsContext["control"],
        conversationKey: () => "trusted-goal-parity-inventory"
    };
    const contextfulCli = createAutoDevelopmentCli({ ...operationContext, workspaceGoals });
    const contextlessNames = new Set(operationNamesForCli(contextlessCli));
    const controlApiCli = createAutoDevelopmentControlCli({ ...operationContext, hostAdminMcp: true });
    const hostHttpMappings = canonicalHttpOperationMappings(controlApiCli).filter((mapping) => mapping.cliPath[0] === "host");
    const hostMcpMappings = canonicalOperationMappings(controlApiCli).filter((mapping) => mapping.cliPath[0] === "host");
    assert.deepEqual(
        hostMcpMappings.map((mapping) => mapping.cliPath.join("/")).sort(TOOL_NAME_COLLATOR.compare),
        hostHttpMappings.map((mapping) => mapping.cliPath.join("/")).sort(TOOL_NAME_COLLATOR.compare),
        "host-admin parity coverage includes every canonical HTTP operation in the MCP inventory"
    );
    const hostSurfaceParityNames = hostMcpMappings.map((mapping) => mapping.mcpName);
    const canonicalServiceNames = new Set([...contextlessNames, ...WORKSPACE_GOAL_TOOL_NAMES]);
    const contextfulNames = new Set(operationNamesForCli(contextfulCli));
    assert.deepEqual(
        [...contextfulNames].sort(TOOL_NAME_COLLATOR.compare),
        [...canonicalServiceNames].sort(TOOL_NAME_COLLATOR.compare),
        "trusted conversation context adds exactly the five workspace goal operations"
    );
    const canonicalNames = new Set([...canonicalServiceNames, ...hostSurfaceParityNames]);

    const explicitFixtureNames = Object.values(EXECUTION_PARITY_FIXTURE_GROUPS).flat();
    const globalSchema = Cli.toGlobals.get(contextlessCli)?.schema;
    const defaultableReadNames = contextlessMappings
        .filter(
            (mapping) =>
                !goalToolNames.has(mapping.mcpName) &&
                mapping.mcpName !== "playtest.findings" &&
                mapping.mcpTool.annotations?.readOnlyHint === true &&
                operationInputSchemas(mapping.command, mapping.mcpName, globalSchema).every((schema) => schema.safeParse({}).success)
        )
        .map((mapping) => mapping.mcpName);
    const coveredNames = new Set([...explicitFixtureNames, ...defaultableReadNames, ...hostSurfaceParityNames]);
    const missingCoverage = [...canonicalNames].filter((name) => !coveredNames.has(name)).sort(TOOL_NAME_COLLATOR.compare);
    const staleCoverage = [...coveredNames].filter((name) => !canonicalNames.has(name)).sort(TOOL_NAME_COLLATOR.compare);
    assert.deepEqual(missingCoverage, [], "every canonical operation has execution parity coverage, including the host-admin transport inventory");
    assert.deepEqual(staleCoverage, [], "parity coverage only names operations in the canonical registries");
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
    const mcpMappings = canonicalOperationMappings(cli);
    const mappings = canonicalHttpOperationMappings(cli);
    assert.ok(mappings.length > 0, "the Incur command tree has first-party CLI and HTTP operations");

    const handlerExecutions: string[] = [];
    for (const mapping of mappings) {
        const operationName = mapping.cliPath.join(".");
        assert.equal(typeof mapping.command.run, "function", operationName + " has one canonical execution handler");
        mapping.command.run = () => {
            handlerExecutions.push(operationName);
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
    const mcpMappingsByCliPath = new Map(mcpMappings.map((mapping) => [mapping.cliPath.join("."), mapping]));
    await assertOperationInventory(
        cli,
        Object.keys(specification.paths ?? {}),
        mcpTools.map((tool) => tool.name)
    );

    const globalSchema = Cli.toGlobals.get(cli)?.schema;
    const components = specification.components?.schemas;
    const skippedValidation: string[] = [];
    let invalidCases = 0;
    let strictNonEmptyObjectContracts = 0;

    const assertOperationSchemaParity = (mapping: (typeof mappings)[number]) => {
        const cliPathKey = mapping.cliPath.join(".");
        const mcpMapping = mcpMappingsByCliPath.get(cliPathKey);
        const operationName = mcpMapping?.mcpName ?? cliPathKey;
        const apiPath = specification.paths?.[mapping.httpPath];
        assert.ok(apiPath, operationName + " has a generated OpenAPI operation at " + mapping.httpPath);
        const apiOperations = Object.entries(apiPath).filter(([method]) => ["delete", "get", "patch", "post"].includes(method));
        assert.equal(apiOperations.length, 1, operationName + " has one generated HTTP method");
        const [method, operationValue] = apiOperations[0]!;
        assert.ok(isRecord(operationValue), operationName + " has an OpenAPI operation definition");
        const apiOperation = operationValue as Record<string, unknown>;
        const mcpTool = mcpMapping === undefined ? undefined : toolsByName.get(mcpMapping.mcpName);
        if (mcpMapping !== undefined) {
            assert.ok(mcpTool?.inputSchema, operationName + " is present in MCP tools/list");
        }

        const inputSchemas = operationInputSchemas(mapping.command, operationName, globalSchema);
        const canonicalInput = operationInputContract(inputSchemas);
        if (operationName === "playtest.readWindow") {
            assertReadWindowInputContract(canonicalInput, mapping.command.options);
        }
        if (mcpTool?.inputSchema !== undefined) {
            assert.deepEqual(
                comparableJsonSchema(mcpTool.inputSchema, mcpTool.inputSchema),
                comparableJsonSchema(canonicalInput, canonicalInput),
                operationName + " MCP input schema matches its CLI Zod definition"
            );
        }
        const { contract: apiInput, supportsObjectSchema } = operationInputContractFromOpenApi(apiOperation, components);
        const expectedApiInput = {
            type: canonicalInput.type,
            properties: canonicalInput.properties,
            ...(Array.isArray(canonicalInput.required) && {
                required: canonicalInput.required
            }),
            ...(supportsObjectSchema &&
                Object.hasOwn(canonicalInput, "additionalProperties") && {
                    additionalProperties: canonicalInput.additionalProperties
                })
        };
        assert.deepEqual(
            comparableJsonSchema(apiInput, canonicalInput, components),
            comparableJsonSchema(expectedApiInput, canonicalInput, components),
            operationName + " OpenAPI parameters/body match its CLI Zod definition"
        );
        const canonicalProperties = isRecord(canonicalInput.properties) ? canonicalInput.properties : {};
        if (supportsObjectSchema && canonicalInput.additionalProperties === false && Object.keys(canonicalProperties).length > 0) {
            strictNonEmptyObjectContracts += 1;
        }

        const outputSchema = mapping.command.output;
        assert.ok(isOperationZodType(outputSchema), operationName + " declares its canonical output Zod schema");
        const canonicalOutput = Schema.toJsonSchema(outputSchema, {
            io: "output"
        });
        if (mcpTool !== undefined) {
            const mcpOutput = mcpTool.outputSchema;
            if (mcpOutput === undefined) {
                assert.equal(client.protocolVersion, "2025-03-26", operationName + " omits an output schema only under the legacy MCP protocol");
                assert.equal(
                    isOutputSchemaBranchObject(canonicalOutput, canonicalOutput),
                    false,
                    operationName + " omits only a schema the legacy protocol cannot represent"
                );
            } else {
                assertMcpOutputSchemaParity(canonicalOutput, mcpOutput, operationName, client.protocolVersion);
            }
        }
        const apiOutput = operationOutputDataSchema(apiOperation);
        assert.deepEqual(
            comparableJsonSchema(apiOutput, apiOutput, components),
            comparableJsonSchema(canonicalOutput, canonicalOutput),
            operationName + " OpenAPI response data matches its CLI Zod definition"
        );
        const invalidInput = invalidInputCandidate(inputSchemas);
        return { operationName, method, mcpMapping, mcpTool, invalidInput };
    };

    for (const mapping of mappings) {
        const { operationName, method, mcpMapping, mcpTool, invalidInput } = assertOperationSchemaParity(mapping);
        if (!invalidInput) {
            skippedValidation.push(operationName);
            continue;
        }

        const cliResult = await runIncurCliWithExit(cli, [...mapping.cliPath, ...invalidInput.cliArguments, "--json"]);
        assert.notEqual(cliResult.exitCode, 0, operationName + " rejects invalid CLI input");
        assert.equal(handlerExecutions.length, 0, operationName + " CLI validation stops before execution");

        if (mcpTool !== undefined) {
            const mcpResult = await mcpToolCall(client, mcpMapping!.mcpName, invalidInput.input);
            assert.equal(mcpResult?.isError, true, operationName + " rejects invalid MCP input");
            assert.equal(handlerExecutions.length, 0, operationName + " MCP validation stops before execution");
        }

        const httpResponse = await cli.fetch(createOperationRequest(mapping.httpPath, method, invalidInput.input));
        assert.equal(httpResponse.status, 400, operationName + " rejects invalid HTTP input");
        assert.equal(handlerExecutions.length, 0, operationName + " HTTP validation stops before execution");
        invalidCases += 1;

        if (operationName === "playtest.readWindow" && mcpMapping !== undefined) {
            await assertReadWindowRejectsBlankSteps(cli, client, mcpMapping, method, handlerExecutions);
        }
    }
    const validationSchemaExceptions: Readonly<Record<string, string>> = {};
    assert.deepEqual(
        skippedValidation.sort(TOOL_NAME_COLLATOR.compare),
        Object.keys(validationSchemaExceptions).sort(TOOL_NAME_COLLATOR.compare),
        "every schema without a representable invalid input has an explicit exception"
    );
    for (const [operation, reason] of Object.entries(validationSchemaExceptions)) {
        assert.ok(reason.trim().length > 0, operation + " schema exception has a reason");
        assert.ok(
            mappings.some((mapping) => {
                const cliPathKey = mapping.cliPath.join(".");
                return cliPathKey === operation || mcpMappingsByCliPath.get(cliPathKey)?.mcpName === operation;
            }),
            operation + " schema exception names a registered operation"
        );
    }
    assert.ok(invalidCases > 0, "invalid-input parity exercises operations with a schema-derived rejection case");
    assert.ok(strictNonEmptyObjectContracts > 0, "OpenAPI strictness parity covers a nonempty object input");
    assert.equal(handlerExecutions.length, 0, "no operation handler or mutation ran during validation checks");
    assert.equal(
        invalidCases + skippedValidation.length,
        mappings.length,
        "every generated operation has a validation case or explicit schema exception"
    );
});

test("AutoDev Incur commands receive MCP request metadata and HTTP cancellation in command and middleware context", { timeout: 10_000 }, async () => {
    const handlerStarted = Promise.withResolvers<Mcp.RequestContext>();
    const handlerCancelled = Promise.withResolvers<void>();
    let middlewareContext: Mcp.RequestContext | undefined;
    const cli = createAutoDevelopmentCli({
        operatorActor: "mcp-request-context-test",
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-mcp-request-context-test"
        }
    })
        .use(async (context, next) => {
            if (context.command.endsWith("mcp-request-context-probe")) middlewareContext = context.mcp;
            await next();
        })
        .command("mcp-request-context-probe", {
            description: "Test that the canonical command context carries its MCP request metadata and cancellation signal.",
            options: z.object({}).strict(),
            output: z.object({
                metadata: z.string(),
                cancelled: z.boolean()
            }),
            mcp: { name: "autodev.mcp-request-context-probe" },
            run: async ({ mcp }) => {
                if (!mcp) throw new Error("MCP request context is missing");
                handlerStarted.resolve(mcp);
                await new Promise<void>((resolve) => {
                    const onAbort = () => {
                        handlerCancelled.resolve();
                        resolve();
                    };
                    if (mcp.signal.aborted) {
                        onAbort();
                        return;
                    }
                    mcp.signal.addEventListener("abort", onAbort, {
                        once: true
                    });
                });
                return {
                    metadata: JSON.stringify(mcp._meta ?? null),
                    cancelled: mcp.signal.aborted
                };
            }
        });

    const client = await connectMcp(cli);
    const metadata = {
        "autodev/conversation-id": "mcp-context-regression"
    };
    const requestId = 909;
    const requestController = new AbortController();
    const invocation = client.request(
        "tools/call",
        {
            name: "autodev.mcp-request-context-probe",
            arguments: {},
            _meta: metadata
        },
        requestId,
        requestController.signal
    );

    try {
        const started = await Promise.race([isResolvedAsTrue(handlerStarted.promise), isResolvedAsFalse(invocation)]);
        assert.equal(started, true, "MCP invokes the registered canonical command");

        const commandContext = await handlerStarted.promise;
        assert.deepEqual(commandContext._meta, metadata);
        assert.equal(middlewareContext, commandContext, "middleware and command receive the same MCP context");

        requestController.abort();
        await handlerCancelled.promise;
        assert.equal(commandContext.signal.aborted, true, "HTTP MCP request cancellation reaches the command's signal");
        try {
            await invocation;
        } catch {
            // The request is aborted on purpose, so its rejection is the expected cancellation.
        }
    } finally {
        requestController.abort();
    }
});

test("MCP cancellation reaches the ChatGPT tunnel command handler", { timeout: 10_000 }, async () => {
    const commandStarted = Promise.withResolvers<AbortSignal>();
    const commandAborted = Promise.withResolvers<void>();
    const cli = createAutoDevelopmentCli({
        operatorActor: "mcp-tunnel-cancellation-test",
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-mcp-tunnel-cancellation-test"
        },
        chatgptTunnel: {
            runCommand: async (_executable, _arguments, options) => {
                const signal = options?.signal;
                if (!signal) throw new Error("The tunnel command did not receive a cancellation signal.");
                commandStarted.resolve(signal);
                if (!signal.aborted) {
                    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
                }
                commandAborted.resolve();
                throw new Error("The tunnel command was cancelled.");
            }
        }
    });
    const client = await connectMcp(cli);
    const requestController = new AbortController();
    const invocation = client.request(
        "tools/call",
        {
            name: CONTROL_API_CHATGPT_TUNNEL_UPDATE_OPERATION_NAME,
            arguments: chatgptTunnelMutationSchema.parse({
                action: "disable",
                expectedRevision: "a".repeat(64)
            })
        },
        undefined,
        requestController.signal
    );

    try {
        const commandSignal = await commandStarted.promise;
        requestController.abort();
        await commandAborted.promise;
        assert.equal(commandSignal.aborted, true, "disconnect reaches the external tunnel command");
        try {
            await invocation;
        } catch {
            // The request is aborted on purpose, so its rejection is expected.
        }
    } finally {
        requestController.abort();
    }
});

test("MCP disconnect stops playtest.wait without cancelling the Runtime run", { timeout: 10_000 }, async () => {
    const waitStarted = Promise.withResolvers<AbortSignal>();
    const waitAborted = Promise.withResolvers<void>();
    const playtestRunControl = {
        waitForRun: async (_session: unknown, _workspaceId: string, batchId: string, _waitMs: number, signal?: AbortSignal) => {
            if (!signal) throw new Error("playtest.wait did not receive a cancellation signal.");
            waitStarted.resolve(signal);
            if (!signal.aborted) {
                await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
            }
            waitAborted.resolve();
            return {
                batchId,
                status: "running" as const,
                cancellationReason: null,
                result: null,
                error: null
            };
        }
    } as unknown as PlaytestRunControl;
    const cli = createAutoDevelopmentCli({
        operatorActor: "mcp-playtest-wait-cancellation-test",
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-mcp-playtest-wait-cancellation-test"
        },
        playtestingOptions: {
            sessionProvider: playtestMcpSessionProvider({
                workspaceId: "owner/game",
                role: "playtester",
                actor: "mcp-playtest-wait-cancellation-test",
                taskId: "task-playtest-wait-cancellation",
                runId: "run-playtest-wait-cancellation",
                repositoryRoot: null
            }),
            playtestRunControl
        }
    });
    const client = await connectMcp(cli);
    const requestController = new AbortController();
    const invocation = client.request(
        "tools/call",
        {
            name: "playtest.wait",
            arguments: { workspaceId: "owner/game", batchId: "batch-disconnected", waitMs: 30_000 }
        },
        undefined,
        requestController.signal
    );

    try {
        const waitSignal = await waitStarted.promise;
        requestController.abort();
        await waitAborted.promise;
        assert.equal(waitSignal.aborted, true, "MCP disconnect reaches the bounded status wait");
        try {
            await invocation;
        } catch {
            // The request is aborted on purpose, so its rejection is expected.
        }
    } finally {
        requestController.abort();
    }
});

test("session investigation comparison executes its canonical handler through CLI, MCP, and authenticated HTTP", async () => {
    const cli = createAutoDevelopmentCli({
        fullDiagnosticsAccess: true,
        environment: {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPOSITORY_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPOSITORY_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "autodev-investigation-parity"
        },
        diagnostics: async (query: AutoDevelopmentDiagnosticsQuery, options) => {
            assert.equal(options?.includeNativeTranscript, false, "comparison never opens native transcripts it does not consume");
            assert.equal(query.kind, "session");
            const isAfter = query.sessionId === "session-after";
            const report = emptyDiagnosticsReport(query.sessionId);
            return {
                ...report,
                threads: [
                    {
                        id: query.sessionId,
                        sessionId: query.sessionId,
                        parentId: null,
                        nickname: null,
                        role: null,
                        model: null,
                        modelProvider: null,
                        cliVersion: null,
                        clientSurface: null,
                        cwd: null,
                        file: "fixture-session.jsonl",
                        start: null,
                        end: null,
                        counts: {},
                        turns: [],
                        gaps: [],
                        tools: {},
                        toolFailures: [],
                        investigation: {
                            observed: true,
                            firstEditAt: null,
                            toolCalls: isAfter ? 3 : 5,
                            tokens: isAfter ? 30 : 50,
                            filesRead: isAfter ? 1 : 2,
                            repeatedReads: 0,
                            searches: isAfter ? 1 : 2,
                            repeatedSearches: 0,
                            context: { ccc: 0, graph: 0, lsp: 0 }
                        }
                    }
                ]
            };
        }
    });
    const input = { beforeSessionId: "session-before", afterSessionId: "session-after" };
    const cliOutput = await runIncurCli(cli, [
        "get-session-investigation-comparison",
        "--before-session-id",
        input.beforeSessionId,
        "--after-session-id",
        input.afterSessionId,
        "--json"
    ]);
    const cliEnvelope = JSON.parse(cliOutput) as { readonly data?: unknown };
    const expected = cliEnvelope.data ?? cliEnvelope;

    const client = await connectMcp(cli);
    const mcpResult = await mcpToolCall(client, "get-session-investigation-comparison", input);
    assert.notEqual(mcpResult?.isError, true, "MCP runs the canonical session comparison handler");
    const mcpData = objectResult(mcpResult);

    const route = CONTROL_API_OPERATIONS_PATH + "/get-session-investigation-comparison";
    const specificationResponse = await cli.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(specificationResponse.status, 200);
    const specification = (await specificationResponse.json()) as {
        readonly paths?: Record<string, Record<string, unknown>>;
    };
    const operation = specification.paths?.["/get-session-investigation-comparison"];
    assert.ok(operation, "OpenAPI contains the canonical session comparison");
    const methods = Object.keys(operation).filter((method) => ["delete", "get", "patch", "post"].includes(method));
    assert.equal(methods.length, 1);
    const method = methods[0]!;
    const isUsesQuery = !isRecord(operation[method]) || !isRecord((operation[method] as Record<string, unknown>).requestBody);
    const query = new URLSearchParams(Object.fromEntries(Object.entries(input).map(([name, value]) => [name, String(value)]))).toString();
    const requestUrl = route + (isUsesQuery && query.length > 0 ? "?" + query : "");
    let httpData: unknown;
    await withControlApiCredential(CREDENTIAL, async () => {
        const incoming = makeRequest(method.toUpperCase(), requestUrl, isUsesQuery ? undefined : input);
        Object.assign(incoming.headers, {
            authorization: "Bearer operation-parity-test-token",
            "x-autodev-actor": "operation-parity-viewer"
        });
        const response = responseRecorder();
        await didHandleControlApiRequest(incoming, response, route, {
            operationsCliFactory: () => cli
        });
        assert.equal(response.statusCode, 200, "the authenticated gateway executes the canonical session comparison");
        httpData = responseBody(response)?.data;
    });

    const comparable = (value: unknown) =>
        normalizeOperationObservationTimes(comparableOperationResult("get-session-investigation-comparison", value));
    assert.deepEqual(comparable(mcpData), comparable(expected), "MCP returns the same canonical comparison as CLI");
    assert.deepEqual(comparable(httpData), comparable(expected), "authenticated HTTP returns the same canonical comparison as CLI");
    const comparison = expected as {
        readonly before: { readonly metrics: { readonly toolCalls: { readonly total: number | null } } };
        readonly after: { readonly metrics: { readonly toolCalls: { readonly total: number | null } } };
        readonly deltas: { readonly toolCalls: { readonly total: number | null } };
    };
    assert.equal(comparison.before.metrics.toolCalls.total, 5);
    assert.equal(comparison.after.metrics.toolCalls.total, 3);
    assert.equal(comparison.deltas.toolCalls.total, -2);
});
