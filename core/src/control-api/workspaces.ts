import { z } from "zod";

import { isBoundedText } from "../shared/text-guards.ts";
import {
    workspacePlaytestingGrantSchema,
    workspacePlaytestingGrantTermsSchema,
    workspacePlaytestingLimitsSchema
} from "../workspaces/playtesting-grant.ts";
import { WORKSPACE_DELIVERIES } from "../workspaces/types.ts";
import { jsonDocumentInput, jsonNullInput } from "./json-input.ts";
import { controlApiRevisionSchema, reconciliationDiffSchema, reconciliationViewSchema } from "./shared.ts";
import {
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
    CONTROL_API_WORKSPACE_PATCH_SCHEMA_ID,
    CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID,
    CONTROL_API_WORKSPACES_SCHEMA_ID
} from "./workspace-constants.ts";

const agentRoleSchema = z.string();

export const workspaceCatalogStatusSchema = z.enum(["valid", "invalid", "unavailable"]);

const workspaceConfiguredHealthSchema = z
    .object({
        status: z.literal("configured")
    })
    .readonly();

const workspaceInvalidRoleScopeHealthSchema = z
    .object({
        status: z.literal("invalid-role-scope"),
        unknownRoles: z.array(z.string()).readonly()
    })
    .readonly();

export const workspaceConfigHealthSchema = z.discriminatedUnion("status", [workspaceConfiguredHealthSchema, workspaceInvalidRoleScopeHealthSchema]);

export const workspaceRuntimeAvailabilitySchema = z.discriminatedUnion("status", [
    z
        .strictObject({
            status: z.literal("not-observed")
        })
        .readonly(),
    z
        .object({
            status: z.literal("observed"),
            liveAgents: z.number().int().min(0)
        })
        .readonly()
]);

const workspaceDeliverySchema = z.enum(WORKSPACE_DELIVERIES).describe("How finished work leaves the workspace.");

export const controlApiWorkspaceRecordSchema = z
    .object({
        id: z.string(),
        baseBranch: z.string(),
        enabled: z.boolean(),
        agentRoles: z.array(agentRoleSchema).readonly().nullable(),
        kind: z.enum(["github", "local"]).exactOptional(),
        localPath: z.string().exactOptional(),
        commandProfile: z.string().exactOptional(),
        validationProfile: z.string().exactOptional(),
        visibility: z.enum(["public", "private", "local"]).exactOptional(),
        delivery: workspaceDeliverySchema.exactOptional(),
        configuration: workspaceConfigHealthSchema,
        runtime: workspaceRuntimeAvailabilitySchema
    })
    .readonly();

const controlApiObservedProjectCheckoutSchema = z
    .strictObject({
        checkoutId: z.string().min(1).max(128),
        checkoutRoot: z.string().min(1).max(4096),
        branch: z.string().min(1).max(256).nullable(),
        remoteRepositoryId: z.string().min(1).max(256).exactOptional(),
        identityKind: z.enum(["git", "directory"])
    })
    .readonly();

const controlApiObservedProjectSchema = z
    .strictObject({
        projectId: z.string().min(1).max(128),
        configuredWorkspaceIds: z.array(z.string().min(1).max(256)).readonly(),
        configuredRepositoryId: z.string().min(1).max(256).exactOptional(),
        repositoryIds: z.array(z.string().min(1).max(256)).readonly(),
        checkouts: z.array(controlApiObservedProjectCheckoutSchema).readonly()
    })
    .readonly();

const controlApiObservedProjectCatalogSchema = z
    .strictObject({
        readOnly: z.literal(true),
        status: z.enum(["available", "invalid", "unavailable"]),
        projects: z.array(controlApiObservedProjectSchema).readonly()
    })
    .refine((catalog) => catalog.status === "available" || catalog.projects.length === 0)
    .readonly();

export const controlApiWorkspacesResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_WORKSPACES_SCHEMA_ID),
        source: z.string(),
        readOnly: z.boolean(),
        catalogStatus: workspaceCatalogStatusSchema,
        revision: z.string().nullable(),
        totalWorkspaces: z.number().nullable(),
        workspaces: z.array(controlApiWorkspaceRecordSchema).readonly(),
        observedProjectCatalog: controlApiObservedProjectCatalogSchema,
        reconciliation: reconciliationViewSchema
    })
    .readonly();

/**
The body a workspace write carries.

The operation names the workspace and the revision the write was
decided on, with at least one catalog field to change. The workspace ID is
the catalog key and is never a field the write can change.
*/
export const workspaceCatalogUpdateInputSchema = z
    .object({
        workspaceId: z
            .string()
            .trim()
            .regex(/^[^/\s]+\/[^/\s]+$/u, "Enter a workspace ID in owner/repository form."),
        expectedRevision: controlApiRevisionSchema,
        enabled: z.boolean().optional(),
        baseBranch: z.string().optional(),
        agentRoles: z.array(z.string()).readonly().nullable().optional(),
        delivery: workspaceDeliverySchema.optional()
    })
    .strict()
    .refine(({ enabled, baseBranch, agentRoles, delivery }) => [enabled, baseBranch, agentRoles, delivery].some((field) => field !== undefined), {
        message: "A workspace update requires a revision and at least one of enablement, base branch, role scope or delivery."
    });

const workspaceProfileSchema = z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]*$/u);

const workspaceCatalogEntryShape = {
    id: z
        .string()
        .trim()
        .regex(/^[^/\s]+\/[^/\s]+$/u, "Enter a workspace ID as owner/repository."),
    baseBranch: z.string().trim().min(1).optional().describe("Branch name. Inferred from localPath when supplied; defaults to main otherwise."),
    enabled: z.boolean().default(true),
    agentRoles: z
        .array(z.string().trim().min(1))
        .nullable()
        .default(null)
        .superRefine((roles, context) => {
            if (roles !== null && new Set(roles).size !== roles.length) {
                context.addIssue({ code: "custom", message: "Workspace roles must be unique." });
            }
        }),
    kind: z.enum(["github", "local"]).optional(),
    localPath: z.string().trim().min(1).optional(),
    commandProfile: workspaceProfileSchema.optional(),
    validationProfile: workspaceProfileSchema.optional(),
    visibility: z.enum(["public", "private", "local"]).optional(),
    delivery: workspaceDeliverySchema.optional()
} as const;

/**
One fully validated workspace entry in the canonical catalog.
*/
export const workspaceCatalogEntrySchema = z
    .object({
        id: z
            .string()
            .trim()
            .regex(/^[^/\s]+\/[^/\s]+$/u),
        baseBranch: z.string().trim().min(1),
        enabled: z.boolean(),
        agentRoles: z.array(z.string().trim().min(1)).readonly().nullable(),
        kind: z.enum(["github", "local"]).optional(),
        localPath: z.string().trim().min(1).optional(),
        commandProfile: workspaceProfileSchema.optional(),
        validationProfile: workspaceProfileSchema.optional(),
        visibility: z.enum(["public", "private", "local"]).optional(),
        delivery: workspaceDeliverySchema.optional()
    })
    .strict()
    .readonly();

/**
Canonical workspace entry fields and defaults for a catalog upsert.
*/
export const workspaceCatalogEntryInputSchema = z
    .object(workspaceCatalogEntryShape)
    .strict()
    .superRefine((entry, context) => {
        const kind = entry.kind ?? (entry.id.startsWith("local/") ? "local" : "github");
        if (kind === "local" && (entry.visibility === "public" || entry.visibility === "private")) {
            context.addIssue({
                code: "custom",
                path: ["visibility"],
                message: "Local workspaces cannot have public or private visibility."
            });
        }
    })
    .transform((entry) => {
        const kind = entry.kind ?? (entry.id.startsWith("local/") ? "local" : "github");
        return {
            ...entry,
            kind,
            ...(entry.visibility === undefined && (kind === "local" ? { visibility: "local" as const } : {}))
        };
    });

export const workspaceCatalogUpsertInputSchema = z
    .object({
        expectedRevision: jsonNullInput(controlApiRevisionSchema.nullable()),
        entry: jsonDocumentInput(workspaceCatalogEntryInputSchema).describe("JSON document describing the workspace catalog entry.")
    })
    .strict();

export const workspaceCatalogRemoveInputSchema = z
    .object({
        workspaceId: z
            .string()
            .trim()
            .regex(/^[^/\s]+\/[^/\s]+$/u),
        expectedRevision: controlApiRevisionSchema
    })
    .strict();

const workspaceOperationIdSchema = z.string().regex(/^[^/\s]+\/[^/\s]+$/u);
const workspaceOperationRevisionSchema = z.number().refine((revision) => Number.isSafeInteger(revision) && revision > 0, {
    error: "Expected a positive safe-integer revision."
});
const nullableWorkspaceOperationRevisionSchema = workspaceOperationRevisionSchema.nullable();

export const workspacePlaytestingGrantListInputSchema = z.strictObject({
    workspaceId: workspaceOperationIdSchema
});

export const workspaceCodeGraphStatusInputSchema = z.strictObject({
    workspaceId: workspaceOperationIdSchema
});

export const workspaceCodeGraphStateSchema = z.enum(["no_checkout", "unavailable", "not_built", "indexing", "ready", "refreshing", "failed"]);

export const workspaceCodeGraphUnavailableReasonSchema = z.enum([
    "no_local_checkout",
    "role_policy_denied",
    "gateway_not_installed",
    "surface_unavailable",
    "gateway_refused",
    "workspace_not_admitted",
    "gateway_unreachable",
    "invalid_status"
]);

export const workspaceCodeGraphAnalysisSchema = z
    .strictObject({
        mode: z.string().min(1),
        backend: z.enum(["native", "unknown"]),
        parserDegradedFiles: z.number().int().min(0),
        nativeFilesUsed: z.number().int().min(0),
        nativeFilesFellBack: z.number().int().min(0),
        label: z.string()
    })
    .readonly();

export const workspaceCodeGraphProgressSchema = z
    .strictObject({
        current: z.number().int().min(0),
        total: z.number().int().min(0),
        activity: z.string().optional()
    })
    .readonly();

export const workspaceCodeGraphFailureSchema = z
    .strictObject({
        message: z.string(),
        at: z.string()
    })
    .readonly();

export const controlApiWorkspaceCodeGraphStatusResponseSchema = z
    .strictObject({
        schema: z.literal(CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID),
        workspaceId: workspaceOperationIdSchema,
        state: workspaceCodeGraphStateSchema,
        reason: workspaceCodeGraphUnavailableReasonSchema.optional(),
        message: z.string().optional(),
        files: z.number().int().min(0).optional(),
        analysis: workspaceCodeGraphAnalysisSchema.optional(),
        builtAt: z.string().optional(),
        buildMs: z.number().min(0).optional(),
        buildElapsedMs: z.number().min(0).optional(),
        progress: workspaceCodeGraphProgressSchema.optional(),
        pendingChangedFiles: z.number().int().min(0).optional(),
        failure: workspaceCodeGraphFailureSchema.optional()
    })
    .readonly();

export const workspacePlaytestingGrantApproveInputSchema = workspacePlaytestingGrantTermsSchema.extend({
    workspaceId: workspaceOperationIdSchema,
    expectedRevision: jsonNullInput(nullableWorkspaceOperationRevisionSchema),
    limits: jsonDocumentInput(workspacePlaytestingLimitsSchema).describe("JSON document describing the maximum playtest budgets.")
});

export const workspacePlaytestingGrantRevokeInputSchema = z.strictObject({
    workspaceId: workspaceOperationIdSchema,
    expectedRevision: workspaceOperationRevisionSchema,
    grantId: z
        .string()
        .max(128)
        .refine((value) => isBoundedText(value, 128), { error: "Playtesting grant id is invalid." }),
    reason: z
        .string()
        .max(1024)
        .refine((value) => isBoundedText(value, 1024), { error: "Playtesting grant revocation reason is invalid." })
        .trim()
});

export const controlApiWorkspaceCatalogUpsertResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID),
        created: z.boolean(),
        revision: controlApiRevisionSchema,
        workspace: workspaceCatalogEntrySchema
    })
    .readonly();

export const controlApiWorkspaceCatalogRemoveResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID),
        workspaceId: z.string(),
        removed: z.literal(true),
        revision: controlApiRevisionSchema
    })
    .readonly();

export type ControlApiWorkspaceCatalogEntry = z.infer<typeof workspaceCatalogEntrySchema>;
export type WorkspaceCatalogEntryInput = z.input<typeof workspaceCatalogEntryInputSchema>;
export type WorkspaceCatalogUpsertInput = z.infer<typeof workspaceCatalogUpsertInputSchema>;
export type WorkspaceCatalogRemoveInput = z.infer<typeof workspaceCatalogRemoveInputSchema>;
export type ControlApiWorkspaceCatalogUpsertResponse = z.infer<typeof controlApiWorkspaceCatalogUpsertResponseSchema>;
export type ControlApiWorkspaceCatalogRemoveResponse = z.infer<typeof controlApiWorkspaceCatalogRemoveResponseSchema>;

export const controlApiWorkspacePatchResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_WORKSPACE_PATCH_SCHEMA_ID),
        id: z.string(),
        revision: z.string(),
        changed: z.boolean(),
        workspace: controlApiWorkspaceRecordSchema,
        reconciliation: reconciliationViewSchema,
        diff: reconciliationDiffSchema
    })
    .readonly();

/**
The workspace's one Playtesting grant, revoked or not, or null when none was
ever approved.
*/
export const controlApiWorkspacePlaytestingGrantResponseSchema = z
    .strictObject({
        schema: z.literal(CONTROL_API_WORKSPACE_PLAYTESTING_GRANT_SCHEMA_ID),
        workspaceId: z.string(),
        workspaceEnabled: z.boolean(),
        grant: workspacePlaytestingGrantSchema.nullable()
    })
    .readonly()
    .refine((value) => value.grant === null || value.grant.workspaceId === value.workspaceId);

export type WorkspaceCodeGraphStatusInput = z.input<typeof workspaceCodeGraphStatusInputSchema>;
export type WorkspaceCodeGraphState = z.infer<typeof workspaceCodeGraphStateSchema>;
export type WorkspaceCodeGraphUnavailableReason = z.infer<typeof workspaceCodeGraphUnavailableReasonSchema>;
export type WorkspaceCodeGraphAnalysis = z.infer<typeof workspaceCodeGraphAnalysisSchema>;
export type WorkspaceCodeGraphProgress = z.infer<typeof workspaceCodeGraphProgressSchema>;
export type WorkspaceCodeGraphFailure = z.infer<typeof workspaceCodeGraphFailureSchema>;
export type ControlApiWorkspaceCodeGraphStatusResponse = z.infer<typeof controlApiWorkspaceCodeGraphStatusResponseSchema>;
export type WorkspacePlaytestingGrantListInput = z.input<typeof workspacePlaytestingGrantListInputSchema>;
export type WorkspacePlaytestingGrantApproveInput = z.input<typeof workspacePlaytestingGrantApproveInputSchema>;
export type WorkspacePlaytestingGrantRevokeInput = z.input<typeof workspacePlaytestingGrantRevokeInputSchema>;

export type ControlApiWorkspaceRecord = z.infer<typeof controlApiWorkspaceRecordSchema>;
export type ControlApiWorkspacesResponse = z.infer<typeof controlApiWorkspacesResponseSchema>;
export type WorkspaceCatalogUpdateInput = z.infer<typeof workspaceCatalogUpdateInputSchema>;
export type ControlApiWorkspacePatchResponse = z.infer<typeof controlApiWorkspacePatchResponseSchema>;
export type ControlApiWorkspacePlaytestingGrantResponse = z.infer<typeof controlApiWorkspacePlaytestingGrantResponseSchema>;
