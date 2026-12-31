import type { ScopedSkillDefinition, SkillScope } from "@simulatorlife/autodev-core";

/**
The Console's word for each place a skill can be installed.

Codex looks for a skill in a fixed hierarchy, and the copy with the highest
precedence is the one an agent gets. These are the words for those places:
the project this runtime is installed in, the operator's own skills, the
machine's shared skills, and the skills Codex ships with.
*/
export const SKILL_SCOPE_LABEL: Record<SkillScope, string> = {
    repo: "Repo",
    user: "User",
    admin: "Admin",
    system: "System"
};

/**
The Console's word for a skill that is in the catalogue and installed
nowhere.

It is a fact about the machine rather than a state of the catalogue: the
catalogue says the skill exists, and the read says no agent can reach it.
A skill in that state is a configuration defect, not a live skill.
*/
export const NOT_INSTALLED_LABEL = "Not installed";

/**
The Console's word for a repo-scoped skill whose repository is not one of
the configured workspaces.

An unattributed repository is not the same as no repository: the skill is
installed inside one, and that repository is not a workspace here, so there
is nowhere to assign it.
*/
const UNATTRIBUTED_WORKSPACE_LABEL = "Not attributed to a workspace";

/**
The workspace a repo-scoped skill belongs to, in the Console's words.
*/
export function skillWorkspaceLabel(skill: ScopedSkillDefinition): string {
    return skill.workspace ?? UNATTRIBUTED_WORKSPACE_LABEL;
}
