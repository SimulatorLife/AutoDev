import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { ClientApp, type RequestPermissionRequest, type RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { isRecord } from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";
import { evaluateOrchestratorToolCall } from "@simulatorlife/autodev-runtime/agents/orchestrator-policy";
import { evaluateReadOnlyToolCall, isShellToolName } from "@simulatorlife/autodev-runtime/agents/read-only-policy";
import { isDisabledNativeFileTool } from "@simulatorlife/autodev-runtime/hooks/file-surface";
import { hasRoleContract, type RoleContract, roleContract } from "@simulatorlife/autodev-runtime/shared/execution-contract";
import {
    isDisabledNativeDelegationTool,
    isDisabledNativeWebTool,
    isMalformedMcpToolName,
    mcpToolName,
    normalizeToolName,
    parseMcpToolName,
    tryMcpToolName
} from "@simulatorlife/autodev-runtime/shared/tool-names";

import type { PlanSessionRequest } from "./acp-errors.ts";

const MAX_PENDING_ACP_MCP_CALLS = 128;

function rejectPermissionResponse(request: RequestPermissionRequest): RequestPermissionResponse {
    const rejectOption = request.options.find((option) => option.kind === "reject_once" || option.kind === "reject_always");
    if (rejectOption) {
        return {
            outcome: { outcome: "selected", optionId: rejectOption.optionId }
        };
    }
    return { outcome: { outcome: "cancelled" } };
}

/**
The project a delegated turn is authorized in.

The gateway authorizes exactly one project directory, so the delegation names
the project the coordinator was admitted to rather than the subdirectory the
worker happens to run in.
*/
export function delegatedWorkspaceRoot(request: Pick<PlanSessionRequest, "authorizedWorkspaceRoot">, cwd: string): string {
    const root = request.authorizedWorkspaceRoot?.trim();
    return root ? realpathSync(root) : cwd;
}

/**
Validate that a delegated child role exists in the canonical execution contract
and cannot escalate to an orchestrator role.
*/
export function validateDelegatedRole(role: string): string {
    const normalized = role.trim().toLowerCase();
    if (!hasRoleContract(normalized)) {
        throw new Error(`Unknown delegated agent role '${role}'.`);
    }
    const contract = roleContract(normalized);
    if (normalized === "orchestrator" || contract.kind === "orchestrator") {
        throw new Error(`Role escalation denied: delegated child agents cannot run as '${normalized}'.`);
    }
    return normalized;
}

/**
Validate that a delegated workspace directory is an existing absolute directory
and stays confined within `authorizedWorkspaceRoot` when provided.
*/
export function validateDelegatedWorkspace(cwd: string, authorizedWorkspaceRoot?: string | null): string {
    const trimmed = cwd.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) {
        throw new Error(`Delegated workspace must be an absolute path: '${cwd}'.`);
    }
    let resolvedCwd: string;
    try {
        resolvedCwd = realpathSync(trimmed);
    } catch {
        throw new Error(`Delegated workspace does not exist: '${trimmed}'.`);
    }
    if (!statSync(resolvedCwd).isDirectory()) {
        throw new Error(`Delegated workspace must be a directory: '${trimmed}'.`);
    }
    if (authorizedWorkspaceRoot?.trim()) {
        const resolvedRoot = realpathSync(authorizedWorkspaceRoot.trim());
        if (!isPathWithin(resolvedRoot, resolvedCwd)) {
            throw new Error(`Workspace confinement violation: '${trimmed}' is outside authorized workspace '${resolvedRoot}'.`);
        }
    }
    return resolvedCwd;
}

function resolveAllowedPolicyToolName(contract: RoleContract, toolName: string): string | null {
    if (!toolName || isDisabledNativeFileTool(toolName) || isDisabledNativeWebTool(toolName) || isDisabledNativeDelegationTool(toolName)) {
        return null;
    }
    if (contract.shell === false && isShellToolName(normalizeToolName(toolName))) {
        return null;
    }
    const mcpTool = parseMcpToolName(toolName);
    if (!mcpTool) {
        return isMalformedMcpToolName(toolName) ? null : toolName;
    }
    const matchingServers = contract.mcp.filter((server) => server === mcpTool.server);
    if (matchingServers.length !== 1) return null;
    const server = matchingServers[0]!;
    const roleTools = contract.mcpTools;
    const serverAllowlist = roleTools && Object.hasOwn(roleTools, server) ? roleTools[server] : undefined;
    if (Array.isArray(serverAllowlist) && !serverAllowlist.includes(mcpTool.tool)) return null;
    return mcpToolName(server, mcpTool.tool);
}

function isAllowedByRolePolicy(contract: RoleContract, policyToolName: string, rawInput: unknown): boolean {
    if (contract.kind === "orchestrator") {
        const orchestratorDecision = evaluateOrchestratorToolCall({
            toolName: policyToolName,
            toolInput: rawInput
        });
        if (!orchestratorDecision.allowed) return false;
    }
    if (contract.readOnly === true) {
        const decision = evaluateReadOnlyToolCall({
            toolName: policyToolName,
            toolInput: rawInput
        });
        if (!decision.allowed) return false;
    }
    return true;
}

/**
Evaluate an ACP `session/request_permission` prompt against AutoDev's canonical
role contract (unknown-role fail-closed, native file-surface block, shell
enablement, role MCP/tool allowlists, and read-only boundary) so delegated
subagents receive exactly their contracted permissions regardless of provider.
*/
function resolveAcpPermissionResponse(role: string, request: RequestPermissionRequest): RequestPermissionResponse {
    if (!hasRoleContract(role)) {
        return rejectPermissionResponse(request);
    }
    const contract = roleContract(role);
    const toolName = (request.toolCall.name ?? request.toolCall.title ?? "").trim();
    const policyToolName = resolveAllowedPolicyToolName(contract, toolName);
    if (!policyToolName || !isAllowedByRolePolicy(contract, policyToolName, request.toolCall.rawInput)) {
        return rejectPermissionResponse(request);
    }
    const allowOption =
        request.options.find((option) => option.kind === "allow_once") ?? request.options.find((option) => option.kind === "allow_always");
    if (!allowOption) {
        return rejectPermissionResponse(request);
    }
    return { outcome: { outcome: "selected", optionId: allowOption.optionId } };
}

function acpToolCallKey(sessionId: string, toolCallId: string): string {
    return JSON.stringify([sessionId, toolCallId]);
}

/**
An ACP permission prompt can be a partial tool update. Codex announces the
MCP server, tool and arguments on session/update, then requests permission
using only the tool call ID. Recover that identity within the same session
and evaluate it through the canonical role policy.
*/
export function createAcpRoleClient(role: string, name: string): ClientApp {
    const pendingMcpCalls = new Map<string, { name: string; rawInput: unknown }>();

    return new ClientApp({ name })
        .onNotification("session/update", ({ params: { sessionId, update } }) => {
            if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
            const key = acpToolCallKey(sessionId, update.toolCallId);
            if (update.status === "completed" || update.status === "failed") {
                pendingMcpCalls.delete(key);
                return;
            }
            if (update.sessionUpdate === "tool_call_update" && !Object.hasOwn(update, "rawInput")) return;
            const wasTracked = pendingMcpCalls.delete(key);
            if (update._meta?.is_mcp_tool_call !== true && (!wasTracked || update.sessionUpdate !== "tool_call_update")) return;

            const input = update.rawInput;
            if (!isRecord(input) || typeof input.server !== "string" || typeof input.tool !== "string") return;
            const qualifiedName = tryMcpToolName(input.server, input.tool);
            if (qualifiedName === null) return;
            pendingMcpCalls.set(key, { name: qualifiedName, rawInput: input.arguments });

            if (pendingMcpCalls.size <= MAX_PENDING_ACP_MCP_CALLS) return;
            const oldest = pendingMcpCalls.keys().next();
            if (!oldest.done) pendingMcpCalls.delete(oldest.value);
        })
        .onRequest("session/request_permission", ({ params }) => {
            if (params._meta?.is_mcp_tool_approval !== true) return Promise.resolve(resolveAcpPermissionResponse(role, params));
            const key = acpToolCallKey(params.sessionId, params.toolCall.toolCallId);
            const announced = pendingMcpCalls.get(key);
            pendingMcpCalls.delete(key);
            const reportedName = (params.toolCall.name ?? params.toolCall.title ?? "").trim();
            if (announced && reportedName !== announced.name && parseMcpToolName(reportedName)) {
                return Promise.resolve(rejectPermissionResponse(params));
            }
            const toolCall = announced ? { ...params.toolCall, ...announced } : params.toolCall;
            if (!parseMcpToolName((toolCall.name ?? toolCall.title ?? "").trim())) return Promise.resolve(rejectPermissionResponse(params));
            return Promise.resolve(resolveAcpPermissionResponse(role, { ...params, toolCall }));
        });
}
