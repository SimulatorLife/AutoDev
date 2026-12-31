import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { atomicWriteSync, parseJsoncObject } from "@simulatorlife/autodev-data/files";
import { readRuleSyncSubagents, type RuleSyncSubagent } from "@simulatorlife/autodev-data/rulesync-subagents";
import { parse as parseToml } from "smol-toml";

import { compareStrings } from "../shared/sorting.ts";
import { ConfigError, readJsonFile } from "./config-files.ts";

const MCP_ORDER: Record<string, number> = {
    filesystem: 0,
    lsp: 1,
    "cocoindex-code": 2,
    "code-graph": 3,
    playwright: 4,
    openaiDeveloperDocs: 5,
    context7: 6,
    googleDeveloperKnowledge: 7,
    exa: 8,
    github: 9,
    xacpx: 10,
    playtest: 11,
    autodev: 12,
    commands: 13,
    delivery: 14
};
const SKILL_ORDER: Record<string, number> = {
    orchestration: 0,
    ccc: 1,
    "lsp-mcp-server": 2,
    "code-simplification": 3,
    "diagnosing-bugs": 4,
    "improve-codebase-architecture": 5,
    opentelemetry: 6,
    "remove-legacy-shims": 7,
    "resolve-merge-conflicts": 8,
    "doubt-driven-development": 9,
    "writing-agent-skills": 10,
    "autodev-request-capture": 11,
    "autodev-session-diagnostics": 12
};
const collator = new Intl.Collator();
const WEB_RESEARCH_MCP_ROLES = new Set(["docs-researcher", "smart"]);
const DELEGATION_MODES = new Set(["xacpx", "none"]);
const MCP_INGRESS_MODES = new Set(["gateway", "local", "site-native", "none"]);

export function validateProviderContracts(value: unknown): UnknownRecord {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new ConfigError("execution contract providers must be an object");
    }
    const providers = record(value);
    for (const [name, raw] of Object.entries(providers)) {
        const provider = record(raw);
        const delegation = provider.delegation;
        if (typeof delegation !== "string" || !DELEGATION_MODES.has(delegation)) {
            throw new ConfigError(`provider '${name}' must declare delegation as one of: ${[...DELEGATION_MODES].join(", ")}`);
        }
        const mcpIngress = provider.mcpIngress;
        if (typeof mcpIngress !== "string" || !MCP_INGRESS_MODES.has(mcpIngress)) {
            throw new ConfigError(`provider '${name}' must declare mcpIngress as one of: ${[...MCP_INGRESS_MODES].join(", ")}`);
        }
        // Delegation runs over the `xacpx` MCP server, so a provider that cannot
        // reach any MCP surface cannot delegate either. Declaring both without
        // that consistency would let the router promise delegation the transport
        // cannot deliver.
        if (delegation === "xacpx" && mcpIngress === "none") {
            throw new ConfigError(`provider '${name}' cannot declare delegation 'xacpx' with mcpIngress 'none'`);
        }
        if ("spawnTools" in provider) {
            throw new ConfigError(`provider '${name}' must not declare legacy spawnTools; use canonical XACPX delegation`);
        }
        if ("roleMcpInjection" in provider) {
            throw new ConfigError(`provider '${name}' must not declare legacy roleMcpInjection; MCP exposure is gateway-governed`);
        }
        if ("specializedExecutor" in provider && typeof provider.specializedExecutor !== "boolean") {
            throw new ConfigError(`provider '${name}' must declare specializedExecutor as a boolean`);
        }
    }
    return providers;
}

type UnknownRecord = Record<string, unknown>;
type RoleProjection = {
    kind: "leaf" | "orchestrator";
    readOnly: boolean;
    shell: boolean;
    hooks: boolean;
    mcp: string[];
    skills: string[];
    mcpTools?: Record<string, string[]>;
    mcpApprovalMode?: Record<string, string>;
    mcpEnvVars?: Record<string, string[]>;
    skillsPolicy?: {
        includeInstructions?: boolean;
        bundledEnabled?: boolean;
    };
    reasoning?: {
        effort?: string;
        summary?: string;
    };
    webResearch?: { search: true; fetch: true; optionalMcp: string[] };
};

type ExecutionContract = {
    version: number;
    roles: Record<string, RoleProjection>;
    providers: unknown;
};

function record(value: unknown): UnknownRecord {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : {};
}

function sortedByOrder(values: string[], order: Record<string, number>): string[] {
    return [...values].sort((a, b) => (order[a] ?? 99) - (order[b] ?? 99) || collator.compare(a, b));
}

/**
Project a role's RuleSync subagent declaration onto its execution-contract
entry. The contract keeps flat per-server maps because every Runtime reader
indexes them by server name.
*/
function projectRole(subagent: RuleSyncSubagent): RoleProjection {
    const servers = Object.entries(subagent.mcp);
    const mcpTools: Record<string, string[]> = {};
    const mcpApprovalMode: Record<string, string> = {};
    const mcpEnvironmentVariables: Record<string, string[]> = {};
    for (const [name, grant] of servers) {
        if (grant.tools && grant.tools.length > 0) mcpTools[name] = [...grant.tools];
        if (grant.approval) mcpApprovalMode[name] = grant.approval;
        if (grant.envVars && grant.envVars.length > 0) mcpEnvironmentVariables[name] = [...grant.envVars];
    }
    const projection: RoleProjection = {
        kind: subagent.kind,
        readOnly: subagent.readOnly,
        shell: subagent.shell,
        hooks: subagent.hooks,
        mcp: sortedByOrder(
            servers.map(([name]) => name),
            MCP_ORDER
        ),
        skills: sortedByOrder([...subagent.skills], SKILL_ORDER)
    };
    if (Object.keys(mcpTools).length > 0) projection.mcpTools = mcpTools;
    if (Object.keys(mcpApprovalMode).length > 0) projection.mcpApprovalMode = mcpApprovalMode;
    if (Object.keys(mcpEnvironmentVariables).length > 0) projection.mcpEnvVars = mcpEnvironmentVariables;
    if (subagent.skillsPolicy && Object.keys(subagent.skillsPolicy).length > 0) projection.skillsPolicy = { ...subagent.skillsPolicy };
    if (subagent.reasoning?.summary) projection.reasoning = { summary: subagent.reasoning.summary };
    if (subagent.webResearch) projection.webResearch = { search: true, fetch: true, optionalMcp: [...subagent.webResearch.optionalMcp] };
    return projection;
}

function readDeclaredMcpServers(mcpSourcePath: string): Set<string> {
    const raw = readFileSync(mcpSourcePath, "utf8");
    if (mcpSourcePath.endsWith(".jsonc") || mcpSourcePath.endsWith(".json")) {
        const parsed = parseJsoncObject(raw, `MCP source ${mcpSourcePath}`);
        const topLevel = record(parsed.mcpServers);
        return new Set(
            Object.entries(topLevel)
                .filter(([, value]) => value !== null && record(value).disabled !== true)
                .map(([name]) => name)
        );
    }
    const rootConfig = record(parseToml(raw));
    const rootServers = record(rootConfig.mcp_servers);
    return new Set(
        Object.entries(rootServers)
            .filter(([, value]) => record(value).enabled !== false)
            .map(([name]) => name)
    );
}

export function renderExecutionContract(subagentsDirectory: string, rootConfigPath: string, contractPath: string): ExecutionContract {
    const template = readJsonFile(contractPath, "execution contract");
    const roles: Record<string, RoleProjection> = {};
    for (const subagent of readRuleSyncSubagents(subagentsDirectory)) roles[subagent.name] = projectRole(subagent);

    for (const roleName of WEB_RESEARCH_MCP_ROLES) {
        if (!roles[roleName]?.mcp.includes("exa"))
            throw new ConfigError(`role '${roleName}' must enable the 'exa' MCP server for web search and fetch`);
    }
    if (roles.orchestrator?.kind !== "orchestrator")
        throw new ConfigError("role subagents must include the orchestrator declaration with kind orchestrator");

    const declaredMcp = readDeclaredMcpServers(rootConfigPath);
    const missingRootMcp = roles.orchestrator.mcp.filter((name) => !declaredMcp.has(name));
    if (missingRootMcp.length > 0)
        throw new ConfigError(
            `orchestrator subagent grants MCP servers the root config does not declare: ${missingRootMcp.sort(compareStrings).join(", ")}`
        );

    return {
        version: typeof template.version === "number" ? template.version : 1,
        roles,
        providers: validateProviderContracts(template.providers)
    };
}

export interface ExecutionContractWriteInput {
    readonly subagentsDirectory: string;
    readonly rootConfigPath: string;
    readonly contractPath: string;
    readonly outputPath: string;
}

/**
Write the rendered contract atomically, leaving status reporting to the caller.
*/
export function writeExecutionContractToFile(input: ExecutionContractWriteInput): void {
    atomicWriteSync(
        input.outputPath,
        JSON.stringify(renderExecutionContract(input.subagentsDirectory, input.rootConfigPath, input.contractPath), null, 2) + "\n",
        { mode: 0o644, skipUnchanged: true }
    );
}

/**
Check whether the generated contract matches its canonical inputs.
*/
export function isExecutionContractCurrent(input: ExecutionContractWriteInput): boolean {
    if (!existsSync(input.outputPath)) return false;
    const expected = renderExecutionContract(input.subagentsDirectory, input.rootConfigPath, input.contractPath);
    try {
        return isDeepStrictEqual(readJsonFile(input.outputPath, "generated execution contract"), expected);
    } catch {
        return false;
    }
}

/**
Whether each installed copy of the contract matches its canonical inputs.

Codex and every other managed consumer read their own copy, so each one must
enforce the same role permissions.
*/
export function installedExecutionContracts(
    input: Omit<ExecutionContractWriteInput, "outputPath">,
    homes: { readonly codexHome: string; readonly runtimeHome: string }
): readonly { readonly file: string; readonly isCurrent: boolean }[] {
    const files = new Set([homes.codexHome, homes.runtimeHome].map((home) => path.join(path.resolve(home), "config", "execution-contract.json")));
    return Array.from(files, (file) => ({ file, isCurrent: isExecutionContractCurrent({ ...input, outputPath: file }) }));
}
