import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    CONTROL_API_AGENTS_SCHEMA_ID,
    CONTROL_API_HOOKS_SCHEMA_ID,
    CONTROL_API_MCP_CATALOG_OPERATION_NAME,
    CONTROL_API_MCPS_SCHEMA_ID,
    CONTROL_API_TOOLS_OPERATION_NAME,
    CONTROL_API_TOOLS_SCHEMA_ID
} from "@simulatorlife/autodev-core";
import { Cli, Mcp, Schema } from "incur";

import { chatgptGoalSetInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import { createAutoDevelopmentCli } from "../src/operations/autodev.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import { sha256 } from "./support/hash.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function captureCli(
    argv: string[],
    environment: NodeJS.ProcessEnv = process.env,
    operatorActor: string | null = null
): Promise<{ readonly output: string; readonly status: number }> {
    const chunks: string[] = [];
    let status = 0;
    await createAutoDevelopmentCli({ environment, operatorActor, fullDiagnosticsAccess: operatorActor !== null }).serve(argv, {
        exit: (code) => {
            status = code;
        },
        stdout: (chunk) => {
            chunks.push(chunk);
        }
    });
    return { output: chunks.join(""), status };
}

/**
The last JSON document in a captured CLI stream. A command that records an
audit event writes that record before its canonical response, so the response
is the document the caller reads.
*/
function lastJsonDocument(output: string): unknown {
    let depth = 0;
    let start = -1;
    let document: string | undefined;
    for (let index = 0; index < output.length; index += 1) {
        const character = output[index];
        if (character === "{") {
            if (depth === 0) start = index;
            depth += 1;
        } else if (character === "}") {
            depth -= 1;
            if (depth === 0 && start >= 0) {
                document = output.slice(start, index + 1);
                start = -1;
            }
        }
    }
    assert.ok(document, "the CLI wrote a JSON document");
    return JSON.parse(document);
}

const NAME_COLLATOR = new Intl.Collator("en");
const MCP_PROTOCOL_VERSION = "2026-07-28";
const MCP_CLIENT_METADATA = {
    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "autodev-tests", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {}
};

function mcpRequest(method: "tools/list" | "tools/call", parameters: Record<string, unknown>, id: number): Request {
    const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        "mcp-method": method
    };
    if (method === "tools/call" && typeof parameters.name === "string") headers["mcp-name"] = parameters.name;
    return new Request("http://autodev.test/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...parameters, _meta: MCP_CLIENT_METADATA } })
    });
}

type OperatorTool = ReturnType<typeof Mcp.collectTools>[number];

interface CanonicalApiOperation {
    readonly path: string;
    readonly command: Record<string, unknown>;
}

function canonicalApiOperations(commands: ReadonlyMap<string, unknown>): CanonicalApiOperation[] {
    const operations: CanonicalApiOperation[] = [];
    const addCommand = (command: Record<string, unknown>, segments: readonly string[]): void => {
        const argumentsSchema = command.args;
        const jsonSchema =
            argumentsSchema && typeof argumentsSchema === "object" ? Schema.toJsonSchema(argumentsSchema as never, { io: "input" }) : undefined;
        const properties =
            jsonSchema && typeof jsonSchema.properties === "object" && jsonSchema.properties !== null && !Array.isArray(jsonSchema.properties)
                ? Object.keys(jsonSchema.properties)
                : [];
        const required = new Set(
            Array.isArray(jsonSchema?.required) ? jsonSchema.required.filter((name): name is string => typeof name === "string") : []
        );
        const firstOptional = properties.findIndex((name) => !required.has(name));
        const baseCount = firstOptional === -1 ? properties.length : firstOptional;
        for (let count = baseCount; count <= properties.length; count += 1) {
            const suffix = properties.slice(0, count).map((name) => `{${name}}`);
            operations.push({
                path: `/${[...segments, ...suffix].map((segment) => encodeURIComponent(segment).replaceAll("%7B", "{").replaceAll("%7D", "}")).join("/")}`,
                command
            });
        }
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
    return operations;
}

function operationNamesFromHelp(output: string): string[] {
    const marker = "Commands:\n";
    const markerIndex = output.indexOf(marker);
    assert.notEqual(markerIndex, -1, "Incur CLI help includes its operation inventory");
    const commands = output.slice(markerIndex + marker.length).split(/\r?\n\r?\n/u, 1)[0] ?? "";
    const names = commands
        .split(/\r?\n/u)
        .map((line) => /^ {2}(\S+)\s{2,}/u.exec(line)?.[1])
        .filter((name): name is string => name !== undefined)
        .toSorted(NAME_COLLATOR.compare);
    assert.ok(names.length > 0, "Incur CLI help exposes operation names");
    return names;
}

type ApiSpecification = { readonly paths?: Record<string, unknown> };

type ApiOperation = {
    readonly method: string;
    readonly operation: Record<string, unknown>;
    readonly path: string;
};

const HTTP_METHODS = new Set(["delete", "get", "head", "options", "patch", "post", "put", "trace"]);

async function fetchApiSpecification(definitions: ReturnType<typeof createAutoDevelopmentCli>): Promise<ApiSpecification> {
    const response = await definitions.fetch(new Request("http://autodev.test/openapi.json"));
    assert.equal(response.status, 200);
    return (await response.json()) as ApiSpecification;
}

function apiOperations(specification: ApiSpecification): ApiOperation[] {
    const operations: ApiOperation[] = [];
    const pathItems = Object.entries(specification.paths ?? {});
    for (const [operationPath, pathItem] of pathItems) {
        assert.ok(typeof pathItem === "object" && pathItem !== null);
        for (const [method, operation] of Object.entries(pathItem)) {
            if (!HTTP_METHODS.has(method)) {
                continue;
            }
            assert.ok(typeof operation === "object" && operation !== null, `OpenAPI defines ${method.toUpperCase()} ${operationPath}`);
            operations.push({ method, operation: operation as Record<string, unknown>, path: operationPath });
        }
    }
    assert.ok(operations.length > 0, "the generated OpenAPI document exposes canonical operations");
    return operations;
}

function apiOperationCount(specification: ApiSpecification): number {
    return apiOperations(specification).length;
}

function assertApiOutputSchemaCoverage(specification: ApiSpecification): void {
    for (const { method, operation, path: operationPath } of apiOperations(specification)) {
        const responses = operation.responses;
        assert.ok(typeof responses === "object" && responses !== null, `OpenAPI defines responses for ${method.toUpperCase()} ${operationPath}`);
        const successResponses = Object.entries(responses).filter(([status]) => /^2\d\d$/u.test(status));
        assert.ok(successResponses.length > 0, `OpenAPI defines a successful response for ${method.toUpperCase()} ${path}`);
        const hasOutputSchema = successResponses.some(([, response]) => {
            if (typeof response !== "object" || response === null) {
                return false;
            }
            const content = (response as { readonly content?: unknown }).content;
            if (typeof content !== "object" || content === null) {
                return false;
            }
            return Object.values(content).some((mediaType) => {
                if (typeof mediaType !== "object" || mediaType === null) {
                    return false;
                }
                const schema = (mediaType as { readonly schema?: unknown }).schema;
                return schema !== undefined && schema !== null;
            });
        });
        assert.ok(hasOutputSchema, `OpenAPI exposes the canonical output schema for ${method.toUpperCase()} ${path}`);
    }
}

type McpToolMetadata = Pick<OperatorTool, "inputSchema" | "name" | "outputSchema">;

async function fetchMcpToolMetadata(definitions: ReturnType<typeof createAutoDevelopmentCli>): Promise<McpToolMetadata[]> {
    const response = await definitions.fetch(mcpRequest("tools/list", {}, 1));
    assert.equal(response.status, 200);
    const envelope = (await response.json()) as {
        readonly result?: { readonly tools?: readonly McpToolMetadata[] };
    };
    assert.ok(envelope.result?.tools, "the generated MCP server returns its first-party tool inventory");
    return [...envelope.result.tools];
}

function resolveOutputSchemaReference(reference: string, root: Record<string, unknown>): unknown {
    const segments = reference.startsWith("#/")
        ? reference
              .slice(2)
              .split("/")
              .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
        : [];
    const resolved = segments.reduce<unknown>((value, segment) => (isRecord(value) ? value[segment] : undefined), root);
    return segments.length > 0 ? resolved : undefined;
}

function isOutputSchemaBranchObject(schema: unknown, root: Record<string, unknown>, references = new Set<string>()): boolean {
    if (!isRecord(schema)) return false;
    if (schema.type === "object" || isRecord(schema.properties)) return true;
    if (typeof schema.$ref === "string") {
        if (references.has(schema.$ref)) return false;
        const target = resolveOutputSchemaReference(schema.$ref, root);
        return target !== undefined && isOutputSchemaBranchObject(target, root, new Set([...references, schema.$ref]));
    }
    if (Array.isArray(schema.allOf)) return schema.allOf.some((branch) => isOutputSchemaBranchObject(branch, root, references));
    const union = schema.oneOf ?? schema.anyOf;
    return Array.isArray(union) && union.length > 0 && union.every((branch) => isOutputSchemaBranchObject(branch, root, references));
}

function assertMcpOutputSchemaParity(canonicalSchema: Record<string, unknown>, listedSchema: Record<string, unknown>, operationName: string): void {
    const { $schema: _canonicalDialect, ...canonicalContract } = canonicalSchema;
    const { $schema: _listedDialect, ...listedContract } = listedSchema;
    if (canonicalContract.type === undefined && listedContract.type === "object") {
        const branches = canonicalContract.oneOf ?? canonicalContract.anyOf;
        assert.ok(Array.isArray(branches) && branches.length > 0, `MCP adds an object root only to a composed output schema for ${operationName}`);
        assert.ok(
            branches.every((branch) => isOutputSchemaBranchObject(branch, canonicalSchema)),
            `every canonical output union branch satisfies MCP's object-root contract for ${operationName}`
        );
        const { type: _listedRootType, ...listedComposition } = listedContract;
        assert.deepEqual(
            listedComposition,
            canonicalContract,
            `the generated MCP output schema preserves the canonical union branches for ${operationName}`
        );
        return;
    }
    assert.deepEqual(listedContract, canonicalContract, `the generated MCP output schema matches the canonical output schema for ${operationName}`);
}

function rootCommandsFromApi(specification: { readonly paths?: Record<string, unknown> }): string[] {
    const operationPaths = Object.keys(specification.paths ?? {});
    const names = [
        ...new Set(
            operationPaths.map((route) => route.split("/").find((segment) => segment.length > 0)).filter((name): name is string => name !== undefined)
        )
    ].toSorted(NAME_COLLATOR.compare);
    assert.ok(names.length > 0, "the generated OpenAPI document exposes root command groups");
    return names;
}

function assertOperatorToolInventory(tools: readonly OperatorTool[], canonicalOperations: readonly CanonicalApiOperation[]): void {
    const toolNames = tools.map((tool) => tool.name).toSorted(NAME_COLLATOR.compare);
    assert.ok(toolNames.length > 0, "the Incur CLI exposes canonical MCP operations");
    assert.equal(new Set(toolNames).size, toolNames.length, "each canonical operation has one MCP tool");
    assert.ok(tools.length <= canonicalOperations.length, "MCP exposes a policy-authorized subset of the canonical HTTP operation inventory");
    const canonicalCommands = new Set(canonicalOperations.map((operation) => operation.command));
    for (const tool of tools) {
        assert.ok(canonicalCommands.has(tool.command), `MCP operation ${tool.name} references a canonical CLI handler`);
    }

    for (const tool of tools) {
        assert.ok(tool.inputSchema && typeof tool.inputSchema === "object", `MCP exposes the canonical input schema for ${tool.name}`);
        assert.equal(tool.inputSchema.type, "object", `MCP input schema for ${tool.name} has an object contract`);
        assert.ok(
            tool.inputSchema.properties && typeof tool.inputSchema.properties === "object",
            `MCP input schema for ${tool.name} exposes its input fields`
        );
        assert.ok(tool.command.output, `the canonical operation ${tool.name} declares an output schema`);
        assert.ok(tool.outputSchema && typeof tool.outputSchema === "object", `MCP exposes the canonical output schema for ${tool.name}`);
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

type OperationOutputSchema = {
    safeParse(value: unknown): { readonly success: boolean };
};

function canonicalMcpOutput(result: unknown, outputSchema: OperationOutputSchema): unknown {
    assert.ok(isRecord(result), "MCP returns a tool result object");
    const candidates: unknown[] = [];
    const structuredContent = result.structuredContent;
    if (structuredContent !== undefined) {
        candidates.push(structuredContent);
        if (isRecord(structuredContent) && Object.hasOwn(structuredContent, "result")) {
            candidates.push(structuredContent.result);
        }
    }
    if (Array.isArray(result.content)) {
        const textBlock = result.content.find((block: unknown) => isRecord(block) && block.type === "text" && typeof block.text === "string");
        if (isRecord(textBlock)) {
            try {
                const parsed = JSON.parse(textBlock.text as string) as unknown;
                candidates.push(parsed);
                if (isRecord(parsed) && Object.hasOwn(parsed, "result")) candidates.push(parsed.result);
            } catch {
                // Non-JSON MCP text is not structured operation data.
            }
        }
    }
    const validCandidates = candidates.filter((candidate) => outputSchema.safeParse(candidate).success);
    assert.ok(validCandidates.length > 0, "MCP operation data matches its canonical output schema");
    for (const candidate of validCandidates.slice(1)) {
        assert.deepEqual(candidate, validCandidates[0], "MCP structured and textual operation data agree after protocol normalization");
    }
    return validCandidates[0];
}

function assertViewerToolInventory(operatorTools: readonly OperatorTool[], viewerTools: readonly OperatorTool[]): void {
    const operatorToolNames = new Set(operatorTools.map((tool) => tool.name));
    assert.ok(viewerTools.length > 0, "the Incur CLI exposes the operations available to the viewer");
    for (const tool of viewerTools) {
        assert.ok(operatorToolNames.has(tool.name), `viewer MCP tool ${tool.name} belongs to the canonical operation inventory`);
    }
}

test("Incur CLI root help matches top-level commands in the operator API inventory", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-operation-inventory-parity-"));
    const operatorActor = "test-operator";
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        CODEX_HOME: path.join(root.path, ".codex"),
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPO_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "operation-inventory-parity"
    };
    const definitions = createAutoDevelopmentCli({ environment, operatorActor });
    const specification = await fetchApiSpecification(definitions);
    assertApiOutputSchemaCoverage(specification);
    const commands = Cli.toCommands.get(definitions);
    assert.ok(commands);
    const canonicalOperations = canonicalApiOperations(commands);
    const canonicalPaths = canonicalOperations.map((operation) => operation.path);
    assert.equal(new Set(canonicalPaths).size, canonicalPaths.length, "canonical CLI operations produce unique HTTP paths");
    assert.deepEqual(
        Object.keys(specification.paths ?? {}).toSorted(NAME_COLLATOR.compare),
        canonicalPaths.toSorted(NAME_COLLATOR.compare),
        "OpenAPI paths include every canonical CLI operation, including MCP-hidden operations"
    );
    assert.equal(apiOperationCount(specification), canonicalOperations.length, "OpenAPI methods match the canonical CLI operation inventory");
    const operatorTools = Mcp.collectTools(commands, []);
    assertOperatorToolInventory(operatorTools, canonicalOperations);

    const listedTools = await fetchMcpToolMetadata(definitions);
    const listedToolNames = listedTools.map((tool) => tool.name).toSorted(NAME_COLLATOR.compare);
    assert.deepEqual(
        listedToolNames,
        operatorTools.map((tool) => tool.name).toSorted(NAME_COLLATOR.compare),
        "the generated MCP server exposes the full canonical tool inventory"
    );
    for (const tool of operatorTools) {
        const listedTool = listedTools.find((candidate) => candidate.name === tool.name);
        assert.ok(listedTool, `the generated MCP server lists ${tool.name}`);
        assert.ok(listedTool.outputSchema, `the generated MCP server lists an output schema for ${tool.name}`);
        assert.ok(tool.outputSchema, `the canonical tool entry exposes an output schema for ${tool.name}`);
        assertMcpOutputSchemaParity(tool.outputSchema, listedTool.outputSchema, tool.name);
    }

    const conversationAliasesTool = operatorTools.find((tool) => tool.name === "list-chatgpt-conversation-aliases");
    assert.ok(conversationAliasesTool, "the operator inventory includes the canonical array output operation");
    assert.equal(conversationAliasesTool.outputSchema?.type, "array", "the 2026 MCP tools/list preserves the canonical array output schema");
    const aliasesHttpResponse = await definitions.fetch(new Request(`http://autodev.test/${conversationAliasesTool.name}`));
    assert.equal(aliasesHttpResponse.status, 200);
    const aliasesHttpEnvelope = (await aliasesHttpResponse.json()) as { readonly data: unknown };
    const aliasesMcpResponse = await definitions.fetch(mcpRequest("tools/call", { name: conversationAliasesTool.name, arguments: {} }, 2));
    assert.equal(aliasesMcpResponse.status, 200);
    const aliasesMcpEnvelope = (await aliasesMcpResponse.json()) as {
        readonly result?: {
            readonly content?: readonly { readonly type?: string; readonly text?: string }[];
            readonly structuredContent?: unknown;
        };
    };
    const aliasesOutputSchema = conversationAliasesTool.command.output;
    assert.ok(aliasesOutputSchema && typeof aliasesOutputSchema.safeParse === "function");
    const aliasesResult = aliasesMcpEnvelope.result;
    assert.ok(aliasesResult);
    assert.deepEqual(aliasesResult.structuredContent, aliasesHttpEnvelope.data, "the 2026 MCP transport preserves the canonical array result");
    assert.deepEqual(
        canonicalMcpOutput(aliasesResult, aliasesOutputSchema),
        aliasesHttpEnvelope.data,
        "MCP and HTTP return the same canonical array under the operation's Zod output schema"
    );

    const verificationTool = operatorTools.find((tool) => tool.name === "begin-chatgpt-conversation-verification");
    const verificationOutputSchema = verificationTool?.outputSchema;
    assert.ok(verificationOutputSchema, "the conversation verification operation exposes its canonical output schema");
    assert.ok(
        Array.isArray(verificationOutputSchema.oneOf) || Array.isArray(verificationOutputSchema.anyOf),
        "the generated MCP output schema preserves the canonical discriminated union"
    );

    const viewerCommands = Cli.toCommands.get(createAutoDevelopmentCli({ environment }));
    assert.ok(viewerCommands);
    assertViewerToolInventory(operatorTools, Mcp.collectTools(viewerCommands, []));

    const help = await captureCli([], environment, operatorActor);
    assert.deepEqual(
        operationNamesFromHelp(help.output),
        rootCommandsFromApi(specification),
        "root CLI help exposes the groups and operations derived from Incur's canonical API inventory"
    );

    const recentHelp = await captureCli(["list-recent-sessions", "--help"], environment);
    assert.match(recentHelp.output, /--limit/u);

    const invalid = await captureCli(["list-recent-sessions", "--limit", "0"], environment);
    assert.notEqual(invalid.status, 0, "the CLI rejects the same invalid limit as HTTP and MCP");
});

test("global ChatGPT goal status returns the same read through CLI, MCP, and HTTP", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-operation-parity-"));
    const codexHome = path.join(root.path, ".codex");
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
    store.set(
        {
            conversationKey: "0123456789abcdef01234567",
            role: "orchestrator",
            workspace: REPO_ROOT,
            session: "goal-status-parity"
        },
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "goal-status-parity",
            title: "Keep global goal operations aligned",
            rawCommand: "/goal Preserve the canonical operation output"
        })
    );
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        CODEX_HOME: codexHome,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPO_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "goal-status-parity"
    };
    const cli = createAutoDevelopmentCli({ environment, fullDiagnosticsAccess: true });

    const httpResponse = await cli.fetch(new Request("http://autodev.test/get-chatgpt-goal-status"));
    assert.equal(httpResponse.status, 200);
    const httpResult = (await httpResponse.json()) as { readonly data: unknown };
    const goalSnapshot = (value: unknown) => {
        const status = value as {
            readonly schema: string;
            readonly automaticContinuationTransport: string;
            readonly userConfirmedContinuationTransport: string;
            readonly userConfirmedContinuationRoles: readonly string[];
            readonly goals: readonly {
                readonly recordKey: string;
                readonly revision: number;
                readonly status: string;
                readonly title: string;
                readonly objective: string | null;
            }[];
        };
        return {
            schema: status.schema,
            automaticContinuationTransport: status.automaticContinuationTransport,
            userConfirmedContinuationTransport: status.userConfirmedContinuationTransport,
            userConfirmedContinuationRoles: status.userConfirmedContinuationRoles,
            goals: status.goals.map(({ recordKey, revision, status: goalStatus, title, objective }) => ({
                recordKey,
                revision,
                status: goalStatus,
                title,
                objective
            }))
        };
    };

    const cliResult = await captureCli(["get-chatgpt-goal-status", "--json"], environment, "cli");
    assert.equal(cliResult.status, 0);
    const cliEnvelope = JSON.parse(cliResult.output) as { readonly ok?: boolean; readonly data?: unknown };
    const cliData = cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope;
    assert.deepEqual(goalSnapshot(cliData), goalSnapshot(httpResult.data));

    const mcpResponse = await cli.fetch(mcpRequest("tools/call", { name: "get-chatgpt-goal-status", arguments: {} }, 1));
    assert.equal(mcpResponse.status, 200);
    const mcpResult = (await mcpResponse.json()) as {
        readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
    };
    const textContent = mcpResult.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(textContent);
    assert.deepEqual(goalSnapshot(JSON.parse(textContent)), goalSnapshot(httpResult.data));
});

async function assertReadOperationParity(
    operationName: string,
    schemaId: string,
    session: string,
    environmentOverrides: NodeJS.ProcessEnv = {}
): Promise<void> {
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        ...environmentOverrides,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: REPO_ROOT,
        AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: session
    };
    const cli = createAutoDevelopmentCli({ environment });
    const httpResponse = await cli.fetch(new Request(`http://autodev.test/${operationName}`));
    assert.equal(httpResponse.status, 200);
    const httpEnvelope = (await httpResponse.json()) as { readonly data: unknown };

    const cliResult = await captureCli([operationName, "--json"], environment);
    assert.equal(cliResult.status, 0);
    const cliEnvelope = JSON.parse(cliResult.output) as { readonly ok?: boolean; readonly data?: unknown };
    assert.deepEqual(cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope, httpEnvelope.data);

    const toolListResponse = await cli.fetch(mcpRequest("tools/list", {}, 0));
    assert.equal(toolListResponse.status, 200);
    const toolListEnvelope = (await toolListResponse.json()) as {
        readonly result?: {
            readonly tools?: readonly {
                readonly name: string;
                readonly inputSchema?: {
                    readonly properties?: Record<string, unknown>;
                    readonly additionalProperties?: boolean;
                };
            }[];
        };
    };
    const operationTool = toolListEnvelope.result?.tools?.find((tool) => tool.name === operationName);
    assert.ok(operationTool);
    assert.deepEqual(operationTool.inputSchema?.properties, {});
    assert.equal(operationTool.inputSchema?.additionalProperties, false);

    const mcpResponse = await cli.fetch(mcpRequest("tools/call", { name: operationName, arguments: {} }, 1));
    assert.equal(mcpResponse.status, 200);
    const mcpEnvelope = (await mcpResponse.json()) as {
        readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
    };
    const textContent = mcpEnvelope.result?.content?.find((content) => content.type === "text")?.text;
    assert.ok(textContent);
    assert.deepEqual(JSON.parse(textContent), httpEnvelope.data);
    assert.equal((httpEnvelope.data as { readonly schema: string }).schema, schemaId, "all surfaces return the canonical contract");

    const invalidCli = await captureCli([operationName, "--unexpected", "true"], environment);
    assert.notEqual(invalidCli.status, 0, "the CLI rejects unknown operation input");
    const invalidHttp = await cli.fetch(new Request(`http://autodev.test/${operationName}?unexpected=true`));
    assert.equal(invalidHttp.status, 400, "HTTP rejects unknown operation input");

    const invalidMcpResponse = await cli.fetch(mcpRequest("tools/call", { name: operationName, arguments: { unexpected: true } }, 2));
    assert.equal(invalidMcpResponse.status, 200);
    const invalidMcpEnvelope = (await invalidMcpResponse.json()) as { readonly result?: { readonly isError?: boolean } };
    assert.equal(invalidMcpEnvelope.result?.isError, true, "MCP rejects unknown operation input");
}

test("tools catalog returns the same CLI, MCP, and HTTP result and rejects unknown input", async () => {
    await assertReadOperationParity(CONTROL_API_TOOLS_OPERATION_NAME, CONTROL_API_TOOLS_SCHEMA_ID, "tools-catalog-parity");
});

test("MCP catalog returns the same CLI, MCP, and HTTP result and rejects unknown input", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-mcp-catalog-parity-"));
    await assertReadOperationParity(CONTROL_API_MCP_CATALOG_OPERATION_NAME, CONTROL_API_MCPS_SCHEMA_ID, "mcp-catalog-parity", {
        CODEX_HOME: path.join(root.path, ".codex")
    });
});

test("agents catalog returns the same CLI, MCP, and HTTP result and rejects unknown input", async () => {
    await assertReadOperationParity("get-agents", CONTROL_API_AGENTS_SCHEMA_ID, "agents-catalog-parity");
});

test("hooks declaration returns the same CLI, MCP, and HTTP result and rejects unknown input", async () => {
    await assertReadOperationParity("get-hooks", CONTROL_API_HOOKS_SCHEMA_ID, "hooks-catalog-parity");
});

test("the workspace catalog upsert accepts its canonical entry as a JSON document on the CLI", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-catalog-upsert-"));
    const catalogPath = path.join(root.path, "config", "workspaces.json");
    mkdirSync(path.dirname(catalogPath), { recursive: true });
    writeFileSync(catalogPath, '{"schema":"autodev-workspaces-v1","workspaces":[]}', "utf8");
    const environment: NodeJS.ProcessEnv = {
        ...process.env,
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: root.path,
        AUTODEV_INTERNAL_REPO_ROOT: root.path,
        AUTODEV_XACPX_COORDINATOR_SESSION: "catalog-upsert-json-document",
        AUTODEV_WORKSPACES_FILE: catalogPath
    };
    const revision = sha256(readFileSync(catalogPath));

    const upserted = await captureCli(
        [
            "upsert-workspace-catalog-entry",
            "--entry",
            JSON.stringify({ id: "acme/app", baseBranch: "main" }),
            "--expected-revision",
            revision,
            "--json"
        ],
        environment,
        "cli"
    );
    assert.equal(upserted.status, 0, upserted.output);
    const written = lastJsonDocument(upserted.output) as { workspace: Record<string, unknown> };
    // The canonical entry is the catalog entry the schema describes, so the
    // write lands the same values the object input would have produced.
    assert.deepEqual(written.workspace, { id: "acme/app", baseBranch: "main", enabled: true, agentRoles: null, kind: "github" });
    assert.match(readFileSync(catalogPath, "utf8"), /"acme\/app"/u);

    const malformed = await captureCli(
        ["upsert-workspace-catalog-entry", "--entry", "{not json", "--expected-revision", revision, "--json"],
        environment,
        "cli"
    );
    assert.notEqual(malformed.status, 0, "a malformed entry document is refused");
    assert.match(malformed.output, /Expected a JSON object document\./u);

    const missingRevision = await captureCli(["upsert-workspace-catalog-entry", "--entry", JSON.stringify({ id: "acme/app" })], environment, "cli");
    assert.notEqual(missingRevision.status, 0, "a write without the revision it is compared against is refused");
    assert.match(missingRevision.output, /expectedRevision/u);
});

test("router status requires orchestrator scope and the active AutoDev repository", async () => {
    const rejectedRole = await captureCli(["get-router-status"], {});
    assert.notEqual(rejectedRole.status, 0);
    assert.match(rejectedRole.output, /available only to the orchestrator role/u);

    const rejectedWorkspace = await captureCli(["get-router-status"], {
        AUTODEV_AGENT_ROLE: "orchestrator",
        AUTODEV_MCP_WORKSPACE: fileURLToPath(new URL("../", import.meta.url)),
        AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
        AUTODEV_XACPX_COORDINATOR_SESSION: "router-status-scope-test"
    });
    assert.notEqual(rejectedWorkspace.status, 0);
    assert.match(rejectedWorkspace.output, /available only while the AutoDev repository is the active workspace/u);
});

test("router status returns the same redacted status through generated HTTP and MCP operations", async () => {
    const payload = {
        schema: "autodev-router-status-v2",
        router: "test-router",
        pid: 17,
        routerInstanceId: "test-instance",
        startedAt: "2026-09-30T00:00:00.000Z",
        routing: { enabledOrchestratorProviders: ["openai"], enabledSubagentProviders: ["openai"] },
        providers: {
            openai: { status: "ready", active: 1, attempts: 20, lastFailure: null },
            transportFailure: { status: "timeout", lastFailure: { class: "timeout", status: null, timestamp: "private-timestamp" } }
        },
        concurrency: { effectivePerSessionLimit: 4, activeSessions: 1, lastDenial: null },
        usage: { byOrigin: { orchestrator: { attempts: 7 } } },
        recentEvents: [{ requestId: "private-request" }],
        liveFeed: [{ prompt: "private-prompt" }]
    };
    const server = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    try {
        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            AUTODEV_AGENT_ROLE: "orchestrator",
            AUTODEV_MCP_WORKSPACE: REPO_ROOT,
            AUTODEV_INTERNAL_REPO_ROOT: REPO_ROOT,
            AUTODEV_XACPX_COORDINATOR_SESSION: "router-status-operation-test",
            CODEX_MODEL_ROUTER_HOST: "127.0.0.1",
            CODEX_MODEL_ROUTER_PORT: String(address.port)
        };
        const cli = createAutoDevelopmentCli({ environment });
        const httpResponse = await cli.fetch(new Request("http://autodev.test/get-router-status"));
        assert.equal(httpResponse.status, 200);
        const httpResult = (await httpResponse.json()) as { readonly data: unknown };
        assert.deepEqual(httpResult.data, {
            schema: payload.schema,
            router: payload.router,
            pid: payload.pid,
            routerInstanceId: payload.routerInstanceId,
            startedAt: payload.startedAt,
            routing: payload.routing,
            providers: {
                openai: { status: "ready", active: 1, lastFailure: null },
                transportFailure: { status: "timeout", lastFailure: { class: "timeout", status: null } }
            },
            concurrency: payload.concurrency
        });

        const cliResult = await captureCli(["get-router-status", "--json"], environment);
        assert.equal(cliResult.status, 0);
        const cliEnvelope = JSON.parse(cliResult.output) as { readonly ok?: boolean; readonly data?: unknown };
        assert.deepEqual(cliEnvelope.ok === true ? cliEnvelope.data : cliEnvelope, httpResult.data);

        const mcpResponse = await cli.fetch(mcpRequest("tools/call", { name: "get-router-status", arguments: {} }, 1));
        assert.equal(mcpResponse.status, 200);
        const mcpResult = (await mcpResponse.json()) as {
            readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
        };
        const textContent = mcpResult.result?.content?.find((content) => content.type === "text")?.text;
        assert.ok(textContent);
        assert.deepEqual(JSON.parse(textContent), httpResult.data);
        assert.doesNotMatch(textContent, /private-request|private-prompt|private-timestamp|attempts/u);
    } finally {
        await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
        });
    }
});
