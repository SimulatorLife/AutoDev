/**
The live read of where a skill is installed.

The scope of a skill is a fact about the machine, not about the catalogue:
a skill that is in the canonical catalog and nowhere else cannot be reached
by any agent, and a skill that is also in a repository belongs to that
repository's workspace. Both are read from the filesystem at the moment the
Console asks, so a skill that has just been installed or removed shows what
is true now.
*/

import { existsSync } from "node:fs";
import path from "node:path";

import { skillScopeCandidates, type SkillScopeFacts, type SkillScopeRoots } from "@simulatorlife/autodev-core";

import { readRepositoryWorkspaceId } from "../workspaces/repository-identity.ts";

export interface SkillScopeReadOptions {
    readonly roots: SkillScopeRoots;
    /**
  The workspaces the repository may belong to, from the workspace catalogue.

  The repository's own remote names a workspace, but a remote is not a
  workspace: a repository can have a remote nobody has registered, and a
  skill that belongs to no configured workspace belongs to no workspace at
  all. The catalogue is what makes the difference.
  */
    readonly workspaces?: readonly string[] | undefined;
}

/**
The scope of every named skill that is installed somewhere.

A directory without a `SKILL.md` holds no skill, so the next place is looked at.
A skill that is not installed is absent from the map rather than present
with a null scope: "not installed" is not a scope, and a caller that has to
tell them apart should not have to read a null to do it.
*/
export function resolveSkillScopes(names: readonly string[], options: SkillScopeReadOptions): ReadonlyMap<string, SkillScopeFacts> {
    const scopes = new Map<string, SkillScopeFacts>();
    const { repositoryRoot } = options.roots;
    const workspace = repositoryRoot === null ? null : readRepositoryWorkspaceId(repositoryRoot, options.workspaces);
    for (const name of names) {
        const candidate = skillScopeCandidates(name, options.roots, path.join).find((scopeCandidate) =>
            existsSync(path.join(scopeCandidate.directory, "SKILL.md"))
        );
        if (!candidate) continue;
        scopes.set(name, {
            scope: candidate.scope,
            location: candidate.directory,
            workspace: candidate.scope === "repo" ? workspace : null
        });
    }
    return scopes;
}
