/**
What a role's contract grants it, in words an agent can act on.

A hosted client sees one published list of tools for every role, so the list
says nothing about what one conversation may call. This module answers that
from the execution contract: what a role holds, which roles hold the rest, and
what to do about a tool it does not hold. A hosted client also has no native
list of AutoDev's skills, so each granted skill is reported with the
instructions file the agent can read. It grants nothing.
*/
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { compareStrings, type SkillScope, skillScopeCandidates } from "@simulatorlife/autodev-core";
import { readRepositoryWorkspaceId } from "@simulatorlife/autodev-data/workspaces";

import { findRoleContract, getDefaultExecutionContract, type RoleContract, skillNames } from "./execution-contract.ts";
import { MCP_SERVER_XACPX } from "./tool-names.ts";

export interface GrantedSkill {
    readonly name: string;
    /**
    Where the copy this role gets is installed, and the file that holds its
    instructions; both are absent when the skill is granted but not installed.
    */
    readonly scope?: SkillScope;
    readonly instructions?: string;
}

export interface RoleAccess {
    readonly role: string;
    /**
    The servers the role is granted; `tools` is absent when it is granted every
    tool the server publishes to it.
    */
    readonly servers: { readonly server: string; readonly tools?: string[] }[];
    readonly skills: GrantedSkill[];
    /**
    Servers the role is not granted, and the roles that are.
    */
    readonly heldByOtherRoles: { readonly server: string; readonly roles: string[] }[];
}

/**
Whether a role contract grants a server, or one of its tools when named.
*/
export function isGrantedByContract(contract: RoleContract, server: string, tool: string | null): boolean {
    if (!Array.isArray(contract.mcp) || !contract.mcp.includes(server)) return false;
    const tools = contract.mcpTools?.[server];
    return tool === null || tools === undefined || tools.includes(tool);
}

function rolesGranted(server: string, tool: string | null): string[] {
    return Object.entries(getDefaultExecutionContract().roles ?? {})
        .filter(([, contract]) => isGrantedByContract(contract, server, tool))
        .map(([name]) => name)
        .sort(compareStrings);
}

/**
The copy of a skill an agent in this workspace gets, by the same precedence
local clients use. The machine's shared directory is left out: no role's
filesystem server can read it.
*/
function grantedSkill(name: string, workspace: string | null): GrantedSkill {
    const home = homedir();
    const roots = { home, codexHome: process.env.CODEX_HOME ?? path.join(home, ".codex"), repositoryRoot: workspace ?? "" };
    for (const { scope, directory } of skillScopeCandidates(name, roots, path.join)) {
        if (scope === "admin" || (scope === "repo" && workspace === null)) continue;
        const instructions = path.join(directory, "SKILL.md");
        if (existsSync(instructions)) return { name, scope, instructions };
    }
    return { name };
}

/**
What a role holds while it works in `workspace`, or before it selected one.
*/
export function describeRoleAccess(role: string, workspace: string | null): RoleAccess {
    const contract = findRoleContract(role, workspace && readRepositoryWorkspaceId(workspace));
    const granted = [...(contract?.mcp ?? [])].sort(compareStrings);
    const every = new Set(Object.values(getDefaultExecutionContract().roles ?? {}).flatMap(({ mcp }) => mcp ?? []));
    return {
        role,
        servers: granted.map((server) => {
            const tools = contract?.mcpTools?.[server];
            return { server, ...(tools && { tools: [...tools].sort(compareStrings) }) };
        }),
        skills: skillNames(contract?.skills)
            .sort(compareStrings)
            .map((name) => grantedSkill(name, workspace)),
        heldByOtherRoles: [...every]
            .filter((server) => !granted.includes(server))
            .sort(compareStrings)
            .map((server) => ({ server, roles: rolesGranted(server, null) }))
    };
}

/**
Why a role may not call a tool, and where that work belongs instead.
*/
export function roleToolRefusal(role: string, server: string, tool: string): string {
    const refusal = `${server}__${tool} is not available to the ${role} role.`;
    const holders = rolesGranted(server, tool).filter((name) => name !== role);
    if (holders.length === 0) return refusal;
    const contract = findRoleContract(role);
    const handoff =
        contract && isGrantedByContract(contract, MCP_SERVER_XACPX, null)
            ? "Delegate the work that needs it to one of those roles."
            : "Report what needs it to whoever gave you this task.";
    return `${refusal} Roles that have it: ${holders.join(", ")}. ${handoff}`;
}
