import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
    type ControlApiWorkspaceCodeGraphStatusResponse,
    controlApiWorkspaceCodeGraphStatusResponseSchema,
    workspaceCodeGraphAnalysisSchema,
    workspaceCodeGraphFailureSchema,
    workspaceCodeGraphProgressSchema,
    type WorkspaceCodeGraphUnavailableReason
} from "@simulatorlife/autodev-core";
import { z } from "zod";

import { callGatewayTool, type GatewayToolCallRefusal, rolesGrantedTool } from "../mcp/gateway-tool-call.ts";
import { MCP_SERVER_CODE_GRAPH } from "../shared/tool-names.ts";
import { resolveAutoDevelopmentCodexHome } from "./autodev-diagnostics.ts";

const GATEWAY_CODE_GRAPH_STATUS_TIMEOUT_MS = 10_000;
const GRAPH_STATUS_TOOL = "graph_status";

const REFUSAL_MESSAGES: Readonly<Record<GatewayToolCallRefusal, string>> = {
    gateway_not_installed: "The AutoDev MCP gateway is not installed.",
    workspace_not_admitted: "This workspace checkout could not be admitted by the MCP gateway.",
    surface_unavailable: "The MCP gateway does not publish the code-graph surface for this read-only role.",
    gateway_refused: "The MCP gateway refused the Runtime's own credentials.",
    gateway_unreachable: "The MCP gateway could not be reached for code-graph status."
};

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

    const role = rolesGrantedTool(MCP_SERVER_CODE_GRAPH, GRAPH_STATUS_TOOL, options.agentRoles).find((candidate) => candidate.isReadOnly);
    if (!role) {
        return unavailableCodeGraphStatus(
            options.workspaceId,
            "role_policy_denied",
            "No read-only role is permitted to query code-graph status for this workspace."
        );
    }

    const outcome = await callGatewayTool({
        clientName: "autodev-control-code-graph-status",
        codexHome: resolveAutoDevelopmentCodexHome(options.environment),
        environment: options.environment,
        role: role.name,
        server: MCP_SERVER_CODE_GRAPH,
        tool: GRAPH_STATUS_TOOL,
        checkout,
        timeoutMs: GATEWAY_CODE_GRAPH_STATUS_TIMEOUT_MS,
        signal: options.signal
    });
    return outcome.status === "answered"
        ? projectCodeGraphToolResult(options.workspaceId, outcome.result, [checkout, outcome.workspace])
        : unavailableCodeGraphStatus(options.workspaceId, outcome.status, REFUSAL_MESSAGES[outcome.status]);
}
