import { z } from "zod";

import { isBoundedText } from "../shared/text-guards.ts";
import { workspaceVisualPlaytestLimitsSchema, workspaceVisualPlaytestProgressPolicySchema } from "../workspaces/visual-playtesting.ts";
import {
    assertWorkspaceVisualPlaytestTargetApproval,
    WORKSPACE_VISUAL_PLAYTEST_ENTRY_REQUIREMENTS,
    WORKSPACE_VISUAL_PLAYTEST_INPUTS,
    WORKSPACE_VISUAL_PLAYTEST_TARGET_ID_PATTERN,
    WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA,
    WORKSPACE_VISUAL_PLAYTEST_TIMING_CLASSES
} from "../workspaces/visual-playtesting-contract.ts";
import { jsonDocumentInput, jsonNullInput } from "./json-input.ts";
import { controlApiRevisionSchema, reconciliationDiffSchema, reconciliationViewSchema } from "./shared.ts";
import {
    CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID,
    CONTROL_API_WORKSPACE_CODE_GRAPH_STATUS_SCHEMA_ID,
    CONTROL_API_WORKSPACE_PATCH_SCHEMA_ID,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID,
    CONTROL_API_WORKSPACES_SCHEMA_ID
} from "./workspace-constants.ts";

const agentRoleSchema = z.string();

/**
Placeholder identity used while a schema validates its own payload.
*/
const SCHEMA_VALIDATION_MARKER = "schema-validation";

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
        configuration: workspaceConfigHealthSchema,
        runtime: workspaceRuntimeAvailabilitySchema
    })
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
        agentRoles: z.array(z.string()).readonly().nullable().optional()
    })
    .strict()
    .refine((input) => input.enabled !== undefined || input.baseBranch !== undefined || input.agentRoles !== undefined, {
        message: "A workspace update requires a revision and at least one of enablement, base branch or role scope."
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
    visibility: z.enum(["public", "private", "local"]).optional()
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
        visibility: z.enum(["public", "private", "local"]).optional()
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
const workspaceOperationTargetIdSchema = z.string().regex(WORKSPACE_VISUAL_PLAYTEST_TARGET_ID_PATTERN);
const workspaceOperationRevisionSchema = z.number().refine((revision) => Number.isSafeInteger(revision) && revision > 0, {
    error: "Expected a positive safe-integer revision."
});
const nullableWorkspaceOperationRevisionSchema = workspaceOperationRevisionSchema.nullable();

export const workspaceVisualPlaytestTargetsListInputSchema = z.strictObject({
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

export const workspaceVisualPlaytestTargetApproveInputSchema = z
    .strictObject({
        workspaceId: workspaceOperationIdSchema,
        expectedRevision: jsonNullInput(nullableWorkspaceOperationRevisionSchema),
        targetId: workspaceOperationTargetIdSchema,
        name: z
            .string()
            .max(160)
            .refine((value) => isBoundedText(value, 160), { error: "Visual target name is invalid." }),
        entryUrl: z.string().max(2048).url(),
        allowedOrigins: z.array(z.string().max(512).url()).min(1).max(16).readonly(),
        inputCapabilities: z
            .array(z.enum(WORKSPACE_VISUAL_PLAYTEST_INPUTS))
            .min(1)
            .max(WORKSPACE_VISUAL_PLAYTEST_INPUTS.length)
            .refine((values) => new Set(values).size === values.length, { error: "Visual target inputs must be unique." })
            .readonly(),
        controlTimingClass: z.enum(WORKSPACE_VISUAL_PLAYTEST_TIMING_CLASSES),
        entryRequirements: z.enum(WORKSPACE_VISUAL_PLAYTEST_ENTRY_REQUIREMENTS),
        limits: jsonDocumentInput(workspaceVisualPlaytestLimitsSchema).describe("JSON document describing the approved visual playtest limits."),
        progressPolicy: jsonDocumentInput(workspaceVisualPlaytestProgressPolicySchema)
            .describe("JSON document describing the visual playtest progress policy.")
            .optional()
    })
    .superRefine((input, context) => {
        try {
            assertWorkspaceVisualPlaytestTargetApproval({
                schema: WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA,
                workspaceId: input.workspaceId,
                targetId: input.targetId,
                revision: 1,
                approvalId: SCHEMA_VALIDATION_MARKER,
                name: input.name,
                entryUrl: input.entryUrl,
                allowedOrigins: input.allowedOrigins,
                inputCapabilities: input.inputCapabilities,
                controlTimingClass: input.controlTimingClass,
                entryRequirements: input.entryRequirements,
                sandboxProfile: "transient-browser-profile",
                capturePolicy: "screenshots-only-redact-or-refuse",
                limits: input.limits,
                ...(input.progressPolicy !== undefined && { progressPolicy: input.progressPolicy }),
                approvedAt: "2000-01-01T00:00:00.000Z",
                approvedBy: SCHEMA_VALIDATION_MARKER,
                revokedAt: null,
                revokedBy: null,
                revocationReason: null
            });
        } catch (error) {
            context.addIssue({
                code: "custom",
                message: error instanceof Error ? error.message : "Visual target approval is invalid."
            });
        }
    });

export const workspaceVisualPlaytestTargetRevokeInputSchema = z.strictObject({
    workspaceId: workspaceOperationIdSchema,
    targetId: workspaceOperationTargetIdSchema,
    expectedRevision: workspaceOperationRevisionSchema,
    approvalId: z
        .string()
        .max(128)
        .refine((value) => isBoundedText(value, 128), { error: "Visual target approval id is invalid." }),
    reason: z
        .string()
        .max(1024)
        .refine((value) => isBoundedText(value, 1024), { error: "Visual target revocation reason is invalid." })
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

const workspaceVisualPlaytestTargetApprovalSchema = z
    .strictObject({
        schema: z.literal(WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA),
        workspaceId: workspaceOperationIdSchema,
        targetId: workspaceOperationTargetIdSchema,
        revision: workspaceOperationRevisionSchema,
        approvalId: z.string(),
        name: z.string(),
        entryUrl: z.string(),
        allowedOrigins: z.array(z.string()).readonly(),
        inputCapabilities: z.array(z.enum(WORKSPACE_VISUAL_PLAYTEST_INPUTS)).readonly(),
        controlTimingClass: z.enum(WORKSPACE_VISUAL_PLAYTEST_TIMING_CLASSES),
        entryRequirements: z.enum(WORKSPACE_VISUAL_PLAYTEST_ENTRY_REQUIREMENTS),
        sandboxProfile: z.literal("transient-browser-profile"),
        capturePolicy: z.literal("screenshots-only-redact-or-refuse"),
        limits: workspaceVisualPlaytestLimitsSchema,
        progressPolicy: workspaceVisualPlaytestProgressPolicySchema.optional(),
        approvedAt: z.string(),
        approvedBy: z.string(),
        revokedAt: z.string().nullable(),
        revokedBy: z.string().nullable(),
        revocationReason: z.string().nullable()
    })
    .superRefine((value, context) => {
        try {
            assertWorkspaceVisualPlaytestTargetApproval(value);
        } catch (error) {
            context.addIssue({
                code: "custom",
                message: error instanceof Error ? error.message : "Visual target approval is invalid."
            });
        }
    })
    .readonly();

export const controlApiWorkspaceVisualPlaytestTargetsResponseSchema = z
    .strictObject({
        schema: z.literal(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID),
        workspaceId: z.string(),
        workspaceEnabled: z.boolean(),
        targets: z.array(workspaceVisualPlaytestTargetApprovalSchema).readonly()
    })
    .readonly()
    .refine((value) => value.targets.every((target) => target.workspaceId === value.workspaceId));

export type WorkspaceCodeGraphStatusInput = z.input<typeof workspaceCodeGraphStatusInputSchema>;
export type WorkspaceCodeGraphState = z.infer<typeof workspaceCodeGraphStateSchema>;
export type WorkspaceCodeGraphUnavailableReason = z.infer<typeof workspaceCodeGraphUnavailableReasonSchema>;
export type WorkspaceCodeGraphAnalysis = z.infer<typeof workspaceCodeGraphAnalysisSchema>;
export type WorkspaceCodeGraphProgress = z.infer<typeof workspaceCodeGraphProgressSchema>;
export type WorkspaceCodeGraphFailure = z.infer<typeof workspaceCodeGraphFailureSchema>;
export type ControlApiWorkspaceCodeGraphStatusResponse = z.infer<typeof controlApiWorkspaceCodeGraphStatusResponseSchema>;
export type WorkspaceVisualPlaytestTargetsListInput = z.input<typeof workspaceVisualPlaytestTargetsListInputSchema>;
export type WorkspaceVisualPlaytestTargetApproveInput = z.input<typeof workspaceVisualPlaytestTargetApproveInputSchema>;
export type WorkspaceVisualPlaytestTargetRevokeInput = z.input<typeof workspaceVisualPlaytestTargetRevokeInputSchema>;

export type ControlApiWorkspaceRecord = z.infer<typeof controlApiWorkspaceRecordSchema>;
export type ControlApiWorkspacesResponse = z.infer<typeof controlApiWorkspacesResponseSchema>;
export type WorkspaceCatalogUpdateInput = z.infer<typeof workspaceCatalogUpdateInputSchema>;
export type ControlApiWorkspacePatchResponse = z.infer<typeof controlApiWorkspacePatchResponseSchema>;
export type ControlApiWorkspaceVisualPlaytestTargetsResponse = z.infer<typeof controlApiWorkspaceVisualPlaytestTargetsResponseSchema>;
