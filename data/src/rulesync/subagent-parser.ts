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

function optionalBoolean(name: string, field: string, value: unknown, fallback: boolean): boolean {
    if (value === undefined) return fallback;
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
Parses a canonical RuleSync subagent (an AutoDev role) from its source.
*/
export function parseRuleSyncSubagent(name: string, content: string): RuleSyncSubagent {
    const frontmatter = parseRuleSyncFrontmatter(content);
    if (frontmatter.kind === "missing") fail(name, "must have valid YAML frontmatter.");
    if (frontmatter.kind === "invalid_yaml") fail(name, "frontmatter is invalid YAML.");
    if (frontmatter.kind !== "valid") fail(name, "frontmatter must be a mapping.");
    const { metadata, body } = frontmatter;
    if (metadata.name !== name) fail(name, "frontmatter name must match its file name.");
    if (typeof metadata.description !== "string" || metadata.description.trim().length === 0) fail(name, "must declare a description.");
    if (!isRuleSyncTargetList(metadata.targets) || metadata.targets.length > 0)
        fail(name, "must declare `targets: []`; AutoDev roles run only through XACPX and are never projected as native provider subagents.");
    const autodev = metadata.autodev;
    if (!isRecord(autodev)) fail(name, "must declare an autodev section.");
    assertKnownKeys(name, "autodev", autodev, AUTODEV_KEYS);

    const kind = autodev.kind ?? "leaf";
    if (kind !== "leaf" && kind !== "orchestrator") fail(name, "autodev.kind must be leaf or orchestrator.");
    const prompt = body.trim();
    if (prompt.length === 0) fail(name, "must have a non-empty prompt body.");

    const subagent: {
        -readonly [K in keyof RuleSyncSubagent]: RuleSyncSubagent[K];
    } = {
        name,
        description: metadata.description.trim(),
        path: `${SUBAGENTS_SOURCE}/${name}.md`,
        prompt,
        kind,
        readOnly: optionalBoolean(name, "autodev.readOnly", autodev.readOnly, false),
        shell: optionalBoolean(name, "autodev.shell", autodev.shell, true),
        hooks: optionalBoolean(name, "autodev.hooks", autodev.hooks, true),
        mcp: parseMcp(name, autodev.mcp),
        skills: autodev.skills === undefined ? [] : uniqueStrings(name, "autodev.skills", autodev.skills)
    };

    if (autodev.skillsPolicy !== undefined) {
        if (!isRecord(autodev.skillsPolicy)) fail(name, "autodev.skillsPolicy must be a mapping.");
        assertKnownKeys(name, "autodev.skillsPolicy", autodev.skillsPolicy, ["includeInstructions", "bundledEnabled"]);
        const policy: { includeInstructions?: boolean; bundledEnabled?: boolean } = {};
        const { includeInstructions, bundledEnabled } = autodev.skillsPolicy;
        if (includeInstructions !== undefined)
            policy.includeInstructions = optionalBoolean(name, "autodev.skillsPolicy.includeInstructions", includeInstructions, true);
        if (bundledEnabled !== undefined) policy.bundledEnabled = optionalBoolean(name, "autodev.skillsPolicy.bundledEnabled", bundledEnabled, true);
        subagent.skillsPolicy = policy;
    }
    if (autodev.reasoning !== undefined) {
        if (!isRecord(autodev.reasoning)) fail(name, "autodev.reasoning must be a mapping.");
        assertKnownKeys(name, "autodev.reasoning", autodev.reasoning, ["summary"]);
        const { summary } = autodev.reasoning;
        if (summary !== undefined && (typeof summary !== "string" || summary.trim().length === 0))
            fail(name, "autodev.reasoning.summary must be a string.");
        subagent.reasoning = summary === undefined ? {} : { summary: summary.trim() };
    }
    if (autodev.webResearch !== undefined) {
        if (!isRecord(autodev.webResearch)) fail(name, "autodev.webResearch must be a mapping.");
        assertKnownKeys(name, "autodev.webResearch", autodev.webResearch, ["optionalMcp"]);
        const optionalMcp =
            autodev.webResearch.optionalMcp === undefined
                ? []
                : uniqueStrings(name, "autodev.webResearch.optionalMcp", autodev.webResearch.optionalMcp);
        const missing = optionalMcp.filter((server) => !(server in subagent.mcp));
        if (missing.length > 0) fail(name, `autodev.webResearch.optionalMcp names servers the role is not granted: ${missing.join(", ")}.`);
        subagent.webResearch = { optionalMcp };
    }
    return subagent;
}
