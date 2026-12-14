import { z } from "zod";

export const CONTROL_API_SEARCH_OPERATION_NAME = "search" as const;
export const CONTROL_API_SEARCH_SCHEMA_ID = "autodev-control-search-v1" as const;

export const CONTROL_API_SEARCH_RESULT_KINDS = [
    "goal",
    "session",
    "task",
    "workspace",
    "provider",
    "model",
    "role",
    "mcp",
    "skill",
    "tool",
    "prompt",
    "hook"
] as const;

export type ControlApiSearchResultKind = (typeof CONTROL_API_SEARCH_RESULT_KINDS)[number];

export const controlApiSearchResultKindSchema = z.enum(CONTROL_API_SEARCH_RESULT_KINDS);

export const CONTROL_API_SEARCH_SOURCES = [
    "goals",
    "tasks",
    "sessions",
    "providers",
    "models",
    "agentRoles",
    "workspaces",
    "mcps",
    "skills",
    "tools",
    "prompts",
    "hooks",
    "configuration",
    "endpoint"
] as const;

export type ControlApiSearchSource = (typeof CONTROL_API_SEARCH_SOURCES)[number];

export const controlApiSearchSourceSchema = z.enum(CONTROL_API_SEARCH_SOURCES);

export const controlApiSearchQuerySchema = z
    .object({
        query: z
            .string()
            .trim()
            .max(256)
            .default("")
            .describe(
                "Free-form search input (goal ID or title, session ID or ChatGPT conversation reference, task ID, workspace, provider, model, role, MCP, skill, tool, prompt, or hook)."
            ),
        limit: z.coerce.number().int().min(1).max(100).default(25).describe("Maximum number of matches to return.")
    })
    .strict();

export type ControlApiSearchQuery = z.infer<typeof controlApiSearchQuerySchema>;

export const controlApiSearchResultSchema = z
    .object({
        kind: controlApiSearchResultKindSchema,
        id: z.string().min(1).max(256),
        title: z.string().min(1).max(256),
        detail: z.string().max(512),
        consolePath: z.string().min(1).max(512),
        matchType: z.enum(["exact", "text"])
    })
    .strict();

export type ControlApiSearchResult = z.infer<typeof controlApiSearchResultSchema>;

export const controlApiSearchResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_SEARCH_SCHEMA_ID),
        query: z.string(),
        results: z.array(controlApiSearchResultSchema),
        unavailableSources: z.array(controlApiSearchSourceSchema)
    })
    .strict();

export type ControlApiSearchResponse = z.infer<typeof controlApiSearchResponseSchema>;
