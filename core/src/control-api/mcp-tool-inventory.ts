import { z } from "zod";

export const CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID = "autodev-control-mcp-tool-inventory-v1" as const;
export const CONTROL_API_MCP_TOOL_INVENTORY_OPERATION_NAME = "get-mcp-tool-inventory" as const;

export const mcpToolInventoryOptionsSchema = z.strictObject({
    server: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
        .describe("Canonical MCP server name.")
});
export type McpToolInventoryOptions = z.infer<typeof mcpToolInventoryOptionsSchema>;

export const MCP_TOOL_INVENTORY_MAX_ROLES = 64;
export const MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE = 256;
export const MCP_TOOL_DESCRIPTION_MAX_CHARS = 8192;
export const MCP_TOOL_SCHEMA_MAX_BYTES = 65_536;

export const mcpToolInventoryCoverageSchema = z.enum(["complete", "partial", "unavailable"]);

export const mcpToolInventoryReasonSchema = z.enum(["gateway_unavailable", "discovery_failed", "inventory_limit"]);

export const mcpToolInventoryAnnotationsSchema = z
    .strictObject({
        title: z.string().max(MCP_TOOL_DESCRIPTION_MAX_CHARS).optional(),
        readOnlyHint: z.boolean().optional(),
        destructiveHint: z.boolean().optional(),
        idempotentHint: z.boolean().optional(),
        openWorldHint: z.boolean().optional()
    })
    .readonly();

export const mcpToolInventoryToolSchema = z
    .strictObject({
        name: z.string().min(1).max(256),
        description: z.string().max(MCP_TOOL_DESCRIPTION_MAX_CHARS).nullable(),
        descriptionTruncated: z.boolean(),
        inputSchema: z.record(z.string(), z.unknown()).nullable(),
        outputSchema: z.record(z.string(), z.unknown()).nullable(),
        annotations: mcpToolInventoryAnnotationsSchema.nullable(),
        annotationsTruncated: z.boolean(),
        schemaTruncated: z.boolean()
    })
    .readonly();

export const mcpToolInventoryRoleSchema = z
    .strictObject({
        role: z.string().min(1).max(64),
        status: z.enum(["observed", "partial", "unavailable"]),
        reason: mcpToolInventoryReasonSchema.nullable(),
        tools: z.array(mcpToolInventoryToolSchema).max(MCP_TOOL_INVENTORY_MAX_TOOLS_PER_ROLE).readonly()
    })
    .superRefine((role, context) => {
        if (new Set(role.tools.map((tool) => tool.name)).size !== role.tools.length) {
            context.addIssue({ code: "custom", path: ["tools"], message: "Tool names must be unique within a role inventory." });
        }
        const hasUnexpectedReason = role.status === "observed" && role.reason !== null;
        const isMissingFailureReason = role.status !== "observed" && role.reason === null;
        if (hasUnexpectedReason || isMissingFailureReason) {
            context.addIssue({
                code: "custom",
                path: ["reason"],
                message: "Observed roles have no failure reason; partial or unavailable roles must explain their state."
            });
        }
    })
    .readonly();

export const controlApiMcpToolInventoryResponseSchema = z
    .strictObject({
        schema: z.literal(CONTROL_API_MCP_TOOL_INVENTORY_SCHEMA_ID),
        server: z.string().min(1).max(128),
        observedAt: z.string().datetime({ offset: true }).nullable(),
        coverage: mcpToolInventoryCoverageSchema,
        roles: z.array(mcpToolInventoryRoleSchema).max(MCP_TOOL_INVENTORY_MAX_ROLES).readonly()
    })
    .superRefine((inventory, context) => {
        const hasObservedRole = inventory.roles.some((role) => role.status !== "unavailable");
        const expectedCoverage = inventory.roles.every((role) => role.status === "observed")
            ? "complete"
            : hasObservedRole
              ? "partial"
              : "unavailable";
        if (inventory.coverage !== expectedCoverage) {
            context.addIssue({
                code: "custom",
                path: ["coverage"],
                message: "Coverage must agree with the role discovery states."
            });
        }
        const hasObservationTime = inventory.observedAt !== null;
        if ((hasObservationTime && !hasObservedRole) || (!hasObservationTime && hasObservedRole)) {
            context.addIssue({
                code: "custom",
                path: ["observedAt"],
                message: "An observation time is present exactly when a role inventory was observed."
            });
        }
    })
    .readonly();

export type ControlApiMcpToolInventoryResponse = z.infer<typeof controlApiMcpToolInventoryResponseSchema>;
export type McpToolInventoryTool = z.infer<typeof mcpToolInventoryToolSchema>;
export type McpToolInventoryRole = z.infer<typeof mcpToolInventoryRoleSchema>;
export type McpToolInventoryReason = z.infer<typeof mcpToolInventoryReasonSchema>;
