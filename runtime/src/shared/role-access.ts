/**
What a role's contract grants it, in words an agent can act on.

A hosted client sees one published list of tools for every role, so the list
says nothing about what one conversation may call. This module answers that
from the execution contract: what a role holds, which roles hold the rest, and
what to do about a tool it does not hold. It grants nothing.
*/
import { compareStrings } from "@simulatorlife/autodev-core";

import { findRoleContract, getDefaultExecutionContract, type RoleContract } from "./execution-contract.ts";
import { describeRoleSkills, type RoleSkills } from "./role-skills.ts";
import { MCP_SERVER_XACPX } from "./tool-names.ts";

export interface RoleAccess extends RoleSkills {
    readonly role: string;
    /**
    The servers the role is granted; `tools` is absent when it is granted every
    tool the server publishes to it.
    */
    readonly servers: { readonly server: string; readonly tools?: string[] }[];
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
What a role holds while it works in `workspace`, or before it selected one.
*/
export function describeRoleAccess(role: string, workspace: string | null): RoleAccess {
    const contract = findRoleContract(role);
    const granted = [...(contract?.mcp ?? [])].sort(compareStrings);
    const every = new Set(Object.values(getDefaultExecutionContract().roles ?? {}).flatMap(({ mcp }) => mcp ?? []));
    return {
        role,
        servers: granted.map((server) => {
            const tools = contract?.mcpTools?.[server];
            return { server, ...(tools && { tools: [...tools].sort(compareStrings) }) };
        }),
        ...describeRoleSkills(role, workspace),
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
