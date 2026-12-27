import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID,
    CONTROL_API_GITHUB_SCHEMA_ID,
    CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID,
    controlApiGithubManagedJobPatchRequestSchema,
    controlApiGithubManagedJobPatchResponseSchema,
    controlApiGithubResponseSchema,
    controlApiGithubWorkflowEnablementPatchRequestSchema,
    controlApiGithubWorkflowEnablementPatchResponseSchema
} from "../src/control-api/github.ts";

const REVISION = "a".repeat(64);

const WORKFLOW_ROW = {
    id: "_scheduler.yml",
    name: "Scheduler",
    path: ".github/workflows/_scheduler.yml",
    events: ["schedule", "workflow_dispatch"],
    schedules: ["*/15 * * * *"]
};

const OBSERVED_ROW = {
    ...WORKFLOW_ROW,
    actionsState: "active",
    actionsWorkflowId: 42,
    actionsHtmlUrl: "https://github.com/o/r/actions/workflows/_scheduler.yml",
    recentRunsCount: 1,
    lastRunStatus: "completed",
    lastRunConclusion: "success",
    lastRunCreatedAt: "2026-11-26T12:00:00Z",
    lastRunHtmlUrl: "https://github.com/o/r/actions/runs/7"
};

const RUN = {
    id: 7,
    name: "Scheduler",
    workflowId: 42,
    workflowPath: ".github/workflows/_scheduler.yml",
    headBranch: "main",
    headSha: "abc123",
    event: "schedule",
    status: "completed",
    conclusion: "success",
    htmlUrl: "https://github.com/o/r/actions/runs/7",
    createdAt: "2026-11-26T12:00:00Z",
    updatedAt: "2026-11-26T12:01:00Z",
    runAttempt: 1
};

const STATS = {
    totalRuns: 1,
    successfulRuns: 1,
    failedRuns: 0,
    inProgressRuns: 0,
    cancelledRuns: 0,
    successRate: 1
};

const CAPABILITIES = {
    workflowEnablement: {
        supported: true,
        available: false,
        reason: "AUTODEV_GITHUB_TOKEN is not configured."
    },
    managedJobEnablement: {
        supported: true,
        available: true,
        reason: null
    },
    dispatch: false,
    cancel: false,
    rerun: false,
    scheduleMutation: false,
    definitionEdits: false
};

const SCHEDULING = {
    status: "valid",
    source: ".github/workflows/weights.json",
    revision: REVISION,
    message: null,
    sharedScheduler: {
        workflowId: "_scheduler.yml",
        workflowPath: ".github/workflows/_scheduler.yml",
        schedules: ["*/15 * * * *"],
        tickIntervalMinutes: 15,
        ticksPerDay: 96,
        selectionMode: "weighted_shared_tick"
    },
    agents: [
        {
            name: "mini-max",
            weight: 5,
            cadenceTicks: 1,
            eligible: true,
            categories: ["code"]
        }
    ],
    repositories: [
        {
            workspaceId: "SimulatorLife/AutoDev",
            workspaceEnabled: true,
            weightStatus: "zero_weight",
            weight: 0,
            eligibility: "disabled_zero_weight",
            eligibilityReason: "Configured scheduler weight is 0.",
            relativeWeightShare: null,
            derivedExpectedRunsPerDay: null,
            applicableSchedules: []
        },
        {
            workspaceId: "SimulatorLife/RacingGame",
            workspaceEnabled: true,
            weightStatus: "configured",
            weight: 1,
            eligibility: "eligible",
            eligibilityReason: "Eligible for shared weighted scheduler selection.",
            relativeWeightShare: 1,
            derivedExpectedRunsPerDay: 96,
            applicableSchedules: [
                {
                    workflowId: "_scheduler.yml",
                    workflowName: "Scheduler",
                    cron: "*/15 * * * *",
                    mode: "shared_weighted_tick"
                }
            ]
        }
    ],
    managedJobs: [
        {
            id: "scheduler:plan-and-dispatch",
            workflowId: "_scheduler.yml",
            jobId: "plan-and-dispatch",
            name: "Scheduled Prompt Dispatch",
            description: "Plans and dispatches scheduled prompt runs.",
            enabled: true,
            source: ".github/workflows/weights.json",
            policyScope: "local_checkout"
        }
    ]
};

function unavailableResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        schema: CONTROL_API_GITHUB_SCHEMA_ID,
        source: ".github/workflows",
        readOnly: false,
        capabilities: CAPABILITIES,
        catalogStatus: "valid",
        totalWorkflows: 1,
        workflows: [WORKFLOW_ROW],
        runtimeFactsAvailable: false,
        runtimeStatus: "unavailable",
        runtimeMessage: "AUTODEV_GITHUB_TOKEN is not configured.",
        repository: null,
        stats: null,
        recentRuns: null,
        scheduling: SCHEDULING,
        ...overrides
    };
}

function observedResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return unavailableResponse({
        capabilities: {
            ...CAPABILITIES,
            workflowEnablement: { supported: true, available: true, reason: null }
        },
        workflows: [OBSERVED_ROW],
        runtimeFactsAvailable: true,
        runtimeStatus: "available",
        runtimeMessage: null,
        repository: "o/r",
        stats: STATS,
        recentRuns: [RUN],
        ...overrides
    });
}

function isAccepted(value: unknown): boolean {
    return controlApiGithubResponseSchema.safeParse(value).success;
}

test("the GitHub contract accepts both the observed and the unavailable read", () => {
    assert.equal(isAccepted(unavailableResponse()), true);
    assert.equal(isAccepted(observedResponse()), true);
    assert.equal(isAccepted(observedResponse({ recentRuns: [] })), true);
    assert.equal(isAccepted(observedResponse({ stats: { ...STATS, successRate: null } })), true);
    assert.equal(
        isAccepted(
            unavailableResponse({
                catalogStatus: "invalid",
                totalWorkflows: null,
                workflows: [],
                runtimeStatus: "invalid"
            })
        ),
        true
    );
    assert.equal(isAccepted(unavailableResponse({ workflows: [{ ...WORKFLOW_ROW, name: null }] })), true);
    assert.equal(
        isAccepted(
            unavailableResponse({
                scheduling: {
                    ...SCHEDULING,
                    status: "unavailable",
                    revision: null,
                    message: "weights.json is unreadable.",
                    sharedScheduler: null,
                    agents: [],
                    repositories: [],
                    managedJobs: []
                }
            })
        ),
        true
    );
});

test("the GitHub contract refuses a drifted envelope", () => {
    const refused: readonly [string, Record<string, unknown>][] = [
        ["legacy v1 schema", { schema: "autodev-control-github-v1" }],
        ["a non-string source", { source: 1 }],
        ["readOnly true", { readOnly: true }],
        ["a non-boolean readOnly", { readOnly: "false" }],
        ["dispatch advertised true", { capabilities: { ...CAPABILITIES, dispatch: true } }],
        ["an unknown catalog status", { catalogStatus: "partial" }],
        ["a string total", { totalWorkflows: "1" }],
        ["an unknown runtime status", { runtimeStatus: "degraded" }],
        ["a non-string runtime message", { runtimeMessage: 1 }],
        ["a non-string repository", { repository: 1 }],
        ["a runs field that is neither null nor a list", { recentRuns: "none" }],
        ["a workflows field that is not a list", { workflows: null }]
    ];
    for (const [label, overrides] of refused) {
        assert.equal(isAccepted(unavailableResponse(overrides)), false, label);
    }
    for (const field of ["runtimeFactsAvailable", "recentRuns", "stats", "capabilities", "scheduling"]) {
        const response = unavailableResponse();
        delete response[field];
        assert.equal(isAccepted(response), false, `missing ${field}`);
    }
});

test("the GitHub contract refuses unreadable run statistics", () => {
    assert.equal(isAccepted(observedResponse({ stats: {} })), false);
    for (const field of Object.keys(STATS)) {
        const stats: Record<string, unknown> = { ...STATS };
        delete stats[field];
        assert.equal(isAccepted(observedResponse({ stats })), false, `stats without ${field}`);
    }
    assert.equal(isAccepted(observedResponse({ stats: { ...STATS, totalRuns: "1" } })), false);
});

test("the GitHub contract refuses a workflow row the view cannot render", () => {
    for (const field of ["id", "name", "path", "events", "schedules"]) {
        const row: Record<string, unknown> = { ...WORKFLOW_ROW };
        delete row[field];
        assert.equal(isAccepted(unavailableResponse({ workflows: [row] })), false, `a row without ${field}`);
    }
    assert.equal(isAccepted(unavailableResponse({ workflows: [{ ...WORKFLOW_ROW, events: [1] }] })), false);
    assert.equal(
        isAccepted(
            unavailableResponse({
                workflows: [{ ...OBSERVED_ROW, actionsState: "paused" }]
            })
        ),
        false
    );
    assert.equal(
        isAccepted(
            unavailableResponse({
                workflows: [{ ...WORKFLOW_ROW, actionsWorkflowId: undefined }]
            })
        ),
        false
    );
});

test("the GitHub contract publishes every known workflow state and refuses the rest", () => {
    for (const state of ["active", "disabled_manually", "disabled_inactivity", "deleted"]) {
        assert.equal(isAccepted(unavailableResponse({ workflows: [{ ...OBSERVED_ROW, actionsState: state }] })), true, state);
    }
    assert.equal(isAccepted(unavailableResponse({ workflows: [{ ...OBSERVED_ROW, actionsState: "unknown" }] })), true);
    assert.equal(isAccepted(unavailableResponse({ workflows: [{ ...OBSERVED_ROW, actionsState: "unavailable" }] })), true);
    assert.equal(isAccepted(unavailableResponse({ workflows: [{ ...OBSERVED_ROW, actionsState: "paused" }] })), false);
});

test("the GitHub contract refuses a recent run the view cannot render", () => {
    assert.equal(isAccepted(observedResponse({ recentRuns: [{}] })), false);
    assert.equal(isAccepted(observedResponse({ recentRuns: [{ ...RUN, id: "7" }] })), false);
});

test("workflow and managed job enablement patch schemas enforce strict payloads", () => {
    assert.equal(
        controlApiGithubWorkflowEnablementPatchRequestSchema.safeParse({
            enabled: false,
            expectedState: "active"
        }).success,
        true
    );
    assert.equal(
        controlApiGithubWorkflowEnablementPatchRequestSchema.safeParse({
            enabled: false,
            expectedState: "active",
            ref: "main"
        }).success,
        false
    );
    assert.equal(
        controlApiGithubWorkflowEnablementPatchResponseSchema.safeParse({
            schema: CONTROL_API_GITHUB_WORKFLOW_ENABLEMENT_SCHEMA_ID,
            repository: "SimulatorLife/AutoDev",
            workflowId: "_scheduler.yml",
            actionsWorkflowId: 42,
            enabled: false,
            previousState: "active",
            observedState: "disabled_manually",
            confirmed: true,
            actor: "operator"
        }).success,
        true
    );

    assert.equal(
        controlApiGithubManagedJobPatchRequestSchema.safeParse({
            enabled: false,
            expectedRevision: REVISION
        }).success,
        true
    );
    assert.equal(
        controlApiGithubManagedJobPatchRequestSchema.safeParse({
            enabled: false,
            expectedRevision: "not-a-sha256"
        }).success,
        false
    );
    assert.equal(
        controlApiGithubManagedJobPatchRequestSchema.safeParse({
            enabled: false,
            expectedRevision: REVISION,
            weight: 2
        }).success,
        false
    );
    assert.equal(
        controlApiGithubManagedJobPatchResponseSchema.safeParse({
            schema: CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID,
            jobId: "scheduler:plan-and-dispatch",
            workflowId: "_scheduler.yml",
            enabled: false,
            previous: true,
            revision: "b".repeat(64),
            observedEnabled: false,
            confirmed: true,
            policyScope: "local_checkout",
            remoteApplied: false,
            actor: "operator"
        }).success,
        true
    );
    assert.equal(
        controlApiGithubManagedJobPatchResponseSchema.safeParse({
            schema: CONTROL_API_GITHUB_MANAGED_JOB_PATCH_SCHEMA_ID,
            jobId: "scheduler:plan-and-dispatch",
            workflowId: "_scheduler.yml",
            enabled: false,
            previous: true,
            revision: "b".repeat(64),
            observedEnabled: false,
            confirmed: true,
            policyScope: "local_checkout",
            remoteApplied: true,
            actor: "operator"
        }).success,
        false
    );
});
