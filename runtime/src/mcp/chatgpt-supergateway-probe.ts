import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { availableParallelism } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "incur";

import { localPoolServerKey, qualifiedToolNames, supergatewayConfigSchema } from "../config/render-chatgpt-supergateway.ts";
import { withXacpxDiscoveryProbe } from "../router/xacpx-discovery.ts";
import { didStopChild, didWaitForProbe } from "../shared/bounded-wait.ts";
import { isEntryPoint } from "../shared/entry-point.ts";
import { supergatewaySpawnCommand } from "../shared/executable-path.ts";
import { mapConcurrentOrdered } from "../shared/map-concurrent-ordered.ts";
import { compareStrings } from "../shared/sorting.ts";
import {
    GOAL_CONTINUE_TOOL,
    MCP_SERVER_AUTODEV,
    MCP_SERVER_COCOINDEX,
    MCP_SERVER_CODE_GRAPH,
    MCP_SERVER_COMMANDS,
    MCP_SERVER_CONTEXT7,
    MCP_SERVER_DELIVERY,
    MCP_SERVER_EXA,
    MCP_SERVER_FILESYSTEM,
    MCP_SERVER_GITHUB,
    MCP_SERVER_GOOGLE_DEVELOPER_KNOWLEDGE,
    MCP_SERVER_LSP,
    MCP_SERVER_OPENAI_DEVELOPER_DOCS,
    MCP_SERVER_PLAYTEST,
    MCP_SERVER_PLAYWRIGHT,
    MCP_SERVER_XACPX,
    WORKSPACE_GOAL_SERVER,
    WORKSPACE_GOAL_TOOL_NAMES,
    WORKSPACE_GOAL_TOOL_PREFIX
} from "../shared/tool-names.ts";
import { type McpBackendStartupFailure, readMcpBackendStartupFailure } from "./backend-startup-diagnostics.ts";
import {
    CHATGPT_MCP_BACKEND_COLD_START_TIMEOUT_MS,
    CHATGPT_MCP_POOL_PORT_ENV,
    CHATGPT_MCP_POOL_TOKEN_ENV,
    chatgptBackendPoolConfigSchema,
    type ChatgptBackendPoolHandle,
    startChatgptBackendPool
} from "./chatgpt-backend-pool.ts";
import {
    GOAL_CONTINUE_BRIDGE_TOOL,
    GOAL_ENROLLMENT_PROOF_TOOL,
    GOAL_UI_CLAIM_TOOL,
    GOAL_UI_HTML,
    GOAL_UI_MIME,
    GOAL_UI_NAME,
    GOAL_UI_STATUS_TOOL,
    GOAL_UI_TOOL,
    GOAL_UI_URI,
    hasGoalContinuationWidget,
    hasGoalUiResource
} from "./chatgpt-goal-ui.ts";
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
} from "./chatgpt-goals.ts";
import { createGatewayAdmission } from "./gateway-admission.ts";
import { createGatewayBackendServices } from "./gateway-backend-services.ts";
import { closeToolDiscoverySession, listPaginatedMcpTools } from "./tool-discovery.ts";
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
    renderGoalProbeOutputSchema,
    WORKSPACE_CONTROL_SERVER
} from "./workspace-control.ts";
import { hasCanonicalRoutingConstraint } from "./xacpx-routing-tool-contract.ts";

async function allocateLoopbackPort(): Promise<number> {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
        server.close();
        throw new Error("Failed to allocate loopback probe port");
    }
    const { port } = address;
    await new Promise<void>((resolve) => {
        server.close(() => resolve());
    });
    return port;
}

type InventoryClient = Pick<Client, "getServerCapabilities" | "listTools" | "listResources" | "listResourceTemplates" | "readResource">;

// Only locally constructed validation errors are safe to expose.
type ApprovedMcpInventoryDiagnosticCode =
    | "delegation_routing_constraint_mismatch"
    | "goal_input_schema_mismatch"
    | "goal_output_schema_mismatch"
    | "goal_ui_tool_metadata_mismatch"
    | "goal_probe_claim_metadata_mismatch"
    | "goal_probe_status_contract_mismatch"
    | "unreviewed_non_tool_capability"
    | "unreviewed_resource_capability"
    | "resource_capability_shape_mismatch"
    | "tool_inventory_mismatch"
    | "resource_catalogue_mismatch"
    | "resource_content_mismatch"
    | "live_inventory_failure";

type ToolInventoryDiagnosticDetail = "missing-only" | "unexpected-only" | "duplicate-only" | "mixed";
type SafeToolInventoryNamespace =
    | "autodev"
    | "code-graph"
    | "cocoindex-code"
    | "commands"
    | "context7"
    | "delivery"
    | "exa"
    | "filesystem"
    | "github"
    | "googleDeveloperKnowledge"
    | "lsp"
    | "openaiDeveloperDocs"
    | "playtest"
    | "playwright"
    | "xacpx"
    | "workspace-control"
    | "workspace-goals"
    | "other";

const SAFE_TOOL_INVENTORY_NAMESPACE_LABELS: Record<string, SafeToolInventoryNamespace> = {
    [MCP_SERVER_AUTODEV.replaceAll("-", "_")]: "autodev",
    [MCP_SERVER_CODE_GRAPH.replaceAll("-", "_")]: "code-graph",
    [MCP_SERVER_COCOINDEX.replaceAll("-", "_")]: "cocoindex-code",
    [MCP_SERVER_COMMANDS.replaceAll("-", "_")]: "commands",
    [MCP_SERVER_CONTEXT7.replaceAll("-", "_")]: "context7",
    [MCP_SERVER_DELIVERY.replaceAll("-", "_")]: "delivery",
    [MCP_SERVER_EXA.replaceAll("-", "_")]: "exa",
    [MCP_SERVER_FILESYSTEM.replaceAll("-", "_")]: "filesystem",
    [MCP_SERVER_GITHUB.replaceAll("-", "_")]: "github",
    [MCP_SERVER_GOOGLE_DEVELOPER_KNOWLEDGE.replaceAll("-", "_")]: "googleDeveloperKnowledge",
    [MCP_SERVER_LSP.replaceAll("-", "_")]: "lsp",
    [MCP_SERVER_OPENAI_DEVELOPER_DOCS.replaceAll("-", "_")]: "openaiDeveloperDocs",
    [MCP_SERVER_PLAYTEST.replaceAll("-", "_")]: "playtest",
    [MCP_SERVER_PLAYWRIGHT.replaceAll("-", "_")]: "playwright",
    [MCP_SERVER_XACPX.replaceAll("-", "_")]: "xacpx",
    [WORKSPACE_CONTROL_SERVER.replaceAll("-", "_")]: "workspace-control",
    [WORKSPACE_GOAL_SERVER.replaceAll("-", "_")]: "workspace-goals"
};

const SAFE_PREFLIGHT_DIAGNOSTIC_NAMESPACES = new Set<SafeToolInventoryNamespace>([...Object.values(SAFE_TOOL_INVENTORY_NAMESPACE_LABELS), "other"]);

function safeToolInventoryNamespace(toolName: string): SafeToolInventoryNamespace {
    const separator = toolName.indexOf("__");
    if (separator <= 0) return "other";
    const namespace = toolName.slice(0, separator);
    return Object.hasOwn(SAFE_TOOL_INVENTORY_NAMESPACE_LABELS, namespace) ? SAFE_TOOL_INVENTORY_NAMESPACE_LABELS[namespace]! : "other";
}

function describeToolInventoryMismatch(
    expectedTools: readonly string[],
    actualToolNames: readonly string[]
): { diagnosticDetail: ToolInventoryDiagnosticDetail; missingTools: string[]; missingNamespaces: SafeToolInventoryNamespace[] } {
    const expectedNames = new Set(expectedTools);
    const actualCounts = new Map<string, number>();
    for (const name of actualToolNames) actualCounts.set(name, (actualCounts.get(name) ?? 0) + 1);

    let hasUnexpected = false;
    let hasDuplicate = false;
    for (const [name, count] of actualCounts) {
        if (count > 1) hasDuplicate = true;
        if (expectedNames.has(name)) continue;
        hasUnexpected = true;
    }
    const missingTools = expectedTools.filter((name) => !actualCounts.has(name));
    const missingNamespaces = [...new Set(missingTools.map(safeToolInventoryNamespace))].sort(compareStrings);
    const hasMissing = missingTools.length > 0;

    const differenceCount = Number(hasMissing) + Number(hasUnexpected) + Number(hasDuplicate);
    if (differenceCount === 1) {
        if (hasMissing) return { diagnosticDetail: "missing-only", missingTools, missingNamespaces };
        if (hasUnexpected) return { diagnosticDetail: "unexpected-only", missingTools, missingNamespaces };
        return { diagnosticDetail: "duplicate-only", missingTools, missingNamespaces };
    }
    return { diagnosticDetail: "mixed", missingTools, missingNamespaces };
}

interface BackendStartupDiagnostic {
    namespace: SafeToolInventoryNamespace;
    failure: McpBackendStartupFailure;
}

class ApprovedMcpInventoryError extends Error {
    readonly diagnosticCode: ApprovedMcpInventoryDiagnosticCode;
    readonly diagnosticDetail: ToolInventoryDiagnosticDetail | undefined;
    readonly diagnosticNamespaces: SafeToolInventoryNamespace[] | undefined;
    readonly backendFailures: ReadonlyArray<BackendStartupDiagnostic>;

    constructor(
        diagnosticCode: ApprovedMcpInventoryDiagnosticCode,
        message: string,
        diagnosticDetail?: ToolInventoryDiagnosticDetail,
        diagnosticNamespaces?: SafeToolInventoryNamespace[],
        backendFailures: ReadonlyArray<BackendStartupDiagnostic> = []
    ) {
        super(message);
        this.name = "ApprovedMcpInventoryError";
        this.diagnosticCode = diagnosticCode;
        this.diagnosticDetail = diagnosticDetail;
        this.diagnosticNamespaces = diagnosticNamespaces;
        this.backendFailures = backendFailures;
    }
}

/**
Validate the actual negotiated surface, not just its tool names. The reviewed
non-tool capability is the static goal UI on an authenticated workspace
surface. Local and all other surfaces remain tools-only (with native Tasks
where applicable).
*/
export async function verifyApprovedMcpInventory(
    client: InventoryClient,
    expectedTools: readonly string[],
    approvedWorkspacePrefix?: string,
    reportPhase?: (phase: string) => void
): Promise<void> {
    const tools: Tool[] = [];
    reportPhase?.("tools/list");
    await listPaginatedMcpTools(client, (tool) => {
        tools.push(tool);
    });
    await verifyListedMcpInventory(client, tools, expectedTools, approvedWorkspacePrefix, reportPhase);
}

/**
How long the probe's Supergateway has to answer `/readyz`.
*/
const SUPERGATEWAY_READY_TIMEOUT_MS = 30_000;

/**
The surface name and path shapes the probe reports labels for.
*/
const SURFACE_NAME_PATTERN = /^[a-z0-9-]+$/u;
const LOCAL_SURFACE_PATH_PATTERN = /^\/local\/[a-z0-9-]+\/[a-zA-Z0-9_.-]+$/u;

const goalUiSchemas = {
    [GOAL_UI_TOOL]: [renderGoalProbeInputSchema, renderGoalProbeOutputSchema],
    [GOAL_UI_STATUS_TOOL]: [goalProbeStatusInputSchema, goalProbeStatusOutputSchema],
    [GOAL_UI_CLAIM_TOOL]: [probeBridgeInputSchema, probeBridgeOutputSchema],
    [GOAL_ENROLLMENT_PROOF_TOOL]: [goalEnrollmentProofInputSchema, goalEnrollmentProofOutputSchema],
    [GOAL_CONTINUE_BRIDGE_TOOL]: [continuationBridgeInputSchema, continuationBridgeOutputSchema]
} satisfies Record<string, readonly [z.ZodObject, z.ZodObject]>;

function incurToolSchemaEntries(schemas: Record<string, readonly [z.ZodObject, z.ZodObject]>) {
    return new Map(
        Object.entries(schemas).map(([name, [input, output]]) => {
            const outputSchema = z.toJSONSchema(output, { target: "draft-2020-12", io: "output" });
            delete outputSchema.$schema;
            return [
                name,
                {
                    input: z.toJSONSchema(input, { target: "draft-2020-12", io: "input" }),
                    output: outputSchema
                }
            ];
        })
    );
}

const goalUiToolSchemas = incurToolSchemaEntries(goalUiSchemas);

const workspaceGoalOperationSchemas = {
    get_goal: [chatgptGoalLookupInputSchema, chatgptGoalLookupOutputSchema],
    set_goal: [chatgptGoalStartToolInputSchema, chatgptGoalStartOutputSchema],
    update_goal: [chatgptGoalUpdateToolInputSchema, chatgptGoalMutationOutputSchema],
    clear_goal: [chatgptGoalClearToolInputSchema, chatgptGoalMutationOutputSchema],
    [GOAL_CONTINUE_TOOL]: [requestContinuationInputSchema, requestContinuationOutputSchema]
} satisfies Record<string, readonly [z.ZodObject, z.ZodObject]>;

const workspaceGoalOperationsPrefix = WORKSPACE_GOAL_TOOL_PREFIX;
const workspaceGoalOperationToolSchemas = incurToolSchemaEntries(workspaceGoalOperationSchemas);

function verifyGoalToolSchemas(tool: Tool, shortName: string, prefix: string): void {
    const schemas = prefix === workspaceGoalOperationsPrefix ? workspaceGoalOperationToolSchemas.get(shortName) : goalUiToolSchemas.get(shortName);
    if (!schemas) return;
    if (!isDeepStrictEqual(tool.inputSchema, schemas.input)) {
        throw new ApprovedMcpInventoryError("goal_input_schema_mismatch", `Approved goal input schema is missing or invalid for ${tool.name}`);
    }
    if (!isDeepStrictEqual(tool.outputSchema, schemas.output)) {
        throw new ApprovedMcpInventoryError("goal_output_schema_mismatch", `Approved goal output schema is missing or invalid for ${tool.name}`);
    }
}

const APP_ONLY_GOAL_TOOLS = new Set([GOAL_UI_CLAIM_TOOL, GOAL_CONTINUE_BRIDGE_TOOL, GOAL_ENROLLMENT_PROOF_TOOL]);

function verifyGoalToolMetadata(tool: Tool, prefix: string, hasContinuationWidget: boolean): void {
    if (!tool.name.startsWith(prefix)) return;
    const shortName = tool.name.slice(prefix.length);
    const expectedUi =
        shortName === "set_goal" || shortName === GOAL_UI_TOOL || (shortName === GOAL_CONTINUE_TOOL && hasContinuationWidget)
            ? { resourceUri: GOAL_UI_URI }
            : undefined;
    if ((expectedUi || shortName === GOAL_CONTINUE_TOOL) && !isDeepStrictEqual(tool._meta?.ui, expectedUi)) {
        throw new ApprovedMcpInventoryError("goal_ui_tool_metadata_mismatch", "Approved goal UI tool metadata is missing or invalid");
    }
    if (APP_ONLY_GOAL_TOOLS.has(shortName) && !isDeepStrictEqual(tool._meta?.ui, { visibility: ["app"] })) {
        throw new ApprovedMcpInventoryError("goal_probe_claim_metadata_mismatch", "Approved goal app-only tool metadata is missing or invalid");
    }
    if (
        shortName === GOAL_UI_STATUS_TOOL &&
        (!isDeepStrictEqual(tool._meta?.ui, { visibility: ["model"] }) || tool.annotations?.readOnlyHint !== true)
    ) {
        throw new ApprovedMcpInventoryError("goal_probe_status_contract_mismatch", "Approved goal probe status contract is missing or invalid");
    }
    verifyGoalToolSchemas(tool, shortName, prefix);
}

function verifyDelegationRoutingConstraints(tools: readonly Tool[]): void {
    for (const tool of tools) {
        const isBatch = tool.name === MCP_SERVER_XACPX + "__delegate_batch";
        if ((isBatch || tool.name === MCP_SERVER_XACPX + "__delegate_request") && !hasCanonicalRoutingConstraint(tool, isBatch)) {
            throw new ApprovedMcpInventoryError(
                "delegation_routing_constraint_mismatch",
                "Approved delegation routing constraint is missing or invalid for " + tool.name
            );
        }
    }
}

async function verifyListedMcpInventory(
    client: Omit<InventoryClient, "listTools">,
    tools: readonly Tool[],
    expectedTools: readonly string[],
    approvedWorkspacePrefix?: string,
    reportPhase?: (phase: string) => void
): Promise<void> {
    reportPhase?.("capability metadata and inventory validation");
    const goalOperationNames = new Set<string>(WORKSPACE_GOAL_TOOL_NAMES);
    const workspaceGoalTools = expectedTools
        .filter((name) => name.startsWith(workspaceGoalOperationsPrefix) && goalOperationNames.has(name.slice(workspaceGoalOperationsPrefix.length)))
        .map((name) => name.slice(workspaceGoalOperationsPrefix.length));
    const isApprovedWorkspace = approvedWorkspacePrefix !== undefined || workspaceGoalTools.length > 0;
    const controlTools = new Set(
        approvedWorkspacePrefix === undefined
            ? []
            : expectedTools.filter((name) => name.startsWith(approvedWorkspacePrefix)).map((name) => name.slice(approvedWorkspacePrefix.length))
    );
    const approvedResource = hasGoalUiResource(controlTools) || workspaceGoalTools.length > 0;
    const continuationWidget = hasGoalContinuationWidget(controlTools);
    const approvedPrefixes = [
        ...(approvedWorkspacePrefix === undefined ? [] : [approvedWorkspacePrefix]),
        ...(workspaceGoalTools.length > 0 ? [workspaceGoalOperationsPrefix] : [])
    ];
    const capabilities = client.getServerCapabilities();
    if (capabilities?.prompts || capabilities?.logging || capabilities?.completions) {
        throw new ApprovedMcpInventoryError("unreviewed_non_tool_capability", "Unreviewed non-tool MCP capability is exposed");
    }
    const resources = capabilities?.resources;
    if (approvedResource) {
        const expectedResourceCapabilities = workspaceGoalTools.length > 0 ? [{}, { listChanged: true }] : [{}];
        if (expectedResourceCapabilities.every((expected) => !isDeepStrictEqual(resources, expected))) {
            throw new ApprovedMcpInventoryError("resource_capability_shape_mismatch", "Approved goal resource capability is missing or invalid");
        }
    } else {
        if (resources !== undefined)
            throw new ApprovedMcpInventoryError("unreviewed_resource_capability", "Unreviewed MCP resource capability is exposed");
    }

    if (isApprovedWorkspace) {
        for (const tool of tools) {
            const prefix = approvedPrefixes.find((candidate) => tool.name.startsWith(candidate));
            if (prefix) verifyGoalToolMetadata(tool, prefix, continuationWidget);
        }
    }
    const toolNames = tools.map((tool) => tool.name).sort(compareStrings);
    if (!isDeepStrictEqual(toolNames, [...expectedTools].sort(compareStrings))) {
        const { diagnosticDetail, missingTools, missingNamespaces } = describeToolInventoryMismatch(expectedTools, toolNames);
        throw new ApprovedMcpInventoryError(
            "tool_inventory_mismatch",
            `Discovered MCP tools do not match reviewed grants (missing: ${missingTools.join(", ") || "none"})`,
            diagnosticDetail,
            missingNamespaces
        );
    }

    verifyDelegationRoutingConstraints(tools);
    if (!approvedResource) return;
    await validateApprovedResource(client, reportPhase);
}

async function validateApprovedResource(client: Omit<InventoryClient, "listTools">, reportPhase?: (phase: string) => void): Promise<void> {
    reportPhase?.("approved goal UI resource validation");
    const [listing, templates, resource] = await Promise.all([
        client.listResources({}, { timeout: 20_000 }),
        client.listResourceTemplates({}, { timeout: 20_000 }),
        client.readResource({ uri: GOAL_UI_URI }, { timeout: 20_000 })
    ]);
    const [descriptor] = listing.resources;
    if (
        listing.nextCursor !== undefined ||
        listing.resources.length !== 1 ||
        descriptor?.uri !== GOAL_UI_URI ||
        descriptor.mimeType !== GOAL_UI_MIME ||
        descriptor.name !== GOAL_UI_NAME ||
        templates.nextCursor !== undefined ||
        templates.resourceTemplates.length > 0
    ) {
        throw new ApprovedMcpInventoryError("resource_catalogue_mismatch", "MCP resource catalogue does not match the approved static UI");
    }
    const [content] = resource.contents;
    if (
        !content ||
        resource.contents.length !== 1 ||
        content.uri !== GOAL_UI_URI ||
        content.mimeType !== GOAL_UI_MIME ||
        !("text" in content) ||
        content.text !== GOAL_UI_HTML ||
        !isDeepStrictEqual(content._meta?.ui, {
            csp: { connectDomains: [], resourceDomains: [] }
        })
    ) {
        throw new ApprovedMcpInventoryError("resource_content_mismatch", "MCP resource content does not match the approved static UI");
    }
}

type LiveMcpInventory = {
    readonly tools: readonly string[];
} & (
    | { readonly status: "ok" }
    | {
          readonly status: "initialize-failed" | "listing-failed" | "contract-mismatch";
          readonly reason: string;
      }
);

export async function inspectLiveMcpInventory(
    endpoint: URL,
    key: string,
    expectedTools: readonly string[],
    approvedWorkspacePrefix?: string
): Promise<LiveMcpInventory> {
    const client = new Client({ name: "autodev-inventory-check", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${key}` } }
    });
    const tools: Tool[] = [];
    try {
        try {
            await client.connect(transport, { timeout: 20_000 });
        } catch {
            return { status: "initialize-failed", tools: [], reason: "Live MCP initialization failed" };
        }
        try {
            await listPaginatedMcpTools(client, (tool) => {
                tools.push(tool);
            });
        } catch {
            return {
                status: "listing-failed",
                tools: tools.map((tool) => tool.name),
                reason: "Live MCP inventory discovery failed"
            };
        }
        const names = tools.map((tool) => tool.name);
        try {
            await verifyListedMcpInventory(client, tools, expectedTools, approvedWorkspacePrefix);
            return { status: "ok", tools: names };
        } catch (error) {
            return {
                status: "contract-mismatch",
                tools: names,
                reason: error instanceof ApprovedMcpInventoryError ? error.message : "Live MCP capability verification failed"
            };
        }
    } finally {
        await closeToolDiscoverySession(client, transport);
    }
}

export async function verifyLiveMcpInventory(
    endpoint: URL,
    key: string,
    expectedTools: readonly string[],
    approvedWorkspacePrefix?: string
): Promise<void> {
    const report = await inspectLiveMcpInventory(endpoint, key, expectedTools, approvedWorkspacePrefix);
    if (report.status !== "ok") throw new ApprovedMcpInventoryError("live_inventory_failure", report.reason);
}

function requiredEnvironment(environment: Record<string, string>, name: string): string {
    const value = environment[name];
    if (!value) throw new Error(`The gateway probe needs ${name}`);
    return value;
}

/**
A local surface refuses requests without its own key -- including the
ChatGPT ingress key -- and lists exactly its role's granted tools.
*/
async function probeLocalSurface(
    endpoint: URL,
    keyFile: string,
    ingressKey: string,
    expected: readonly string[],
    reportPhase: (phase: string) => void
): Promise<void> {
    reportPhase("local endpoint authentication");
    const key = readFileSync(keyFile, "utf8").trim();
    await Promise.all(
        [null, ingressKey].map(async (presented) => {
            const refused = await fetch(endpoint, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    ...(presented && { authorization: `Bearer ${presented}` })
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {}
                })
            });
            if (refused.status !== 401)
                throw new Error(
                    `Expected local surface ${endpoint.pathname} to refuse ${presented ? "the ingress key" : "no key"}, got ${refused.status}`
                );
        })
    );
    const client = new Client({
        name: "autodev-install-check",
        version: "1.0.0"
    });
    try {
        reportPhase("local endpoint initialize");
        await client.connect(
            new StreamableHTTPClientTransport(endpoint, {
                requestInit: { headers: { Authorization: `Bearer ${key}` } }
            }),
            { timeout: 20_000 }
        );
        await verifyApprovedMcpInventory(client, expected, undefined, reportPhase);
    } finally {
        try {
            await client.close();
        } catch {
            // Best effort: the probe already holds the evidence it collected.
        }
    }
}

/**
A real Streamable HTTP MCP round trip using the official SDK across independent sessions.
*/
export async function probeSupergateway(
    executable: string,
    configFile: string,
    environment: Record<string, string> = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    ),
    reportPhase: (phase: string) => void = () => {}
): Promise<void> {
    reportPhase("read staged gateway configuration");
    const config = supergatewayConfigSchema.parse(JSON.parse(await readFile(configFile, "utf8")));
    const poolConfigPath = path.join(path.dirname(configFile), "backend-pool.json");
    const poolConfig = chatgptBackendPoolConfigSchema.parse(JSON.parse(await readFile(poolConfigPath, "utf8")));
    const run = (xacpxCatalogueSocket?: string) =>
        probeConfiguredSupergateway(executable, configFile, config, poolConfig, environment, reportPhase, xacpxCatalogueSocket);
    if (Object.values(poolConfig.servers).some((spec) => spec.kind !== "remote" && spec.server === MCP_SERVER_XACPX)) {
        reportPhase("prepare XACPX discovery coordinator");
        return withXacpxDiscoveryProbe(
            environment.AUTODEV_XACPX_WORKSPACE || process.cwd(),
            environment.AUTODEV_REPO_ROOT || process.cwd(),
            environment,
            (probe) => run(probe.XACPX_ORCHESTRATION_SOCKET)
        );
    }
    return run();
}

async function diagnoseMissingBackendRoute(
    pool: ChatgptBackendPoolHandle,
    { namespace, key }: { readonly namespace: SafeToolInventoryNamespace; readonly key: string }
): Promise<BackendStartupDiagnostic | null> {
    const client = new Client({ name: "autodev-backend-diagnostic", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${pool.port}/mcp/${encodeURIComponent(key)}`), {
        requestInit: { headers: { Authorization: `Bearer ${pool.token}` } }
    });
    try {
        await client.connect(transport, { timeout: 5000 });
        await client.listTools({}, { timeout: 5000 });
        return null;
    } catch (error_) {
        const kind = error_ instanceof Error ? readMcpBackendStartupFailure(error_.message) : undefined;
        return { namespace, failure: kind ?? ("unclassified" as const) };
    } finally {
        await closeToolDiscoverySession(client, transport);
    }
}

async function diagnoseMissingBackends(
    error: ApprovedMcpInventoryError,
    pool: ChatgptBackendPoolHandle,
    config: ReturnType<typeof chatgptBackendPoolConfigSchema.parse>
): Promise<BackendStartupDiagnostic[]> {
    const missing = new Set(error.diagnosticNamespaces);
    if (missing.size === 0 || !config.surface) return [];
    const routes = Object.entries(config.surface.servers).flatMap(([server, roles]) => {
        const namespace = safeToolInventoryNamespace(server.replaceAll("-", "_") + "__tool");
        return namespace !== "other" && missing.has(namespace) ? Object.values(roles).map((key) => ({ namespace, key })) : [];
    });
    if (routes.length === 0) return [];
    const failures = await mapConcurrentOrdered(routes, routes.length, (route) => diagnoseMissingBackendRoute(pool, route));
    return failures.filter((failure) => failure !== null);
}

async function verifyExternalSurfaceInventory(options: {
    clients: readonly Client[];
    expected: readonly string[];
    approvedWorkspacePrefix: string | undefined;
    pool: ChatgptBackendPoolHandle;
    poolConfig: ReturnType<typeof chatgptBackendPoolConfigSchema.parse>;
}): Promise<void> {
    try {
        await Promise.all(options.clients.map((client) => verifyApprovedMcpInventory(client, options.expected, options.approvedWorkspacePrefix)));
    } catch (error) {
        if (!(error instanceof ApprovedMcpInventoryError) || error.diagnosticCode !== "tool_inventory_mismatch") throw error;
        // The aggregate may omit a failed member; probe its role routes directly.
        let failures: BackendStartupDiagnostic[];
        try {
            failures = await diagnoseMissingBackends(error, options.pool, options.poolConfig);
        } catch {
            // A diagnostic failure must not mask the original inventory failure.
            throw error;
        }
        if (failures.length === 0) throw error;
        throw new ApprovedMcpInventoryError(error.diagnosticCode, error.message, error.diagnosticDetail, error.diagnosticNamespaces, failures);
    }
}

type SupergatewayConfig = ReturnType<typeof supergatewayConfigSchema.parse>;
type ExternalSurfaceConfig = Extract<SupergatewayConfig["mcpServers"][string], { mcpServers: Record<string, unknown> }>;

async function probeExternalSurface(options: {
    name: string;
    surface: ExternalSurfaceConfig;
    config: SupergatewayConfig;
    pool: ChatgptBackendPoolHandle;
    poolConfig: ReturnType<typeof chatgptBackendPoolConfigSchema.parse>;
    probePort: number;
    token: string;
    reportPhase: (phase: string) => void;
}): Promise<void> {
    const { name, surface, config, pool, poolConfig, probePort, token, reportPhase } = options;
    const label = SURFACE_NAME_PATTERN.test(name) ? name : "unknown";
    reportPhase(`external surface ${label}: authentication`);
    const endpoint = new URL(`http://127.0.0.1:${probePort}${surface.path}${surface.streamableHttpPath}`);
    const expected = qualifiedToolNames({
        ...config,
        mcpServers: { [name]: surface }
    });
    // Derive the exception from the reviewed staged surface and pool
    // manifests, never from capabilities returned by the upstream server.
    const control = surface.mcpServers[WORKSPACE_CONTROL_SERVER];
    const controlRoutes = poolConfig.surface?.servers[WORKSPACE_CONTROL_SERVER];
    const approvedWorkspacePrefix =
        control &&
        controlRoutes &&
        Object.entries(controlRoutes).every(([role, key]) => {
            const backend = poolConfig.servers[key];
            return backend?.kind === "workspace-control" && backend.role === role;
        })
            ? control.toolPrefix
            : undefined;
    const unauthenticated = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {}
        })
    });
    if (unauthenticated.status !== 401) {
        throw new Error(`Expected unauthenticated MCP request to return 401 for surface '${label}', got ${unauthenticated.status}`);
    }

    const requestInit: RequestInit = {
        headers: { Authorization: `Bearer ${token}` }
    };
    const primary = new Client({
        name: "autodev-install-check",
        version: "1.0.0"
    });
    const secondary = new Client({
        name: "autodev-install-check-2",
        version: "1.0.0"
    });
    const transportA = new StreamableHTTPClientTransport(endpoint, {
        requestInit
    });
    const transportB = new StreamableHTTPClientTransport(endpoint, {
        requestInit
    });
    try {
        reportPhase(`external surface ${label}: initialize`);
        const startupTimeout = CHATGPT_MCP_BACKEND_COLD_START_TIMEOUT_MS + 5000;
        await Promise.all([primary.connect(transportA, { timeout: startupTimeout }), secondary.connect(transportB, { timeout: startupTimeout })]);
        if (!transportA.sessionId || !transportB.sessionId || transportA.sessionId === transportB.sessionId) {
            throw new Error("Supergateway failed to isolate Streamable HTTP session IDs");
        }

        reportPhase(`external surface ${label}: tools/list and capability validation`);
        await verifyExternalSurfaceInventory({ clients: [primary, secondary], expected, approvedWorkspacePrefix, pool, poolConfig });
    } finally {
        await Promise.allSettled([primary.close(), secondary.close()]);
    }
}

async function probeConfiguredSupergateway(
    executable: string,
    configFile: string,
    config: ReturnType<typeof supergatewayConfigSchema.parse>,
    poolConfig: ReturnType<typeof chatgptBackendPoolConfigSchema.parse>,
    environment: Record<string, string>,
    reportPhase: (phase: string) => void,
    xacpxCatalogueSocket?: string
): Promise<void> {
    const surfaces = Object.entries(config.mcpServers).flatMap(([name, surface]) => ("mcpServers" in surface ? [[name, surface] as const] : []));
    if (surfaces.length === 0) throw new Error("Supergateway publishes no ChatGPT surface");
    const localSurfaces = Object.values(config.mcpServers).flatMap((surface) => ("mcpServers" in surface ? [] : [surface]));
    const apiKeyFile = surfaces[0]![1].apiKeyFile.replaceAll("$$", "$");
    const rawToken = readFileSync(apiKeyFile, "utf8");
    const lineBreak = rawToken.indexOf("\n");
    const token = (lineBreak === -1 ? rawToken : rawToken.slice(0, lineBreak)).trim();
    if (!token) throw new Error("Supergateway API key file is empty");

    const probePort = await allocateLoopbackPort();
    const backendServices = createGatewayBackendServices(environment);
    let pool: ChatgptBackendPoolHandle | undefined;
    let probeChild: ChildProcess | undefined;
    try {
        // Every gateway member is a route on the sibling backend pool, admitting
        // local sessions exactly as the service does.
        reportPhase("start admitted backend pool");
        const activePool = await startChatgptBackendPool(poolConfig, {
            gatewayEnv: environment,
            ...backendServices,
            ...(xacpxCatalogueSocket && { xacpxCatalogueSocket }),
            secretEnv: environment,
            ...(localSurfaces.length > 0 && {
                admission: createGatewayAdmission({
                    repositoryRoot: requiredEnvironment(environment, "AUTODEV_REPO_ROOT"),
                    node: requiredEnvironment(environment, "AUTODEV_NODE_BIN"),
                    home: requiredEnvironment(environment, "HOME"),
                    codexHome: requiredEnvironment(environment, "CODEX_HOME"),
                    catalogueWorkspace: requiredEnvironment(environment, "AUTODEV_MCP_WORKSPACE"),
                    runtimeSource: path.resolve(import.meta.dirname, "..")
                })
            })
        });
        pool = activePool;
        const gatewayEnvironment = {
            ...environment,
            [CHATGPT_MCP_POOL_PORT_ENV]: String(activePool.port),
            [CHATGPT_MCP_POOL_TOKEN_ENV]: activePool.token
        };
        reportPhase("start Supergateway and wait for readiness");
        const launch = supergatewaySpawnCommand(executable, ["--config", configFile, "--port", String(probePort)]);
        const child = spawn(launch.command, launch.args, {
            env: gatewayEnvironment,
            stdio: ["pipe", "ignore", "inherit"]
        });
        probeChild = child;
        const isReady = await didWaitForProbe(
            {
                probe: async () => {
                    if (child.exitCode !== null || child.signalCode !== null) {
                        throw new Error("Supergateway probe process exited before becoming ready");
                    }
                    try {
                        const response = await fetch(`http://127.0.0.1:${probePort}/readyz`, {
                            signal: AbortSignal.timeout(1000)
                        });
                        void response.body?.cancel().catch(() => undefined);
                        return response.ok;
                    } catch {
                        // Waiting for the Supergateway HTTP listener.
                        return false;
                    }
                },
                sleep: delay,
                intervalMs: 200
            },
            SUPERGATEWAY_READY_TIMEOUT_MS
        );
        if (!isReady) throw new Error("Supergateway probe did not become ready");

        await Promise.all(
            surfaces.map(([name, surface]) =>
                probeExternalSurface({
                    name,
                    surface,
                    config,
                    pool: activePool,
                    poolConfig,
                    probePort,
                    token,
                    reportPhase
                })
            )
        );
        // Each local surface starts its own catalogue backend, so probing them
        // one after another made the install's probe as slow as the sum of every
        // backend's startup. A few workers share one queue instead.
        const queue = localSurfaces.values();
        // The reported phase names the failure, so once a surface fails the other
        // workers stop reporting and that surface's phase is the one that stands.
        let isFailed = false;
        const probeNext = async (): Promise<void> => {
            if (isFailed) return;
            const next = queue.next();
            if (next.done) return;
            const surface = next.value;
            const label = LOCAL_SURFACE_PATH_PATTERN.test(surface.path) ? surface.path : "unknown local surface";
            let current = `${label}: start`;
            try {
                await probeLocalSurface(
                    new URL(`http://127.0.0.1:${probePort}${surface.path}${surface.streamableHttpPath}`),
                    surface.apiKeyFile.replaceAll("$$", "$"),
                    token,
                    poolConfig.servers[localPoolServerKey(...(surface.path.split("/").slice(2) as [string, string]))]?.tools ?? [],
                    (phase) => {
                        current = `${label}: ${phase}`;
                        if (!isFailed) reportPhase(current);
                    }
                );
            } catch (error) {
                if (!isFailed) reportPhase(current);
                isFailed = true;
                throw error;
            }
            if (!isFailed) await probeNext();
        };
        const localWorkerCount = Math.min(localSurfaces.length, availableParallelism());
        await Promise.all(Array.from({ length: localWorkerCount }, probeNext));
    } finally {
        try {
            if (probeChild) await didStopChild(probeChild, { termGraceMs: 3000, killGraceMs: 3000 });
        } finally {
            await Promise.allSettled([...(pool ? [pool.close()] : []), backendServices.commandsScheduler.close()]);
            await Promise.allSettled([backendServices.codeGraph.close()]);
        }
    }
}

const SAFE_PREFLIGHT_ERROR_CODES = new Set([
    "EACCES",
    "EADDRINUSE",
    "EADDRNOTAVAIL",
    "ECONNREFUSED",
    "ECONNRESET",
    "EEXIST",
    "EINVAL",
    "EISDIR",
    "EMFILE",
    "ENFILE",
    "ENOENT",
    "ENOTDIR",
    "EPERM",
    "ETIMEDOUT",
    "EPIPE",
    "ERR_INVALID_ARG_TYPE",
    "ERR_INVALID_MODULE_SPECIFIER",
    "ERR_MODULE_NOT_FOUND",
    "ERR_PACKAGE_PATH_NOT_EXPORTED",
    "ERR_UNKNOWN_FILE_EXTENSION",
    "ERR_UNSUPPORTED_ESM_URL_SCHEME"
]);

const SAFE_PREFLIGHT_ERROR_NAMES = new Set([
    "AbortError",
    "AggregateError",
    "ApprovedMcpInventoryError",
    "Error",
    "McpError",
    "RangeError",
    "ReferenceError",
    "SyntaxError",
    "TimeoutError",
    "TypeError",
    "URIError",
    "ZodError"
]);

const SAFE_PREFLIGHT_DIAGNOSTIC_CODES = new Set<string>([
    "goal_input_schema_mismatch",
    "goal_output_schema_mismatch",
    "goal_ui_tool_metadata_mismatch",
    "goal_probe_claim_metadata_mismatch",
    "goal_probe_status_contract_mismatch",
    "unreviewed_non_tool_capability",
    "unreviewed_resource_capability",
    "resource_capability_shape_mismatch",
    "tool_inventory_mismatch",
    "resource_catalogue_mismatch",
    "resource_content_mismatch",
    "live_inventory_failure"
]);
const SAFE_PREFLIGHT_DIAGNOSTIC_DETAILS = new Set<ToolInventoryDiagnosticDetail>(["missing-only", "unexpected-only", "duplicate-only", "mixed"]);

function safePreflightInventoryNamespaces(code: unknown, namespaces: unknown): SafeToolInventoryNamespace[] {
    const safeNamespaces = new Set<SafeToolInventoryNamespace>();
    if (code === "tool_inventory_mismatch" && Array.isArray(namespaces)) {
        for (const namespace of namespaces) {
            if (typeof namespace === "string" && SAFE_PREFLIGHT_DIAGNOSTIC_NAMESPACES.has(namespace as SafeToolInventoryNamespace)) {
                safeNamespaces.add(namespace as SafeToolInventoryNamespace);
            }
        }
    }
    return [...safeNamespaces].sort(compareStrings);
}

const SAFE_ZOD_ISSUE_CODES = new Set([
    "custom",
    "invalid_element",
    "invalid_format",
    "invalid_key",
    "invalid_type",
    "invalid_union",
    "invalid_value",
    "not_multiple_of",
    "too_big",
    "too_small",
    "unrecognized_keys"
]);
const SAFE_ZOD_PATH_FIELDS = new Set([
    "args",
    "apiKeyFile",
    "bin",
    "command",
    "cwd",
    "discovery",
    "enrollments",
    "env",
    "headers",
    "kind",
    "mcpServers",
    "path",
    "port",
    "role",
    "roots",
    "server",
    "servers",
    "streamableHttpPath",
    "tools",
    "type",
    "url",
    "version",
    "workspace"
]);
const SAFE_PREFLIGHT_SOURCE_FILES = new Set([
    "chatgpt-backend-pool.ts",
    "chatgpt-browser-enrollments.ts",
    "chatgpt-conversation-aliases.ts",
    "chatgpt-filesystem-sandbox.ts",
    "chatgpt-goals.ts",
    "chatgpt-supergateway-probe.ts",
    "consumer-config.ts",
    "external-project-policy.ts",
    "gateway-admission.ts",
    "workspace-control.ts",
    "tool-discovery.ts"
]);

const SAFE_PREFLIGHT_STACK_FRAME_PATTERN = /(?:^|[^A-Za-z0-9_.-])([A-Za-z0-9_-]+\.ts):([1-9]\d*):\d+\)?\s*$/u;

function safePreflightSourceLocation(error: Error): string {
    if (typeof error.stack !== "string") return "";
    for (const frame of error.stack.split("\n").slice(1)) {
        const match = SAFE_PREFLIGHT_STACK_FRAME_PATTERN.exec(frame.trim());
        if (match && SAFE_PREFLIGHT_SOURCE_FILES.has(match[1]!)) return `${match[1]}:${match[2]}`;
    }
    return "";
}

function safeZodIssueSummary(error: Error): string {
    const issues = (error as Error & { issues?: unknown }).issues;
    if (!Array.isArray(issues)) return "";
    return issues
        .slice(0, 4)
        .map((entry: unknown) => {
            if (!entry || typeof entry !== "object") return "validation";
            const issue = entry as { code?: unknown; path?: unknown };
            const code = typeof issue.code === "string" && SAFE_ZOD_ISSUE_CODES.has(issue.code) ? issue.code : "validation";
            const formattedPath = Array.isArray(issue.path)
                ? issue.path.slice(0, 6).reduce<string>((result, segment: unknown) => {
                      const part =
                          typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0
                              ? `[${segment}]`
                              : typeof segment === "string" && SAFE_ZOD_PATH_FIELDS.has(segment)
                                ? segment
                                : "<key>";
                      return result ? (part.startsWith("[") ? `${result}${part}` : `${result}.${part}`) : part;
                  }, "")
                : "";
            return formattedPath ? `${code}@${formattedPath}` : code;
        })
        .join(",");
}

function safePreflightDiagnosticDetails(error: Error): string[] {
    const code = (error as NodeJS.ErrnoException).code;
    const diagnosticCode = (error as Error & { diagnosticCode?: unknown }).diagnosticCode;
    const diagnosticDetail = (error as Error & { diagnosticDetail?: unknown }).diagnosticDetail;
    const diagnosticNamespaces = (error as Error & { diagnosticNamespaces?: unknown }).diagnosticNamespaces;
    const safeDiagnosticNamespaces = safePreflightInventoryNamespaces(diagnosticCode, diagnosticNamespaces);
    const startupFailure = readMcpBackendStartupFailure(error.message);
    return [
        typeof diagnosticCode === "string" && SAFE_PREFLIGHT_DIAGNOSTIC_CODES.has(diagnosticCode) ? diagnosticCode : "",
        typeof diagnosticDetail === "string" && SAFE_PREFLIGHT_DIAGNOSTIC_DETAILS.has(diagnosticDetail as ToolInventoryDiagnosticDetail)
            ? diagnosticDetail
            : "",
        safeDiagnosticNamespaces.length > 0 ? `missing-namespaces=${safeDiagnosticNamespaces.join(",")}` : "",
        typeof code === "string" && SAFE_PREFLIGHT_ERROR_CODES.has(code) ? code : "",
        ...(error instanceof ApprovedMcpInventoryError
            ? [...new Set(error.backendFailures.map(({ namespace, failure }) => `${namespace}:${failure}`))]
                  .sort(compareStrings)
                  .map((entry) => `backend-startup=${entry}`)
            : []),
        startupFailure ? `backend-startup=${startupFailure}` : ""
    ].filter(Boolean);
}

export function preflightFailureKind(error: unknown): string {
    const name = error instanceof Error && SAFE_PREFLIGHT_ERROR_NAMES.has(error.name) ? error.name : "UnknownError";
    const source = error instanceof Error ? safePreflightSourceLocation(error) : "";
    if (name === "ZodError" && error instanceof Error) {
        const issues = safeZodIssueSummary(error);
        const detail = [issues, source && `at ${source}`].filter(Boolean).join(" ");
        if (detail) return `${name} ${detail}`;
    }
    const details = [...(error instanceof Error ? safePreflightDiagnosticDetails(error) : []), source && `at ${source}`].filter(Boolean);
    return details.length > 0 ? `${name} ${details.join(" ")}` : name;
}

const runSupergatewayProbeEntry = async (executable: string, configFile: string): Promise<void> => {
    let phase = "startup";
    try {
        await probeSupergateway(executable, configFile, undefined, (current) => {
            phase = current;
        });
    } catch (error) {
        // Only locally constructed phase labels and allowlisted error metadata;
        // never print messages, paths, protocol payloads, arguments, credentials or file contents.
        process.stderr.write(`Supergateway MCP preflight failed (${phase}; ${preflightFailureKind(error)})\n`);
        process.exitCode = 1;
    }
};

if (isEntryPoint(import.meta.url)) {
    const executable = process.argv[2];
    const configFile = process.argv[3];
    if (!executable || !configFile) throw new Error("Expected Supergateway executable and config");
    await runSupergatewayProbeEntry(executable, configFile);
}
