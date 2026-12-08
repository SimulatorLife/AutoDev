import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { type GithubWorkflowDefinition } from "@simulatorlife/autodev-core";

import {
    GithubManagedJobConflictError,
    GithubManagedJobUnknownError,
    parseFixedCronIntervalMinutes,
    readGithubSchedulingPolicy,
    updateGithubManagedJobEnablement
} from "../../src/github/github-scheduler-policy.ts";

const SAMPLE_WORKFLOWS: readonly GithubWorkflowDefinition[] = [
    {
        id: "_scheduler.yml",
        name: "scheduler",
        path: ".github/workflows/_scheduler.yml",
        events: ["schedule", "workflow_dispatch"],
        schedules: ["*/15 * * * *"]
    },
    {
        id: "target-automerge.yml",
        name: "Target Auto-merge",
        path: ".github/workflows/target-automerge.yml",
        events: ["schedule", "workflow_dispatch"],
        schedules: ["*/15 * * * *"]
    },
    {
        id: "target-pr-janitor.yml",
        name: "Target PR Janitor",
        path: ".github/workflows/target-pr-janitor.yml",
        events: ["schedule", "workflow_dispatch"],
        schedules: ["0 * * * *"]
    },
    {
        id: "metrics-dashboard.yml",
        name: "AutoDev Metrics Dashboard",
        path: ".github/workflows/metrics-dashboard.yml",
        events: ["schedule", "workflow_dispatch"],
        schedules: ["17 * * * *"]
    }
];

function createTemporaryRepository(weights: unknown, workspaces: unknown): string {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-github-sched-"));
    mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(path.join(root, ".github", "workflows", "weights.json"), JSON.stringify(weights, null, 2));
    writeFileSync(path.join(root, "config", "workspaces.json"), JSON.stringify(workspaces, null, 2));
    return root;
}

test("parseFixedCronIntervalMinutes parses fixed intervals and returns null for complex crons", () => {
    assert.equal(parseFixedCronIntervalMinutes("*/15 * * * *"), 15);
    assert.equal(parseFixedCronIntervalMinutes("0 * * * *"), 60);
    assert.equal(parseFixedCronIntervalMinutes("17 * * * *"), 60);
    assert.equal(parseFixedCronIntervalMinutes("0 */6 * * *"), 360);
    assert.equal(parseFixedCronIntervalMinutes("0 3 * * *"), 1440);
    assert.equal(parseFixedCronIntervalMinutes("0 3 * * 1"), null);
    assert.equal(parseFixedCronIntervalMinutes("invalid"), null);
});

test("readGithubSchedulingPolicy distinguishes zero weight from missing policy and derives relative shares", () => {
    const root = createTemporaryRepository(
        {
            jobs: [
                {
                    id: "scheduler:plan-and-dispatch",
                    workflowId: "_scheduler.yml",
                    jobId: "plan-and-dispatch",
                    name: "Scheduled Prompt Dispatch",
                    description: "Dispatches scheduled prompts.",
                    enabled: true
                }
            ],
            agents: [
                { name: "mini-max", weight: 2, cadenceTicks: 1, category: ["code"], maxComplexity: 2 },
                { name: "claude", weight: 2, cadenceTicks: 2, category: ["code"], minComplexity: 2 },
                { name: "copilot", weight: 0, cadenceTicks: 4, category: ["code"] }
            ],
            prompts: [{ name: "dry", path: ".rulesync/commands/dry.md", category: "code", complexity: 2, weight: 1 }],
            repositories: [
                { workspaceId: "SimulatorLife/ZeroRepo", weight: 0 },
                { workspaceId: "SimulatorLife/LowRepo", weight: 0.2 },
                { workspaceId: "SimulatorLife/HighRepo", weight: 0.8 },
                { workspaceId: "SimulatorLife/DisabledRepo", weight: 1 }
            ]
        },
        {
            schema: "autodev-workspaces-v1",
            workspaces: [
                { id: "SimulatorLife/ZeroRepo", baseBranch: "main", enabled: true, agentRoles: null },
                { id: "SimulatorLife/MissingPolicyRepo", baseBranch: "main", enabled: true, agentRoles: null },
                { id: "SimulatorLife/LowRepo", baseBranch: "main", enabled: true, agentRoles: null },
                { id: "SimulatorLife/HighRepo", baseBranch: "main", enabled: true, agentRoles: null },
                { id: "SimulatorLife/DisabledRepo", baseBranch: "main", enabled: false, agentRoles: null }
            ]
        }
    );

    try {
        const policy = readGithubSchedulingPolicy(root, SAMPLE_WORKFLOWS);
        assert.equal(policy.status, "valid");
        assert.ok(policy.revision && /^[a-f0-9]{64}$/u.test(policy.revision));
        assert.equal(policy.sharedScheduler?.tickIntervalMinutes, 15);
        assert.equal(policy.sharedScheduler?.ticksPerDay, 96);
        assert.equal(policy.sharedScheduler?.selectionMode, "weighted_shared_tick");
        assert.equal(policy.managedJobs.length, 1);
        assert.equal(policy.managedJobs[0]?.id, "scheduler:plan-and-dispatch");
        assert.equal(policy.managedJobs[0]?.enabled, true);

        const byId = new Map(policy.repositories.map((entry) => [entry.workspaceId, entry]));

        const zero = byId.get("SimulatorLife/ZeroRepo")!;
        assert.equal(zero.weightStatus, "zero_weight");
        assert.equal(zero.weight, 0);
        assert.equal(zero.eligibility, "disabled_zero_weight");
        assert.equal(zero.relativeWeightShare, null);
        assert.equal(zero.derivedExpectedRunsPerDay, null);

        const missing = byId.get("SimulatorLife/MissingPolicyRepo")!;
        assert.equal(missing.weightStatus, "missing_policy");
        assert.equal(missing.weight, null);
        assert.equal(missing.eligibility, "missing_policy");
        assert.equal(missing.relativeWeightShare, null);
        assert.equal(missing.derivedExpectedRunsPerDay, null);

        const disabled = byId.get("SimulatorLife/DisabledRepo")!;
        assert.equal(disabled.workspaceEnabled, false);
        assert.equal(disabled.weightStatus, "configured");
        assert.equal(disabled.weight, 1);
        assert.equal(disabled.eligibility, "disabled_workspace");
        assert.equal(disabled.relativeWeightShare, null);

        const low = byId.get("SimulatorLife/LowRepo")!;
        const high = byId.get("SimulatorLife/HighRepo")!;
        assert.equal(low.eligibility, "eligible");
        assert.equal(high.eligibility, "eligible");
        assert.equal(low.relativeWeightShare, 0.2);
        assert.equal(high.relativeWeightShare, 0.8);
        assert.equal(low.derivedExpectedRunsPerDay, 19.2);
        assert.equal(high.derivedExpectedRunsPerDay, 76.8);
        assert.ok(high.applicableSchedules.some((item) => item.workflowId === "_scheduler.yml" && item.mode === "shared_weighted_tick"));
        assert.ok(
            high.applicableSchedules.some((item) => item.workflowId === "target-automerge.yml" && item.mode === "all_positive_weight_workspaces")
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("updateGithubManagedJobEnablement performs compare-and-swap and independent post-write re-read", () => {
    const root = createTemporaryRepository(
        {
            jobs: [
                {
                    id: "scheduler:plan-and-dispatch",
                    workflowId: "_scheduler.yml",
                    jobId: "plan-and-dispatch",
                    name: "Scheduled Prompt Dispatch",
                    enabled: true
                }
            ],
            agents: [{ name: "mini-max", weight: 1, cadenceTicks: 1, category: ["code"] }],
            prompts: [{ name: "dry", path: ".rulesync/commands/dry.md", category: "code", complexity: 1, weight: 1 }],
            repositories: [{ workspaceId: "SimulatorLife/AutoDev", weight: 1 }]
        },
        {
            schema: "autodev-workspaces-v1",
            workspaces: [{ id: "SimulatorLife/AutoDev", baseBranch: "main", enabled: true, agentRoles: null }]
        }
    );

    try {
        const before = readGithubSchedulingPolicy(root, SAMPLE_WORKFLOWS);
        assert.equal(before.status, "valid");
        const initialRevision = before.revision!;

        const result = updateGithubManagedJobEnablement(root, "scheduler:plan-and-dispatch", {
            enabled: false,
            expectedRevision: initialRevision
        });
        assert.equal(result.previous, true);
        assert.equal(result.enabled, false);
        assert.equal(result.observedEnabled, false);
        assert.equal(result.confirmed, true);
        assert.notEqual(result.revision, initialRevision);

        // Stale revision must be rejected with conflict.
        assert.throws(
            () =>
                updateGithubManagedJobEnablement(root, "scheduler:plan-and-dispatch", {
                    enabled: true,
                    expectedRevision: initialRevision
                }),
            GithubManagedJobConflictError
        );

        // Unknown job ID must be rejected.
        assert.throws(
            () =>
                updateGithubManagedJobEnablement(root, "nonexistent:job", {
                    enabled: false,
                    expectedRevision: result.revision
                }),
            GithubManagedJobUnknownError
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
