import { z } from "zod";

import { hasControlCharacters, isBoundedText } from "../shared/text-guards.ts";
import {
    assertWorkspacePlaytestApproval,
    isWorkspacePlaytestImageDigest,
    WORKSPACE_PLAYTEST_APPROVAL_SCHEMA,
    workspacePlaytestLimitsSchema
} from "../workspaces/playtesting.ts";
import {
    assertWorkspaceVisualPlaytestTargetApproval,
    WORKSPACE_VISUAL_PLAYTEST_ENTRY_REQUIREMENTS,
    WORKSPACE_VISUAL_PLAYTEST_INPUTS,
    WORKSPACE_VISUAL_PLAYTEST_TARGET_ID_PATTERN,
    WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA,
    WORKSPACE_VISUAL_PLAYTEST_TIMING_CLASSES,
    workspaceVisualPlaytestLimitsSchema,
    workspaceVisualPlaytestProgressPolicySchema
} from "../workspaces/visual-playtesting.ts";
import { controlApiRevisionSchema, reconciliationDiffSchema, reconciliationViewSchema } from "./shared.ts";

export const CONTROL_API_WORKSPACES_SCHEMA_ID = "autodev-control-workspaces-v3" as const;
export const CONTROL_API_WORKSPACES_OPERATION_NAME = "list-workspace-catalog" as const;
export const CONTROL_API_WORKSPACE_PATCH_SCHEMA_ID = "autodev-control-workspace-patch-v2" as const;
export const CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_SCHEMA_ID = "autodev-control-workspace-playtest-approval-v1" as const;
export const CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID = "autodev-control-workspace-visual-playtest-targets-v1" as const;
export const CONTROL_API_WORKSPACE_CATALOG_UPSERT_OPERATION_NAME = "upsert-workspace-catalog-entry" as const;
export const CONTROL_API_WORKSPACE_CATALOG_REMOVE_OPERATION_NAME = "remove-workspace-catalog-entry" as const;
export const CONTROL_API_WORKSPACE_CATALOG_UPSERT_SCHEMA_ID = "autodev-control-workspace-catalog-upsert-v1" as const;
export const CONTROL_API_WORKSPACE_CATALOG_REMOVE_SCHEMA_ID = "autodev-control-workspace-catalog-remove-v1" as const;
export const CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_GET_OPERATION_NAME = "get-workspace-playtest-approval" as const;
export const CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_APPROVE_OPERATION_NAME = "approve-workspace-playtest" as const;
export const CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_REVOKE_OPERATION_NAME = "revoke-workspace-playtest" as const;
export const CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_LIST_OPERATION_NAME = "list-workspace-visual-playtest-targets" as const;
export const CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_APPROVE_OPERATION_NAME = "approve-workspace-visual-playtest-target" as const;
export const CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGET_REVOKE_OPERATION_NAME = "revoke-workspace-visual-playtest-target" as const;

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
    commandProfile: z
        .string()
        .trim()
        .regex(/^[a-z0-9][a-z0-9-]*$/u)
        .optional(),
    validationProfile: z
        .string()
        .trim()
        .regex(/^[a-z0-9][a-z0-9-]*$/u)
        .optional(),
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
        commandProfile: z
            .string()
            .trim()
            .regex(/^[a-z0-9][a-z0-9-]*$/u)
            .optional(),
        validationProfile: z
            .string()
            .trim()
            .regex(/^[a-z0-9][a-z0-9-]*$/u)
            .optional(),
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
        expectedRevision: controlApiRevisionSchema.nullable(),
        entry: workspaceCatalogEntryInputSchema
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

function boundedApprovalText(maximum: number) {
    return z
        .string()
        .refine((value) => value.trim().length > 0 && value.length <= maximum && !hasControlCharacters(value), {
            error: "Text must be non-empty, bounded, and free of control characters."
        })
        .trim();
}

const workspacePlaytestApprovalCommandSchema = z.array(boundedApprovalText(4096)).min(1).max(128).readonly();

const workspacePlaytestApprovalNameListSchema = z
    .array(boundedApprovalText(4096))
    .min(1)
    .max(128)
    .refine((values) => new Set(values).size === values.length, { error: "Values must be unique." })
    .readonly();

export const workspacePlaytestApprovalGetInputSchema = z.strictObject({
    workspaceId: workspaceOperationIdSchema
});

export const workspacePlaytestApprovalApproveInputSchema = z
    .strictObject({
        workspaceId: workspaceOperationIdSchema,
        expectedRevision: nullableWorkspaceOperationRevisionSchema,
        checkoutRoot: boundedApprovalText(256),
        adapterImageDigest: boundedApprovalText(256).refine(isWorkspacePlaytestImageDigest, {
            error: "The adapter image must be pinned by SHA-256 digest."
        }),
        workingDirectory: boundedApprovalText(256),
        adapterCommand: workspacePlaytestApprovalCommandSchema,
        allowedScenarios: workspacePlaytestApprovalNameListSchema,
        allowedPolicies: workspacePlaytestApprovalNameListSchema,
        limits: workspacePlaytestLimitsSchema,
        retentionDays: z.number().refine((days) => Number.isSafeInteger(days) && days >= 1 && days <= 3650, {
            error: "Approval retentionDays is out of range."
        }),
        issueReporting: z.enum(["disabled", "review"]),
        humanStudyAllowed: z.boolean()
    })
    .superRefine((input, context) => {
        try {
            assertWorkspacePlaytestApproval({
                schema: WORKSPACE_PLAYTEST_APPROVAL_SCHEMA,
                workspaceId: input.workspaceId,
                revision: 1,
                approvalId: SCHEMA_VALIDATION_MARKER,
                checkoutRoot: input.checkoutRoot,
                adapterImageDigest: input.adapterImageDigest,
                workingDirectory: input.workingDirectory,
                adapterCommand: input.adapterCommand,
                allowedScenarios: input.allowedScenarios,
                allowedPolicies: input.allowedPolicies,
                limits: input.limits,
                retentionDays: input.retentionDays,
                issueReporting: input.issueReporting,
                humanStudyAllowed: input.humanStudyAllowed,
                approvedAt: "2000-01-01T00:00:00.000Z",
                approvedBy: SCHEMA_VALIDATION_MARKER,
                revokedAt: null,
                revokedBy: null,
                revocationReason: null
            });
        } catch (error) {
            context.addIssue({
                code: "custom",
                message: error instanceof Error ? error.message : "Workspace playtest approval is invalid."
            });
        }
    });

export const workspacePlaytestApprovalRevokeInputSchema = z.strictObject({
    workspaceId: workspaceOperationIdSchema,
    expectedRevision: workspaceOperationRevisionSchema,
    approvalId: boundedApprovalText(256),
    reason: boundedApprovalText(1024)
});

export const workspaceVisualPlaytestTargetsListInputSchema = z.strictObject({
    workspaceId: workspaceOperationIdSchema
});

export const workspaceVisualPlaytestTargetApproveInputSchema = z
    .strictObject({
        workspaceId: workspaceOperationIdSchema,
        expectedRevision: nullableWorkspaceOperationRevisionSchema,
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
        limits: workspaceVisualPlaytestLimitsSchema,
        progressPolicy: workspaceVisualPlaytestProgressPolicySchema.optional()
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

const workspacePlaytestApprovalSchema = z
    .strictObject({
        schema: z.literal(WORKSPACE_PLAYTEST_APPROVAL_SCHEMA),
        workspaceId: workspaceOperationIdSchema,
        revision: workspaceOperationRevisionSchema,
        approvalId: z.string(),
        checkoutRoot: z.string(),
        adapterImageDigest: z.string(),
        workingDirectory: z.string(),
        adapterCommand: z.array(z.string()).readonly(),
        allowedScenarios: z.array(z.string()).readonly(),
        allowedPolicies: z.array(z.string()).readonly(),
        limits: workspacePlaytestLimitsSchema,
        retentionDays: z.number(),
        issueReporting: z.enum(["disabled", "review"]),
        humanStudyAllowed: z.boolean(),
        approvedAt: z.string(),
        approvedBy: z.string(),
        revokedAt: z.string().nullable(),
        revokedBy: z.string().nullable(),
        revocationReason: z.string().nullable()
    })
    .superRefine((value, context) => {
        try {
            assertWorkspacePlaytestApproval(value);
        } catch (error) {
            context.addIssue({
                code: "custom",
                message: error instanceof Error ? error.message : "Workspace playtest approval is invalid."
            });
        }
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

export const controlApiWorkspacePlaytestApprovalResponseSchema = z
    .strictObject({
        schema: z.literal(CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_SCHEMA_ID),
        workspaceId: z.string(),
        workspaceEnabled: z.boolean(),
        approval: workspacePlaytestApprovalSchema.nullable()
    })
    .readonly()
    .refine((value) => value.approval === null || value.approval.workspaceId === value.workspaceId);

export const controlApiWorkspaceVisualPlaytestTargetsResponseSchema = z
    .strictObject({
        schema: z.literal(CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID),
        workspaceId: z.string(),
        workspaceEnabled: z.boolean(),
        targets: z.array(workspaceVisualPlaytestTargetApprovalSchema).readonly()
    })
    .readonly()
    .refine((value) => value.targets.every((target) => target.workspaceId === value.workspaceId));

export const workspacePlaytestApprovalGetOutputSchema = controlApiWorkspacePlaytestApprovalResponseSchema;
export const workspacePlaytestApprovalApproveOutputSchema = controlApiWorkspacePlaytestApprovalResponseSchema;
export const workspacePlaytestApprovalRevokeOutputSchema = controlApiWorkspacePlaytestApprovalResponseSchema;
export const workspaceVisualPlaytestTargetsListOutputSchema = controlApiWorkspaceVisualPlaytestTargetsResponseSchema;
export const workspaceVisualPlaytestTargetApproveOutputSchema = controlApiWorkspaceVisualPlaytestTargetsResponseSchema;
export const workspaceVisualPlaytestTargetRevokeOutputSchema = controlApiWorkspaceVisualPlaytestTargetsResponseSchema;

export type WorkspacePlaytestApprovalGetInput = z.input<typeof workspacePlaytestApprovalGetInputSchema>;
export type WorkspacePlaytestApprovalApproveInput = z.input<typeof workspacePlaytestApprovalApproveInputSchema>;
export type WorkspacePlaytestApprovalRevokeInput = z.input<typeof workspacePlaytestApprovalRevokeInputSchema>;
export type WorkspaceVisualPlaytestTargetsListInput = z.input<typeof workspaceVisualPlaytestTargetsListInputSchema>;
export type WorkspaceVisualPlaytestTargetApproveInput = z.input<typeof workspaceVisualPlaytestTargetApproveInputSchema>;
export type WorkspaceVisualPlaytestTargetRevokeInput = z.input<typeof workspaceVisualPlaytestTargetRevokeInputSchema>;

export type ControlApiWorkspaceRecord = z.infer<typeof controlApiWorkspaceRecordSchema>;
export type ControlApiWorkspacesResponse = z.infer<typeof controlApiWorkspacesResponseSchema>;
export type WorkspaceCatalogUpdateInput = z.infer<typeof workspaceCatalogUpdateInputSchema>;
export type ControlApiWorkspacePatchResponse = z.infer<typeof controlApiWorkspacePatchResponseSchema>;
export type ControlApiWorkspacePlaytestApprovalResponse = z.infer<typeof controlApiWorkspacePlaytestApprovalResponseSchema>;
export type ControlApiWorkspaceVisualPlaytestTargetsResponse = z.infer<typeof controlApiWorkspaceVisualPlaytestTargetsResponseSchema>;
