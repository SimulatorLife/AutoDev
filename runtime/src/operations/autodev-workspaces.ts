/**
Workspace catalog, workspace Playtest approval, visual Playtest target, workspace
command-script, and GitHub Actions operations for the canonical AutoDev CLI.
*/

import { randomUUID } from "node:crypto";

import {
    assertWorkspacePlaytestApproval,
    assertWorkspaceVisualPlaytestTargetApproval,
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_SCHEMA_ID,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID,
    CONTROL_API_WORKSPACES_OPERATION_NAME,
    controlApiGithubManagedJobPatchResponseSchema,
    controlApiGithubManagedJobUpdateOptionsSchema,
    controlApiGithubResponseSchema,
    controlApiGithubWorkflowEnablementPatchResponseSchema,
    controlApiGithubWorkflowEnablementUpdateOptionsSchema,
    controlApiWorkspaceCatalogRemoveResponseSchema,
    controlApiWorkspaceCatalogUpsertResponseSchema,
    controlApiWorkspacePatchResponseSchema,
    controlApiWorkspacePlaytestApprovalResponseSchema,
    controlApiWorkspacesResponseSchema,
    controlApiWorkspaceVisualPlaytestTargetsResponseSchema,
    WORKSPACE_PLAYTEST_APPROVAL_SCHEMA,
    WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA,
    workspaceCatalogRemoveInputSchema,
    workspaceCatalogUpdateInputSchema,
    workspaceCatalogUpsertInputSchema,
    type WorkspacePlaytestApproval,
    workspacePlaytestApprovalApproveInputSchema,
    workspacePlaytestApprovalGetInputSchema,
    workspacePlaytestApprovalRevokeInputSchema,
    type WorkspaceVisualPlaytestTargetApproval,
    workspaceVisualPlaytestTargetApproveInputSchema,
    workspaceVisualPlaytestTargetRevokeInputSchema,
    workspaceVisualPlaytestTargetsListInputSchema
} from "@simulatorlife/autodev-core";
import { WorkspaceCatalogConflictError, WorkspaceCatalogUnknownWorkspaceError, WorkspaceCatalogValidationError } from "@simulatorlife/autodev-data";
import {
    WorkspacePlaytestApprovalConflictError,
    WorkspacePlaytestApprovalRepository,
    WorkspaceVisualPlaytestTargetConflictError,
    WorkspaceVisualPlaytestTargetRepository
} from "@simulatorlife/autodev-data/workspaces";
import { type Cli, z } from "incur";

import {
    GITHUB_CONTROL_AUDIT_RESOURCE,
    GITHUB_CONTROL_ERROR_STATUS,
    githubManagedJobAuditResource,
    githubWorkflowAuditResource,
    githubWorkflowsView,
    updateGithubManagedJobPolicy,
    updateGithubWorkflowEnablement
} from "../control-api/github.ts";
import { auditMutation } from "../control-api/operation-audit.ts";
import { AutoDevelopmentDiagnosticsError } from "./autodev-diagnostics.ts";
import {
    execute,
    operationInputEntryId,
    operationInputString,
    OPERATOR_MUTATION_MCP_ANNOTATIONS,
    READ_ONLY_MCP_ANNOTATIONS,
    requireOperatorActor,
    resolveAutoDevelopmentMcpScope
} from "./autodev-helpers.ts";
import { registerAutoDevelopmentOperationPolicy } from "./policy-metadata.ts";
import {
    applyWorkspaceCatalogRemoval,
    applyWorkspaceCatalogUpdate,
    applyWorkspaceCatalogUpsert,
    readWorkspaceCatalog,
    WORKSPACE_CATALOG_AUDIT_RESOURCE,
    workspaceCatalogEntryAuditResource,
    workspaceCatalogRemovalResponse,
    workspaceCatalogUpdateResponse,
    workspaceCatalogUpsertResponse
} from "./workspace-catalog.ts";
import {
    manageWorkspaceCommandScripts,
    WorkspaceCommandScriptsError,
    workspaceCommandScriptsInputSchema,
    workspaceCommandScriptsOutputSchema
} from "./workspace-command-scripts.ts";

const TARGET_ID_COLLATOR = new Intl.Collator();
const GITHUB_CONTROL_ERROR_STATUSES = Object.fromEntries(GITHUB_CONTROL_ERROR_STATUS);

const GITHUB_CONTROL_OPERATION_NAMES = {
    workflows: "get-github-workflows",
    workflowEnablement: "update-github-workflow-enablement",
    managedJobEnablement: "update-github-managed-job-enablement"
} as const;

/**
The audit identities of the GitHub mutations. They name the same actions the
retired Control API routes recorded, so an operator's audit history keeps its
meaning after the routes are gone.
*/
const GITHUB_CONTROL_AUDIT_ACTIONS = {
    workflowEnablement: "patch_github_workflow_enablement",
    managedJobEnablement: "patch_github_managed_job_enablement"
} as const;

const WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES = {
    autodev_control_api_forbidden: 403,
    autodev_workspace_catalog_unavailable: 503,
    autodev_workspace_not_found: 404,
    autodev_workspace_playtesting_disabled: 409,
    autodev_workspace_playtesting_conflict: 409,
    autodev_workspace_playtesting_invalid_approval: 400,
    autodev_workspace_playtesting_invalid_revocation: 400,
    autodev_workspace_playtesting_store_unavailable: 503,
    autodev_workspace_visual_target_disabled: 409,
    autodev_workspace_visual_target_revision_conflict: 409,
    autodev_workspace_visual_target_invalid_body: 400,
    autodev_workspace_visual_target_store_unavailable: 503
} as const;

const WORKSPACE_COMMAND_SCRIPTS_OPERATION_ERROR_STATUSES = {
    autodev_control_api_forbidden: 403,
    autodev_workspace_command_scripts_checkout_unavailable: 404,
    autodev_workspace_command_scripts_config_invalid: 400,
    autodev_workspace_command_scripts_manifest_invalid: 400,
    autodev_workspace_command_scripts_not_declared: 400,
    autodev_workspace_command_scripts_manifest_mismatch: 400,
    autodev_workspace_command_scripts_store_unavailable: 503
} as const;

function requireGithubOperator(operatorActor: string | null | undefined): string {
    return requireOperatorActor(operatorActor, "GitHub workflow and managed job controls require an operator.");
}

function githubActorRole(operatorActor: string | null | undefined): "viewer" | "operator" {
    return operatorActor?.trim() ? "operator" : "viewer";
}

function workspacePlaytestingWorkspace(repositoryRoot: string, workspaceId: string) {
    let catalog: ReturnType<typeof readWorkspaceCatalog>;
    try {
        catalog = readWorkspaceCatalog(repositoryRoot);
    } catch {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_catalog_unavailable", "The canonical workspace catalog is unavailable.");
    }
    if (catalog.catalogStatus !== "valid") {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_catalog_unavailable", "The canonical workspace catalog is unavailable.");
    }
    const workspace = catalog.workspaces.find((entry) => entry.id === workspaceId);
    if (workspace === undefined) {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_not_found", "The requested workspace was not found.");
    }
    return workspace;
}

function workspacePlaytestApprovalAuditResource(workspaceId: string): string {
    return `workspace-playtest-approval:${workspaceId}`;
}

function workspaceVisualPlaytestTargetAuditResource(workspaceId: string, targetId?: string): string {
    return targetId === undefined
        ? `workspace-visual-playtest-targets:${workspaceId}`
        : `workspace-visual-playtest-target:${workspaceId}:${targetId}`;
}

function workspacePlaytestApprovalResponse(workspaceId: string, isWorkspaceEnabled: boolean, approval: WorkspacePlaytestApproval | null) {
    return controlApiWorkspacePlaytestApprovalResponseSchema.parse({
        schema: CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_SCHEMA_ID,
        workspaceId,
        workspaceEnabled: isWorkspaceEnabled,
        approval
    });
}

function workspaceVisualPlaytestTargetsResponse(
    workspaceId: string,
    isWorkspaceEnabled: boolean,
    targets: readonly WorkspaceVisualPlaytestTargetApproval[]
) {
    const sortedTargets = [...targets].sort((left, right) => TARGET_ID_COLLATOR.compare(left.targetId, right.targetId));
    return controlApiWorkspaceVisualPlaytestTargetsResponseSchema.parse({
        schema: CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID,
        workspaceId,
        workspaceEnabled: isWorkspaceEnabled,
        targets: sortedTargets
    });
}

function throwWorkspacePlaytestApprovalFailure(error: unknown, action: "approve" | "revoke"): never {
    if (error instanceof WorkspacePlaytestApprovalConflictError) {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_playtesting_conflict", error.message);
    }
    if (error instanceof TypeError || error instanceof RangeError) {
        throw new AutoDevelopmentDiagnosticsError(
            action === "approve" ? "autodev_workspace_playtesting_invalid_approval" : "autodev_workspace_playtesting_invalid_revocation",
            error.message
        );
    }
    throw new AutoDevelopmentDiagnosticsError("autodev_workspace_playtesting_store_unavailable", "Workspace approval storage is unavailable.");
}

function throwWorkspaceVisualPlaytestTargetFailure(error: unknown): never {
    if (error instanceof WorkspaceVisualPlaytestTargetConflictError) {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_visual_target_revision_conflict", error.message);
    }
    if (error instanceof TypeError || error instanceof RangeError) {
        throw new AutoDevelopmentDiagnosticsError("autodev_workspace_visual_target_invalid_body", error.message);
    }
    throw new AutoDevelopmentDiagnosticsError("autodev_workspace_visual_target_store_unavailable", "Visual target approval storage is unavailable.");
}

function workspaceApprovalFailureReason(_status: number, errorCode: string | undefined): string | null {
    if (errorCode === "autodev_control_api_forbidden") return "operator_required";
    if (errorCode === "autodev_workspace_catalog_unavailable") return "workspace_catalog_unavailable";
    if (errorCode === "autodev_workspace_not_found") return "workspace_not_found";
    if (errorCode === "autodev_workspace_playtesting_disabled") return "workspace_disabled";
    if (errorCode === "autodev_workspace_playtesting_conflict") return "revision_conflict";
    if (errorCode === "autodev_workspace_playtesting_invalid_approval") return "invalid_approval";
    if (errorCode === "autodev_workspace_playtesting_invalid_revocation") return "invalid_revocation";
    if (errorCode === "autodev_workspace_playtesting_store_unavailable") return "store_unavailable";
    return errorCode === "VALIDATION_ERROR" ? "invalid_body" : "workspace_playtesting_failed";
}

function visualTargetFailureReason(_status: number, errorCode: string | undefined): string | null {
    if (errorCode === "autodev_control_api_forbidden") return "operator_required";
    if (errorCode === "autodev_workspace_catalog_unavailable") return "workspace_catalog_unavailable";
    if (errorCode === "autodev_workspace_not_found") return "workspace_not_found";
    if (errorCode === "autodev_workspace_visual_target_disabled") return "workspace_disabled";
    if (errorCode === "autodev_workspace_visual_target_revision_conflict") return "revision_conflict";
    if (errorCode === "autodev_workspace_visual_target_invalid_body" || errorCode === "VALIDATION_ERROR") return "invalid_body";
    if (errorCode === "autodev_workspace_visual_target_store_unavailable") return "store_unavailable";
    return "visual_target_operation_failed";
}

function registerWorkspaceCatalogMutationPolicy<Schema extends z.ZodType>(
    schema: Schema,
    spec: {
        readonly action: string;
        readonly readWorkspaceId: (input: unknown) => string | undefined;
        readonly invalidReason: string;
        readonly fallbackReason: string;
        readonly httpErrorStatuses: Readonly<Record<string, number>>;
    }
): Schema {
    return registerAutoDevelopmentOperationPolicy(schema, {
        requiredRole: "operator",
        audit: {
            action: spec.action,
            resource: (input) => {
                const workspaceId = spec.readWorkspaceId(input);
                return workspaceId === undefined ? WORKSPACE_CATALOG_AUDIT_RESOURCE : workspaceCatalogEntryAuditResource(workspaceId);
            },
            workspaceId: spec.readWorkspaceId,
            changes: null,
            recordsOutcome: (status) => status < 400,
            failureReason: (_status, errorCode) => {
                if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                if (errorCode === "autodev_control_workspace_revision_conflict") return "revision_conflict";
                if (errorCode === "autodev_control_workspace_unknown") return "unknown_workspace";
                if (errorCode === "autodev_control_workspace_invalid_update" || errorCode === "VALIDATION_ERROR") {
                    return spec.invalidReason;
                }
                return spec.fallbackReason;
            },
            transportFailureReason: spec.fallbackReason
        },
        httpErrorStatuses: spec.httpErrorStatuses
    });
}

function registerWorkspacePlaytestMutationPolicy<Schema extends z.ZodType>(
    schema: Schema,
    spec: {
        readonly action: string;
        readonly resource: (input: unknown) => string;
        readonly maxRequestBodyBytes: number;
        readonly failureReason: (status: number, errorCode: string | undefined) => string | null;
        readonly transportFailureReason: string;
    }
): Schema {
    return registerAutoDevelopmentOperationPolicy(schema, {
        requiredRole: "operator",
        maxRequestBodyBytes: spec.maxRequestBodyBytes,
        audit: {
            action: spec.action,
            resource: spec.resource,
            workspaceId: (input) => operationInputString(input, "workspaceId"),
            changes: null,
            recordsOutcome: (status) => status < 400,
            failureReason: spec.failureReason,
            transportFailureReason: spec.transportFailureReason
        },
        httpErrorStatuses: WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES
    });
}

function registerWorkspaceApprovalPolicy<Schema extends z.ZodType>(
    schema: Schema,
    action: "approve_workspace_playtest" | "revoke_workspace_playtest",
    maxRequestBodyBytes: number
): Schema {
    return registerWorkspacePlaytestMutationPolicy(schema, {
        action,
        resource: (input) => {
            const workspaceId = operationInputString(input, "workspaceId");
            return workspaceId === undefined ? "workspace-playtest-approval" : workspacePlaytestApprovalAuditResource(workspaceId);
        },
        maxRequestBodyBytes,
        failureReason: workspaceApprovalFailureReason,
        transportFailureReason: "workspace_playtesting_approval_failed"
    });
}

function registerVisualTargetPolicy<Schema extends z.ZodType>(
    schema: Schema,
    action: "approve_visual_playtest_target" | "revoke_visual_playtest_target",
    maxRequestBodyBytes: number
): Schema {
    return registerWorkspacePlaytestMutationPolicy(schema, {
        action,
        resource: (input) => {
            const workspaceId = operationInputString(input, "workspaceId");
            const targetId = operationInputString(input, "targetId");
            return workspaceId === undefined
                ? "workspace-visual-playtest-targets"
                : workspaceVisualPlaytestTargetAuditResource(workspaceId, targetId);
        },
        maxRequestBodyBytes,
        failureReason: visualTargetFailureReason,
        transportFailureReason: "workspace_visual_target_approval_failed"
    });
}

export interface WorkspaceOperationsContext {
    readonly environment: NodeJS.ProcessEnv;
    readonly operatorActor: string | null;
}

export function registerWorkspaceAndGithubOperations(operations: Cli.Cli, context: WorkspaceOperationsContext): void {
    const { environment, operatorActor } = context;

    operations
        .command(CONTROL_API_WORKSPACES_OPERATION_NAME, {
            description: "Read the canonical workspace catalog with configuration health, runtime observations and reconciliation history.",
            options: z.object({}).strict(),
            output: controlApiWorkspacesResponseSchema,
            mcp: {
                title: "List configured workspaces",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return readWorkspaceCatalog(scope.workspace);
                })
        })
        .command(CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME, {
            description: "Create or replace one workspace catalog entry using the revision returned by the catalog. Requires an operator.",
            options: registerWorkspaceCatalogMutationPolicy(workspaceCatalogUpsertInputSchema, {
                action: "upsert_workspace_catalog_entry",
                readWorkspaceId: operationInputEntryId,
                invalidReason: "invalid_entry",
                fallbackReason: "workspace_upsert_failed",
                httpErrorStatuses: {
                    autodev_control_workspace_revision_conflict: 409,
                    autodev_control_workspace_invalid_update: 400
                }
            }),
            output: controlApiWorkspaceCatalogUpsertResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Upsert a workspace catalog entry",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace catalog writes require an operator.");
                    let written: ReturnType<typeof applyWorkspaceCatalogUpsert>;
                    try {
                        written = applyWorkspaceCatalogUpsert(scope.workspace, options);
                    } catch (writeError) {
                        if (writeError instanceof WorkspaceCatalogConflictError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_revision_conflict", writeError.message);
                        }
                        if (writeError instanceof WorkspaceCatalogValidationError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_invalid_update", writeError.message);
                        }
                        throw writeError;
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "upsert_workspace_catalog_entry",
                        resource: workspaceCatalogEntryAuditResource(options.entry.id),
                        outcome: "ok",
                        changes: {
                            id: options.entry.id,
                            revision: written.revision
                        }
                    });
                    return workspaceCatalogUpsertResponse(written);
                })
        })
        .command(CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME, {
            description: "Remove one workspace from the canonical catalog using the revision returned by the catalog. Requires an operator.",
            options: registerWorkspaceCatalogMutationPolicy(workspaceCatalogRemoveInputSchema, {
                action: "remove_workspace_catalog_entry",
                readWorkspaceId: (input) => operationInputString(input, "workspaceId"),
                invalidReason: "invalid_workspace_id",
                fallbackReason: "workspace_remove_failed",
                httpErrorStatuses: {
                    autodev_control_workspace_revision_conflict: 409,
                    autodev_control_workspace_unknown: 404,
                    autodev_control_workspace_invalid_update: 400
                }
            }),
            output: controlApiWorkspaceCatalogRemoveResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Remove a workspace catalog entry",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace catalog writes require an operator.");
                    let written: ReturnType<typeof applyWorkspaceCatalogRemoval>;
                    try {
                        written = applyWorkspaceCatalogRemoval(scope.workspace, options);
                    } catch (writeError) {
                        if (writeError instanceof WorkspaceCatalogConflictError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_revision_conflict", writeError.message);
                        }
                        if (writeError instanceof WorkspaceCatalogUnknownWorkspaceError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_unknown", writeError.message);
                        }
                        if (writeError instanceof WorkspaceCatalogValidationError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_invalid_update", writeError.message);
                        }
                        throw writeError;
                    }
                    if (!written.removed) {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_unknown", "Workspace is not in the canonical catalog.");
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "remove_workspace_catalog_entry",
                        resource: workspaceCatalogEntryAuditResource(options.workspaceId),
                        outcome: "ok",
                        changes: {
                            id: options.workspaceId,
                            revision: written.revision,
                            removed: true
                        }
                    });
                    return workspaceCatalogRemovalResponse(options.workspaceId, written);
                })
        })
        .command("update-workspace-catalog-entry", {
            description: "Update one workspace's canonical configuration using the revision returned by the workspace catalog. Requires an operator.",
            options: registerWorkspaceCatalogMutationPolicy(workspaceCatalogUpdateInputSchema, {
                action: "update_workspace_catalog_entry",
                readWorkspaceId: (input) => operationInputString(input, "workspaceId"),
                invalidReason: "invalid_update",
                fallbackReason: "workspace_update_failed",
                httpErrorStatuses: {
                    autodev_control_workspace_revision_conflict: 409,
                    autodev_control_workspace_unknown: 404,
                    autodev_control_workspace_invalid_update: 400
                }
            }),
            output: controlApiWorkspacePatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update a workspace configuration",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = operatorActor?.trim();
                    if (!actor) {
                        throw new AutoDevelopmentDiagnosticsError("autodev_control_api_forbidden", "Workspace catalog updates require an operator.");
                    }
                    let written: ReturnType<typeof applyWorkspaceCatalogUpdate>;
                    try {
                        written = applyWorkspaceCatalogUpdate(scope.workspace, options);
                    } catch (writeError) {
                        if (writeError instanceof WorkspaceCatalogConflictError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_revision_conflict", writeError.message);
                        }
                        if (writeError instanceof WorkspaceCatalogUnknownWorkspaceError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_unknown", writeError.message);
                        }
                        if (writeError instanceof WorkspaceCatalogValidationError) {
                            throw new AutoDevelopmentDiagnosticsError("autodev_control_workspace_invalid_update", writeError.message);
                        }
                        throw writeError;
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "update_workspace_catalog_entry",
                        resource: workspaceCatalogEntryAuditResource(options.workspaceId),
                        outcome: "ok",
                        changes: {
                            id: options.workspaceId,
                            revision: written.revision
                        }
                    });
                    return workspaceCatalogUpdateResponse(scope.workspace, written);
                })
        })
        .command(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME, {
            description: "Read the current playtesting approval and enablement state for one configured workspace.",
            options: registerAutoDevelopmentOperationPolicy(workspacePlaytestApprovalGetInputSchema, {
                readOnly: true,
                httpErrorStatuses: WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES
            }),
            output: controlApiWorkspacePlaytestApprovalResponseSchema,
            mcp: {
                title: "Get workspace playtesting approval",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    try {
                        return workspacePlaytestApprovalResponse(
                            options.workspaceId,
                            workspace.enabled,
                            new WorkspacePlaytestApprovalRepository().read(options.workspaceId)
                        );
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_workspace_playtesting_store_unavailable",
                            "Workspace approval storage is unavailable."
                        );
                    }
                })
        })
        .command(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME, {
            description: "Create or replace one workspace's Playtesting approval using the current approval revision. Requires an operator.",
            options: registerWorkspaceApprovalPolicy(workspacePlaytestApprovalApproveInputSchema, "approve_workspace_playtest", 32_768),
            output: controlApiWorkspacePlaytestApprovalResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Approve workspace Playtesting",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace Playtesting approvals require an operator.");
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    if (!workspace.enabled) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_workspace_playtesting_disabled",
                            "A disabled workspace cannot receive a Playtesting approval."
                        );
                    }
                    let approved: WorkspacePlaytestApproval;
                    try {
                        const candidate: WorkspacePlaytestApproval = {
                            schema: WORKSPACE_PLAYTEST_APPROVAL_SCHEMA,
                            workspaceId: options.workspaceId,
                            revision: 1,
                            approvalId: randomUUID(),
                            checkoutRoot: options.checkoutRoot,
                            adapterImageDigest: options.adapterImageDigest,
                            workingDirectory: options.workingDirectory,
                            adapterCommand: options.adapterCommand,
                            allowedScenarios: options.allowedScenarios,
                            allowedPolicies: options.allowedPolicies,
                            limits: options.limits,
                            retentionDays: options.retentionDays,
                            issueReporting: options.issueReporting,
                            humanStudyAllowed: options.humanStudyAllowed,
                            approvedAt: new Date().toISOString(),
                            approvedBy: actor,
                            revokedAt: null,
                            revokedBy: null,
                            revocationReason: null
                        };
                        assertWorkspacePlaytestApproval(candidate);
                        approved = new WorkspacePlaytestApprovalRepository().approve(candidate, options.expectedRevision);
                    } catch (error_) {
                        throwWorkspacePlaytestApprovalFailure(error_, "approve");
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "approve_workspace_playtest",
                        resource: workspacePlaytestApprovalAuditResource(options.workspaceId),
                        outcome: "ok",
                        changes: {
                            approvalId: approved.approvalId,
                            revision: approved.revision,
                            checkoutRoot: approved.checkoutRoot,
                            adapterImageDigest: approved.adapterImageDigest
                        }
                    });
                    return controlApiWorkspacePlaytestApprovalResponseSchema.parse(
                        workspacePlaytestApprovalResponse(options.workspaceId, workspace.enabled, approved)
                    );
                })
        })
        .command(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME, {
            description: "Revoke the current workspace Playtesting approval with a revision-fenced reason. Requires an operator.",
            options: registerWorkspaceApprovalPolicy(workspacePlaytestApprovalRevokeInputSchema, "revoke_workspace_playtest", 4096),
            output: controlApiWorkspacePlaytestApprovalResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Revoke workspace Playtesting",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace Playtesting revocations require an operator.");
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    let revoked: WorkspacePlaytestApproval;
                    try {
                        revoked = new WorkspacePlaytestApprovalRepository().revoke(
                            options.workspaceId,
                            options.approvalId,
                            options.expectedRevision,
                            new Date().toISOString(),
                            actor,
                            options.reason.trim()
                        );
                    } catch (error_) {
                        throwWorkspacePlaytestApprovalFailure(error_, "revoke");
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "revoke_workspace_playtest",
                        resource: workspacePlaytestApprovalAuditResource(options.workspaceId),
                        outcome: "ok",
                        changes: {
                            approvalId: revoked.approvalId,
                            revision: revoked.revision,
                            revokedAt: revoked.revokedAt,
                            reason: options.reason.trim()
                        }
                    });
                    return controlApiWorkspacePlaytestApprovalResponseSchema.parse(
                        workspacePlaytestApprovalResponse(options.workspaceId, workspace.enabled, revoked)
                    );
                })
        })
        .command(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME, {
            description: "List approved visual Playtesting targets for one configured workspace.",
            options: registerAutoDevelopmentOperationPolicy(workspaceVisualPlaytestTargetsListInputSchema, {
                readOnly: true,
                httpErrorStatuses: WORKSPACE_PLAYTESTING_OPERATION_ERROR_STATUSES
            }),
            output: controlApiWorkspaceVisualPlaytestTargetsResponseSchema,
            mcp: {
                title: "List workspace visual Playtesting targets",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    try {
                        return workspaceVisualPlaytestTargetsResponse(
                            options.workspaceId,
                            workspace.enabled,
                            new WorkspaceVisualPlaytestTargetRepository().list(options.workspaceId)
                        );
                    } catch {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_workspace_visual_target_store_unavailable",
                            "Visual target approval storage is unavailable."
                        );
                    }
                })
        })
        .command(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME, {
            description: "Create or replace one visual Playtesting target using its current target revision. Requires an operator.",
            options: registerVisualTargetPolicy(workspaceVisualPlaytestTargetApproveInputSchema, "approve_visual_playtest_target", 32_768),
            output: controlApiWorkspaceVisualPlaytestTargetsResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Approve workspace visual Playtesting target",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Visual Playtesting target approvals require an operator.");
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    if (!workspace.enabled) {
                        throw new AutoDevelopmentDiagnosticsError(
                            "autodev_workspace_visual_target_disabled",
                            "A disabled workspace cannot receive a visual target approval."
                        );
                    }
                    let saved: WorkspaceVisualPlaytestTargetApproval;
                    let previousTargets: readonly WorkspaceVisualPlaytestTargetApproval[];
                    try {
                        const repository = new WorkspaceVisualPlaytestTargetRepository();
                        previousTargets = repository.list(options.workspaceId);
                        const now = new Date().toISOString();
                        const candidate: WorkspaceVisualPlaytestTargetApproval = {
                            schema: WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA,
                            workspaceId: options.workspaceId,
                            targetId: options.targetId,
                            revision: options.expectedRevision === null ? 1 : options.expectedRevision + 1,
                            approvalId: randomUUID(),
                            name: options.name,
                            entryUrl: options.entryUrl,
                            allowedOrigins: options.allowedOrigins,
                            inputCapabilities: options.inputCapabilities,
                            controlTimingClass: options.controlTimingClass,
                            entryRequirements: options.entryRequirements,
                            sandboxProfile: "transient-browser-profile",
                            capturePolicy: "screenshots-only-redact-or-refuse",
                            limits: options.limits,
                            ...(options.progressPolicy !== undefined && {
                                progressPolicy: options.progressPolicy
                            }),
                            approvedAt: now,
                            approvedBy: actor,
                            revokedAt: null,
                            revokedBy: null,
                            revocationReason: null
                        };
                        assertWorkspaceVisualPlaytestTargetApproval(candidate);
                        saved = repository.approve(candidate, options.expectedRevision);
                    } catch (error_) {
                        throwWorkspaceVisualPlaytestTargetFailure(error_);
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "approve_visual_playtest_target",
                        resource: workspaceVisualPlaytestTargetAuditResource(options.workspaceId, saved.targetId),
                        outcome: "ok",
                        changes: {
                            origin: new URL(saved.entryUrl).origin,
                            allowedOrigins: saved.allowedOrigins,
                            inputCapabilities: saved.inputCapabilities,
                            controlTimingClass: saved.controlTimingClass,
                            entryRequirements: saved.entryRequirements,
                            limits: saved.limits,
                            progressPolicy: saved.progressPolicy ?? null,
                            revision: saved.revision
                        }
                    });
                    return controlApiWorkspaceVisualPlaytestTargetsResponseSchema.parse(
                        workspaceVisualPlaytestTargetsResponse(options.workspaceId, workspace.enabled, [
                            ...previousTargets.filter((target) => target.targetId !== saved.targetId),
                            saved
                        ])
                    );
                })
        })
        .command(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME, {
            description: "Revoke one visual Playtesting target with a revision-fenced reason. Requires an operator.",
            options: registerVisualTargetPolicy(workspaceVisualPlaytestTargetRevokeInputSchema, "revoke_visual_playtest_target", 4096),
            output: controlApiWorkspaceVisualPlaytestTargetsResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Revoke workspace visual Playtesting target",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Visual Playtesting target revocations require an operator.");
                    const workspace = workspacePlaytestingWorkspace(scope.workspace, options.workspaceId);
                    let revoked: WorkspaceVisualPlaytestTargetApproval;
                    let previousTargets: readonly WorkspaceVisualPlaytestTargetApproval[];
                    try {
                        const repository = new WorkspaceVisualPlaytestTargetRepository();
                        previousTargets = repository.list(options.workspaceId);
                        revoked = repository.revoke(
                            options.workspaceId,
                            options.targetId,
                            options.approvalId,
                            options.expectedRevision,
                            new Date().toISOString(),
                            actor,
                            options.reason.trim()
                        );
                    } catch (error_) {
                        throwWorkspaceVisualPlaytestTargetFailure(error_);
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: "revoke_visual_playtest_target",
                        resource: workspaceVisualPlaytestTargetAuditResource(options.workspaceId, options.targetId),
                        outcome: "ok",
                        changes: {
                            approvalId: revoked.approvalId,
                            revision: revoked.revision
                        }
                    });
                    return controlApiWorkspaceVisualPlaytestTargetsResponseSchema.parse(
                        workspaceVisualPlaytestTargetsResponse(
                            options.workspaceId,
                            workspace.enabled,
                            previousTargets.map((target) => (target.targetId === revoked.targetId ? revoked : target))
                        )
                    );
                })
        })
        .command("manage-workspace-command-scripts", {
            description: "Approve or revoke exactly the scripts declared by one workspace. Requires an operator.",
            options: registerAutoDevelopmentOperationPolicy(workspaceCommandScriptsInputSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 8192,
                audit: {
                    action: (input) =>
                        operationInputString(input, "action") === "revoke" ? "revoke_workspace_command_scripts" : "approve_workspace_command_scripts",
                    resource: (input) => {
                        const workspaceId = operationInputString(input, "workspaceId");
                        return workspaceId ? `workspace-command-scripts:${workspaceId}` : "workspace-command-scripts";
                    },
                    workspaceId: (input) => operationInputString(input, "workspaceId"),
                    changes: (input) => ({
                        action: operationInputString(input, "action")
                    }),
                    recordsOutcome: (status, errorCode) =>
                        status < 400 || (errorCode !== undefined && Object.hasOwn(WORKSPACE_COMMAND_SCRIPTS_OPERATION_ERROR_STATUSES, errorCode)),
                    failureReason: (_status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        return errorCode === "VALIDATION_ERROR" ? "invalid_input" : "workspace_command_scripts_failed";
                    },
                    transportFailureReason: "workspace_command_scripts_failed"
                },
                httpErrorStatuses: WORKSPACE_COMMAND_SCRIPTS_OPERATION_ERROR_STATUSES
            }),
            output: workspaceCommandScriptsOutputSchema,
            mcp: operatorActor
                ? {
                      title: "Manage workspace command script approval",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireOperatorActor(operatorActor, "Workspace command script approvals require an operator.");
                    try {
                        const result = manageWorkspaceCommandScripts(scope.workspace, environment, options);
                        auditMutation({
                            actor,
                            actorVerified: true,
                            role: "operator",
                            action: options.action === "approve" ? "approve_workspace_command_scripts" : "revoke_workspace_command_scripts",
                            resource: `workspace-command-scripts:${options.workspaceId}`,
                            outcome: "ok",
                            changes:
                                result.action === "approve"
                                    ? {
                                          scripts: result.scripts,
                                          approvedAt: result.approvedAt
                                      }
                                    : { revoked: result.revoked }
                        });
                        return result;
                    } catch (error_) {
                        if (error_ instanceof WorkspaceCommandScriptsError) {
                            throw new AutoDevelopmentDiagnosticsError(error_.code, error_.message);
                        }
                        throw error_;
                    }
                })
        })
        .command(GITHUB_CONTROL_OPERATION_NAMES.workflows, {
            description: [
                "Read the GitHub Actions workflow catalog, the observed Actions runtime state, the bounded recent run sample,",
                "the operator write capabilities, and the local scheduler policy for AutoDev-managed jobs."
            ].join(" "),
            options: z.object({}).strict(),
            output: controlApiGithubResponseSchema,
            mcp: {
                title: "Get GitHub workflows",
                annotations: READ_ONLY_MCP_ANNOTATIONS
            },
            run: ({ error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    return controlApiGithubResponseSchema.parse(
                        await githubWorkflowsView(scope.workspace, {
                            actorRole: githubActorRole(operatorActor)
                        })
                    );
                })
        })
        .command(GITHUB_CONTROL_OPERATION_NAMES.workflowEnablement, {
            description: [
                "Enable or disable one GitHub Actions workflow with a compare-and-swap on its observed state,",
                "and an independent re-read that confirms the resulting state. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiGithubWorkflowEnablementUpdateOptionsSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 4096,
                audit: {
                    action: GITHUB_CONTROL_AUDIT_ACTIONS.workflowEnablement,
                    resource: (input) => {
                        const workflowId = operationInputString(input, "workflowId");
                        return workflowId === undefined ? GITHUB_CONTROL_AUDIT_RESOURCE : githubWorkflowAuditResource(workflowId);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => status < 400 || (errorCode !== undefined && GITHUB_CONTROL_ERROR_STATUS.has(errorCode)),
                    failureReason: (_status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        return errorCode === "VALIDATION_ERROR" ? "invalid_body" : "github_mutation_failed";
                    },
                    transportFailureReason: "github_mutation_failed"
                },
                httpErrorStatuses: GITHUB_CONTROL_ERROR_STATUSES
            }),
            output: controlApiGithubWorkflowEnablementPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update GitHub workflow enablement",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, async () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireGithubOperator(operatorActor);
                    const result = await updateGithubWorkflowEnablement(
                        scope.workspace,
                        options.workflowId,
                        {
                            enabled: options.enabled,
                            expectedState: options.expectedState
                        },
                        actor
                    );
                    if (!result.ok) {
                        auditMutation({
                            actor,
                            actorVerified: true,
                            role: "operator",
                            action: GITHUB_CONTROL_AUDIT_ACTIONS.workflowEnablement,
                            resource: githubWorkflowAuditResource(options.workflowId),
                            outcome: result.status === 409 ? "denied" : "error",
                            changes: null,
                            reason: result.code
                        });
                        throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: GITHUB_CONTROL_AUDIT_ACTIONS.workflowEnablement,
                        resource: githubWorkflowAuditResource(options.workflowId),
                        outcome: "ok",
                        changes: {
                            workflowId: options.workflowId,
                            enabled: options.enabled,
                            observedState: result.data.observedState
                        }
                    });
                    return controlApiGithubWorkflowEnablementPatchResponseSchema.parse(result.data);
                })
        })
        .command(GITHUB_CONTROL_OPERATION_NAMES.managedJobEnablement, {
            description: [
                "Enable or disable one AutoDev-managed GitHub Actions job in .github/workflows/weights.json",
                "with a compare-and-swap on the policy revision and an independent re-read that confirms the result. Requires an operator."
            ].join(" "),
            options: registerAutoDevelopmentOperationPolicy(controlApiGithubManagedJobUpdateOptionsSchema, {
                requiredRole: "operator",
                maxRequestBodyBytes: 4096,
                audit: {
                    action: GITHUB_CONTROL_AUDIT_ACTIONS.managedJobEnablement,
                    resource: (input) => {
                        const jobId = operationInputString(input, "jobId");
                        return jobId === undefined ? GITHUB_CONTROL_AUDIT_RESOURCE : githubManagedJobAuditResource(jobId);
                    },
                    changes: null,
                    recordsOutcome: (status, errorCode) => status < 400 || (errorCode !== undefined && GITHUB_CONTROL_ERROR_STATUS.has(errorCode)),
                    failureReason: (_status, errorCode) => {
                        if (errorCode === "autodev_control_api_forbidden") return "operator_required";
                        return errorCode === "VALIDATION_ERROR" ? "invalid_body" : "github_mutation_failed";
                    },
                    transportFailureReason: "github_mutation_failed"
                },
                httpErrorStatuses: GITHUB_CONTROL_ERROR_STATUSES
            }),
            output: controlApiGithubManagedJobPatchResponseSchema,
            mcp: operatorActor
                ? {
                      title: "Update a GitHub managed job",
                      annotations: OPERATOR_MUTATION_MCP_ANNOTATIONS
                  }
                : false,
            run: ({ options, error }) =>
                execute({ error }, () => {
                    const scope = resolveAutoDevelopmentMcpScope(environment);
                    const actor = requireGithubOperator(operatorActor);
                    const result = updateGithubManagedJobPolicy(
                        scope.workspace,
                        options.jobId,
                        {
                            enabled: options.enabled,
                            expectedRevision: options.expectedRevision
                        },
                        actor
                    );
                    if (!result.ok) {
                        auditMutation({
                            actor,
                            actorVerified: true,
                            role: "operator",
                            action: GITHUB_CONTROL_AUDIT_ACTIONS.managedJobEnablement,
                            resource: githubManagedJobAuditResource(options.jobId),
                            outcome: result.status === 409 ? "denied" : "error",
                            changes: null,
                            reason: result.code
                        });
                        throw new AutoDevelopmentDiagnosticsError(result.code, result.message);
                    }
                    auditMutation({
                        actor,
                        actorVerified: true,
                        role: "operator",
                        action: GITHUB_CONTROL_AUDIT_ACTIONS.managedJobEnablement,
                        resource: githubManagedJobAuditResource(options.jobId),
                        outcome: "ok",
                        changes: {
                            jobId: options.jobId,
                            enabled: options.enabled,
                            revision: result.data.revision
                        }
                    });
                    return controlApiGithubManagedJobPatchResponseSchema.parse(result.data);
                })
        });
}
