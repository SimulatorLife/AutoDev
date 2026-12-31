import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import { compareStrings, isRecord, type SkillRoleAssignment, type SkillScopeFacts } from "@simulatorlife/autodev-core";

import { contractSkillRoles, isContractSkillPolicyValid } from "../execution-contract.ts";
import { isPathWithin, resolveExistingPhysicalPath } from "../files/path-containment.ts";
import { parseRuleSyncFrontmatter } from "../rulesync/frontmatter.ts";

const MAX_SKILL_DOCUMENT_BYTES = 1024 * 1024;

/**
Whether a repository really holds the named skill: a readable document inside
the repository, by its physical path, that declares the same name.
*/
function isRepositorySkillVerified(skill: string, directory: string, repositoryRoot: string): boolean {
    try {
        const document = resolveExistingPhysicalPath(path.join(directory, "SKILL.md"));
        if (!isPathWithin(resolveExistingPhysicalPath(repositoryRoot), document)) return false;
        const facts = lstatSync(document);
        if (!facts.isFile() || facts.size > MAX_SKILL_DOCUMENT_BYTES) return false;
        const frontmatter = parseRuleSyncFrontmatter(readFileSync(document, "utf8"));
        return frontmatter.kind === "valid" && frontmatter.metadata.name === skill;
    } catch {
        return false;
    }
}

function rolesDeclaring(contract: Record<string, unknown>, skill: string, workspace: string | null): string[] {
    const scopes = [contractSkillRoles(contract), ...(workspace === null ? [] : [contractSkillRoles(contract, workspace)])];
    const roles = scopes.flatMap((scope) => Object.entries(scope).filter(([, skills]) => skills.includes(skill)));
    return [...new Set(roles.map(([role]) => role))].sort(compareStrings);
}

/**
The roles that may use one skill, and why.

A role list that names the skill, globally or for its workspace, restricts it
to the roles that name it. A skill a repository installs for itself needs no
such list: every declared role working there may use it, once the installed
document is verified. A skill that is not installed, or whose document or
policy cannot be read, is `unavailable` rather than open to every role.
Reading a skill grants no tool, command or write permission.
*/
export function resolveSkillRoleAssignment(options: {
    readonly contract: Record<string, unknown>;
    readonly skill: string;
    readonly scope: SkillScopeFacts | undefined;
    readonly repositoryRoot: string;
}): { readonly roles: readonly string[]; readonly roleAssignment: SkillRoleAssignment } {
    const { contract, skill, scope, repositoryRoot } = options;
    const workspace = scope?.scope === "repo" ? scope.workspace : null;
    const explicit = rolesDeclaring(contract, skill, workspace);
    if (explicit.length > 0) return { roles: explicit, roleAssignment: "explicit" };
    if (scope === undefined) return { roles: [], roleAssignment: "unavailable" };
    if (scope.scope !== "repo") return { roles: [], roleAssignment: "explicit" };
    if (!isContractSkillPolicyValid(contract, workspace) || !isRepositorySkillVerified(skill, scope.location, repositoryRoot)) {
        return { roles: [], roleAssignment: "unavailable" };
    }
    const declared = isRecord(contract.roles) ? Object.keys(contract.roles) : [];
    return { roles: declared.sort(compareStrings), roleAssignment: "default" };
}
