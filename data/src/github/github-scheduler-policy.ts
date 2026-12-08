import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
    compareStrings,
    type ControlApiGithubAgentCadence,
    type ControlApiGithubApplicableSchedule,
    type ControlApiGithubManagedJob,
    type ControlApiGithubRepositorySchedule,
    type ControlApiGithubSchedulingPolicy,
    type ControlApiGithubSharedScheduler,
    type GithubRepositoryScheduleEligibility,
    type GithubRepositoryWeightStatus,
    type GithubWorkflowDefinition,
    isGithubWorkspace,
    isRecord
} from "@simulatorlife/autodev-core";

import { ConfigRepository } from "../config/config-repository.ts";
import { WORKSPACE_ID_PATTERN } from "../config/workspace-catalog.ts";
import { atomicWriteSync } from "../files/atomic-write.ts";

function sha256Hex(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

export const GITHUB_SCHEDULER_POLICY_SOURCE = ".github/workflows/weights.json" as const;
export const GITHUB_MANAGED_JOB_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/u;

const WEIGHT_SCALE = 1000;
const TASK_CATEGORIES = new Set(["code", "merging", "regressions"]);
const WORKFLOW_FILE_NAME_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/u;

interface ParsedSchedulerAgent {
    readonly name: string;
    readonly weight: number;
    readonly cadenceTicks: number;
    readonly categories: readonly string[];
    readonly minComplexity: number | undefined;
    readonly maxComplexity: number | undefined;
}

interface ParsedSchedulerPrompt {
    readonly name: string;
    readonly category: string;
    readonly complexity: number;
    readonly weight: number;
}

interface ParsedSchedulerPolicyDocument {
    readonly agents: readonly ParsedSchedulerAgent[];
    readonly prompts: readonly ParsedSchedulerPrompt[];
    readonly repositoryWeights: ReadonlyMap<string, number>;
    readonly managedJobs: readonly ControlApiGithubManagedJob[];
}

export class GithubManagedJobConflictError extends Error {
    readonly expectedRevision: string;
    readonly actualRevision: string;

    constructor(expectedRevision: string, actualRevision: string) {
        super("Scheduler policy weights.json changed since it was read; reload and retry.");
        this.name = "GithubManagedJobConflictError";
        this.expectedRevision = expectedRevision;
        this.actualRevision = actualRevision;
    }
}

export class GithubManagedJobUnknownError extends Error {
    readonly jobId: string;

    constructor(jobId: string) {
        super(`Managed job "${jobId}" is not defined in ${GITHUB_SCHEDULER_POLICY_SOURCE}.`);
        this.name = "GithubManagedJobUnknownError";
        this.jobId = jobId;
    }
}

export class GithubManagedJobPolicyError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "GithubManagedJobPolicyError";
    }
}

export interface GithubManagedJobWriteResult {
    readonly jobId: string;
    readonly workflowId: string;
    readonly previous: boolean;
    readonly enabled: boolean;
    readonly revision: string;
    readonly observedEnabled: boolean;
    readonly confirmed: boolean;
}

function gcd(a: number, b: number): number {
    let x = Math.abs(a);
    let y = Math.abs(b);
    while (y !== 0) {
        const next = x % y;
        x = y;
        y = next;
    }
    return x || 1;
}

function lcm(a: number, b: number): number {
    return (a / gcd(a, b)) * b;
}

function slotsForWeight(weight: number): number {
    return Math.max(1, Math.round(weight * WEIGHT_SCALE));
}

/**
Parse a fixed-interval 5-field cron expression into its interval in minutes.
Returns null for non-fixed or unrecognized expressions rather than guessing.
*/
export function parseFixedCronIntervalMinutes(cron: string): number | null {
    const parts = cron.trim().split(/\s+/u);
    if (parts.length !== 5) return null;
    const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
    if (dayOfMonth !== "*" || month !== "*" || dayOfWeek !== "*") return null;

    if (minute === "*" && hour === "*") return 1;

    const everyNMinutes = /^\*\/(\d+)$/u.exec(minute ?? "");
    if (everyNMinutes && hour === "*") {
        const interval = Number(everyNMinutes[1]);
        if (Number.isSafeInteger(interval) && interval >= 1 && interval <= 60 && 60 % interval === 0) {
            return interval;
        }
        return null;
    }

    const fixedMinute = /^\d+$/u.exec(minute ?? "");
    if (!fixedMinute) return null;
    const minuteNumber = Number(minute);
    if (!Number.isSafeInteger(minuteNumber) || minuteNumber < 0 || minuteNumber > 59) return null;

    if (hour === "*") return 60;

    const everyNHours = /^\*\/(\d+)$/u.exec(hour ?? "");
    if (everyNHours) {
        const hours = Number(everyNHours[1]);
        if (Number.isSafeInteger(hours) && hours >= 1 && hours <= 24 && 24 % hours === 0) {
            return hours * 60;
        }
        return null;
    }

    const fixedHour = /^\d+$/u.exec(hour ?? "");
    if (fixedHour) {
        const hourNumber = Number(hour);
        if (Number.isSafeInteger(hourNumber) && hourNumber >= 0 && hourNumber <= 23) {
            return 24 * 60;
        }
    }

    return null;
}

function parseFiniteNumber(value: unknown, label: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new GithubManagedJobPolicyError(`${label} must be a finite number.`);
    }
    return value;
}

function parseSchedulerPolicyDocument(raw: unknown): ParsedSchedulerPolicyDocument {
    if (!isRecord(raw)) {
        throw new GithubManagedJobPolicyError(`${GITHUB_SCHEDULER_POLICY_SOURCE} must be a JSON object.`);
    }

    if (!Array.isArray(raw.agents)) {
        throw new GithubManagedJobPolicyError(`${GITHUB_SCHEDULER_POLICY_SOURCE} must declare an agents array.`);
    }
    const agents: ParsedSchedulerAgent[] = [];
    const seenAgents = new Set<string>();
    for (const [index, entry] of raw.agents.entries()) {
        if (!isRecord(entry)) throw new GithubManagedJobPolicyError(`agents[${index}] must be an object.`);
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        if (!name) throw new GithubManagedJobPolicyError(`agents[${index}].name is required.`);
        if (seenAgents.has(name)) throw new GithubManagedJobPolicyError(`Duplicate agent name in weights.json: ${name}`);
        seenAgents.add(name);

        const weight = parseFiniteNumber(entry.weight, `agents[${index}].weight`);
        const rawCadence = entry.cadenceTicks === undefined ? 1 : entry.cadenceTicks;
        if (typeof rawCadence !== "number" || !Number.isInteger(rawCadence) || rawCadence <= 0) {
            throw new GithubManagedJobPolicyError(`agents[${index}].cadenceTicks must be a positive integer.`);
        }
        if (
            !Array.isArray(entry.category) ||
            entry.category.length === 0 ||
            entry.category.some((value) => typeof value !== "string" || !TASK_CATEGORIES.has(value))
        ) {
            throw new GithubManagedJobPolicyError(`agents[${index}].category is invalid.`);
        }
        const minComplexity =
            entry.minComplexity === undefined ? undefined : parseFiniteNumber(entry.minComplexity, `agents[${index}].minComplexity`);
        const maxComplexity =
            entry.maxComplexity === undefined ? undefined : parseFiniteNumber(entry.maxComplexity, `agents[${index}].maxComplexity`);
        agents.push({
            name,
            weight,
            cadenceTicks: rawCadence,
            categories: [...(entry.category as string[])].sort(compareStrings),
            minComplexity,
            maxComplexity
        });
    }

    if (!Array.isArray(raw.prompts)) {
        throw new GithubManagedJobPolicyError(`${GITHUB_SCHEDULER_POLICY_SOURCE} must declare a prompts array.`);
    }
    const prompts: ParsedSchedulerPrompt[] = [];
    const seenPrompts = new Set<string>();
    for (const [index, entry] of raw.prompts.entries()) {
        if (!isRecord(entry)) throw new GithubManagedJobPolicyError(`prompts[${index}] must be an object.`);
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        if (!name) throw new GithubManagedJobPolicyError(`prompts[${index}].name is required.`);
        if (seenPrompts.has(name)) throw new GithubManagedJobPolicyError(`Duplicate prompt name in weights.json: ${name}`);
        seenPrompts.add(name);

        const category = typeof entry.category === "string" ? entry.category : "";
        if (!TASK_CATEGORIES.has(category)) throw new GithubManagedJobPolicyError(`prompts[${index}].category is invalid.`);
        const complexity = parseFiniteNumber(entry.complexity, `prompts[${index}].complexity`);
        const weight = parseFiniteNumber(entry.weight, `prompts[${index}].weight`);
        prompts.push({ name, category, complexity, weight });
    }

    if (!Array.isArray(raw.repositories)) {
        throw new GithubManagedJobPolicyError(`${GITHUB_SCHEDULER_POLICY_SOURCE} must declare a repositories array.`);
    }
    const repositoryWeights = new Map<string, number>();
    for (const [index, entry] of raw.repositories.entries()) {
        if (!isRecord(entry)) throw new GithubManagedJobPolicyError(`repositories[${index}] must be an object.`);
        const workspaceId = typeof entry.workspaceId === "string" ? entry.workspaceId.trim() : "";
        if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
            throw new GithubManagedJobPolicyError(`repositories[${index}].workspaceId must use owner/name.`);
        }
        if (repositoryWeights.has(workspaceId)) {
            throw new GithubManagedJobPolicyError(`Duplicate repository weight entry: ${workspaceId}`);
        }
        const weight = parseFiniteNumber(entry.weight, `repositories[${index}].weight`);
        repositoryWeights.set(workspaceId, weight);
    }

    const managedJobs: ControlApiGithubManagedJob[] = [];
    if (raw.jobs !== undefined) {
        if (!Array.isArray(raw.jobs)) {
            throw new GithubManagedJobPolicyError(`${GITHUB_SCHEDULER_POLICY_SOURCE} jobs field must be an array when present.`);
        }
        const seenJobs = new Set<string>();
        for (const [index, entry] of raw.jobs.entries()) {
            if (!isRecord(entry)) throw new GithubManagedJobPolicyError(`jobs[${index}] must be an object.`);
            const id = typeof entry.id === "string" ? entry.id.trim() : "";
            const workflowId = typeof entry.workflowId === "string" ? entry.workflowId.trim() : "";
            const jobId = typeof entry.jobId === "string" ? entry.jobId.trim() : "";
            const name = typeof entry.name === "string" ? entry.name.trim() : "";
            const description =
                entry.description === undefined || entry.description === null
                    ? null
                    : typeof entry.description === "string"
                      ? entry.description.trim() || null
                      : null;
            if (!GITHUB_MANAGED_JOB_ID_PATTERN.test(id)) {
                throw new GithubManagedJobPolicyError(`jobs[${index}].id is invalid.`);
            }
            if (seenJobs.has(id)) {
                throw new GithubManagedJobPolicyError(`Duplicate managed job id: ${id}`);
            }
            seenJobs.add(id);
            if (!WORKFLOW_FILE_NAME_PATTERN.test(workflowId)) {
                throw new GithubManagedJobPolicyError(`jobs[${index}].workflowId must be a workflow filename.`);
            }
            if (!jobId) {
                throw new GithubManagedJobPolicyError(`jobs[${index}].jobId is required.`);
            }
            if (!name) {
                throw new GithubManagedJobPolicyError(`jobs[${index}].name is required.`);
            }
            if (typeof entry.enabled !== "boolean") {
                throw new GithubManagedJobPolicyError(`jobs[${index}].enabled must be a boolean.`);
            }
            managedJobs.push({
                id,
                workflowId,
                jobId,
                name,
                description,
                enabled: entry.enabled,
                source: GITHUB_SCHEDULER_POLICY_SOURCE,
                policyScope: "local_checkout"
            });
        }
    }

    return {
        agents,
        prompts,
        repositoryWeights,
        managedJobs
    };
}

function buildSharedScheduler(workflows: readonly GithubWorkflowDefinition[]): ControlApiGithubSharedScheduler | null {
    const schedulerWorkflow = workflows.find((workflow) => workflow.id === "_scheduler.yml");
    if (!schedulerWorkflow) return null;
    const tickIntervalMinutes = schedulerWorkflow.schedules.length === 1 ? parseFixedCronIntervalMinutes(schedulerWorkflow.schedules[0]!) : null;
    const ticksPerDay = tickIntervalMinutes === null ? null : (24 * 60) / tickIntervalMinutes;
    return {
        workflowId: schedulerWorkflow.id,
        workflowPath: schedulerWorkflow.path,
        schedules: schedulerWorkflow.schedules,
        tickIntervalMinutes,
        ticksPerDay,
        selectionMode: "weighted_shared_tick"
    };
}

function buildApplicableSchedules(
    workflows: readonly GithubWorkflowDefinition[],
    workspaceEnabled: boolean,
    weightStatus: GithubRepositoryWeightStatus,
    eligibility: GithubRepositoryScheduleEligibility
): readonly ControlApiGithubApplicableSchedule[] {
    const applicable: ControlApiGithubApplicableSchedule[] = [];
    for (const workflow of workflows) {
        if (workflow.schedules.length === 0) continue;
        let mode: ControlApiGithubApplicableSchedule["mode"] | null = null;
        if (workflow.id === "_scheduler.yml" && eligibility === "eligible") {
            mode = "shared_weighted_tick";
        } else if (workflow.id === "target-automerge.yml" && workspaceEnabled && weightStatus === "configured") {
            mode = "all_positive_weight_workspaces";
        } else if (workflow.id === "target-pr-janitor.yml" && workspaceEnabled) {
            mode = "all_enabled_workspaces";
        } else if (workflow.id === "metrics-dashboard.yml") {
            mode = "all_registered_workspaces";
        }
        if (!mode) continue;
        for (const cron of workflow.schedules) {
            applicable.push({
                workflowId: workflow.id,
                workflowName: workflow.name,
                cron,
                mode
            });
        }
    }
    return applicable;
}

function unavailableSchedulingPolicy(status: "invalid" | "unavailable", message: string): ControlApiGithubSchedulingPolicy {
    return {
        status,
        source: GITHUB_SCHEDULER_POLICY_SOURCE,
        revision: null,
        message,
        sharedScheduler: null,
        agents: [],
        repositories: [],
        managedJobs: []
    };
}

/**
Read the canonical GitHub scheduling policy from `.github/workflows/weights.json`,
joined with `config/workspaces.json` and parsed workflow definitions.
*/
export function readGithubSchedulingPolicy(repositoryRoot: string, workflows: readonly GithubWorkflowDefinition[]): ControlApiGithubSchedulingPolicy {
    const configRepository = new ConfigRepository(repositoryRoot);
    const policyPath = configRepository.schedulerPolicyPath();
    let rawBytes: Buffer;
    try {
        rawBytes = readFileSync(policyPath);
    } catch {
        return unavailableSchedulingPolicy("unavailable", `${GITHUB_SCHEDULER_POLICY_SOURCE} is missing or unreadable.`);
    }

    const revision = sha256Hex(rawBytes);
    let parsedJson: unknown;
    try {
        parsedJson = JSON.parse(rawBytes.toString("utf8"));
    } catch {
        return unavailableSchedulingPolicy("invalid", `${GITHUB_SCHEDULER_POLICY_SOURCE} is not valid JSON.`);
    }

    let policy: ParsedSchedulerPolicyDocument;
    try {
        policy = parseSchedulerPolicyDocument(parsedJson);
    } catch (error: unknown) {
        return unavailableSchedulingPolicy(
            "invalid",
            error instanceof Error ? error.message : `${GITHUB_SCHEDULER_POLICY_SOURCE} failed schema validation.`
        );
    }

    const workspaceCatalog = configRepository.readWorkspaceCatalog();
    if (workspaceCatalog.status !== "valid") {
        return unavailableSchedulingPolicy(
            workspaceCatalog.status === "invalid" ? "invalid" : "unavailable",
            workspaceCatalog.status === "invalid"
                ? "config/workspaces.json is invalid; per-repository scheduling cannot be resolved."
                : "config/workspaces.json is unavailable; per-repository scheduling cannot be resolved."
        );
    }

    const sharedScheduler = buildSharedScheduler(workflows);
    const activeAgents = policy.agents.filter((agent) => agent.weight > 0);
    const activePrompts = policy.prompts.filter((prompt) => prompt.weight > 0);
    const cycleTicks = activeAgents.reduce((accumulator, agent) => lcm(accumulator, agent.cadenceTicks), 1);

    const workspaceSlotsByTick = new Map<string, number[]>();
    for (const workspace of workspaceCatalog.workspaces) {
        workspaceSlotsByTick.set(workspace.id, new Array<number>(cycleTicks).fill(0));
    }
    const totalSlotsByTick = new Array<number>(cycleTicks).fill(0);

    for (let tickIndex = 0; tickIndex < cycleTicks; tickIndex += 1) {
        const runNumber = tickIndex + 1;
        for (const agent of activeAgents) {
            if (runNumber % agent.cadenceTicks !== 0) continue;
            for (const prompt of activePrompts) {
                if (!agent.categories.includes(prompt.category)) continue;
                if (agent.minComplexity !== undefined && prompt.complexity < agent.minComplexity) continue;
                if (agent.maxComplexity !== undefined && prompt.complexity > agent.maxComplexity) continue;
                for (const workspace of workspaceCatalog.workspaces) {
                    if (!workspace.enabled || !isGithubWorkspace(workspace)) continue;
                    const repositoryWeight = policy.repositoryWeights.get(workspace.id);
                    if (repositoryWeight === undefined || repositoryWeight <= 0) continue;
                    if (Array.isArray(workspace.agentRoles) && !workspace.agentRoles.includes(agent.name)) continue;
                    const candidateWeight = agent.weight * prompt.weight * repositoryWeight;
                    if (!Number.isFinite(candidateWeight) || candidateWeight <= 0) continue;
                    const candidateSlots = slotsForWeight(candidateWeight);
                    workspaceSlotsByTick.get(workspace.id)![tickIndex]! += candidateSlots;
                    totalSlotsByTick[tickIndex]! += candidateSlots;
                }
            }
        }
    }

    const activeTickCount = totalSlotsByTick.filter((total) => total > 0).length;
    const repositories: ControlApiGithubRepositorySchedule[] = workspaceCatalog.workspaces.map((workspace) => {
        if (!isGithubWorkspace(workspace)) {
            return {
                workspaceId: workspace.id,
                workspaceEnabled: workspace.enabled,
                weightStatus: "missing_policy",
                weight: null,
                eligibility: "local_only",
                eligibilityReason: "Workspace is local-only and excluded from GitHub Actions scheduling.",
                relativeWeightShare: null,
                derivedExpectedRunsPerDay: null,
                applicableSchedules: []
            };
        }

        const hasPolicyEntry = policy.repositoryWeights.has(workspace.id);
        const configuredWeight = hasPolicyEntry ? policy.repositoryWeights.get(workspace.id)! : null;
        const weightStatus: GithubRepositoryWeightStatus = hasPolicyEntry ? (configuredWeight! > 0 ? "configured" : "zero_weight") : "missing_policy";

        const tickSlots = workspaceSlotsByTick.get(workspace.id)!;
        const totalWorkspaceSlots = tickSlots.reduce((sum, value) => sum + value, 0);

        let eligibility: GithubRepositoryScheduleEligibility;
        let eligibilityReason: string;
        if (!workspace.enabled) {
            eligibility = "disabled_workspace";
            eligibilityReason = "Workspace is disabled in config/workspaces.json.";
        } else if (weightStatus === "missing_policy") {
            eligibility = "missing_policy";
            eligibilityReason = "No entry in .github/workflows/weights.json (unconfigured).";
        } else if (weightStatus === "zero_weight") {
            eligibility = "disabled_zero_weight";
            eligibilityReason = "Configured weight is 0 in .github/workflows/weights.json (disabled by policy).";
        } else if (totalWorkspaceSlots <= 0) {
            eligibility = "no_eligible_candidates";
            eligibilityReason = "No active agent and prompt pair matches this workspace's role scope.";
        } else {
            eligibility = "eligible";
            eligibilityReason = "Eligible for shared weighted scheduler selection.";
        }

        let relativeWeightShare: number | null = null;
        let derivedExpectedRunsPerDay: number | null = null;
        if (eligibility === "eligible" && activeTickCount > 0) {
            let shareSumOverActiveTicks = 0;
            let shareSumOverAllTicks = 0;
            for (let tickIndex = 0; tickIndex < cycleTicks; tickIndex += 1) {
                const tickTotal = totalSlotsByTick[tickIndex]!;
                if (tickTotal <= 0) continue;
                const share = tickSlots[tickIndex]! / tickTotal;
                shareSumOverActiveTicks += share;
                shareSumOverAllTicks += share;
            }
            relativeWeightShare = Number((shareSumOverActiveTicks / activeTickCount).toFixed(4));
            if (sharedScheduler?.ticksPerDay !== null && sharedScheduler?.ticksPerDay !== undefined) {
                derivedExpectedRunsPerDay = Number(((sharedScheduler.ticksPerDay / cycleTicks) * shareSumOverAllTicks).toFixed(2));
            }
        }

        const applicableSchedules = buildApplicableSchedules(workflows, workspace.enabled, weightStatus, eligibility);

        return {
            workspaceId: workspace.id,
            workspaceEnabled: workspace.enabled,
            weightStatus,
            weight: configuredWeight,
            eligibility,
            eligibilityReason,
            relativeWeightShare,
            derivedExpectedRunsPerDay,
            applicableSchedules
        };
    });

    const agents: ControlApiGithubAgentCadence[] = policy.agents.map((agent) => ({
        name: agent.name,
        weight: agent.weight,
        cadenceTicks: agent.cadenceTicks,
        eligible: agent.weight > 0,
        categories: agent.categories
    }));

    return {
        status: "valid",
        source: GITHUB_SCHEDULER_POLICY_SOURCE,
        revision,
        message: null,
        sharedScheduler,
        agents,
        repositories,
        managedJobs: policy.managedJobs
    };
}

/**
Compare-and-swap update of one managed job's `enabled` flag in
`.github/workflows/weights.json`, followed by an independent re-read.
*/
export function updateGithubManagedJobEnablement(
    repositoryRoot: string,
    jobId: string,
    update: { readonly enabled: boolean; readonly expectedRevision: string }
): GithubManagedJobWriteResult {
    if (!GITHUB_MANAGED_JOB_ID_PATTERN.test(jobId)) {
        throw new GithubManagedJobUnknownError(jobId);
    }

    const policyPath = new ConfigRepository(repositoryRoot).schedulerPolicyPath();
    let rawBytes: Buffer;
    try {
        rawBytes = readFileSync(policyPath);
    } catch {
        throw new GithubManagedJobPolicyError(`${GITHUB_SCHEDULER_POLICY_SOURCE} is missing or unreadable.`);
    }

    const currentRevision = sha256Hex(rawBytes);
    if (currentRevision !== update.expectedRevision) {
        throw new GithubManagedJobConflictError(update.expectedRevision, currentRevision);
    }

    let parsedJson: unknown;
    try {
        parsedJson = JSON.parse(rawBytes.toString("utf8"));
    } catch {
        throw new GithubManagedJobPolicyError(`${GITHUB_SCHEDULER_POLICY_SOURCE} is not valid JSON.`);
    }

    // Validate the full policy document before mutating anything.
    const validated = parseSchedulerPolicyDocument(parsedJson);
    const existingJob = validated.managedJobs.find((job) => job.id === jobId);
    if (!existingJob) {
        throw new GithubManagedJobUnknownError(jobId);
    }

    const rawRecord = parsedJson as Record<string, unknown>;
    const rawJobs = rawRecord.jobs as Array<Record<string, unknown>>;
    const updatedJobs = rawJobs.map((entry) => {
        if (typeof entry.id === "string" && entry.id.trim() === jobId) {
            return { ...entry, enabled: update.enabled };
        }
        return entry;
    });

    const nextDocument = {
        ...rawRecord,
        jobs: updatedJobs
    };
    const serialized = `${JSON.stringify(nextDocument, null, 2)}\n`;
    atomicWriteSync(policyPath, serialized);

    // Independent post-write re-read to confirm the persisted state.
    const observedBytes = readFileSync(policyPath);
    const observedRevision = sha256Hex(observedBytes);
    const observedPolicy = parseSchedulerPolicyDocument(JSON.parse(observedBytes.toString("utf8")));
    const observedJob = observedPolicy.managedJobs.find((job) => job.id === jobId);
    if (!observedJob) {
        throw new GithubManagedJobPolicyError(`Managed job "${jobId}" disappeared after writing ${GITHUB_SCHEDULER_POLICY_SOURCE}.`);
    }

    return {
        jobId,
        workflowId: observedJob.workflowId,
        previous: existingJob.enabled,
        enabled: update.enabled,
        revision: observedRevision,
        observedEnabled: observedJob.enabled,
        confirmed: observedJob.enabled === update.enabled
    };
}
