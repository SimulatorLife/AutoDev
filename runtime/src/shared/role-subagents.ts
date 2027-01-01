/**
Single Runtime reader of AutoDev's role declarations: the RuleSync subagent
files under `.rulesync/subagents/`. Each file's body is the role's
instructions, which `role-skills.ts` completes for one workspace; its `autodev` section is the capability declaration the
execution contract is rendered from.

A checkout reads them from the repository root. The installed Runtime carries
them inside its source tree (`$CODEX_HOME/src/.rulesync/subagents/`), the same
way it carries the canonical permission policy.
*/

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { readRuleSyncSubagent, readRuleSyncSubagents, type RuleSyncSubagent, SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import { resolveRuntimeSourceRoot } from "@simulatorlife/autodev-runtime/shared/runtime-source-root";

/** The shared user-level RuleSync source also carried by the managed web Runtime. */
export const AGENT_BASELINE_SOURCE = ".rulesync/global/rules/agent-baseline.md";

const SHARED_MAIN_CHECKOUT_HEADING = "Shared main checkout";

/**
Web agents have no native user-level instruction file. Read just the shared
collaboration policy from the canonical baseline shipped with this Runtime.
In an installed generation, use the module's own source tree, not a mutable
checkout or the live generation's symlink.
*/
export function sharedMainCheckoutPolicy(): string {
    const root = resolveRuntimeSourceRoot(import.meta.dirname);
    const sourceRoot = existsSync(path.join(root, "runtime", "package.json")) ? root : path.resolve(import.meta.dirname, "..");
    const baseline = readFileSync(path.join(sourceRoot, AGENT_BASELINE_SOURCE), "utf8").replace(/\r\n/gu, "\n");
    const sections = baseline.split(/^## /mu).filter((section) => section.startsWith(SHARED_MAIN_CHECKOUT_HEADING + "\n"));
    const section = sections[0]?.trimEnd();
    if (sections.length !== 1 || !section || !section.slice(SHARED_MAIN_CHECKOUT_HEADING.length).trim()) {
        throw new Error("Canonical shared main checkout instructions are missing or ambiguous.");
    }
    return "## " + section;
}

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
