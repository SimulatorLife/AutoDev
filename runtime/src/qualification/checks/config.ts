/**
The config area: the consumer configuration, the workspace catalogue and the
installed execution contract.

Each of these is a canonical source with its own reader. The checks read them
through those readers rather than parsing the files themselves, so a change to
a source's shape is a change to one reader and not to every consumer.
*/
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";
import {
    autodevHome,
    readConsumerConfig,
    readWorkspaceCatalogFile,
    resolveRoleSkills,
    resolveWorkspaceCatalogFilePath
} from "@simulatorlife/autodev-data";
import { parseRuleSyncFrontmatter } from "@simulatorlife/autodev-data/rulesync-parser";
import { SUBAGENTS_SOURCE } from "@simulatorlife/autodev-data/rulesync-subagents";
import { installedExecutionContracts } from "@simulatorlife/autodev-runtime/config";

import { blocked, failed, passed, type QualificationCheck, type QualificationContext, type QualificationOutcome, untested } from "../types.ts";

function installedContractFile({ codexHome }: Pick<QualificationContext, "codexHome">): string {
    return path.join(codexHome, "config", "execution-contract.json");
}

/**
Whether the skill's instructions are there and are that skill's own.
*/
function isSkillReadable(directory: string, name: string): boolean {
    try {
        const document = parseRuleSyncFrontmatter(readFileSync(path.join(directory, "SKILL.md"), "utf8"));
        return document.kind === "valid" && document.metadata.name === name;
    } catch {
        return false;
    }
}

/**
Follow each skill the installed contract gives a role to the file the role is
told to read, by the rule every managed agent's skills resolve by.
*/
function observeRoleSkills(context: QualificationContext): QualificationOutcome {
    let contract: unknown;
    try {
        contract = JSON.parse(readFileSync(installedContractFile(context), "utf8"));
    } catch {
        return blocked("The installed execution contract could not be read.", "Install the Runtime, then qualify again.");
    }
    if (!isRecord(contract) || !isRecord(contract.roles)) return blocked("The installed execution contract declares no roles.");
    const roots = { home: context.home, codexHome: context.codexHome, repositoryRoot: null };
    const rolesBySkill = new Map<string, string[]>();
    const unreadable = new Set<string>();
    for (const role of Object.keys(contract.roles)) {
        const skills = resolveRoleSkills({ contract, role, roots });
        for (const { name, assignment, installed } of skills) {
            if (assignment !== "explicit") continue;
            rolesBySkill.set(name, [...(rolesBySkill.get(name) ?? []), role]);
            if (!installed || !isSkillReadable(installed.location, name)) unreadable.add(name);
        }
    }
    if (rolesBySkill.size === 0) return untested("The installed execution contract gives no role a skill.");
    if (unreadable.size > 0) {
        const named = Array.from(unreadable, (name) => `${name} (${rolesBySkill.get(name)?.join(", ") ?? ""})`);
        return failed(`Roles are given skills with no readable instructions: ${named.join("; ")}.`, "Reinstall AutoDev, then qualify again.");
    }
    return passed(`The instructions of all ${String(rolesBySkill.size)} skills given to roles can be read. No agent was asked to use one.`);
}

export const configChecks: readonly QualificationCheck[] = [
    {
        id: "config.consumer",
        area: "config",
        title: "The consumer configuration is valid",
        run: (context) => {
            const read = readConsumerConfig({
                environment: context.environment,
                home: context.home
            });
            if (read.status === "valid") {
                return passed(`The consumer configuration is valid (revision ${read.revision}).`);
            }
            if (read.status === "invalid") {
                return failed(
                    `The consumer configuration is invalid: ${read.reason}`,
                    "Fix the consumer configuration, or run `pnpm autodev -- config init` to rewrite it."
                );
            }
            return blocked(read.reason, "Run `pnpm autodev -- config init` to create the consumer configuration.");
        }
    },
    {
        id: "config.workspaces",
        area: "config",
        title: "The workspace catalogue is readable",
        run: (context) => {
            const catalogPath = resolveWorkspaceCatalogFilePath(context.repositoryRoot, context.environment, context.home);
            const read = readWorkspaceCatalogFile(catalogPath);
            if (read.status !== "valid") {
                return failed(`The workspace catalogue at ${catalogPath} is ${read.status}: ${read.reason ?? "no reason was reported"}`);
            }
            const enabled = read.workspaces.filter((workspace) => workspace.enabled).length;
            return passed(`The workspace catalogue holds ${String(read.workspaces.length)} workspaces (${String(enabled)} enabled).`);
        }
    },
    {
        id: "config.execution-contract",
        area: "config",
        title: "The installed execution contracts match the declared roles",
        run: ({ codexHome, environment, home, repositoryRoot }) => {
            const contracts = installedExecutionContracts(
                {
                    subagentsDirectory: path.join(repositoryRoot, SUBAGENTS_SOURCE),
                    rootConfigPath: path.join(repositoryRoot, ".rulesync", "mcp.jsonc"),
                    contractPath: path.join(repositoryRoot, "config", "execution-contract.json")
                },
                { codexHome, runtimeHome: autodevHome(environment, home) }
            );
            const stale = contracts.filter(({ isCurrent }) => !isCurrent).map(({ file }) => file);
            if (stale.length > 0) {
                return failed(
                    `These installed execution contracts are missing or differ from the roles declared in ${repositoryRoot}: ${stale.join(", ")}.`,
                    "Reinstall AutoDev, then qualify again."
                );
            }
            return passed(`Every installed execution contract matches the declared roles: ${contracts.map(({ file }) => file).join(", ")}.`);
        }
    },
    {
        id: "config.role-skills",
        area: "config",
        title: "Every skill a role is given is installed",
        run: observeRoleSkills
    },
    {
        id: "config.goal-store",
        area: "config",
        title: "The goal store directory is readable",
        run: (context) => {
            const store = path.join(context.codexHome, "mcp-gateway", "goals");
            if (!existsSync(store)) {
                return untested(`No goal store has been created at ${store}.`);
            }
            return passed(`The goal store is at ${store}.`);
        }
    }
];
