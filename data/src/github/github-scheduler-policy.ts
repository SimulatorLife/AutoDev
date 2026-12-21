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
    isRecord,
    type WorkspaceEntry
} from "@simulatorlife/autodev-core";

import { ConfigRepository } from "../config/config-repository.ts";
import { WORKSPACE_CATALOG_SCHEMA, WORKSPACE_ID_PATTERN, type WorkspaceCatalog } from "../config/workspace-catalog.ts";
import { atomicWriteSync } from "../files/atomic-write.ts";

function sha256Hex(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

export const GITHUB_SCHEDULER_POLICY_SOURCE = ".github/workflows/weights.json" as const;
export const GITHUB_MANAGED_JOB_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/u;

const WEIGHT_SCALE = 1000;
const TASK_CATEGORIES = new Set(["code", "merging", "regressions"]);
const WORKFLOW_FILE_NAME_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/u;
const CRON_FIELD_SEPARATOR_PATTERN = /\s+/u;
const EVERY_N_MINUTES_PATTERN = /^\*\/(\d+)$/u;
const EVERY_N_HOURS_PATTERN = /^\*\/(\d+)$/u;
const FIXED_MINUTE_PATTERN = /^\d+$/u;
const FIXED_HOUR_PATTERN = /^\d+$/u;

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
    const parts = cron.trim().split(CRON_FIELD_SEPARATOR_PATTERN);
    if (parts.length !== 5) return null;
    const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
    if (dayOfMonth !== "*" || month !== "*" || dayOfWeek !== "*") return null;

    if (minute === "*" && hour === "*") return 1;

    const everyNMinutes = EVERY_N_MINUTES_PATTERN.exec(minute ?? "");
    if (everyNMinutes && hour === "*") {
        const interval = Number(everyNMinutes[1]);
        if (Number.isSafeInteger(interval) && interval >= 1 && interval <= 60 && 60 % interval === 0) {
            return interval;
        }
        return null;
    }

    const fixedMinute = FIXED_MINUTE_PATTERN.exec(minute ?? "");
    if (!fixedMinute) return null;
    const minuteNumber = Number(minute);
    if (!Number.isSafeInteger(minuteNumber) || minuteNumber < 0 || minuteNumber > 59) return null;

    if (hour === "*") return 60;

    const everyNHours = EVERY_N_HOURS_PATTERN.exec(hour ?? "");
    if (everyNHours) {
        const hours = Number(everyNHours[1]);
        if (Number.isSafeInteger(hours) && hours >= 1 && hours <= 24 && 24 % hours === 0) {
            return hours * 60;
        }
        return null;
    }

    const fixedHour = FIXED_HOUR_PATTERN.exec(hour ?? "");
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

function parseSchedulerAgents(raw: Record<string, unknown>): ParsedSchedulerAgent[] {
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
        if (typeof rawCadence !== "number" || !Number.isSafeInteger(rawCadence) || rawCadence <= 0) {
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
    return agents;
}

function parseSchedulerPrompts(raw: Record<string, unknown>): ParsedSchedulerPrompt[] {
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
    return prompts;
}

function parseRepositoryWeights(raw: Record<string, unknown>): Map<string, number> {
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
    return repositoryWeights;
}

/**
Read scheduled repository weights from the same GitHub Actions document as the workspace catalog.

The shared AutoDev checkout ships no consumer repository IDs. A policy host may
provide its private or organization-specific workspaces and schedule through
`AUTODEV_WORKSPACES_JSON`. The optional `scheduledRepositories` list uses the
same `workspaceId`/`weight` records as the local scheduler policy, and every
target must also occur in the document's `workspaces` list.
*/
export function parseGithubScheduledRepositoryWeights(environmentJson: string | undefined, catalog: WorkspaceCatalog): ReadonlyMap<string, number> {
    const configured = environmentJson?.trim();
    if (!configured) return new Map();

    let raw: unknown;
    try {
        raw = JSON.parse(configured) as unknown;
    } catch (error) {
        throw new GithubManagedJobPolicyError(`AUTODEV_WORKSPACES_JSON is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isRecord(raw) || raw.schema !== WORKSPACE_CATALOG_SCHEMA || !Array.isArray(raw.workspaces)) {
        throw new GithubManagedJobPolicyError("AUTODEV_WORKSPACES_JSON must be an autodev-workspaces-v1 document.");
    }

    const entries = raw.scheduledRepositories;
    if (entries === undefined) return new Map();
    if (!Array.isArray(entries)) {
        throw new GithubManagedJobPolicyError("AUTODEV_WORKSPACES_JSON.scheduledRepositories must be a JSON array.");
    }

    const repositoryWeights = new Map<string, number>();
    for (const [index, entry] of entries.entries()) {
        const field = `AUTODEV_WORKSPACES_JSON.scheduledRepositories[${index}]`;
        if (!isRecord(entry)) {
            throw new GithubManagedJobPolicyError(`${field} must be an object.`);
        }
        const workspaceId = typeof entry.workspaceId === "string" ? entry.workspaceId.trim() : "";
        if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
            throw new GithubManagedJobPolicyError(`${field}.workspaceId must use owner/name.`);
        }
        if (!catalog.workspaces.has(workspaceId)) {
            throw new GithubManagedJobPolicyError(`${field} references ${workspaceId}, which is not in AUTODEV_WORKSPACES_JSON.workspaces.`);
        }
        if (repositoryWeights.has(workspaceId)) {
            throw new GithubManagedJobPolicyError(`Duplicate scheduled repository: ${workspaceId}`);
        }
        const weight = parseFiniteNumber(entry.weight, `${field}.weight`);
        if (weight < 0) {
            throw new GithubManagedJobPolicyError(`${field}.weight must be non-negative.`);
        }
        repositoryWeights.set(workspaceId, weight);
    }
    return repositoryWeights;
}

/**
The managed job's description, or null when the policy declares none.
*/
function parseManagedJobDescription(value: unknown): string | null {
    if (typeof value !== "string") return null;
    return value.trim() || null;
}

/**
Validate one managed job entry of the policy document.
*/
function parseManagedJob(entry: Record<string, unknown>, index: number): ControlApiGithubManagedJob {
    const workflowId = typeof entry.workflowId === "string" ? entry.workflowId.trim() : "";
    if (!WORKFLOW_FILE_NAME_PATTERN.test(workflowId)) {
        throw new GithubManagedJobPolicyError(`jobs[${index}].workflowId must be a workflow filename.`);
    }
    const jobId = typeof entry.jobId === "string" ? entry.jobId.trim() : "";
    if (!jobId) {
        throw new GithubManagedJobPolicyError(`jobs[${index}].jobId is required.`);
    }
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name) {
        throw new GithubManagedJobPolicyError(`jobs[${index}].name is required.`);
    }
    if (typeof entry.enabled !== "boolean") {
        throw new GithubManagedJobPolicyError(`jobs[${index}].enabled must be a boolean.`);
    }
    return {
        id: typeof entry.id === "string" ? entry.id.trim() : "",
        workflowId,
        jobId,
        name,
        description: parseManagedJobDescription(entry.description),
        enabled: entry.enabled,
        source: GITHUB_SCHEDULER_POLICY_SOURCE,
        policyScope: "local_checkout"
    };
}

function parseManagedJobs(raw: Record<string, unknown>): ControlApiGithubManagedJob[] {
    const managedJobs: ControlApiGithubManagedJob[] = [];
    if (raw.jobs === undefined) return managedJobs;
    if (!Array.isArray(raw.jobs)) {
        throw new GithubManagedJobPolicyError(`${GITHUB_SCHEDULER_POLICY_SOURCE} jobs field must be an array when present.`);
    }
    const seenJobs = new Set<string>();
    for (const [index, entry] of raw.jobs.entries()) {
        if (!isRecord(entry)) throw new GithubManagedJobPolicyError(`jobs[${index}] must be an object.`);
        const id = typeof entry.id === "string" ? entry.id.trim() : "";
        if (!GITHUB_MANAGED_JOB_ID_PATTERN.test(id)) {
            throw new GithubManagedJobPolicyError(`jobs[${index}].id is invalid.`);
        }
        if (seenJobs.has(id)) {
            throw new GithubManagedJobPolicyError(`Duplicate managed job id: ${id}`);
        }
        seenJobs.add(id);
        managedJobs.push(parseManagedJob(entry, index));
    }
    return managedJobs;
}

function parseSchedulerPolicyDocument(raw: unknown): ParsedSchedulerPolicyDocument {
    if (!isRecord(raw)) {
        throw new GithubManagedJobPolicyError(`${GITHUB_SCHEDULER_POLICY_SOURCE} must be a JSON object.`);
    }

    return {
        agents: parseSchedulerAgents(raw),
        prompts: parseSchedulerPrompts(raw),
        repositoryWeights: parseRepositoryWeights(raw),
        managedJobs: parseManagedJobs(raw)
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

/**
The selection mode one workflow runs under, or null when the workflow is not
scheduled for this repository.
*/
function scheduleModeForWorkflow(input: {
    readonly workflowId: string;
    readonly isWorkspaceEnabled: boolean;
    readonly weightStatus: GithubRepositoryWeightStatus;
    readonly eligibility: GithubRepositoryScheduleEligibility;
}): ControlApiGithubApplicableSchedule["mode"] | null {
    if (input.workflowId === "_scheduler.yml") {
        return input.eligibility === "eligible" ? "shared_weighted_tick" : null;
    }
    if (input.workflowId === "target-automerge.yml") {
        if (input.weightStatus === "configured" && input.isWorkspaceEnabled) return "all_positive_weight_workspaces";
        return null;
    }
    if (input.workflowId === "target-pr-janitor.yml") {
        return input.isWorkspaceEnabled ? "all_enabled_workspaces" : null;
    }
    if (input.workflowId === "metrics-dashboard.yml") {
        return "all_registered_workspaces";
    }
    return null;
}

function buildApplicableSchedules(
    workflows: readonly GithubWorkflowDefinition[],
    isWorkspaceEnabled: boolean,
    weightStatus: GithubRepositoryWeightStatus,
    eligibility: GithubRepositoryScheduleEligibility
): readonly ControlApiGithubApplicableSchedule[] {
    const applicable: ControlApiGithubApplicableSchedule[] = [];
    for (const workflow of workflows) {
        if (workflow.schedules.length === 0) continue;
        const mode = scheduleModeForWorkflow({
            workflowId: workflow.id,
            isWorkspaceEnabled,
            weightStatus,
            eligibility
        });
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
/**
A run of zero slots, one per tick of the scheduling cycle.
*/
function zeroSlots(cycleTicks: number): number[] {
    return Array.from({ length: cycleTicks }, (_slot) => 0);
}

/**
The per-tick slot counts the shared weighted scheduler hands out: how many
slots each workspace takes on each tick, and how many slots exist in total.
*/
interface TickSlotCounts {
    readonly workspaceSlotsByTick: ReadonlyMap<string, number[]>;
    readonly totalSlotsByTick: readonly number[];
}

/**
The slots one workspace takes from one agent/prompt pair on one tick, or zero
when the pair does not apply to the workspace.
*/
function candidateSlotsForWorkspace(input: {
    readonly workspace: WorkspaceEntry;
    readonly agent: ParsedSchedulerAgent;
    readonly prompt: ParsedSchedulerPrompt;
    readonly repositoryWeights: ReadonlyMap<string, number>;
}): number {
    if (!input.workspace.enabled || !isGithubWorkspace(input.workspace)) return 0;
    const repositoryWeight = input.repositoryWeights.get(input.workspace.id);
    if (repositoryWeight === undefined || repositoryWeight <= 0) return 0;
    if (Array.isArray(input.workspace.agentRoles) && !input.workspace.agentRoles.includes(input.agent.name)) return 0;
    const candidateWeight = input.agent.weight * input.prompt.weight * repositoryWeight;
    if (!Number.isFinite(candidateWeight) || candidateWeight <= 0) return 0;
    return slotsForWeight(candidateWeight);
}

/**
Whether the agent/prompt pair runs on this tick at all.
*/
function isCandidatePairOnTick(input: {
    readonly agent: ParsedSchedulerAgent;
    readonly prompt: ParsedSchedulerPrompt;
    readonly runNumber: number;
}): boolean {
    const { agent, prompt, runNumber } = input;
    return (
        runNumber % agent.cadenceTicks === 0 &&
        agent.categories.includes(prompt.category) &&
        (agent.minComplexity === undefined || prompt.complexity >= agent.minComplexity) &&
        (agent.maxComplexity === undefined || prompt.complexity <= agent.maxComplexity)
    );
}

function countTickSlots(input: {
    readonly workspaces: readonly WorkspaceEntry[];
    readonly agents: readonly ParsedSchedulerAgent[];
    readonly prompts: readonly ParsedSchedulerPrompt[];
    readonly repositoryWeights: ReadonlyMap<string, number>;
    readonly cycleTicks: number;
}): TickSlotCounts {
    const workspaceSlotsByTick = new Map<string, number[]>();
    for (const workspace of input.workspaces) {
        workspaceSlotsByTick.set(workspace.id, zeroSlots(input.cycleTicks));
    }
    const totalSlotsByTick = zeroSlots(input.cycleTicks);

    for (let tickIndex = 0; tickIndex < input.cycleTicks; tickIndex += 1) {
        const runNumber = tickIndex + 1;
        for (const agent of input.agents) {
            for (const prompt of input.prompts) {
                if (!isCandidatePairOnTick({ agent, prompt, runNumber })) continue;
                for (const workspace of input.workspaces) {
                    const candidateSlots = candidateSlotsForWorkspace({
                        workspace,
                        agent,
                        prompt,
                        repositoryWeights: input.repositoryWeights
                    });
                    if (candidateSlots === 0) continue;
                    workspaceSlotsByTick.get(workspace.id)![tickIndex]! += candidateSlots;
                    totalSlotsByTick[tickIndex]! += candidateSlots;
                }
            }
        }
    }

    return { workspaceSlotsByTick, totalSlotsByTick };
}

/**
The weight status of one workspace: whether the policy configures it, and
whether that configuration gives it any weight.
*/
function resolveWeightStatus(
    workspaceId: string,
    repositoryWeights: ReadonlyMap<string, number>
): { readonly weightStatus: GithubRepositoryWeightStatus; readonly configuredWeight: number | null } {
    const hasPolicyEntry = repositoryWeights.has(workspaceId);
    if (!hasPolicyEntry) return { weightStatus: "missing_policy", configuredWeight: null };
    const configuredWeight = repositoryWeights.get(workspaceId)!;
    return {
        weightStatus: configuredWeight > 0 ? "configured" : "zero_weight",
        configuredWeight
    };
}

/**
Whether the workspace can be scheduled at all, and why.
*/
function resolveEligibility(input: {
    readonly isWorkspaceEnabled: boolean;
    readonly weightStatus: GithubRepositoryWeightStatus;
    readonly totalWorkspaceSlots: number;
}): { readonly eligibility: GithubRepositoryScheduleEligibility; readonly eligibilityReason: string } {
    if (!input.isWorkspaceEnabled) {
        return {
            eligibility: "disabled_workspace",
            eligibilityReason: "Workspace is disabled in config/workspaces.json."
        };
    }
    if (input.weightStatus === "missing_policy") {
        return {
            eligibility: "missing_policy",
            eligibilityReason: "No entry in .github/workflows/weights.json (unconfigured)."
        };
    }
    if (input.weightStatus === "zero_weight") {
        return {
            eligibility: "disabled_zero_weight",
            eligibilityReason: "Configured weight is 0 in .github/workflows/weights.json (disabled by policy)."
        };
    }
    if (input.totalWorkspaceSlots <= 0) {
        return {
            eligibility: "no_eligible_candidates",
            eligibilityReason: "No active agent and prompt pair matches this workspace's role scope."
        };
    }
    return {
        eligibility: "eligible",
        eligibilityReason: "Eligible for shared weighted scheduler selection."
    };
}

/**
The workspace's share of the scheduler's ticks, and the runs per day that
share implies.
*/
function resolveWeightShare(input: {
    readonly eligibility: GithubRepositoryScheduleEligibility;
    readonly activeTickCount: number;
    readonly tickSlots: readonly number[];
    readonly totalSlotsByTick: readonly number[];
    readonly cycleTicks: number;
    readonly ticksPerDay: number | null | undefined;
}): { readonly relativeWeightShare: number | null; readonly derivedExpectedRunsPerDay: number | null } {
    if (input.eligibility !== "eligible" || input.activeTickCount <= 0) {
        return { relativeWeightShare: null, derivedExpectedRunsPerDay: null };
    }
    let shareSumOverActiveTicks = 0;
    let shareSumOverAllTicks = 0;
    for (let tickIndex = 0; tickIndex < input.cycleTicks; tickIndex += 1) {
        const tickTotal = input.totalSlotsByTick[tickIndex]!;
        if (tickTotal <= 0) continue;
        const share = input.tickSlots[tickIndex]! / tickTotal;
        shareSumOverActiveTicks += share;
        shareSumOverAllTicks += share;
    }
    const relativeWeightShare = Number((shareSumOverActiveTicks / input.activeTickCount).toFixed(4));
    let derivedExpectedRunsPerDay: number | null = null;
    if (input.ticksPerDay !== null && input.ticksPerDay !== undefined) {
        derivedExpectedRunsPerDay = Number(((input.ticksPerDay / input.cycleTicks) * shareSumOverAllTicks).toFixed(2));
    }
    return { relativeWeightShare, derivedExpectedRunsPerDay };
}

/**
The schedule of one workspace: its weight, its eligibility and the workflows
that run for it.
*/
function buildRepositorySchedule(input: {
    readonly workspace: WorkspaceEntry;
    readonly workflows: readonly GithubWorkflowDefinition[];
    readonly repositoryWeights: ReadonlyMap<string, number>;
    readonly workspaceSlotsByTick: ReadonlyMap<string, number[]>;
    readonly totalSlotsByTick: readonly number[];
    readonly activeTickCount: number;
    readonly cycleTicks: number;
    readonly ticksPerDay: number | null | undefined;
}): ControlApiGithubRepositorySchedule {
    if (!isGithubWorkspace(input.workspace)) {
        return {
            workspaceId: input.workspace.id,
            workspaceEnabled: input.workspace.enabled,
            weightStatus: "missing_policy",
            weight: null,
            eligibility: "local_only",
            eligibilityReason: "Workspace is local-only and excluded from GitHub Actions scheduling.",
            relativeWeightShare: null,
            derivedExpectedRunsPerDay: null,
            applicableSchedules: []
        };
    }

    const { weightStatus, configuredWeight } = resolveWeightStatus(input.workspace.id, input.repositoryWeights);
    const tickSlots = input.workspaceSlotsByTick.get(input.workspace.id)!;
    const totalWorkspaceSlots = tickSlots.reduce((sum, value) => sum + value, 0);
    const { eligibility, eligibilityReason } = resolveEligibility({
        isWorkspaceEnabled: input.workspace.enabled,
        weightStatus,
        totalWorkspaceSlots
    });
    const { relativeWeightShare, derivedExpectedRunsPerDay } = resolveWeightShare({
        eligibility,
        activeTickCount: input.activeTickCount,
        tickSlots,
        totalSlotsByTick: input.totalSlotsByTick,
        cycleTicks: input.cycleTicks,
        ticksPerDay: input.ticksPerDay
    });
    const applicableSchedules = buildApplicableSchedules(input.workflows, input.workspace.enabled, weightStatus, eligibility);

    return {
        workspaceId: input.workspace.id,
        workspaceEnabled: input.workspace.enabled,
        weightStatus,
        weight: configuredWeight,
        eligibility,
        eligibilityReason,
        relativeWeightShare,
        derivedExpectedRunsPerDay,
        applicableSchedules
    };
}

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

    const { workspaceSlotsByTick, totalSlotsByTick } = countTickSlots({
        workspaces: workspaceCatalog.workspaces,
        agents: activeAgents,
        prompts: activePrompts,
        repositoryWeights: policy.repositoryWeights,
        cycleTicks
    });

    const activeTickCount = totalSlotsByTick.filter((total) => total > 0).length;
    const repositories: ControlApiGithubRepositorySchedule[] = workspaceCatalog.workspaces.map((workspace) =>
        buildRepositorySchedule({
            workspace,
            workflows,
            repositoryWeights: policy.repositoryWeights,
            workspaceSlotsByTick,
            totalSlotsByTick,
            activeTickCount,
            cycleTicks,
            ticksPerDay: sharedScheduler?.ticksPerDay
        })
    );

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
