import { homedir } from "node:os";
import path from "node:path";

import {
    CONTROL_API_MCP_SERVER_PATCH_SCHEMA_ID,
    type ControlApiMcpServerPatchOperationOptions,
    type ControlApiMcpServerPatchResponse,
    controlApiMcpServerPatchResponseSchema
} from "@simulatorlife/autodev-core";
import { RuleSyncMcpConflictError, RuleSyncMcpValidationError, RuleSyncRepository } from "@simulatorlife/autodev-data";
import { ensureMcpGateway, materializeCurrentMcpConfig, readMcpGatewayState } from "@simulatorlife/autodev-runtime/platform";

import { MCP_APPLIED_TARGET, mcpAppliedState, publicMcpLaunch } from "./mcp-applied.ts";
import { auditMutation } from "./operation-audit.ts";

export const MCP_SERVER_MUTATION_AUDIT_RESOURCE = "/control/mcps";
export const MCP_SERVER_MUTATION_AUDIT_ACTION = "update_rule_sync_mcp_declaration";

export function mcpServerMutationAuditResource(name: string): string {
    return `${MCP_SERVER_MUTATION_AUDIT_RESOURCE}/${encodeURIComponent(name)}`;
}

export class McpServerMutationError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "McpServerMutationError";
        this.code = code;
    }
}

function auditMcpMutation(
    actor: string,
    resource: string,
    outcome: "ok" | "error",
    details: {
        readonly changes?: Readonly<Record<string, unknown>> | null;
        readonly reason?: string;
        readonly desiredGeneration?: string | null;
        readonly observedGeneration?: string | null;
    } = {}
): void {
    auditMutation({
        actor,
        actorVerified: true,
        role: "operator",
        action: MCP_SERVER_MUTATION_AUDIT_ACTION,
        resource,
        outcome,
        changes: details.changes ?? null,
        ...(details.reason !== undefined && { reason: details.reason }),
        ...(details.desiredGeneration !== undefined && { desiredGeneration: details.desiredGeneration }),
        ...(details.observedGeneration !== undefined && { observedGeneration: details.observedGeneration })
    });
}

async function shouldReconcileGatewayAfterMcpWrite(options: {
    readonly repositoryRoot: string;
    readonly codexHome: string;
    readonly home: string;
}): Promise<boolean> {
    if (!readMcpGatewayState(options.codexHome)) return true;
    try {
        await ensureMcpGateway(options);
        return true;
    } catch {
        return false;
    }
}

/**
Apply one revision-checked MCP declaration update and report the state the
Runtime applied. The Incur operation owns input validation and actor policy;
this function owns the RuleSync write, materialization, reconciliation and
audit record that the retired route previously performed.
*/
export async function updateMcpServer(options: {
    readonly repositoryRoot: string;
    readonly codexHome: string;
    readonly home?: string;
    readonly actor: string;
    readonly request: ControlApiMcpServerPatchOperationOptions;
}): Promise<ControlApiMcpServerPatchResponse> {
    const { name, expectedRevision, launch } = options.request;
    const resource = mcpServerMutationAuditResource(name);
    const home = options.home?.trim() || homedir();

    let updated: Awaited<ReturnType<RuleSyncRepository["updateMcpLaunch"]>>;
    try {
        updated = await new RuleSyncRepository(options.repositoryRoot).updateMcpLaunch({
            name,
            target: MCP_APPLIED_TARGET,
            launch,
            expectedRevision
        });
    } catch (error) {
        if (error instanceof RuleSyncMcpConflictError) {
            auditMcpMutation(options.actor, resource, "error", { reason: "revision_conflict" });
            throw new McpServerMutationError("autodev_control_mcp_revision_conflict", error.message);
        }
        if (error instanceof RuleSyncMcpValidationError) {
            auditMcpMutation(options.actor, resource, "error", { reason: "invalid_declaration" });
            throw new McpServerMutationError("autodev_control_mcp_invalid_declaration", error.message);
        }
        throw error;
    }

    try {
        materializeCurrentMcpConfig({ repositoryRoot: options.repositoryRoot, codexHome: options.codexHome });
    } catch {
        auditMcpMutation(options.actor, resource, "error", {
            changes: { name, revision: updated.revision },
            reason: "projection_apply_failed"
        });
        throw new McpServerMutationError(
            "autodev_control_mcp_apply_failed",
            "Canonical declaration was updated, but the MCP projection could not be applied. Reload the MCP server before retrying."
        );
    }

    const applied = mcpAppliedState(options.repositoryRoot, options.codexHome);
    const gatewayReconciled = await shouldReconcileGatewayAfterMcpWrite({
        repositoryRoot: options.repositoryRoot,
        codexHome: options.codexHome,
        home
    });
    if (!gatewayReconciled) {
        auditMcpMutation(options.actor, resource, "error", {
            changes: { name, revision: updated.revision },
            reason: "gateway_reconcile_failed"
        });
        throw new McpServerMutationError(
            "autodev_control_mcp_gateway_reconcile_failed",
            "Canonical declaration was updated, but the shared MCP gateway could not be reconciled. The previous gateway keeps serving; reconcile it from the installer."
        );
    }

    auditMcpMutation(options.actor, resource, "ok", {
        changes: { name, revision: updated.revision, target: MCP_APPLIED_TARGET },
        desiredGeneration: applied.desiredGeneration,
        observedGeneration: applied.observedGeneration
    });

    return controlApiMcpServerPatchResponseSchema.parse({
        schema: CONTROL_API_MCP_SERVER_PATCH_SCHEMA_ID,
        name,
        target: MCP_APPLIED_TARGET,
        revision: updated.revision,
        changed: updated.revision !== expectedRevision,
        launch: publicMcpLaunch({
            name,
            command: updated.launch.command ?? null,
            args: updated.launch.args ?? [],
            cwd: updated.launch.cwd ?? null,
            url: updated.launch.url ?? null,
            bearerTokenEnvVar: updated.launch.bearerTokenEnvVar ?? null,
            httpHeaders: updated.launch.httpHeaders ?? {}
        }),
        reconciliation: applied.reconciliation
    });
}

export function defaultMcpCodexHome(environment: NodeJS.ProcessEnv = process.env): string {
    return environment.CODEX_HOME?.trim() || path.join(environment.HOME?.trim() || homedir(), ".codex");
}
