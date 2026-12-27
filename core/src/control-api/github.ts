/**
The Control API GitHub contract, as one schema.

The Runtime produces this response and the Console reads it. One schema,
owned here, is the only statement of the contract -- the producer names its
schema id, the reader validates against it, and the types are read out of it.
*/
import { z } from "zod";

import { GITHUB_WORKFLOW_STATES, githubWorkflowMutableStateSchema, githubWorkflowStateSchema } from "../github/workflow-state.ts";
import { controlApiRevisionSchema } from "./shared.ts";

/**
The contract revision the Runtime and the Console must agree on.
*/
export const CONTROL_API_GITHUB_SCHEMA_ID = "autodev-control-github-v2" as const;
export const CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID = "autodev-control-github-workflow-enablement-v1" as const;
export const CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID = "autodev-control-github-managed-job-patch-v1" as const;

/**
The state a workflow row carries: a state the GitHub Actions API reports,
"unknown" when GitHub reported something outside that vocabulary, and
"unavailable" when the runtime facts could not be loaded at all.
*/
export const controlApiGithubWorkflowStateSchema = z.enum([...GITHUB_WORKFLOW_STATES, "unknown", "unavailable"]);

export const controlApiGithubWriteCapabilitySchema = z
    .object({
        supported: z.boolean(),
        available: z.boolean(),
        reason: z.string().nullable()
    })
    .readonly();

export const controlApiGithubCapabilitiesSchema = z
    .object({
        workflowEnablement: controlApiGithubWriteCapabilitySchema,
        managedJobEnablement: controlApiGithubWriteCapabilitySchema,
        dispatch: z.literal(false),
        cancel: z.literal(false),
        rerun: z.literal(false),
        scheduleMutation: z.literal(false),
        definitionEdits: z.literal(false)
    })
    .readonly();

/**
Aggregated statistics computed strictly over the returned bounded/time-filtered
recent run sample.
*/
export const controlApiGithubRunStatsSchema = z
    .object({
        totalRuns: z.number(),
        successfulRuns: z.number(),
        failedRuns: z.number(),
        inProgressRuns: z.number(),
        cancelledRuns: z.number(),
        successRate: z.number().nullable()
    })
    .readonly();

/**
One workflow definition row, with its optional observed Actions state.
*/
export const controlApiGithubWorkflowRowSchema = z
    .object({
        /**
    Stable identifier: the workflow file name, e.g. "_scheduler.yml".
    */
        id: z.string(),
        /**
    Declared `name:` field; null when the workflow has no explicit name.
    */
        name: z.string().nullable(),
        /**
    Repository-relative path, e.g. ".github/workflows/_scheduler.yml".
    */
        path: z.string(),
        /**
    Sorted, de-duplicated trigger event keys observed under `on:`.
    */
        events: z.array(z.string()).readonly(),
        /**
    Sorted, de-duplicated cron expressions observed under `on.schedule`.
    */
        schedules: z.array(z.string()).readonly(),
        /**
    Observed GitHub Actions workflow state; "unavailable" when runtime facts
    could not be loaded.
    */
        actionsState: controlApiGithubWorkflowStateSchema.exactOptional(),
        actionsWorkflowId: z.number().nullable().exactOptional(),
        actionsHtmlUrl: z.string().nullable().exactOptional(),
        recentRunsCount: z.number().nullable().exactOptional(),
        lastRunStatus: z.string().nullable().exactOptional(),
        lastRunConclusion: z.string().nullable().exactOptional(),
        lastRunCreatedAt: z.string().nullable().exactOptional(),
        lastRunHtmlUrl: z.string().nullable().exactOptional()
    })
    .readonly();

/**
One observed GitHub Actions workflow run from the bounded recent sample.
*/
export const controlApiGithubWorkflowRunSchema = z
    .object({
        id: z.number(),
        name: z.string().nullable(),
        workflowId: z.number(),
        workflowPath: z.string(),
        headBranch: z.string().nullable(),
        headSha: z.string(),
        event: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
        htmlUrl: z.string(),
        createdAt: z.string(),
        updatedAt: z.string(),
        runAttempt: z.number()
    })
    .readonly();

export const controlApiGithubSharedSchedulerSchema = z
    .object({
        workflowId: z.string(),
        workflowPath: z.string(),
        schedules: z.array(z.string()).readonly(),
        /**
    Minutes between shared ticks when the scheduler workflow declares a single
    fixed-interval cron expression (for example every 15 minutes); null when
    absent or not a fixed interval.
    */
        tickIntervalMinutes: z.number().positive().nullable(),
        /**
    Shared scheduler ticks per day derived from `tickIntervalMinutes`; null
    when `tickIntervalMinutes` is null.
    */
        ticksPerDay: z.number().positive().nullable(),
        selectionMode: z.literal("weighted_shared_tick")
    })
    .readonly();

export const controlApiGithubAgentCadenceSchema = z
    .object({
        name: z.string(),
        weight: z.number(),
        cadenceTicks: z.number().int().positive(),
        eligible: z.boolean(),
        categories: z.array(z.string()).readonly()
    })
    .readonly();

export const controlApiGithubApplicableScheduleSchema = z
    .object({
        workflowId: z.string(),
        workflowName: z.string().nullable(),
        cron: z.string(),
        mode: z.enum(["shared_weighted_tick", "all_positive_weight_workspaces", "all_enabled_workspaces", "all_registered_workspaces"])
    })
    .readonly();

export const controlApiGithubRepositoryScheduleSchema = z
    .object({
        workspaceId: z.string(),
        workspaceEnabled: z.boolean(),
        weightStatus: z.enum(["configured", "zero_weight", "missing_policy"]),
        /**
    Configured scheduler weight from `.github/workflows/weights.json`.
    `0` (or non-positive) when explicitly configured as disabled; `null` when
    the workspace has no entry in `weights.json`.
    */
        weight: z.number().nullable(),
        eligibility: z.enum(["eligible", "disabled_workspace", "disabled_zero_weight", "missing_policy", "no_eligible_candidates", "local_only"]),
        eligibilityReason: z.string(),
        /**
    Relative weighted selection share across eligible repositories on active
    shared scheduler ticks (0..1); null when ineligible.
    */
        relativeWeightShare: z.number().min(0).max(1).nullable(),
        /**
    Derived expected scheduler selections per day based on the shared tick
    interval, active agent cadences, and weighted candidate slots. Clearly
    derived rather than a fixed per-repository cron interval; null when
    ineligible or tick interval is not a fixed cadence.
    */
        derivedExpectedRunsPerDay: z.number().min(0).nullable(),
        applicableSchedules: z.array(controlApiGithubApplicableScheduleSchema).readonly()
    })
    .readonly();

export const controlApiGithubManagedJobSchema = z
    .object({
        id: z.string(),
        workflowId: z.string(),
        jobId: z.string(),
        name: z.string(),
        description: z.string().nullable(),
        enabled: z.boolean(),
        source: z.literal(".github/workflows/weights.json"),
        /**
    Explicitly states that `.github/workflows/weights.json` is edited in the
    local repository checkout and is NOT automatically applied to GitHub-hosted
    runs until committed and pushed.
    */
        policyScope: z.literal("local_checkout")
    })
    .readonly();

export const controlApiGithubSchedulingPolicySchema = z
    .object({
        status: z.enum(["valid", "invalid", "unavailable"]),
        source: z.literal(".github/workflows/weights.json"),
        revision: controlApiRevisionSchema.nullable(),
        message: z.string().nullable(),
        sharedScheduler: controlApiGithubSharedSchedulerSchema.nullable(),
        agents: z.array(controlApiGithubAgentCadenceSchema).readonly(),
        repositories: z.array(controlApiGithubRepositoryScheduleSchema).readonly(),
        managedJobs: z.array(controlApiGithubManagedJobSchema).readonly()
    })
    .readonly();

/**
The whole `get-github-workflows` response.
*/
export const controlApiGithubResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_GITHUB_SCHEMA_ID),
        source: z.string(),
        readOnly: z.literal(false),
        capabilities: controlApiGithubCapabilitiesSchema,
        catalogStatus: z.enum(["valid", "invalid", "unavailable"]),
        totalWorkflows: z.number().nullable(),
        workflows: z.array(controlApiGithubWorkflowRowSchema).readonly(),
        runtimeFactsAvailable: z.boolean(),
        runtimeStatus: z.enum(["available", "unavailable", "invalid"]),
        runtimeMessage: z.string().nullable(),
        repository: z.string().nullable(),
        stats: controlApiGithubRunStatsSchema.nullable(),
        /**
    The runs the Actions API returned for the workflows on this page.

    Null when the Actions read did not happen; an empty list beside an
    available read is a measured zero and stays a list.
    */
        recentRuns: z.array(controlApiGithubWorkflowRunSchema).readonly().nullable(),
        scheduling: controlApiGithubSchedulingPolicySchema
    })
    .readonly();

/**
The `update-github-workflow-enablement` request body.
*/
export const controlApiGithubWorkflowEnablementPatchRequestSchema = z
    .object({
        enabled: z.boolean(),
        expectedState: githubWorkflowMutableStateSchema
    })
    .strict()
    .readonly();

/**
Request body of the canonical `update-github-workflow-enablement` operation.

The workflow identity travels in the body rather than in the URL so that one
operation owns one request contract: the Console, the CLI and the MCP tool
all send the same fields, and the Runtime never has to re-derive an
identifier from a route.
*/
export const controlApiGithubWorkflowEnablementUpdateOptionsSchema = z
    .object({
        workflowId: z.string().trim().min(1),
        enabled: z.boolean(),
        expectedState: githubWorkflowMutableStateSchema
    })
    .strict();

/**
The `update-github-workflow-enablement` response body.
*/
export const controlApiGithubWorkflowEnablementPatchResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID),
        repository: z.string(),
        workflowId: z.string(),
        actionsWorkflowId: z.number(),
        enabled: z.boolean(),
        previousState: githubWorkflowMutableStateSchema,
        observedState: githubWorkflowStateSchema,
        confirmed: z.boolean(),
        actor: z.string().min(1)
    })
    .readonly();

/**
The `update-github-managed-job-enablement` request body.
*/
export const controlApiGithubManagedJobPatchRequestSchema = z
    .object({
        enabled: z.boolean(),
        expectedRevision: controlApiRevisionSchema
    })
    .strict()
    .readonly();

/**
Request body of the canonical `update-github-managed-job-enablement`
operation. The managed job identity travels in the body for the same reason
as the workflow identity: one operation owns one request contract.
*/
export const controlApiGithubManagedJobUpdateOptionsSchema = z
    .object({
        jobId: z.string().trim().min(1),
        enabled: z.boolean(),
        expectedRevision: controlApiRevisionSchema
    })
    .strict();

/**
The `update-github-managed-job-enablement` response body.
*/
export const controlApiGithubManagedJobPatchResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID),
        jobId: z.string(),
        workflowId: z.string(),
        enabled: z.boolean(),
        previous: z.boolean(),
        revision: controlApiRevisionSchema,
        observedEnabled: z.boolean(),
        confirmed: z.boolean(),
        policyScope: z.literal("local_checkout"),
        remoteApplied: z.literal(false),
        actor: z.string().min(1)
    })
    .readonly();

export type ControlApiGithubWriteCapability = z.infer<typeof controlApiGithubWriteCapabilitySchema>;
export type ControlApiGithubCapabilities = z.infer<typeof controlApiGithubCapabilitiesSchema>;
export type ControlApiGithubRunStats = z.infer<typeof controlApiGithubRunStatsSchema>;
export type ControlApiGithubWorkflowRow = z.infer<typeof controlApiGithubWorkflowRowSchema>;
export type ControlApiGithubWorkflowRun = z.infer<typeof controlApiGithubWorkflowRunSchema>;
export type ControlApiGithubSharedScheduler = z.infer<typeof controlApiGithubSharedSchedulerSchema>;
export type ControlApiGithubAgentCadence = z.infer<typeof controlApiGithubAgentCadenceSchema>;
export type ControlApiGithubApplicableSchedule = z.infer<typeof controlApiGithubApplicableScheduleSchema>;
export type ControlApiGithubRepositorySchedule = z.infer<typeof controlApiGithubRepositoryScheduleSchema>;
export type ControlApiGithubManagedJob = z.infer<typeof controlApiGithubManagedJobSchema>;
export type ControlApiGithubSchedulingPolicy = z.infer<typeof controlApiGithubSchedulingPolicySchema>;
export type ControlApiGithubResponse = z.infer<typeof controlApiGithubResponseSchema>;
export type ControlApiGithubWorkflowEnablementPatchRequest = z.infer<typeof controlApiGithubWorkflowEnablementPatchRequestSchema>;
export type ControlApiGithubWorkflowEnablementPatchResponse = z.infer<typeof controlApiGithubWorkflowEnablementPatchResponseSchema>;
export type ControlApiGithubWorkflowEnablementUpdateOptions = z.infer<typeof controlApiGithubWorkflowEnablementUpdateOptionsSchema>;
export type ControlApiGithubManagedJobPatchRequest = z.infer<typeof controlApiGithubManagedJobPatchRequestSchema>;
export type ControlApiGithubManagedJobPatchResponse = z.infer<typeof controlApiGithubManagedJobPatchResponseSchema>;
export type ControlApiGithubManagedJobUpdateOptions = z.infer<typeof controlApiGithubManagedJobUpdateOptionsSchema>;
