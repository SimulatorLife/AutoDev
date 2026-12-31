/**
The gateway's live tool calls: one safe call to each local code tool, through
the surface and grant an agent uses.

A listed tool, a role grant and an installed executable each say a call should
work. Only a call says it does. Every call here reads local state: none reaches
an outside vendor, starts a provider turn, writes a file or refreshes an index.
The vendor documentation servers are left out for that reason, and XACPX and
goals have checks of their own.
*/
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isRecord } from "@simulatorlife/autodev-core";
import { readWorkspaceCatalogFile, resolveWorkspaceCatalogFilePath } from "@simulatorlife/autodev-data";

import { callGatewayTool, type GatewayToolCallRefusal, rolesGrantedTool } from "../../mcp/gateway-tool-call.ts";
import { MCP_SERVER_COCOINDEX, MCP_SERVER_CODE_GRAPH, MCP_SERVER_COMMANDS, MCP_SERVER_FILESYSTEM, MCP_SERVER_LSP } from "../../shared/tool-names.ts";
import {
    blocked,
    failed,
    passed,
    type QualificationCheck,
    type QualificationContext,
    type QualificationOutcome,
    unsupported,
    untested
} from "../types.ts";

/**
Shorter than the runner's own limit, so a slow tool is named here.
*/
const TOOL_CALL_TIMEOUT_MS = 25_000;

interface ToolProbe {
    readonly server: string;
    readonly tool: string;
    readonly title: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    /**
  Whether an answer that is not an MCP error still says the tool failed.
    */
    readonly didFail?: (answer: Readonly<Record<string, unknown>>) => boolean;
}

const TOOL_PROBES: readonly ToolProbe[] = [
    { server: MCP_SERVER_FILESYSTEM, tool: "list_allowed_directories", title: "The filesystem tools answer a call" },
    {
        server: MCP_SERVER_COMMANDS,
        tool: "git_head",
        title: "The Commands tools run a command",
        didFail: (answer) => answer.status !== "succeeded"
    },
    { server: MCP_SERVER_LSP, tool: "lsp_server_status", title: "The language server tools answer a call" },
    {
        server: MCP_SERVER_CODE_GRAPH,
        tool: "graph_status",
        title: "The code graph tools answer a call",
        didFail: (answer) => answer.state === "failed"
    },
    {
        server: MCP_SERVER_COCOINDEX,
        tool: "search",
        title: "Semantic code search answers a query",
        arguments: { query: "entry point", limit: 1, refresh_index: false },
        didFail: (answer) => answer.success !== true
    }
];

const REFUSALS: Readonly<Record<GatewayToolCallRefusal, (call: string) => QualificationOutcome>> = {
    gateway_not_installed: () => blocked("The MCP gateway is not installed on this host.", "Install the MCP gateway, then qualify again."),
    workspace_not_admitted: (call) => blocked(`The gateway did not admit the workspace for ${call}.`, "Check the workspace's checkout path."),
    surface_unavailable: (call) => failed(`The gateway does not publish the surface for ${call}.`, "Reinstall the MCP gateway, then qualify again."),
    gateway_unreachable: (call) =>
        blocked(
            `No answer to ${call} within ${String(TOOL_CALL_TIMEOUT_MS / 1000)} seconds, or the connection failed.`,
            "Inspect the MCP gateway service, then qualify again."
        )
};

/**
The object a tool answered with: its structured content, or its one JSON text.
*/
function answerObject(result: CallToolResult): Readonly<Record<string, unknown>> {
    if (isRecord(result.structuredContent)) return result.structuredContent;
    const text = result.content.find((part) => part.type === "text")?.text;
    try {
        const parsed: unknown = JSON.parse(text ?? "");
        return isRecord(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

async function observeToolCall(probe: ToolProbe, context: QualificationContext): Promise<QualificationOutcome> {
    if (context.platform !== "darwin") {
        return unsupported("The AutoDev MCP gateway service is a macOS LaunchAgent; this host has no supported equivalent.");
    }
    const catalog = readWorkspaceCatalogFile(resolveWorkspaceCatalogFilePath(context.repositoryRoot, context.environment, context.home));
    if (catalog.status !== "valid") return blocked(`The workspace catalogue is ${catalog.status}.`, "Repair the workspace catalogue first.");
    const workspace = catalog.workspaces.find((entry) => entry.enabled && entry.localPath?.trim());
    if (!workspace?.localPath) return untested("No enabled workspace has a local checkout to call the tool in.");

    const name = `${probe.server} ${probe.tool}`;
    const [role] = rolesGrantedTool(probe.server, probe.tool, workspace.agentRoles);
    if (!role) return untested(`No delegated role of ${workspace.id} is granted ${name}.`);
    const call = `${name} as ${role.name} in ${workspace.id}`;
    const outcome = await callGatewayTool({
        clientName: "autodev-qualification",
        codexHome: context.codexHome,
        environment: { ...context.environment, HOME: context.home },
        role: role.name,
        server: probe.server,
        tool: probe.tool,
        ...(probe.arguments && { arguments: probe.arguments }),
        checkout: workspace.localPath,
        timeoutMs: TOOL_CALL_TIMEOUT_MS
    });
    if (outcome.status !== "answered") return REFUSALS[outcome.status](call);
    // The answer itself stays out of the report: it can hold paths or source.
    const took = `after ${outcome.durationMs.toLocaleString("en-US")} ms`;
    if (outcome.result.isError || probe.didFail?.(answerObject(outcome.result))) {
        return failed(`${call} answered with a failure ${took}.`, "Call the tool from an agent session to read its error.");
    }
    return passed(`${call} answered ${took}.`);
}

export const gatewayToolChecks: readonly QualificationCheck[] = TOOL_PROBES.map((probe) => ({
    id: `gateway.tool-call.${probe.server}`,
    area: "gateway",
    title: probe.title,
    run: (context) => observeToolCall(probe, context)
}));
