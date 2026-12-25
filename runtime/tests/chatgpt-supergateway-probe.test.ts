import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
    ListResourcesRequestSchema,
    ListResourceTemplatesRequestSchema,
    ListToolsRequestSchema,
    ReadResourceRequestSchema,
    type Tool,
    ToolSchema
} from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { providerRoutingIntentSchema } from "@simulatorlife/autodev-core";
import { z } from "incur";

import {
    GOAL_CONTINUE_BRIDGE_TOOL,
    GOAL_ENROLLMENT_PROOF_TOOL,
    GOAL_UI_CLAIM_TOOL,
    GOAL_UI_HTML,
    GOAL_UI_MIME,
    GOAL_UI_NAME,
    GOAL_UI_STATUS_TOOL,
    GOAL_UI_TOOL,
    GOAL_UI_URI
} from "../src/mcp/chatgpt-goal-ui.ts";
import {
    chatgptGoalClearToolInputSchema,
    chatgptGoalLookupInputSchema,
    chatgptGoalLookupOutputSchema,
    chatgptGoalMutationOutputSchema,
    chatgptGoalStartOutputSchema,
    chatgptGoalStartToolInputSchema,
    chatgptGoalUpdateToolInputSchema,
    requestContinuationInputSchema,
    requestContinuationOutputSchema
} from "../src/mcp/chatgpt-goals.ts";
import { inspectLiveMcpInventory, preflightFailureKind, verifyApprovedMcpInventory } from "../src/mcp/chatgpt-supergateway-probe.ts";
import {
    continuationBridgeInputSchema,
    continuationBridgeOutputSchema,
    goalEnrollmentProofInputSchema,
    goalEnrollmentProofOutputSchema,
    goalProbeStatusInputSchema,
    goalProbeStatusOutputSchema,
    probeBridgeInputSchema,
    probeBridgeOutputSchema,
    renderGoalProbeInputSchema,
    renderGoalProbeOutputSchema
} from "../src/mcp/workspace-control.ts";
import { GOAL_CONTINUE_TOOL, WORKSPACE_GOAL_TOOL_NAMES, WORKSPACE_GOAL_TOOL_PREFIX } from "../src/shared/tool-names.ts";

const workspacePrefix = "workspace__";
const goalOperationsPrefix = WORKSPACE_GOAL_TOOL_PREFIX;

const TOOL_NAME_COLLATOR = new Intl.Collator("en");

const compareByName = (left: string, right: string): number => TOOL_NAME_COLLATOR.compare(left, right);

test("workspace control action schemas validate exactly their advertised variants", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    assert.equal(probeBridgeInputSchema.safeParse({}).success, false);
    assert.equal(probeBridgeInputSchema.safeParse({ permit: id, widgetResourceUri: GOAL_UI_URI }).success, true);
    assert.equal(probeBridgeInputSchema.safeParse({ settlementToken: id, outcome: "acknowledged" }).success, true);
    assert.equal(probeBridgeInputSchema.safeParse({ settlementToken: id, outcome: "ambiguous" }).success, false);

    assert.equal(continuationBridgeInputSchema.safeParse({ action: "claim", dispatchId: id, permit: id, expectedRevision: 1 }).success, true);
    assert.equal(
        continuationBridgeInputSchema.safeParse({ action: "settle", dispatchId: id, settlementToken: id, outcome: "acknowledged" }).success,
        true
    );
    assert.equal(continuationBridgeInputSchema.safeParse({ action: "claim", dispatchId: id, settlementToken: id }).success, false);
});

function withoutMetadata(tool: Tool): Tool {
    const result: Tool = { ...tool };
    delete result._meta;
    return result;
}
const toolName = workspacePrefix + GOAL_UI_TOOL;
const expectedTools = ["filesystem__read_text_file", toolName];
const probeInput = advertisedInput(probeBridgeInputSchema);
const continuationInput = advertisedInput(continuationBridgeInputSchema);

function advertisedInput(schema: z.ZodObject) {
    return ToolSchema.shape.inputSchema.parse(z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }));
}

function outputSchema(schema: z.ZodObject) {
    const generated = z.toJSONSchema(schema, { target: "draft-2020-12", io: "output" });
    delete generated.$schema;
    return ToolSchema.shape.outputSchema.unwrap().parse(generated);
}

const advertisedIncurInput = advertisedInput;
const incurOutputSchema = outputSchema;

function fixture(overrides: Partial<Parameters<typeof verifyApprovedMcpInventory>[0]> = {}): Parameters<typeof verifyApprovedMcpInventory>[0] {
    return {
        getServerCapabilities: () => ({ tools: {}, resources: {} }),
        listTools: async () => ({
            tools: [
                { name: expectedTools[0]!, inputSchema: { type: "object" } },
                {
                    name: toolName,
                    inputSchema: advertisedInput(renderGoalProbeInputSchema),
                    outputSchema: outputSchema(renderGoalProbeOutputSchema),
                    _meta: { ui: { resourceUri: GOAL_UI_URI } }
                }
            ]
        }),
        listResources: async () => ({
            resources: [
                {
                    name: GOAL_UI_NAME,
                    uri: GOAL_UI_URI,
                    mimeType: GOAL_UI_MIME
                }
            ]
        }),
        listResourceTemplates: async () => ({ resourceTemplates: [] }),
        readResource: async (parameters) => {
            assert.equal(parameters.uri, GOAL_UI_URI);
            return {
                contents: [
                    {
                        uri: GOAL_UI_URI,
                        mimeType: GOAL_UI_MIME,
                        text: GOAL_UI_HTML,
                        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } }
                    }
                ]
            };
        },
        ...overrides
    };
}

test("installer inventory accepts exactly the approved static goal UI", async () => {
    await verifyApprovedMcpInventory(fixture(), expectedTools, workspacePrefix);
});

test("combined gateway inventory rejects stale exact delegation schemas without executing any task", async () => {
    const contract = z.toJSONSchema(providerRoutingIntentSchema, { io: "input" });
    delete contract.$schema;
    const single: Tool = { name: "xacpx__delegate_request", inputSchema: { type: "object", properties: { routingConstraint: contract } } };
    const batch: Tool = {
        name: "xacpx__delegate_batch",
        inputSchema: {
            type: "object",
            properties: { tasks: { type: "array", items: { type: "object", properties: { routingConstraint: contract } } } }
        }
    };
    const expected = [single.name, batch.name];
    const verify = (tools: Tool[]) =>
        verifyApprovedMcpInventory(
            fixture({
                getServerCapabilities: () => ({ tools: {} }),
                listTools: async () => ({ tools })
            }),
            expected
        );
    await verify([single, batch]);
    await assert.rejects(verify([{ ...single, inputSchema: { type: "object", properties: {} } }, batch]), /delegation routing constraint/u);
    await assert.rejects(
        verify([{ ...single, inputSchema: { ...single.inputSchema, required: ["routingConstraint"] } }, batch]),
        /delegation routing constraint/u
    );
    await assert.rejects(
        verify([single, { ...batch, inputSchema: { type: "object", properties: { tasks: { type: "array", items: { type: "object" } } } } }]),
        /delegation routing constraint/u
    );
});

test("the live inventory probe rejects stale widget bytes and tool schemas", async () => {
    const approved = fixture();
    const listed = await approved.listTools();
    let advertisedTools = listed.tools;
    let html = GOAL_UI_HTML;
    const gateway = createServer(async (request, response) => {
        if (request.headers.authorization !== "Bearer fixture-inventory-key") {
            response.writeHead(401).end();
            return;
        }
        const server = new Server(
            { name: "fixture-gateway", version: "1.0.0" },
            {
                capabilities: { tools: {}, resources: {} }
            }
        );
        server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: advertisedTools }));
        server.setRequestHandler(ListResourcesRequestSchema, () => approved.listResources());
        server.setRequestHandler(ListResourceTemplatesRequestSchema, () => approved.listResourceTemplates());
        server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
            const resource = await approved.readResource(params);
            return { contents: [{ ...resource.contents[0]!, text: html }] };
        });
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        await server.connect(transport);
        try {
            await transport.handleRequest(request, response);
        } finally {
            await server.close();
        }
    });
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    try {
        const address = gateway.address();
        assert.ok(address && typeof address !== "string");
        const endpoint = new URL(`http://127.0.0.1:${address.port}/mcp`);
        const inspect = () => inspectLiveMcpInventory(endpoint, "fixture-inventory-key", expectedTools, workspacePrefix);
        assert.deepEqual(await inspect(), { status: "ok", tools: expectedTools });
        html = "<html>stale widget</html>";
        assert.deepEqual(await inspect(), {
            status: "contract-mismatch",
            tools: expectedTools,
            reason: "MCP resource content does not match the approved static UI"
        });
        html = GOAL_UI_HTML;
        advertisedTools = listed.tools.map((tool) =>
            tool.name === toolName ? { ...tool, inputSchema: { type: "object", properties: { mode: { const: "manual" } } } } : tool
        );
        assert.deepEqual(await inspect(), {
            status: "contract-mismatch",
            tools: expectedTools,
            reason: `Approved goal input schema is missing or invalid for ${toolName}`
        });
        advertisedTools = listed.tools.map((tool) => (tool.name === toolName ? { ...tool, outputSchema: { type: "object" } } : tool));
        assert.deepEqual(await inspect(), {
            status: "contract-mismatch",
            tools: expectedTools,
            reason: `Approved goal output schema is missing or invalid for ${toolName}`
        });
    } finally {
        await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
});

test("advertised bridge schemas require the fields of exactly one action", () => {
    const validator = new AjvJsonSchemaValidator();
    const probe = validator.getValidator(probeInput as JsonSchemaType);
    const continuation = validator.getValidator(continuationInput as JsonSchemaType);
    const permit = "b023c238-acdf-4729-bff1-c3ddd59544ff";
    const dispatchId = "698858a9-1821-4557-adb2-28d311392c6a";
    const settlementToken = "ac163741-3c70-4bcb-9d76-d57b1cb5ed6a";
    const probeClaim = { permit, widgetResourceUri: GOAL_UI_URI };
    const probeReport = { settlementToken, outcome: "acknowledged" };
    const claim = { action: "claim", dispatchId, expectedRevision: 0, permit };
    const settle = { action: "settle", dispatchId, settlementToken, outcome: "acknowledged" };

    const ambiguity = { reason: "rpc_error", rpcErrorCode: -32_001 };
    const ambiguousReport = { settlementToken, outcome: "ambiguous", ambiguity };
    for (const input of [probeClaim, probeReport, ambiguousReport]) assert.equal(probe(input).valid, true);
    for (const input of [
        {},
        { permit },
        { ...probeClaim, ...probeReport },
        { settlementToken, outcome: "ambiguous" },
        { ...probeReport, ambiguity },
        { ...ambiguousReport, ambiguity: { ...ambiguity, message: "Private host error" } },
        { ...ambiguousReport, ambiguity: { ...ambiguity, rpcErrorCode: 2_147_483_648 } }
    ]) {
        assert.equal(probe(input).valid, false);
    }
    for (const input of [claim, settle]) assert.equal(continuation(input).valid, true);
    for (const input of [
        { action: "claim", dispatchId, permit },
        { ...settle, permit },
        { ...claim, settlementToken }
    ]) {
        assert.equal(continuation(input).valid, false);
    }
});

test("installer inventory verifies all canonical workspace goal operation schemas", async () => {
    const operationContracts = [
        ["get_goal", chatgptGoalLookupInputSchema, chatgptGoalLookupOutputSchema],
        ["set_goal", chatgptGoalStartToolInputSchema, chatgptGoalStartOutputSchema],
        ["update_goal", chatgptGoalUpdateToolInputSchema, chatgptGoalMutationOutputSchema],
        ["clear_goal", chatgptGoalClearToolInputSchema, chatgptGoalMutationOutputSchema],
        [GOAL_CONTINUE_TOOL, requestContinuationInputSchema, requestContinuationOutputSchema]
    ] as const;
    assert.deepEqual([...WORKSPACE_GOAL_TOOL_NAMES].sort(compareByName), operationContracts.map(([name]) => name).sort(compareByName));

    const { tools } = await fixture().listTools();
    for (const [shortName, input, output] of operationContracts) {
        const name = goalOperationsPrefix + shortName;
        const descriptor: Tool = {
            name,
            inputSchema: advertisedIncurInput(input),
            outputSchema: incurOutputSchema(output),
            ...(shortName === "set_goal" && { _meta: { ui: { resourceUri: GOAL_UI_URI } } })
        };
        const verify = (tool: Tool) =>
            verifyApprovedMcpInventory(fixture({ listTools: async () => ({ tools: [...tools, tool] }) }), [...expectedTools, name], workspacePrefix);
        await verify(descriptor);
        await assert.rejects(verify({ ...descriptor, inputSchema: { type: "object", properties: {} } }), /goal input schema/u);
        await assert.rejects(verify({ ...descriptor, outputSchema: undefined }), /goal output schema/u);
    }
});

test("installer inventory rejects an absent or stale enrollment widget link even when the probe is correct", async () => {
    const { tools } = await fixture().listTools();
    const name = goalOperationsPrefix + "set_goal";
    const descriptor: Tool = {
        name,
        inputSchema: advertisedIncurInput(chatgptGoalStartToolInputSchema),
        outputSchema: incurOutputSchema(chatgptGoalStartOutputSchema),
        _meta: { ui: { resourceUri: GOAL_UI_URI } }
    };
    const verify = (tool: Tool) =>
        verifyApprovedMcpInventory(fixture({ listTools: async () => ({ tools: [...tools, tool] }) }), [...expectedTools, name], workspacePrefix);
    await verify(descriptor);
    for (const meta of [{}, { ui: {} }, { ui: { resourceUri: "ui://autodev/stale.html" } }]) {
        await assert.rejects(verify({ ...descriptor, _meta: meta }), /goal UI tool metadata/u);
    }
});

test("installer inventory derives continuation app metadata from its app-only bridge grant", async () => {
    const bridgeName = workspacePrefix + GOAL_CONTINUE_BRIDGE_TOOL;
    const continuationName = goalOperationsPrefix + GOAL_CONTINUE_TOOL;
    const { tools } = await fixture().listTools();
    const bridge = {
        name: bridgeName,
        inputSchema: continuationInput,
        outputSchema: outputSchema(continuationBridgeOutputSchema),
        _meta: { ui: { visibility: ["app"] } }
    };
    const continuation = {
        name: continuationName,
        inputSchema: advertisedIncurInput(requestContinuationInputSchema),
        outputSchema: incurOutputSchema(requestContinuationOutputSchema),
        _meta: { ui: { resourceUri: GOAL_UI_URI } }
    };
    const expected = [...expectedTools, bridgeName, continuationName];
    const verify = (bridgeTool: Tool, continuationTool: Tool) =>
        verifyApprovedMcpInventory(
            fixture({ listTools: async () => ({ tools: [...tools, bridgeTool, continuationTool] }) }),
            expected,
            workspacePrefix
        );

    await verify(bridge, continuation);
    await assert.rejects(verify(bridge, withoutMetadata(continuation)), /goal UI tool metadata/u);
    await assert.rejects(verify(withoutMetadata(bridge), continuation), /app-only tool metadata/u);
});

test("installer inventory preserves the app-only diagnostic claim metadata", async () => {
    const claimName = "workspace__" + GOAL_UI_CLAIM_TOOL;
    const baseline = fixture();
    const { tools } = await baseline.listTools();
    const claim = {
        name: claimName,
        inputSchema: probeInput,
        outputSchema: outputSchema(probeBridgeOutputSchema),
        _meta: { ui: { visibility: ["app"] } }
    };
    const expected = [...expectedTools, claimName];
    await verifyApprovedMcpInventory(fixture({ listTools: async () => ({ tools: [...tools, claim] }) }), expected, workspacePrefix);
    const { oneOf: _alternatives, ...flatInput } = probeInput;
    for (const inputSchema of [{ type: "object" as const, properties: {} }, flatInput]) {
        await assert.rejects(
            verifyApprovedMcpInventory(
                fixture({ listTools: async () => ({ tools: [...tools, { ...claim, inputSchema }] }) }),
                expected,
                workspacePrefix
            ),
            /goal input schema/u
        );
    }
    for (const ui of [{}, { visibility: ["model", "app"] }]) {
        await assert.rejects(
            verifyApprovedMcpInventory(
                fixture({
                    listTools: async () => ({
                        tools: [...tools, { ...claim, _meta: { ui } }]
                    })
                }),
                expected,
                workspacePrefix
            ),
            /app-only tool metadata/u
        );
    }
});

test("installer inventory validates the private enrollment proof bridge schema and app-only boundary", async () => {
    const name = workspacePrefix + GOAL_ENROLLMENT_PROOF_TOOL;
    const { tools } = await fixture().listTools();
    const descriptor = {
        name,
        inputSchema: advertisedInput(goalEnrollmentProofInputSchema),
        outputSchema: outputSchema(goalEnrollmentProofOutputSchema),
        _meta: { ui: { visibility: ["app"] } }
    };
    const expected = [...expectedTools, name];
    const verify = (proofTool: Tool) =>
        verifyApprovedMcpInventory(fixture({ listTools: async () => ({ tools: [...tools, proofTool] }) }), expected, workspacePrefix);

    await verify(descriptor);
    await assert.rejects(verify(withoutMetadata(descriptor)), /app-only tool metadata/u);
    await assert.rejects(verify({ ...descriptor, inputSchema: { type: "object", properties: {} } }), /goal input schema/u);
    await assert.rejects(verify({ ...descriptor, outputSchema: { type: "object" } }), /goal output schema/u);
});

test("installer inventory preserves the model-only read-only diagnostic status contract", async () => {
    const name = "workspace__" + GOAL_UI_STATUS_TOOL;
    const { tools } = await fixture().listTools();
    const descriptor = {
        name,
        inputSchema: advertisedInput(goalProbeStatusInputSchema),
        outputSchema: outputSchema(goalProbeStatusOutputSchema),
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ["model"] } }
    };
    const verify = (statusTool: typeof descriptor) =>
        verifyApprovedMcpInventory(
            fixture({ listTools: async () => ({ tools: [...tools, statusTool] }) }),
            [...expectedTools, name],
            workspacePrefix
        );
    await verify(descriptor);
    await assert.rejects(
        verify({ ...descriptor, inputSchema: { type: "object", properties: { permit: { type: "string" } } } }),
        /goal input schema/u
    );
    await assert.rejects(verify({ ...descriptor, outputSchema: { type: "object" } }), /goal output schema/u);
    await assert.rejects(
        verify({
            ...descriptor,
            outputSchema: {
                ...descriptor.outputSchema,
                properties: { ...descriptor.outputSchema.properties, hostDelivery: { const: "observed" } }
            }
        }),
        /goal output schema/u
    );
    await assert.rejects(verify({ ...descriptor, _meta: { ui: { visibility: ["app"] } } }), /status contract/u);
    await assert.rejects(verify({ ...descriptor, annotations: { readOnlyHint: false } }), /status contract/u);
});

test("installer inventory requires the reviewed continuation widget and app-only bridge", async () => {
    const { tools } = await fixture().listTools();
    const request = {
        name: goalOperationsPrefix + GOAL_CONTINUE_TOOL,
        inputSchema: advertisedIncurInput(requestContinuationInputSchema),
        outputSchema: incurOutputSchema(requestContinuationOutputSchema),
        _meta: { ui: { resourceUri: GOAL_UI_URI } }
    };
    const bridge = {
        name: "workspace__" + GOAL_CONTINUE_BRIDGE_TOOL,
        inputSchema: continuationInput,
        outputSchema: outputSchema(continuationBridgeOutputSchema),
        _meta: { ui: { visibility: ["app"] } }
    };
    const verify = (toolsUnderTest: typeof tools, resources?: Record<string, never> | { listChanged: true }) =>
        verifyApprovedMcpInventory(
            fixture({
                getServerCapabilities: () => ({ tools: {}, resources: resources ?? { listChanged: true } }),
                listTools: async () => ({ tools: [...tools, ...toolsUnderTest] })
            }),
            [...expectedTools, request.name, bridge.name],
            workspacePrefix
        );
    await verify([request, bridge], { listChanged: true });
    await verify([request, bridge], {});
    await assert.rejects(verify([{ ...request, inputSchema: { ...request.inputSchema, required: [] } }, bridge]), /goal input schema/u);
    const { oneOf: _alternatives, ...flatInput } = continuationInput;
    for (const inputSchema of [{ type: "object" as const, properties: {} }, flatInput]) {
        await assert.rejects(verify([request, { ...bridge, inputSchema }]), /goal input schema/u);
    }
    await assert.rejects(verify([{ ...request, _meta: { ui: { resourceUri: "ui://other" } } }, bridge]), /goal UI tool metadata/u);
    await assert.rejects(verify([request, { ...bridge, _meta: { ui: { visibility: ["model", "app"] } } }]), /app-only tool metadata/u);
});

test("installer inventory accepts a continuation-only role and rejects a widget for a missing bridge", async () => {
    const request = {
        name: goalOperationsPrefix + GOAL_CONTINUE_TOOL,
        inputSchema: advertisedIncurInput(requestContinuationInputSchema),
        outputSchema: incurOutputSchema(requestContinuationOutputSchema),
        _meta: { ui: { resourceUri: GOAL_UI_URI } }
    };
    const bridge = {
        name: workspacePrefix + GOAL_CONTINUE_BRIDGE_TOOL,
        inputSchema: continuationInput,
        outputSchema: outputSchema(continuationBridgeOutputSchema),
        _meta: { ui: { visibility: ["app"] } }
    };
    await verifyApprovedMcpInventory(
        fixture({
            getServerCapabilities: () => ({ tools: {}, resources: { listChanged: true } }),
            listTools: async () => ({ tools: [request, bridge] })
        }),
        [request.name, bridge.name],
        workspacePrefix
    );
    const requestWithoutBridge = fixture({
        getServerCapabilities: () => ({ tools: {}, resources: { listChanged: true } }),
        listTools: async () => ({ tools: [request] })
    });
    await assert.rejects(verifyApprovedMcpInventory(requestWithoutBridge, [request.name], workspacePrefix), /goal UI tool metadata/u);
    await verifyApprovedMcpInventory(
        fixture({
            ...requestWithoutBridge,
            listTools: async () => ({
                tools: [
                    {
                        name: request.name,
                        inputSchema: request.inputSchema,
                        outputSchema: request.outputSchema
                    }
                ]
            })
        }),
        [request.name],
        workspacePrefix
    );
});

test("installer inventory rejects resources on unapproved and local surfaces", async () => {
    await assert.rejects(verifyApprovedMcpInventory(fixture(), expectedTools), /Unreviewed MCP resource capability/u);
    await verifyApprovedMcpInventory(
        fixture({
            getServerCapabilities: () => ({ tools: {} }),
            listTools: async () => ({
                tools: [{ name: "read_text_file", inputSchema: { type: "object" } }]
            }),
            listResources: async () => assert.fail("unapproved resource listing"),
            listResourceTemplates: async () => assert.fail("unapproved template listing"),
            readResource: async () => assert.fail("unapproved resource read")
        }),
        ["read_text_file"]
    );
});

test("installer inventory rejects missing or expanded resource capabilities", async () => {
    for (const capabilities of [
        { tools: {} },
        { tools: {}, resources: { subscribe: true } },
        { tools: {}, resources: { listChanged: true } },
        { tools: {}, resources: {}, prompts: {} },
        { tools: {}, resources: {}, logging: {} },
        { tools: {}, resources: {}, completions: {} }
    ] satisfies NonNullable<ReturnType<Client["getServerCapabilities"]>>[]) {
        await assert.rejects(
            verifyApprovedMcpInventory(fixture({ getServerCapabilities: () => capabilities }), expectedTools, workspacePrefix),
            /capability/u
        );
    }
});

test("installer inventory rejects missing metadata, extra tools and duplicate tools", async () => {
    const catalogue = await fixture().listTools();
    const [fileTool, approvedTool] = catalogue.tools;
    assert.ok(fileTool && approvedTool);
    const inputSchema = fileTool.inputSchema;
    for (const tools of [
        [fileTool, { ...approvedTool, _meta: {} }],
        [fileTool, { ...approvedTool, _meta: { ui: { resourceUri: "ui://other" } } }],
        [fileTool, approvedTool, fileTool],
        [fileTool, approvedTool, { name: "unapproved", inputSchema }]
    ]) {
        const isDuplicateCase = tools.length === 3 && tools[0] === fileTool && tools[2] === fileTool;
        await assert.rejects(
            verifyApprovedMcpInventory(fixture({ listTools: async () => ({ tools }) }), expectedTools, workspacePrefix),
            isDuplicateCase
                ? (error: unknown) =>
                      error instanceof Error && (error as Error & { diagnosticDetail?: unknown }).diagnosticDetail === "duplicate-only"
                : /metadata|reviewed grants/u
        );
    }
});

test("installer inventory mismatch diagnostics classify tool list differences", async () => {
    const catalogue = await fixture().listTools();
    const [fileTool, approvedTool] = catalogue.tools;
    assert.ok(fileTool && approvedTool);
    const inputSchema = fileTool.inputSchema;
    const mismatches = [
        { tools: [approvedTool], diagnosticDetail: "missing-only", diagnosticNamespaces: ["filesystem"] },
        {
            tools: [fileTool, approvedTool, { name: "unapproved", inputSchema }],
            diagnosticDetail: "unexpected-only",
            diagnosticNamespaces: []
        },
        { tools: [fileTool, approvedTool, fileTool], diagnosticDetail: "duplicate-only", diagnosticNamespaces: [] },
        { tools: [approvedTool, { name: "unapproved", inputSchema }], diagnosticDetail: "mixed", diagnosticNamespaces: ["filesystem"] }
    ] satisfies Array<{
        tools: Tool[];
        diagnosticDetail: "missing-only" | "unexpected-only" | "duplicate-only" | "mixed";
        diagnosticNamespaces: string[];
    }>;

    await Promise.all(
        mismatches.map(async ({ tools, diagnosticDetail, diagnosticNamespaces }) =>
            assert.rejects(
                verifyApprovedMcpInventory(fixture({ listTools: async () => ({ tools }) }), expectedTools, workspacePrefix),
                (error: unknown) => {
                    assert.ok(error instanceof Error);
                    const inventoryError = error as Error & { diagnosticDetail?: unknown; diagnosticNamespaces?: unknown };
                    assert.equal(inventoryError.diagnosticDetail, diagnosticDetail);
                    assert.deepEqual(inventoryError.diagnosticNamespaces, diagnosticNamespaces);
                    return true;
                }
            )
        )
    );
});

test("unknown MCP inventory namespaces collapse to a safe diagnostic", async () => {
    const catalogue = await fixture().listTools();
    const [, approvedTool] = catalogue.tools;
    assert.ok(approvedTool);
    const expected = ["private-server__read_secret", toolName];

    await assert.rejects(
        verifyApprovedMcpInventory(fixture({ listTools: async () => ({ tools: [approvedTool] }) }), expected, workspacePrefix),
        (error: unknown) => {
            assert.ok(error instanceof Error);
            const inventoryError = error as Error & { diagnosticDetail?: unknown; diagnosticNamespaces?: unknown };
            assert.equal(inventoryError.diagnosticDetail, "missing-only");
            assert.deepEqual(inventoryError.diagnosticNamespaces, ["other"]);
            assert.match(preflightFailureKind(error), /missing-namespaces=other/u);
            assert.doesNotMatch(preflightFailureKind(error), /private-server|read_secret/u);
            return true;
        }
    );
});

test("installer inventory rejects extra resources, incomplete catalogues, and templates", async () => {
    const descriptor = {
        name: GOAL_UI_NAME,
        uri: GOAL_UI_URI,
        mimeType: GOAL_UI_MIME
    };
    for (const result of [
        { resources: [] },
        { resources: [descriptor, { name: "other", uri: "ui://other" }] },
        { resources: [{ ...descriptor, mimeType: "text/plain" }] },
        { resources: [descriptor], nextCursor: "more" }
    ]) {
        await assert.rejects(
            verifyApprovedMcpInventory(fixture({ listResources: async () => result }), expectedTools, workspacePrefix),
            /catalogue/u
        );
    }
    await assert.rejects(
        verifyApprovedMcpInventory(
            fixture({
                listResourceTemplates: async () => ({
                    resourceTemplates: [{ name: "dynamic", uriTemplate: "file:///{path}" }]
                })
            }),
            expectedTools,
            workspacePrefix
        ),
        /catalogue/u
    );
});

test("installer inventory rejects modified resource content or CSP", async () => {
    const content = {
        uri: GOAL_UI_URI,
        mimeType: GOAL_UI_MIME,
        text: GOAL_UI_HTML,
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } }
    };
    for (const item of [
        { ...content, text: "<html>unexpected</html>" },
        { ...content, uri: "ui://other" },
        { ...content, _meta: {} },
        {
            ...content,
            _meta: {
                ui: {
                    csp: { connectDomains: ["https://example.com"], resourceDomains: [] }
                }
            }
        }
    ]) {
        await assert.rejects(
            verifyApprovedMcpInventory(fixture({ readResource: async () => ({ contents: [item] }) }), expectedTools, workspacePrefix),
            /resource content/u
        );
    }
});

test("preflightFailureKind summarizes allowlisted Zod issue paths and source locations", () => {
    class SyntheticZodError extends Error {
        readonly issues = [
            { code: "invalid_type", path: ["servers", "secretServerName", "tools", 0] },
            { code: "unrecognized_code", path: ["unknownField"] }
        ];
        override name = "ZodError";
        override stack = "ZodError: Validation failed\n    at parse (/repo/runtime/src/mcp/chatgpt-supergateway-probe.ts:553:12)";
    }
    assert.equal(
        preflightFailureKind(new SyntheticZodError("Validation failed")),
        "ZodError invalid_type@servers.<key>.tools[0],validation@<key> at chatgpt-supergateway-probe.ts:553"
    );
});
