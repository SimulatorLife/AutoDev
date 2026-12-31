/**
The skills a role may use where it works, and how an agent is told about them.

AutoDev launches managed agents without their client's own skills, and a
hosted client has no list of AutoDev's. Both learn from here which skills the
role holds and which file holds each one's instructions; the agent reads that
file with its filesystem tools. The rule for who may use a skill is Data's
`resolveRoleSkills`, the same one the Console's Skills page shows.
*/
import { homedir } from "node:os";
import path from "node:path";

import type { SkillScope } from "@simulatorlife/autodev-core";
import { resolveRoleSkills } from "@simulatorlife/autodev-data";

import { findRoleContract, getDefaultExecutionContract } from "./execution-contract.ts";
import { roleSubagent } from "./role-subagents.ts";
import { MCP_SERVER_FILESYSTEM } from "./tool-names.ts";

export interface GrantedSkill {
    readonly name: string;
    /**
    Where the copy this role gets is installed; absent when it is not installed.
    */
    readonly scope?: SkillScope;
    /**
    The file that holds its instructions; absent when no filesystem tool can
    read it, as for the machine's shared skills.
    */
    readonly instructions?: string;
}

/**
The skills a repository offers every role, each at `<directory>/<name>/SKILL.md`.
*/
export interface RepositorySkills {
    readonly directory: string;
    readonly names: string[];
}

export interface RoleSkills {
    readonly skills: GrantedSkill[];
    readonly repositorySkills?: RepositorySkills;
}

export function describeRoleSkills(role: string, workspace: string | null): RoleSkills {
    const home = homedir();
    const resolved = resolveRoleSkills({
        contract: { ...getDefaultExecutionContract() },
        role,
        roots: { home, codexHome: process.env.CODEX_HOME?.trim() || path.join(home, ".codex"), repositoryRoot: workspace }
    });
    const names = resolved.filter(({ assignment }) => assignment === "default").map(({ name }) => name);
    return {
        skills: resolved
            .filter(({ assignment }) => assignment === "explicit")
            .map(({ name, installed }) => ({
                name,
                ...(installed && { scope: installed.scope }),
                ...(installed && installed.scope !== "admin" && { instructions: path.join(installed.location, "SKILL.md") })
            })),
        ...(workspace !== null && names.length > 0 && { repositorySkills: { directory: path.join(workspace, ".agents", "skills"), names } })
    };
}

/**
The part of a managed agent's prompt that names its skills, or an empty string
for a role that has none, cannot read files, or is declared to go without.
*/
function roleSkillInstructions(role: string, workspace: string): string {
    const contract = findRoleContract(role);
    if (!contract?.mcp.includes(MCP_SERVER_FILESYSTEM) || contract.skillsPolicy?.includeInstructions === false) return "";
    const { skills, repositorySkills } = describeRoleSkills(role, workspace);
    const readable = skills.flatMap(({ name, instructions }) => (instructions ? `- ${name}: ${instructions}` : []));
    if (!repositorySkills && readable.length === 0) return "";
    return [
        "## Skills",
        "",
        "Your client does not list these. When one fits the task, read its file with the filesystem tools before you start.",
        ...(readable.length > 0 ? ["", ...readable] : []),
        ...(repositorySkills
            ? ["", `This repository's own skills, each at ${repositorySkills.directory}/<name>/SKILL.md: ${repositorySkills.names.join(", ")}.`]
            : [])
    ].join("\n");
}

/**
The system prompt every provider receives for a role working in one workspace.
*/
export function roleSystemPrompt(role: string, workspace: string, repositoryRoot?: string): string {
    const { prompt } = roleSubagent(role, repositoryRoot);
    const skills = roleSkillInstructions(role.trim().toLowerCase(), workspace);
    return skills ? `${prompt.trimEnd()}\n\n${skills}` : prompt;
}
