/**
Single Runtime reader of AutoDev's role declarations: the RuleSync subagent
files under `.rulesync/subagents/`. Each file's body is the role's complete,
static system prompt; its `autodev` section is the capability declaration the
execution contract is rendered from.

A checkout reads them from the repository root. The installed Runtime carries
them inside its source tree (`$CODEX_HOME/src/.rulesync/subagents/`), the same
way it carries the canonical permission policy.
*/

import { existsSync } from "node:fs";
import path from "node:path";

import { readRuleSyncSubagent, readRuleSyncSubagents, type RuleSyncSubagent, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

function defaultRoot(): string {
    return resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);
}

/**
The role subagent directory for a checkout root or an installed Runtime root.
*/
export function roleSubagentsDirectory(repositoryRoot: string = defaultRoot()): string {
    const isCheckout = existsSync(path.join(repositoryRoot, "runtime", "package.json"));
    return path.join(repositoryRoot, ...(isCheckout ? [] : ["src"]), SUBAGENTS_SOURCE);
}

export function roleSubagent(role: string, repositoryRoot: string = defaultRoot()): RuleSyncSubagent {
    return readRuleSyncSubagent(roleSubagentsDirectory(repositoryRoot), role.trim().toLowerCase());
}

export function roleSubagents(repositoryRoot: string = defaultRoot()): RuleSyncSubagent[] {
    return readRuleSyncSubagents(roleSubagentsDirectory(repositoryRoot));
}

/**
The canonical system prompt every provider receives for a declared role.
*/
export function roleSystemPrompt(role: string, repositoryRoot: string = defaultRoot()): string {
    return roleSubagent(role, repositoryRoot).prompt;
}
