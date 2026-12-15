import type {
    RuleSyncMcpState,
    ToolAvailability,
    ToolCatalogItem,
    ToolCatalogValidity,
    ToolSource,
    ToolSourceAuthority
} from "@simulatorlife/autodev-core";

import { RuleSyncRepository } from "./rulesync-repository.ts";

/**
Tools catalog repository.

This module owns the authoritative reading of Tool catalog entries from
RuleSync MCP declarations plus the execution-contract role projection. It
never fabricates availability: missing or invalid sources render as
`not-observed`/`invalid` with no entries. The coverage of the composite
belongs to whoever merges this projection with the contract's.

The Tools composite catalog is built by:
  1. Reading every RuleSync MCP server declaration whose target projection
     enumerates an explicit `enabled_tools` list (canonical authority).
  2. Joining the execution-contract role projection so role exposure is
     reflected per tool.
  3. Mapping `codex_app` (plugin) vs every other MCP server so the UI
     surfaces the originating owner.

Native Codex/bridge tools (e.g. `web_search`, `web_fetch`, `exec`) are
registered through the execution contract and the dedicated
codex-native entrypoints below.
*/

const PLUGIN_MCP_SERVERS = new Set(["codex_app"]);
const RULESYNC_PLUGIN_AUTHORITY = "rulesync-plugin" as const;
const EXECUTION_CONTRACT_AUTHORITY = "execution-contract" as const;
const CODEX_NATIVE_AUTHORITY = "codex-native" as const;
const CODEX_NATIVE_TOOLS = new Set(["web_search", "web_fetch", "exec", "request_user_input"]);
const COLLATOR = new Intl.Collator();

export interface ToolCatalogReadResult {
    readonly validity: ToolCatalogValidity;
    readonly source: string;
    readonly tools: readonly ToolCatalogItem[];
}

export interface ExecutionContractRoleTools {
    readonly mcp?: readonly string[];
    readonly mcpTools?: Readonly<Record<string, readonly string[]>>;
    readonly webResearch?: {
        readonly search?: boolean;
        readonly fetch?: boolean;
    };
}

/**
Load `.rulesync/mcp.jsonc` from `repositoryRoot` and project its declared
MCP/plugin tools joined with execution-contract role exposure.
*/
export function readRuleSyncToolCatalog(
    repositoryRoot: string,
    executionContract: Readonly<Record<string, ExecutionContractRoleTools>> = {}
): ToolCatalogReadResult {
    const mcpState = new RuleSyncRepository(repositoryRoot).loadMcpState();
    return projectToolsFromMcpState(mcpState, executionContract);
}

/**
Build the composite tool catalog directly from a parsed RuleSync MCP state
and execution-contract role projection.
*/
export function projectToolsFromMcpState(
    mcpState: RuleSyncMcpState,
    executionContract: Readonly<Record<string, ExecutionContractRoleTools>> = {}
): ToolCatalogReadResult {
    if (mcpState.valid === null) {
        return unavailableResult(mcpState, "not-observed");
    }
    if (mcpState.valid === false) {
        return unavailableResult(mcpState, "invalid");
    }
    const declaredByName = indexDeclaredServers(mcpState);
    const roleByTool = collectRoleAttribution(declaredByName, executionContract);
    ensureCodexAppPluginTool(roleByTool, declaredByName);
    return {
        validity: "valid",
        source: mcpState.source,
        tools: projectCatalogItems(roleByTool, declaredByName)
    };
}

interface DeclaredServer {
    readonly source: ToolSource;
    readonly tools: Set<string>;
    readonly declared: boolean;
}

interface RoleEntry {
    readonly name: string;
    readonly server?: string | undefined;
    readonly source: ToolSource;
    readonly sourceAuthority: ToolSourceAuthority;
    readonly roles: Set<string>;
}

function unavailableResult(mcpState: RuleSyncMcpState, validity: ToolCatalogValidity): ToolCatalogReadResult {
    return { validity, source: mcpState.source, tools: [] };
}

function isPluginServer(name: string): boolean {
    return PLUGIN_MCP_SERVERS.has(name);
}

function indexDeclaredServers(mcpState: RuleSyncMcpState): Map<string, DeclaredServer> {
    const declaredByName = new Map<string, DeclaredServer>();
    for (const server of mcpState.servers) {
        declaredByName.set(server.name, projectDeclaredServer(server));
    }
    return declaredByName;
}

function projectDeclaredServer(server: RuleSyncMcpState["servers"][number]): DeclaredServer {
    return {
        source: isPluginServer(server.name) ? "plugin" : "mcp",
        tools: collectEnabledTools(server),
        declared: server.targetOverrides.length > 0
    };
}

function collectEnabledTools(server: RuleSyncMcpState["servers"][number]): Set<string> {
    const toolSet = new Set<string>();
    for (const override of server.targetOverrides) {
        const enabledTools = override.enabledTools ?? [];
        for (const tool of enabledTools) toolSet.add(tool);
    }
    return toolSet;
}

function sourceAuthorityFor(server: string): ToolSourceAuthority {
    return isPluginServer(server) ? RULESYNC_PLUGIN_AUTHORITY : EXECUTION_CONTRACT_AUTHORITY;
}

function recordToolRole(
    roleByTool: Map<string, RoleEntry>,
    tool: {
        readonly name: string;
        readonly server?: string | undefined;
        readonly source: ToolSource;
        readonly sourceAuthority: ToolSourceAuthority;
    },
    role: string | null
): void {
    const key = `${tool.source}\0${tool.server ?? ""}\0${tool.name}`;
    let entry = roleByTool.get(key);
    if (!entry) {
        entry = {
            name: tool.name,
            ...(tool.server !== undefined && { server: tool.server }),
            source: tool.source,
            sourceAuthority: tool.sourceAuthority,
            roles: new Set<string>()
        };
        roleByTool.set(key, entry);
    }
    if (role !== null) {
        entry.roles.add(role);
    }
}

function collectRoleAttribution(
    declaredByName: Map<string, DeclaredServer>,
    executionContract: Readonly<Record<string, ExecutionContractRoleTools>>
): Map<string, RoleEntry> {
    const roleByTool = new Map<string, RoleEntry>();
    for (const [role, contract] of Object.entries(executionContract)) {
        applyRoleToolAllowlist(roleByTool, declaredByName, contract, role);
        applyRoleMcpList(roleByTool, declaredByName, contract, role);
        applyRoleWebResearch(roleByTool, contract, role);
    }
    return roleByTool;
}

function applyRoleToolAllowlist(
    roleByTool: Map<string, RoleEntry>,
    declaredByName: Map<string, DeclaredServer>,
    contract: ExecutionContractRoleTools,
    role: string
): void {
    const serverTools = contract.mcpTools ?? {};
    for (const [server, names] of Object.entries(serverTools)) {
        const declared = declaredByName.get(server);
        if (!declared) continue;
        for (const name of names) {
            recordToolRole(roleByTool, { name, server, source: declared.source, sourceAuthority: sourceAuthorityFor(server) }, role);
        }
    }
}

function applyRoleMcpList(
    roleByTool: Map<string, RoleEntry>,
    declaredByName: Map<string, DeclaredServer>,
    contract: ExecutionContractRoleTools,
    role: string
): void {
    const serverNames = contract.mcp ?? [];
    for (const server of serverNames) {
        const declared = declaredByName.get(server);
        if (!declared) continue;
        for (const name of declared.tools) {
            recordToolRole(roleByTool, { name, server, source: declared.source, sourceAuthority: sourceAuthorityFor(server) }, role);
        }
    }
}

function applyRoleWebResearch(roleByTool: Map<string, RoleEntry>, contract: ExecutionContractRoleTools, role: string): void {
    if (contract.webResearch?.search === true) {
        recordToolRole(roleByTool, { name: "web_search", source: "native", sourceAuthority: CODEX_NATIVE_AUTHORITY }, role);
    }
    if (contract.webResearch?.fetch === true) {
        recordToolRole(roleByTool, { name: "web_fetch", source: "native", sourceAuthority: CODEX_NATIVE_AUTHORITY }, role);
    }
}

function ensureCodexAppPluginTool(roleByTool: Map<string, RoleEntry>, declaredByName: Map<string, DeclaredServer>): void {
    // Always emit `request_user_input` from the codex_app plugin so the
    // Console can present its canonical edit surface even when no role
    // currently exposes it. The plugin remains the sole configuration
    // authority for this tool.
    const plugin = declaredByName.get("codex_app");
    if (!plugin || !plugin.tools.has("request_user_input")) return;
    recordToolRole(
        roleByTool,
        {
            name: "request_user_input",
            server: "codex_app",
            source: "plugin",
            sourceAuthority: RULESYNC_PLUGIN_AUTHORITY
        },
        null
    );
}

function projectCatalogItem(entry: RoleEntry, declared: DeclaredServer | undefined): ToolCatalogItem {
    const exposedRoles = Array.from(entry.roles).sort(COLLATOR.compare);
    if (entry.server === undefined) {
        return {
            name: entry.name,
            source: entry.source,
            sourceAuthority: entry.sourceAuthority,
            exposedRoles,
            availability: CODEX_NATIVE_TOOLS.has(entry.name) ? "configured" : "not-observed",
            ...(entry.sourceAuthority === CODEX_NATIVE_AUTHORITY && {
                canonicalEditSurface: {
                    section: "agents",
                    identifier: "any",
                    label: "Provider role exposure"
                }
            })
        };
    }

    const availability: ToolAvailability = declared?.declared ? "configured" : declared ? "not-observed" : "invalid";
    return {
        name: entry.name,
        source: entry.source,
        sourceAuthority: entry.sourceAuthority,
        server: entry.server,
        exposedRoles,
        availability,
        canonicalEditSurface: {
            section: "mcps",
            identifier: entry.server,
            label: `MCP ${entry.server}`
        }
    };
}

function projectCatalogItems(roleByTool: Map<string, RoleEntry>, declaredByName: Map<string, DeclaredServer>): readonly ToolCatalogItem[] {
    return Array.from(roleByTool.values(), (entry) =>
        projectCatalogItem(entry, entry.server === undefined ? undefined : declaredByName.get(entry.server))
    ).sort((left, right) =>
        COLLATOR.compare(`${left.source}:${left.server ?? ""}:${left.name}`, `${right.source}:${right.server ?? ""}:${right.name}`)
    );
}
