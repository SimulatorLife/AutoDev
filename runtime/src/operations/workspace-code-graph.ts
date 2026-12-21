import { homedir } from "node:os";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallToolResult, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
    compareStrings,
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
    type ControlApiWorkspaceCodeGraphStatusResponse,
    controlApiWorkspaceCodeGraphStatusResponseSchema,
    workspaceCodeGraphAnalysisSchema,
    workspaceCodeGraphFailureSchema,
    workspaceCodeGraphProgressSchema,
    type WorkspaceCodeGraphUnavailableReason
} from "@simulatorlife/autodev-core";
import { z } from "zod";

import { issueLaunchGrant, localSurfaceUrl } from "../mcp/gateway-admission.ts";
import { SESSION_GRANT_META_KEY } from "../mcp/session-grant.ts";
import { closeToolDiscoverySession } from "../mcp/tool-discovery.ts";
import { getDefaultExecutionContract } from "../shared/execution-contract.ts";
import { readLocalAdmission } from "../shared/local-admission.ts";
import { MCP_SERVER_CODE_GRAPH } from "../shared/tool-names.ts";
import { resolveAutoDevelopmentCodexHome } from "./autodev-diagnostics.ts";

const GATEWAY_CODE_GRAPH_STATUS_TIMEOUT_MS = 10_000;
const GRAPH_STATUS_TOOL = "graph_status";

const rawGatewayCodeGraphStatusSchema = z.object({
    root: z.string().optional(),
    state: z.enum(["not_built", "indexing", "ready", "refreshing", "failed"]),
    files: z.number().int().min(0).optional(),
    analysis: workspaceCodeGraphAnalysisSchema.optional(),
    builtAt: z.string().optional(),
    buildMs: z.number().min(0).optional(),
    buildElapsedMs: z.number().min(0).optional(),
    progress: workspaceCodeGraphProgressSchema.optional(),
    pendingChangedFiles: z.number().int().min(0).optional(),
    failure: workspaceCodeGraphFailureSchema.optional()
});

function unavailableCodeGraphStatus(
    workspaceId: string,
    reason: WorkspaceCodeGraphUnavailableReason,
    message: string
): ControlApiWorkspaceCodeGraphStatusResponse {
    return controlApiWorkspaceCodeGraphStatusResponseSchema.parse({
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId,
        state: reason === "no_local_checkout" ? "no_checkout" : "unavailable",
        reason,
        message
    });
}

function sanitizeFailureMessage(message: string, roots: readonly (string | undefined)[]): string {
    return [...new Set(roots.filter((root): root is string => root !== undefined && root.length > 0))]
        .sort((left, right) => right.length - left.length)
        .reduce((sanitized, root) => sanitized.replaceAll(root, "<workspace>"), message);
}

/**
Select a read-only role permitted by the execution contract and workspace role
scope to invoke `code-graph`'s `graph_status` tool. Never widens grants or
falls back to a write-capable role.
*/
export function selectReadOnlyCodeGraphRole(workspaceRoles: readonly string[] | null): string | null {
    const roles = getDefaultExecutionContract().roles ?? {};
    const eligible = Object.entries(roles)
        .filter(([name, contract]) => {
            if (contract.readOnly !== true || !Array.isArray(contract.mcp) || !contract.mcp.includes(MCP_SERVER_CODE_GRAPH)) return false;
            const tools = contract.mcpTools?.[MCP_SERVER_CODE_GRAPH];
            return !((tools !== undefined && !tools.includes(GRAPH_STATUS_TOOL)) || (workspaceRoles !== null && !workspaceRoles.includes(name)));
        })
        .map(([name]) => name)
        .sort(compareStrings);
    return eligible[0] ?? null;
}

/**
Project a gateway `graph_status` tool result into the Control API contract,
omitting the absolute workspace root.
*/
function projectCodeGraphToolResult(
    workspaceId: string,
    result: CallToolResult,
    admittedWorkspacePaths: readonly string[]
): ControlApiWorkspaceCodeGraphStatusResponse {
    if (result.isError) {
        return unavailableCodeGraphStatus(workspaceId, "gateway_unreachable", "The MCP gateway reported an error while reading code-graph status.");
    }
    const textPart = result.content.find((entry): entry is { readonly type: "text"; readonly text: string } => entry.type === "text");
    if (!textPart) {
        return unavailableCodeGraphStatus(workspaceId, "invalid_status", "The MCP gateway returned an unreadable code-graph status payload.");
    }
    let parsedJson: unknown;
    try {
        parsedJson = JSON.parse(textPart.text);
    } catch {
        return unavailableCodeGraphStatus(workspaceId, "invalid_status", "The MCP gateway returned malformed code-graph status JSON.");
    }
    const parsed = rawGatewayCodeGraphStatusSchema.safeParse(parsedJson);
    if (!parsed.success) {
        return unavailableCodeGraphStatus(workspaceId, "invalid_status", "The MCP gateway returned an unexpected code-graph status shape.");
    }
    const status = parsed.data;
    return controlApiWorkspaceCodeGraphStatusResponseSchema.parse({
        schema: CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
        workspaceId,
        state: status.state,
        ...(status.files !== undefined && { files: status.files }),
        ...(status.analysis !== undefined && { analysis: status.analysis }),
        ...(status.builtAt !== undefined && { builtAt: status.builtAt }),
        ...(status.buildMs !== undefined && { buildMs: status.buildMs }),
        ...(status.buildElapsedMs !== undefined && { buildElapsedMs: status.buildElapsedMs }),
        ...(status.progress !== undefined && { progress: status.progress }),
        ...(status.pendingChangedFiles !== undefined && { pendingChangedFiles: status.pendingChangedFiles }),
        ...(status.failure !== undefined && {
            failure: {
                message: sanitizeFailureMessage(status.failure.message, [status.root, ...admittedWorkspacePaths]),
                at: status.failure.at
            }
        })
    });
}

export interface ReadWorkspaceCodeGraphStatusOptions {
    readonly workspaceId: string;
    readonly localPath: string | undefined;
    readonly agentRoles: readonly string[] | null;
    readonly environment: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal | undefined;
}

/**
Query the installed shared MCP gateway's `code-graph` `graph_status` tool for
one catalog-resolved workspace checkout using a gateway-signed grant.
*/
export async function readWorkspaceCodeGraphStatus(
    options: ReadWorkspaceCodeGraphStatusOptions
): Promise<ControlApiWorkspaceCodeGraphStatusResponse> {
    const checkout = options.localPath?.trim();
    if (!checkout) {
        return unavailableCodeGraphStatus(options.workspaceId, "no_local_checkout", "This workspace has no configured local checkout path.");
    }

    const role = selectReadOnlyCodeGraphRole(options.agentRoles);
    if (!role) {
        return unavailableCodeGraphStatus(
            options.workspaceId,
            "role_policy_denied",
            "No read-only role is permitted to query code-graph status for this workspace."
        );
    }

    const codexHome = resolveAutoDevelopmentCodexHome(options.environment);
    const home = options.environment.HOME?.trim() || homedir();
    const admission = readLocalAdmission(codexHome);
    const url = localSurfaceUrl(codexHome, role, MCP_SERVER_CODE_GRAPH);
    if (!admission || !url) {
        return unavailableCodeGraphStatus(options.workspaceId, "gateway_not_installed", "The AutoDev MCP gateway is not installed.");
    }

    let grant: string;
    let admittedWorkspacePath: string;
    try {
        const launch = issueLaunchGrant({
            env: {
                ...options.environment,
                HOME: home,
                CODEX_HOME: codexHome
            },
            launchDirectory: checkout,
            role
        });
        grant = launch.grant;
        admittedWorkspacePath = launch.workspace;
    } catch {
        return unavailableCodeGraphStatus(
            options.workspaceId,
            "workspace_not_admitted",
            "This workspace checkout could not be admitted by the MCP gateway."
        );
    }

    const client = new Client({
        name: "autodev-control-code-graph-status",
        version: "1.0.0"
    });
    const transport = new StreamableHTTPClientTransport(url, {
        requestInit: {
            headers: {
                Authorization: `Bearer ${admission.key}`
            }
        }
    });
    const requestOptions = {
        timeout: GATEWAY_CODE_GRAPH_STATUS_TIMEOUT_MS,
        ...(options.signal && { signal: options.signal })
    };
    try {
        await client.connect(transport, requestOptions);
        const result = CallToolResultSchema.parse(
            await client.callTool(
                {
                    name: GRAPH_STATUS_TOOL,
                    arguments: {},
                    _meta: { [SESSION_GRANT_META_KEY]: grant }
                },
                CallToolResultSchema,
                requestOptions
            )
        );
        return projectCodeGraphToolResult(options.workspaceId, result, [checkout, admittedWorkspacePath]);
    } catch (error) {
        if (error instanceof StreamableHTTPError && error.code === 404) {
            return unavailableCodeGraphStatus(
                options.workspaceId,
                "surface_unavailable",
                "The MCP gateway does not publish the code-graph surface for this read-only role."
            );
        }
        return unavailableCodeGraphStatus(options.workspaceId, "gateway_unreachable", "The MCP gateway could not be reached for code-graph status.");
    } finally {
        await closeToolDiscoverySession(client, transport);
    }
}
