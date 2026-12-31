import { z } from "zod";

/**
Composite Tools catalog surface.

Tools is a read model that joins the canonical authorities (RuleSync
MCP declarations and the execution-contract role projection) plus the
Codex-hosted and bridge-injected native tools. It does not introduce a
second configuration authority; mutation/edit ownership stays with the
originating MCP/plugin/runtime owner and the catalog only links to the
canonical edit surface.
*/

export const toolSourceSchema = z.enum(["native", "mcp", "plugin"]);
export type ToolSource = z.infer<typeof toolSourceSchema>;

/**
Authoritative source that produced this tool entry. The Tools catalog
never claims a tool is ready without an authoritative source.
*/
export const toolSourceAuthoritySchema = z.enum(["rulesync-mcp", "rulesync-plugin", "execution-contract", "codex-native"]);
export type ToolSourceAuthority = z.infer<typeof toolSourceAuthoritySchema>;

/**
Availability states for a Tools catalog entry. The catalog never fabricates
ready/healthy values; missing or invalid authority remains explicit.
*/
export const toolAvailabilitySchema = z.enum(["configured", "not-observed", "invalid"]);
export type ToolAvailability = z.infer<typeof toolAvailabilitySchema>;

export const toolCanonicalEditSurfaceSchema = z
    .object({
        section: z.enum(["mcps", "agents", "prompts"]),
        identifier: z.string(),
        label: z.string().optional()
    })
    .strict()
    .readonly();

export type ToolCanonicalEditSurface = z.infer<typeof toolCanonicalEditSurfaceSchema>;

/**
Historical call, failure, and latency evidence for one tool. Null values
mean the source cannot establish a measurement; partial count flags mark known
lower bounds.
*/
export const toolUsageEvidenceSchema = z
    .object({
        calls: z.number().nullable(),
        errors: z.number().nullable(),
        p50DurationMs: z.number().nullable(),
        p95DurationMs: z.number().nullable(),
        callsPartial: z.boolean(),
        errorsPartial: z.boolean(),
        observed: z.boolean()
    })
    .strict()
    .readonly();

export type ToolUsageEvidence = z.infer<typeof toolUsageEvidenceSchema>;

export const toolCatalogItemSchema = z
    .object({
        name: z.string(),
        source: toolSourceSchema,
        sourceAuthority: toolSourceAuthoritySchema,
        server: z.string().optional(),
        description: z.string().optional(),
        exposedRoles: z.array(z.string()).readonly(),
        availability: toolAvailabilitySchema,
        canonicalEditSurface: toolCanonicalEditSurfaceSchema.optional(),
        usage: toolUsageEvidenceSchema.optional()
    })
    .strict()
    .readonly();

export type ToolCatalogItem = z.infer<typeof toolCatalogItemSchema>;

/**
How complete the catalogue's content is.

This is a statement about the entries that arrived, not about whether every
source behind them was read: `coverage` says what the catalogue holds, and
`validity` and `executionContractObserved` say what was read.

- `complete`: the catalogue holds RuleSync-declared tools.
- `partial`: the catalogue holds tools, but none the RuleSync source
  declared -- only the execution contract's role projection contributed.
- `unavailable`: no tool entry was rendered.
- `unknown`: the RuleSync source was not observed, so the catalogue's
  content is not known.
*/
export const toolCatalogCoverageSchema = z.enum(["complete", "partial", "unavailable", "unknown"]);
export type ToolCatalogCoverage = z.infer<typeof toolCatalogCoverageSchema>;

export const toolCatalogValiditySchema = z.enum(["valid", "invalid", "not-observed"]);
export type ToolCatalogValidity = z.infer<typeof toolCatalogValiditySchema>;
