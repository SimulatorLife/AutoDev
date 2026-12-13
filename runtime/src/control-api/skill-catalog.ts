import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
    buildReconciliationView,
    type ControlApiSkillContentResponse,
    type ControlApiSkillsResponse,
    type ReconciliationEvidence,
    type ReconciliationStatus,
    type SkillScopeFacts
} from "@simulatorlife/autodev-core";
import {
    boundReconciliationError,
    ConfigRepository,
    contractSkillRoles,
    executionContractRevision,
    resolveSkillScopes,
    RuleSyncRepository,
    RuleSyncSkillConflictError,
    RuleSyncSkillSourceUnavailableError,
    RuleSyncSkillValidationError
} from "@simulatorlife/autodev-data";
import { installedSkillMatch } from "@simulatorlife/autodev-runtime/platform";
import { getDefaultUsageTracker } from "@simulatorlife/autodev-runtime/router/usage";

import { executionContractFile, getDefaultExecutionContract, isExecutionContractObserved } from "../shared/execution-contract.ts";
import { resolveRuntimeSourceRoot } from "../shared/runtime-source-root.ts";
import { EXECUTION_CONTRACT_SOURCE } from "./agents-catalog.ts";
import { findLatestAuditFor, historyForResource } from "./operation-audit.ts";
import { reconciliationGeneration } from "./prompt-catalog.ts";
import { configuredRoleExposure } from "./role-exposure.ts";

const DEFAULT_REPO_ROOT = resolveRuntimeSourceRoot(import.meta.dirname, process.env.AUTODEV_REPO_ROOT);
const SKILL_CONTENT_RESOURCE_PATH = "/control/skills";
const CONTROL_API_COLLATOR = new Intl.Collator();

function readContract(file: string): string {
    try {
        return readFileSync(file, "utf8");
    } catch {
        return "";
    }
}

function assignableRoles(): string[] {
    const roles = getDefaultExecutionContract().roles ?? {};
    return Object.keys(roles).sort((left, right) => CONTROL_API_COLLATOR.compare(left, right));
}

/**
Read workspace ids from the catalog that is authoritative for this install.
*/
function configuredWorkspaceIds(repositoryRoot: string): readonly string[] | undefined {
    const catalog = new ConfigRepository(repositoryRoot).readWorkspaceCatalog();
    return catalog.status === "valid" ? catalog.workspaces.map((workspace) => workspace.id) : undefined;
}

/**
Read live install scopes rather than reusing a stale catalog projection.
*/
function liveSkillScopes(names: readonly string[], repositoryRoot: string, environment: NodeJS.ProcessEnv): ReadonlyMap<string, SkillScopeFacts> {
    const home = environment.HOME?.trim() || homedir();
    return resolveSkillScopes(names, {
        roots: {
            home,
            codexHome: environment.CODEX_HOME?.trim() || path.join(home, ".codex"),
            repositoryRoot
        },
        workspaces: configuredWorkspaceIds(repositoryRoot)
    });
}

function assignedSkillRoles(skill: string, workspace: string | null): string[] {
    const contract = getDefaultExecutionContract() as unknown as Record<string, unknown>;
    const roles = contractSkillRoles(contract, workspace === null ? undefined : workspace);
    return Object.entries(roles)
        .filter(([, skills]) => skills.includes(skill))
        .map(([role]) => role)
        .sort((left, right) => CONTROL_API_COLLATOR.compare(left, right));
}

function observedSkillUsage(): {
    readonly observed: boolean;
    readonly bySkill: ReadonlyMap<string, { use: number; error: number }>;
} {
    const bySkill = new Map<string, { use: number; error: number }>();
    const telemetry = getDefaultUsageTracker().usageTelemetry;
    for (const bucket of Object.values(telemetry.byWorkspace)) {
        for (const skill of bucket.skills.values()) {
            const entry = bySkill.get(skill.skill) ?? { use: 0, error: 0 };
            entry.use += skill.uses;
            entry.error += skill.errors;
            bySkill.set(skill.skill, entry);
        }
    }
    return { observed: bySkill.size > 0, bySkill };
}

function skillReconciliationView(arguments_: {
    readonly name: string;
    readonly repositoryRoot: string;
    readonly home: string;
    readonly desiredRevision: string;
}): {
    readonly status: ReconciliationStatus;
    readonly history: ReturnType<typeof historyForResource>;
} {
    const resource = `${SKILL_CONTENT_RESOURCE_PATH}/${arguments_.name}/content`;
    const desiredGeneration = reconciliationGeneration(arguments_.desiredRevision);
    const latest = findLatestAuditFor(resource);
    const installed = installedSkillMatch({
        repositoryRoot: arguments_.repositoryRoot,
        home: arguments_.home,
        name: arguments_.name
    });
    const observedGeneration = installed === null ? null : desiredGeneration;
    const evidence: ReconciliationEvidence = {
        desiredGeneration,
        observedGeneration,
        lastApplyAt: installed?.writtenAt ?? latest?.timestamp ?? null,
        lastObservationAt: observedGeneration === null ? null : new Date().toISOString(),
        lastError: boundReconciliationError(latest?.reason ?? null)
    };
    return buildReconciliationView({
        evidence,
        history: historyForResource(resource),
        hasObservation: installed !== null,
        restartRequired: false
    });
}

/**
Read the Runtime-owned skill catalog, usage observations and install scopes.
*/
export function readSkillsCatalog(
    repositoryRoot: string = DEFAULT_REPO_ROOT,
    environment: NodeJS.ProcessEnv = process.env
): ControlApiSkillsResponse {
    const repository = new RuleSyncRepository(repositoryRoot);
    const catalog = repository.loadSkills();
    const curated = repository.loadCuratedSkills();
    const valid = catalog.valid === true ? curated.valid : catalog.valid;
    const assignments = configuredRoleExposure("skills");
    const rolesBySkill = new Map(assignments.map(({ name, roles }) => [name, roles]));
    const catalogNames = new Set([...catalog.skills.map((skill) => skill.name), ...curated.names]);
    const contractFile = executionContractFile();
    const scopes = liveSkillScopes(
        catalog.skills.map((skill) => skill.name),
        repositoryRoot,
        environment
    );
    const usage = observedSkillUsage();
    return {
        schema: "autodev-control-skills-v2",
        source: `${catalog.source}+${EXECUTION_CONTRACT_SOURCE}`,
        readOnly: true,
        valid,
        issues: [...catalog.issues, ...curated.issues],
        executionContractObserved: isExecutionContractObserved(),
        executionContractRevision: contractFile === null ? null : executionContractRevision(readContract(contractFile)),
        assignmentRoles: assignableRoles(),
        telemetryObserved: usage.observed,
        skills: catalog.skills.map((skill) => {
            const facts = scopes.get(skill.name);
            const workspace = facts?.scope === "repo" ? facts.workspace : null;
            const observed = usage.observed ? (usage.bySkill.get(skill.name) ?? { use: 0, error: 0 }) : undefined;
            return {
                ...skill,
                scope: facts?.scope ?? null,
                scopeLocation: facts?.location ?? null,
                workspace,
                roles: workspace === null ? (rolesBySkill.get(skill.name) ?? []) : assignedSkillRoles(skill.name, workspace),
                observedUse: observed?.use ?? null,
                observedError: observed?.error ?? null
            };
        }),
        unresolvedAssignments: valid === true ? assignments.filter(({ name }) => !catalogNames.has(name)) : null
    };
}

export type SkillContentReadResult =
    | { readonly status: "found"; readonly content: ControlApiSkillContentResponse }
    | { readonly status: "error"; readonly statusCode: number; readonly code: string; readonly message: string };

function skillContentReadError(error: unknown): Omit<Extract<SkillContentReadResult, { readonly status: "error" }>, "status"> | null {
    if (error instanceof RuleSyncSkillConflictError) {
        return { statusCode: 404, code: "autodev_control_skill_not_found", message: error.message };
    }
    if (error instanceof RuleSyncSkillValidationError) {
        return { statusCode: 409, code: "autodev_control_skill_source_invalid", message: error.message };
    }
    if (error instanceof RuleSyncSkillSourceUnavailableError) {
        return { statusCode: 503, code: "autodev_control_skill_source_unavailable", message: error.message };
    }
    return null;
}

/**
Read one canonical RuleSync skill and its live installed-source observation.
*/
export function readSkillContent(
    name: string,
    repositoryRoot: string = DEFAULT_REPO_ROOT,
    environment: NodeJS.ProcessEnv = process.env
): SkillContentReadResult {
    try {
        const source = new RuleSyncRepository(repositoryRoot).readSkillSource(name);
        const home = environment.HOME?.trim() || homedir();
        return {
            status: "found",
            content: {
                schema: "autodev-control-skill-content-v2",
                name: source.name,
                path: source.path,
                content: source.content,
                revision: source.revision,
                reconciliation: skillReconciliationView({
                    name,
                    repositoryRoot,
                    home,
                    desiredRevision: source.revision
                })
            } satisfies ControlApiSkillContentResponse
        };
    } catch (error) {
        const failure = skillContentReadError(error);
        if (failure === null) throw error;
        return { status: "error", ...failure };
    }
}
