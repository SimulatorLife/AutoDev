import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { isRuleSyncTargetList, parseRuleSyncFrontmatter } from "@simulatorlife/autodev-data/rulesync-parser";
import { readRuleSyncSubagents } from "@simulatorlife/autodev-data/rulesync-subagents";

import { compareStrings } from "../shared/sorting.ts";

/**
User-level skill locations shared by the local clients AutoDev supports.
*/
export function userSkillDirectories(home: string): readonly string[] {
    return [path.join(home, ".agents", "skills"), path.join(home, ".claude", "skills")];
}

const CURATED_SKILLS_DIR = ".curated";

export function resolveUserLevelSkillSource(skillsRoot: string, name: string): string {
    const canonical = path.join(skillsRoot, name);
    if (name !== CURATED_SKILLS_DIR && existsSync(canonical)) return canonical;
    const curated = path.join(skillsRoot, CURATED_SKILLS_DIR, name);
    if (existsSync(curated)) return curated;
    return canonical;
}

/**
The canonical skills the installer links into each user-level skill location.

A skill's own Rulesync frontmatter decides its reach, so the set is read
from the canonical source rather than kept as a second hand-written list
(which once omitted three skills that roles enable, leaving them reachable
by no agent). A skill that keeps Rulesync's default targets is
repository-only: Rulesync generates it into every repository skill folder
and it is never installed at user level. A skill that declares `targets`
(`[]`, or only `copilot`, whose cloud agent has no user level) reaches
local tools from the user level. Curated external skills enabled by any
role subagent in the sibling `subagents/` directory are also linked at
user level, since their upstream `SKILL.md` is locked by integrity hash.
*/
export function userLevelSkills(skillsRoot: string): string[] {
    const canonical = readdirSync(skillsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== CURATED_SKILLS_DIR)
        .map((entry) => entry.name);
    const canonicalSet = new Set(canonical);
    const selected = new Set(canonical.filter((name) => doesDocumentDeclareTargets(readFileSync(path.join(skillsRoot, name, "SKILL.md"), "utf8"))));
    const subagentsDirectory = path.join(path.dirname(skillsRoot), "subagents");
    const curatedDirectory = path.join(skillsRoot, CURATED_SKILLS_DIR);
    if (existsSync(subagentsDirectory) && existsSync(curatedDirectory)) {
        for (const role of readRuleSyncSubagents(subagentsDirectory)) {
            for (const skill of role.skills) {
                if (!canonicalSet.has(skill) && existsSync(path.join(curatedDirectory, skill, "SKILL.md"))) {
                    selected.add(skill);
                }
            }
        }
    }
    return [...selected].sort(compareStrings);
}

/**
Whether a `SKILL.md`'s frontmatter declares a top-level `targets` key.
*/
function doesDocumentDeclareTargets(document: string): boolean {
    const frontmatter = parseRuleSyncFrontmatter(document);
    if (frontmatter.kind !== "valid") {
        throw new Error("invalid-skill-document: expected YAML frontmatter mapping");
    }
    const { metadata } = frontmatter;
    if (!Object.hasOwn(metadata, "targets")) return false;
    if (!isRuleSyncTargetList(metadata.targets)) {
        throw new Error("invalid-skill-document: targets must be a string array");
    }
    return true;
}
