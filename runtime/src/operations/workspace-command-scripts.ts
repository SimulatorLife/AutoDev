/**
Operator-managed approvals for scripts a workspace declares to `run_script`.
The operation owns approval and revocation; the local CLI can only inspect the
current declaration and approval state.
*/
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    WORKSPACE_CONFIG_FILE,
    workspaceCatalogRemoveInputSchema,
    type WorkspaceCommandScriptsApproval,
    type WorkspaceCommandsSection,
    type WorkspaceScriptStatus,
    workspaceScriptStatuses
} from "@simulatorlife/autodev-core";
import { ConfigRepository, readRepositoryWorkspaceId, readWorkspaceConfig } from "@simulatorlife/autodev-data";
import { defaultWorkspaceCommandScriptsApprovalRoot, WorkspaceCommandScriptsApprovalRepository } from "@simulatorlife/autodev-data/workspaces";
import { z } from "incur";

const workspaceIdSchema = workspaceCatalogRemoveInputSchema.shape.workspaceId;

export const workspaceCommandScriptsInputSchema = z
    .object({
        action: z.enum(["approve", "revoke"]),
        workspaceId: workspaceIdSchema,
        checkoutPath: z.string().trim().min(1).optional()
    })
    .strict();

const approvedWorkspaceCommandScriptsSchema = z.array(z.string().min(1));

export const workspaceCommandScriptsOutputSchema = z.discriminatedUnion("action", [
    z
        .object({
            action: z.literal("approve"),
            workspaceId: workspaceIdSchema,
            approvedAt: z.string().datetime(),
            scripts: approvedWorkspaceCommandScriptsSchema
        })
        .strict(),
    z
        .object({
            action: z.literal("revoke"),
            workspaceId: workspaceIdSchema,
            revoked: z.boolean()
        })
        .strict()
]);

export type WorkspaceCommandScriptsInput = z.output<typeof workspaceCommandScriptsInputSchema>;
export type WorkspaceCommandScriptsResult = z.output<typeof workspaceCommandScriptsOutputSchema>;

export type WorkspaceCommandScriptsErrorCode =
    | "autodev_workspace_command_scripts_checkout_unavailable"
    | "autodev_workspace_command_scripts_config_invalid"
    | "autodev_workspace_command_scripts_manifest_invalid"
    | "autodev_workspace_command_scripts_not_declared"
    | "autodev_workspace_command_scripts_manifest_mismatch"
    | "autodev_workspace_command_scripts_store_unavailable";

export class WorkspaceCommandScriptsError extends Error {
    readonly code: WorkspaceCommandScriptsErrorCode;

    constructor(code: WorkspaceCommandScriptsErrorCode, message: string) {
        super(message);
        this.code = code;
        this.name = "WorkspaceCommandScriptsError";
    }
}

function approvalsRepository(environment: NodeJS.ProcessEnv): WorkspaceCommandScriptsApprovalRepository {
    const home = environment.HOME?.trim() || homedir();
    return new WorkspaceCommandScriptsApprovalRepository(defaultWorkspaceCommandScriptsApprovalRoot(environment, home));
}

/**
Resolve the checkout using the operator's explicit path, the local catalog, or
the current directory when it identifies the requested workspace.
*/
function resolveCheckout(repositoryRoot: string, environment: NodeJS.ProcessEnv, workspaceId: string, checkoutPath: string | undefined): string {
    if (checkoutPath !== undefined) {
        try {
            return realpathSync(checkoutPath);
        } catch {
            throw new WorkspaceCommandScriptsError(
                "autodev_workspace_command_scripts_checkout_unavailable",
                "The requested workspace checkout is unavailable."
            );
        }
    }

    const home = environment.HOME?.trim() || homedir();
    let catalogPath: string | null = null;
    try {
        const catalog = new ConfigRepository(repositoryRoot, { environment, home }).readWorkspaceCatalog();
        if (catalog.status === "valid") {
            catalogPath = catalog.workspaces.find((entry) => entry.id === workspaceId)?.localPath ?? null;
        }
    } catch {
        // An unavailable catalog leaves the current checkout as the local fallback.
    }
    if (catalogPath !== null) {
        try {
            return realpathSync(catalogPath);
        } catch {
            throw new WorkspaceCommandScriptsError(
                "autodev_workspace_command_scripts_checkout_unavailable",
                "The catalogued workspace checkout is unavailable."
            );
        }
    }

    const cwd = process.cwd();
    if (readRepositoryWorkspaceId(cwd, [workspaceId]) === workspaceId) {
        try {
            return realpathSync(cwd);
        } catch {
            // A checkout that moved while it was being resolved is unavailable.
        }
    }
    throw new WorkspaceCommandScriptsError(
        "autodev_workspace_command_scripts_checkout_unavailable",
        `No local checkout is known for ${workspaceId}; provide checkoutPath.`
    );
}

function readDeclaration(checkout: string): WorkspaceCommandsSection | null {
    const read = readWorkspaceConfig(checkout);
    if (read.status === "invalid") {
        throw new WorkspaceCommandScriptsError(
            "autodev_workspace_command_scripts_config_invalid",
            `${path.join(checkout, WORKSPACE_CONFIG_FILE)}: ${read.message}`
        );
    }
    return read.status === "valid" ? read.config.commands : null;
}

function manifestScripts(checkout: string): ReadonlySet<string> | null {
    const manifest = path.join(checkout, "package.json");
    if (!existsSync(manifest)) return null;
    try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: Record<string, unknown> };
        return new Set(Object.keys(parsed.scripts ?? {}));
    } catch {
        throw new WorkspaceCommandScriptsError("autodev_workspace_command_scripts_manifest_invalid", `${manifest} is invalid.`);
    }
}

function readApproval(repository: WorkspaceCommandScriptsApprovalRepository, workspaceId: string): WorkspaceCommandScriptsApproval | null {
    try {
        return repository.read(workspaceId);
    } catch {
        throw new WorkspaceCommandScriptsError(
            "autodev_workspace_command_scripts_store_unavailable",
            "Workspace command script approval storage is unavailable."
        );
    }
}

/**
Read the current declarations and approvals for the local inspection command.
*/
export function readWorkspaceCommandScriptStatuses(
    repositoryRoot: string,
    environment: NodeJS.ProcessEnv,
    input: { readonly workspaceId: string; readonly checkoutPath?: string }
): readonly WorkspaceScriptStatus[] {
    const repository = approvalsRepository(environment);
    const checkout = resolveCheckout(repositoryRoot, environment, input.workspaceId, input.checkoutPath);
    return workspaceScriptStatuses(readDeclaration(checkout), readApproval(repository, input.workspaceId));
}

/**
Execute one canonical approval action. Callers authorize the operator and active
AutoDev scope before calling.
*/
export function manageWorkspaceCommandScripts(
    repositoryRoot: string,
    environment: NodeJS.ProcessEnv,
    input: WorkspaceCommandScriptsInput
): WorkspaceCommandScriptsResult {
    const repository = approvalsRepository(environment);
    if (input.action === "revoke") {
        let isRevoked: boolean;
        try {
            isRevoked = repository.revoke(input.workspaceId);
        } catch {
            throw new WorkspaceCommandScriptsError(
                "autodev_workspace_command_scripts_store_unavailable",
                "Workspace command script approval storage is unavailable."
            );
        }
        return { action: "revoke", workspaceId: input.workspaceId, revoked: isRevoked };
    }

    const checkout = resolveCheckout(repositoryRoot, environment, input.workspaceId, input.checkoutPath);
    const declaration = readDeclaration(checkout);
    if (!declaration || Object.keys(declaration.scripts).length === 0) {
        throw new WorkspaceCommandScriptsError(
            "autodev_workspace_command_scripts_not_declared",
            `${path.join(checkout, WORKSPACE_CONFIG_FILE)} declares no commands.scripts to approve.`
        );
    }

    const knownScripts = manifestScripts(checkout);
    const missing = knownScripts ? Object.keys(declaration.scripts).filter((name) => !knownScripts.has(name)) : [];
    if (missing.length > 0) {
        throw new WorkspaceCommandScriptsError(
            "autodev_workspace_command_scripts_manifest_mismatch",
            `package.json defines no script named ${missing.join(", ")}.`
        );
    }

    let approval: WorkspaceCommandScriptsApproval;
    try {
        approval = repository.approve(input.workspaceId, declaration.scripts, new Date().toISOString());
    } catch {
        throw new WorkspaceCommandScriptsError(
            "autodev_workspace_command_scripts_store_unavailable",
            "Workspace command script approval storage is unavailable."
        );
    }
    return {
        action: "approve",
        workspaceId: input.workspaceId,
        approvedAt: approval.approvedAt,
        scripts: Object.keys(declaration.scripts)
    };
}
