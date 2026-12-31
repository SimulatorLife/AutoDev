import type { RoleCapabilityMatrix } from "@simulatorlife/autodev-core";
import React from "react";

import { FilterBar, FilterSearchField } from "../../components/filters/FilterBar.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { Chip, chipList } from "../../components/tables/Chips.ts";
import { ACTION_LINK_CLASS, MONO_ID_CLASS, MONO_META_CLASS, MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref, mcpDetailHref, mcpToolPath, PERMISSIONS_PATH, skillDetailHref } from "../../lib/routes.ts";

/**
The contract's way of granting every tool on a server. It names no tool.
*/
const EVERY_TOOL = "*";

interface ServerGrant {
    readonly server: string;
    /**
    The tools the contract grants, or null when it lists the server and records
    no tool grant for it.
    */
    readonly tools: readonly string[] | null;
}

interface RoleGrant {
    readonly role: string;
    readonly servers: readonly ServerGrant[];
    /**
    The skills to show, or null when a search matched none of them. A role that
    holds no skill has an empty list, which is a different fact.
    */
    readonly skills: readonly string[] | null;
}

function serverGrants(role: RoleCapabilityMatrix): readonly ServerGrant[] {
    const servers = new Set([...role.allowedMcpServers, ...Object.keys(role.allowedMcpTools)]);
    return Array.from(servers, (server) => ({ server, tools: role.allowedMcpTools[server] ?? null }));
}

function counted(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
A role's tool reach, without counting a wildcard as one tool.
*/
export function toolGrantSummary(role: RoleCapabilityMatrix): string {
    const grants = Object.values(role.allowedMcpTools);
    const unrestricted = grants.filter((tools) => tools.includes(EVERY_TOOL)).length;
    const named = grants.flatMap((tools) => (tools.includes(EVERY_TOOL) ? [] : tools)).length;
    if (unrestricted === 0) return counted(named, "tool");
    const everyTool = `All tools on ${counted(unrestricted, "server")}`;
    return named === 0 ? everyTool : `${everyTool}, ${counted(named, "tool")} on others`;
}

export function serverGrantSummary(role: RoleCapabilityMatrix): string {
    return counted(serverGrants(role).length, "server");
}

export function skillGrantSummary(role: RoleCapabilityMatrix): string {
    return counted(role.allowedSkills.length, "skill");
}

/**
The grants that match a search. A server that matches by name keeps all of its
tools, and a role that matches by name keeps everything it holds.
*/
function matchingGrants(roleMatrices: readonly RoleCapabilityMatrix[], query: string): readonly RoleGrant[] {
    const needle = query.toLowerCase();
    const isMatch = (value: string): boolean => value.toLowerCase().includes(needle);
    const all = roleMatrices.map((role) => ({ role: role.role, servers: serverGrants(role), skills: role.allowedSkills }));
    const held = all.filter((grant) => grant.servers.length > 0 || grant.skills.length > 0);
    if (needle === "") return held;
    return held
        .map((grant) => {
            if (isMatch(grant.role)) return grant;
            const servers = grant.servers
                .map(({ server, tools }) => {
                    // A wildcard names no tool, so it cannot match one: the server
                    // stays, because it may well serve what was searched for.
                    const isWhole = isMatch(server) || tools?.includes(EVERY_TOOL) === true;
                    return { server, tools: isWhole ? tools : (tools?.filter((tool) => isMatch(tool)) ?? []) };
                })
                .filter(({ server, tools }) => isMatch(server) || (tools !== null && tools.length > 0));
            const skills = grant.skills.filter((skill) => isMatch(skill));
            return { role: grant.role, servers, skills: skills.length > 0 ? skills : null };
        })
        .filter((grant) => grant.servers.length > 0 || grant.skills !== null);
}

function toolGrants({ server, tools }: ServerGrant): React.JSX.Element {
    if (tools === null) return React.createElement("span", { className: MUTED_META_CLASS }, "No tool grant recorded");
    if (tools.includes(EVERY_TOOL)) return React.createElement(Chip, null, "All tools");
    return chipList({
        items: tools,
        renderItem: (tool) => React.createElement(Chip, { href: mcpToolPath(server, tool), label: `Open tool ${tool}` }, tool),
        // Empty is a real grant state: the contract named this server for the
        // role with no tools on it.
        emptyLabel: "No tools on this server",
        testId: "role-mcp-tools"
    });
}

function grantRow(key: string, name: React.ReactNode, value: React.ReactNode, attributes?: Readonly<Record<string, string>>): React.JSX.Element {
    return React.createElement(
        "div",
        { key, className: "flex flex-wrap items-baseline gap-x-3 gap-y-1", ...attributes },
        React.createElement("dt", null, name),
        React.createElement("dd", { className: "min-w-0" }, value)
    );
}

function roleGrantDisclosure(grant: RoleGrant, role: RoleCapabilityMatrix, isOpen: boolean): React.JSX.Element {
    const summaryText = [serverGrantSummary(role), toolGrantSummary(role), skillGrantSummary(role)].join(" · ");
    const summary = React.createElement(
        "summary",
        { className: "cursor-pointer text-sm" },
        React.createElement("span", { className: `${MONO_ID_CLASS} mr-3` }, grant.role),
        React.createElement("span", { className: MUTED_META_CLASS }, summaryText)
    );
    const servers = grant.servers.map((server) => {
        const name = React.createElement(EntityLink, { href: mcpDetailHref(server.server), className: MONO_META_CLASS }, server.server);
        return grantRow(server.server, name, toolGrants(server), { "data-tool-server": server.server });
    });
    const skills =
        grant.skills === null
            ? null
            : grantRow(
                  "skills",
                  React.createElement("span", { className: MUTED_META_CLASS }, "Skills"),
                  chipList({
                      items: grant.skills,
                      renderItem: (skill) => React.createElement(Chip, { href: skillDetailHref(skill), label: `Open skill ${skill}` }, skill),
                      emptyLabel: "No skills",
                      testId: "role-skills"
                  })
              );
    const agentLink = React.createElement(
        EntityLink,
        { href: agentDetailHref(grant.role), className: `mt-3 inline-flex min-h-6 items-center text-xs ${ACTION_LINK_CLASS}` },
        `Open agent ${grant.role}`
    );
    const details = React.createElement(
        "details",
        { className: LIST_PANEL_CLASS, "data-role-grants": grant.role, open: isOpen },
        summary,
        React.createElement("dl", { className: "mt-3 flex flex-col gap-3" }, ...servers, skills),
        agentLink
    );
    return React.createElement("li", { key: grant.role }, details);
}

export interface RoleGrantsProperties {
    readonly roleMatrices: readonly RoleCapabilityMatrix[];
    readonly executionContractObserved: boolean;
    readonly query: string;
}

/**
The exact MCP tools and skills each role holds.

The matrix states how much each role reaches; this names it, one role at a
time, so a page of hundreds of grants opens as a list of roles. A search opens
the roles it matched. These are recorded grants, and the Runtime still decides
each call.
*/
export function RoleGrants({ roleMatrices, executionContractObserved, query }: RoleGrantsProperties): React.JSX.Element {
    const search = query.trim();
    const byRole = new Map(roleMatrices.map((role) => [role.role as string, role]));
    const grants = matchingGrants(roleMatrices, search);
    const emptyMessage = executionContractObserved
        ? search === ""
            ? "No role has a grant recorded in the execution contract."
            : "No recorded grant matches this search."
        : "The execution contract was not read, so no role grants are known.";
    return React.createElement(
        "section",
        { className: "flex flex-col gap-3", "aria-labelledby": "role-grants-heading" },
        React.createElement("h2", { id: "role-grants-heading", className: SECTION_HEADING_CLASS }, "Role Grants"),
        React.createElement(
            FilterBar,
            {
                label: "Grant filters",
                action: PERMISSIONS_PATH,
                resetHref: search === "" ? undefined : PERMISSIONS_PATH,
                submitLabel: "Search"
            },
            React.createElement(FilterSearchField, {
                name: "q",
                defaultValue: query,
                label: "Search grants",
                placeholder: "Search roles, servers, tools and skills…",
                testId: "grants-search"
            })
        ),
        grants.length === 0
            ? React.createElement("p", { className: MUTED_TEXT_CLASS, "data-role-grants-empty": "true" }, emptyMessage)
            : React.createElement(
                  "ul",
                  { className: "m-0 flex list-none flex-col gap-3 p-0" },
                  ...grants.flatMap((grant) => {
                      const role = byRole.get(grant.role);
                      return role === undefined ? [] : [roleGrantDisclosure(grant, role, search !== "")];
                  })
              )
    );
}
