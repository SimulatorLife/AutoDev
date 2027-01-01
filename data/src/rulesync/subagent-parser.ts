import { isRecord } from "@simulatorlife/autodev-core";

import { isRuleSyncTargetList, parseRuleSyncFrontmatter } from "./frontmatter.ts";

/**
The canonical RuleSync subagent parser: AutoDev's role declarations.

Each role is one standard RuleSync subagent file under `.rulesync/subagents/`.
Its body is the role's complete, static system prompt. RuleSync owns `name`,
`description` and `targets`; AutoDev owns the `autodev` section, which RuleSync
preserves verbatim and never projects.

Roles are executed only through XACPX delegation, so a role must not be
projected into any provider's native subagent surface: `targets` must be an
empty list. That keeps the file inert even if a RuleSync configuration later
enables the `subagents` feature for a target.

Like the command parser this is a pure function of the file's text, so every
reader -- the execution-contract renderer, the live prompt reader and the
Control API -- answers with the same parser.
*/

export const SUBAGENTS_SOURCE = ".rulesync/subagents" as const;

/**
The shared user-level instructions, also carried by the managed web Runtime.
*/
export const AGENT_BASELINE_SOURCE = ".rulesync/global/rules/agent-baseline.md" as const;

export type RoleKind = "leaf" | "orchestrator";

/**
One MCP server a role may use. Its presence is the grant; `tools` narrows it
to an allowlist, `approval` is the default tool approval mode and `envVars`
is the environment allowlist the server's launch may inherit.
*/
export interface RoleMcpGrant {
    readonly tools?: readonly string[];
    readonly approval?: string;
    readonly envVars?: readonly string[];
}

export interface RuleSyncSubagent {
    readonly name: string;
    readonly description: string;
    readonly path: string;
    readonly prompt: string;
    readonly kind: RoleKind;
    readonly readOnly: boolean;
    readonly shell: boolean;
    readonly hooks: boolean;
    /**
    Granted MCP servers, in declaration order.
    */
    readonly mcp: Readonly<Record<string, RoleMcpGrant>>;
    readonly skills: readonly string[];
    readonly skillsPolicy?: {
        readonly includeInstructions?: boolean;
        readonly bundledEnabled?: boolean;
    };
    readonly reasoning?: { readonly summary?: string };
    readonly webResearch?: { readonly optionalMcp: readonly string[] };
}

export class RuleSyncSubagentValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RuleSyncSubagentValidationError";
    }
}

function fail(name: string, detail: string): never {
    throw new RuleSyncSubagentValidationError(`Subagent "${name}" ${detail}`);
}

function isStringList(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.trim().length > 0);
}

function uniqueStrings(name: string, field: string, value: unknown): readonly string[] {
    if (!isStringList(value) || new Set(value).size !== value.length) fail(name, `${field} must be a list of unique non-empty strings.`);
    return value;
}

function isOptionalBoolean(name: string, field: string, value: unknown, isFallback: boolean): boolean {
    if (value === undefined) return isFallback;
    if (typeof value !== "boolean") fail(name, `${field} must be a boolean.`);
    return value;
}

function assertKnownKeys(name: string, field: string, value: Record<string, unknown>, keys: readonly string[]): void {
    const unknown = Object.keys(value).filter((key) => !keys.includes(key));
    if (unknown.length > 0) fail(name, `${field} has unknown keys: ${unknown.join(", ")}.`);
}

function parseMcpGrant(name: string, server: string, value: unknown): RoleMcpGrant {
    if (value === null || value === undefined) return {};
    if (!isRecord(value)) fail(name, `autodev.mcp.${server} must be a mapping.`);
    assertKnownKeys(name, `autodev.mcp.${server}`, value, ["tools", "approval", "envVars"]);
    const grant: { tools?: readonly string[]; approval?: string; envVars?: readonly string[] } = {};
    if (value.tools !== undefined) grant.tools = uniqueStrings(name, `autodev.mcp.${server}.tools`, value.tools);
    if (value.approval !== undefined) {
        if (typeof value.approval !== "string" || value.approval.trim().length === 0) fail(name, `autodev.mcp.${server}.approval must be a string.`);
        grant.approval = value.approval.trim();
    }
    if (value.envVars !== undefined) grant.envVars = uniqueStrings(name, `autodev.mcp.${server}.envVars`, value.envVars);
    return grant;
}

function parseMcp(name: string, value: unknown): Record<string, RoleMcpGrant> {
    if (value === undefined) return {};
    if (!isRecord(value)) fail(name, "autodev.mcp must be a mapping of server names.");
    const grants: Record<string, RoleMcpGrant> = {};
    for (const [server, grant] of Object.entries(value)) grants[server] = parseMcpGrant(name, server, grant);
    return grants;
}

const AUTODEV_KEYS = ["kind", "readOnly", "shell", "hooks", "mcp", "skills", "skillsPolicy", "reasoning", "webResearch"] as const;

/**
Decodes the frontmatter of a role file and fails with the role-specific
wording when it is absent, unparseable or not a mapping.
*/
function requireValidFrontmatter(name: string, content: string): { readonly metadata: Record<string, unknown>; readonly body: string } {
    const frontmatter = parseRuleSyncFrontmatter(content);
    if (frontmatter.kind === "missing") fail(name, "must have valid YAML frontmatter.");
    else if (frontmatter.kind === "invalid_yaml") fail(name, "frontmatter is invalid YAML.");
    else if (frontmatter.kind !== "valid") fail(name, "frontmatter must be a mapping.");
    return frontmatter;
}

/**
Validates the RuleSync-owned frontmatter fields and returns the AutoDev-owned
`autodev` section.
*/
function requireAutodevSection(
    name: string,
    metadata: Record<string, unknown>
): { readonly description: string; readonly autodev: Record<string, unknown> } {
    if (metadata.name !== name) fail(name, "frontmatter name must match its file name.");
    const description = metadata.description;
    if (typeof description !== "string" || description.trim().length === 0) fail(name, "must declare a description.");
    if (!isRuleSyncTargetList(metadata.targets) || metadata.targets.length > 0)
        fail(name, "must declare `targets: []`; AutoDev roles run only through XACPX and are never projected as native provider subagents.");
    const autodev = metadata.autodev;
    if (!isRecord(autodev)) fail(name, "must declare an autodev section.");
    assertKnownKeys(name, "autodev", autodev, AUTODEV_KEYS);
    return { description: description.trim(), autodev };
}

function parseRoleKind(name: string, value: unknown): RoleKind {
    const kind = value ?? "leaf";
    if (kind !== "leaf" && kind !== "orchestrator") fail(name, "autodev.kind must be leaf or orchestrator.");
    return kind;
}

function parseSkillsPolicy(name: string, value: unknown): { readonly includeInstructions?: boolean; readonly bundledEnabled?: boolean } {
    if (!isRecord(value)) fail(name, "autodev.skillsPolicy must be a mapping.");
    assertKnownKeys(name, "autodev.skillsPolicy", value, ["includeInstructions", "bundledEnabled"]);
    const policy: { includeInstructions?: boolean; bundledEnabled?: boolean } = {};
    const { includeInstructions, bundledEnabled } = value;
    if (includeInstructions !== undefined)
        policy.includeInstructions = isOptionalBoolean(name, "autodev.skillsPolicy.includeInstructions", includeInstructions, true);
    if (bundledEnabled !== undefined) policy.bundledEnabled = isOptionalBoolean(name, "autodev.skillsPolicy.bundledEnabled", bundledEnabled, true);
    return policy;
}

function parseReasoning(name: string, value: unknown): { readonly summary?: string } {
    if (!isRecord(value)) fail(name, "autodev.reasoning must be a mapping.");
    assertKnownKeys(name, "autodev.reasoning", value, ["summary"]);
    const { summary } = value;
    if (summary !== undefined && (typeof summary !== "string" || summary.trim().length === 0))
        fail(name, "autodev.reasoning.summary must be a string.");
    return summary === undefined ? {} : { summary: summary.trim() };
}

function parseWebResearch(name: string, value: unknown, granted: Record<string, RoleMcpGrant>): { readonly optionalMcp: readonly string[] } {
    if (!isRecord(value)) fail(name, "autodev.webResearch must be a mapping.");
    assertKnownKeys(name, "autodev.webResearch", value, ["optionalMcp"]);
    const optionalMcp = value.optionalMcp === undefined ? [] : uniqueStrings(name, "autodev.webResearch.optionalMcp", value.optionalMcp);
    const missing = optionalMcp.filter((server) => !Object.hasOwn(granted, server));
    if (missing.length > 0) fail(name, `autodev.webResearch.optionalMcp names servers the role is not granted: ${missing.join(", ")}.`);
    return { optionalMcp };
}

/**
Parses a canonical RuleSync subagent (an AutoDev role) from its source.
*/
export function parseRuleSyncSubagent(name: string, content: string): RuleSyncSubagent {
    const { metadata, body } = requireValidFrontmatter(name, content);
    const { description, autodev } = requireAutodevSection(name, metadata);
    const kind = parseRoleKind(name, autodev.kind);
    const prompt = body.trim();
    if (prompt.length === 0) fail(name, "must have a non-empty prompt body.");
    const mcp = parseMcp(name, autodev.mcp);

    const subagent: {
        -readonly [K in keyof RuleSyncSubagent]: RuleSyncSubagent[K];
    } = {
        name,
        description,
        path: `${SUBAGENTS_SOURCE}/${name}.md`,
        prompt,
        kind,
        readOnly: isOptionalBoolean(name, "autodev.readOnly", autodev.readOnly, false),
        shell: isOptionalBoolean(name, "autodev.shell", autodev.shell, true),
        hooks: isOptionalBoolean(name, "autodev.hooks", autodev.hooks, true),
        mcp,
        skills: autodev.skills === undefined ? [] : uniqueStrings(name, "autodev.skills", autodev.skills)
    };

    if (autodev.skillsPolicy !== undefined) subagent.skillsPolicy = parseSkillsPolicy(name, autodev.skillsPolicy);
    if (autodev.reasoning !== undefined) subagent.reasoning = parseReasoning(name, autodev.reasoning);
    if (autodev.webResearch !== undefined) subagent.webResearch = parseWebResearch(name, autodev.webResearch, mcp);
    return subagent;
}
