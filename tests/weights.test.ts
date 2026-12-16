import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    GITHUB_SCHEDULER_POLICY_SOURCE,
    GithubWorkflowRepository,
    readGithubSchedulingPolicy,
    readWorkspaceCatalogFile
} from "@simulatorlife/autodev-data";

import { compareText } from "./support/ordering.ts";

/**
The scheduler weights have one owner: the policy reader that joins
".github/workflows/weights.json" with "config/workspaces.json" and the
parsed workflow definitions. These suites read that owner instead of
re-implementing its arithmetic, and they say which files they mean -- the
owner resolves both files through the consumer configuration, so a suite
that read "the" policy without saying so would be reading whatever the
machine running it happens to have configured.
*/
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const policyPath = path.join(repositoryRoot, ".github", "workflows", "weights.json");
const catalogPath = path.join(repositoryRoot, "config", "workspaces.json");

type SchedulerPolicyDocument = {
    readonly jobs?: ReadonlyArray<{ readonly id: string; readonly enabled: boolean }>;
    readonly agents?: ReadonlyArray<{ readonly name: string; readonly weight: number }>;
    readonly repositories?: ReadonlyArray<{ readonly workspaceId: string; readonly weight: number }>;
    readonly agentPools?: {
        readonly followUps?: {
            readonly default?: string;
            readonly agents?: ReadonlyArray<{ readonly name: string; readonly weight: number }>;
        };
    };
};

const shippedPolicy = JSON.parse(await readFile(policyPath, "utf8")) as SchedulerPolicyDocument;

/**
Read the scheduler policy of a checkout, with the consumer configuration
pinned to that checkout's own files.
*/
function readSchedulerPolicy(root: string) {
    const workflowCatalog = new GithubWorkflowRepository(root).readWorkflowCatalog();
    assert.equal(workflowCatalog.status, "valid", "the checkout under test must ship a readable workflow catalogue");
    const previous = {
        AUTODEV_WEIGHTS_FILE: process.env.AUTODEV_WEIGHTS_FILE,
        AUTODEV_WORKSPACES_FILE: process.env.AUTODEV_WORKSPACES_FILE,
        AUTODEV_CONFIG_DIR: process.env.AUTODEV_CONFIG_DIR
    };
    process.env.AUTODEV_WEIGHTS_FILE = path.join(root, ".github", "workflows", "weights.json");
    process.env.AUTODEV_WORKSPACES_FILE = path.join(root, "config", "workspaces.json");
    process.env.AUTODEV_CONFIG_DIR = path.join(root, "config");
    try {
        return readGithubSchedulingPolicy(root, workflowCatalog.workflows);
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

test("the shipped scheduler policy is accepted by the scheduler policy owner", () => {
    const policy = readSchedulerPolicy(repositoryRoot);
    assert.equal(policy.status, "valid");
    assert.equal(policy.message, null);
    assert.equal(policy.source, GITHUB_SCHEDULER_POLICY_SOURCE);
    assert.ok(policy.sharedScheduler, "the scheduler workflow is what makes the policy a shared weighted tick");
    assert.equal(policy.sharedScheduler.workflowId, "_scheduler.yml");
    assert.equal(policy.sharedScheduler.selectionMode, "weighted_shared_tick");
    assert.equal(policy.sharedScheduler.tickIntervalMinutes, 15);
    assert.equal(policy.sharedScheduler.ticksPerDay, 96);
    assert.deepEqual(policy.managedJobs.map((job) => job.id).sort(compareText), ["scheduler:plan-and-dispatch", "target-automerge:plan"]);
});

test("the shipped scheduler policy names every catalog workspace exactly once", () => {
    const catalog = readWorkspaceCatalogFile(catalogPath);
    assert.equal(catalog.status, "valid");
    const catalogIds = catalog.workspaces.map((workspace) => workspace.id);
    const scheduledIds = (shippedPolicy.repositories ?? []).map((entry) => entry.workspaceId);
    assert.equal(new Set(catalogIds).size, catalogIds.length, "the catalogue lists every workspace once");
    assert.equal(new Set(scheduledIds).size, scheduledIds.length, "the policy names every workspace once");
    assert.deepEqual(
        [...scheduledIds].sort(compareText),
        [...catalogIds].sort(compareText),
        "the policy and the catalogue must name the same workspaces"
    );
});

test("the shipped scheduler policy carries no duplicated workspace identity metadata", () => {
    const scheduledEntries = shippedPolicy.repositories ?? [];
    for (const entry of scheduledEntries) {
        assert.equal("name" in entry, false, entry.workspaceId);
        assert.equal("baseBranch" in entry, false, entry.workspaceId);
    }
});

test("the shipped scheduler policy declares the follow-up agent pool the merge-conflict workflow reads", () => {
    const pool = shippedPolicy.agentPools?.followUps;
    assert.ok(pool, "weights.json must declare the followUps agent pool");
    const poolAgents = pool.agents ?? [];
    assert.ok(poolAgents.length > 0, "the follow-up pool must offer at least one agent");
    const declaredAgents = new Set((shippedPolicy.agents ?? []).map((agent) => agent.name));
    for (const agent of poolAgents) {
        assert.ok(declaredAgents.has(agent.name), "follow-up agent " + agent.name + " must also be declared in agents");
    }
    assert.ok(
        poolAgents.some((agent) => agent.name === pool.default),
        "the pool's default agent must be one of the pool's agents"
    );
});

interface FixtureWorkspace {
    readonly id: string;
    readonly weight?: number;
    readonly enabled?: boolean;
    readonly kind?: "github" | "local";
}

/**
The scheduler fixture: one agent, one prompt, and workspaces that between
them cover every way the scheduler can treat a workspace.
*/
const FIXTURE_WORKSPACES: readonly FixtureWorkspace[] = [
    { id: "acme-org/app", weight: 0.003 },
    { id: "alice/app", weight: 0.001 },
    { id: "blocked/app", weight: 0.002, enabled: false },
    { id: "zero/app", weight: 0 },
    { id: "unlisted/app" },
    { id: "local/notes", kind: "local" }
];

async function writeSchedulerFixture(root: string, workspaces: readonly FixtureWorkspace[]): Promise<void> {
    await mkdir(path.join(root, ".github", "workflows"), { recursive: true });
    await mkdir(path.join(root, "config"), { recursive: true });
    await writeFile(
        path.join(root, ".github", "workflows", "weights.json"),
        JSON.stringify(
            {
                jobs: [
                    {
                        id: "scheduler:plan-and-dispatch",
                        workflowId: "_scheduler.yml",
                        jobId: "plan-and-dispatch",
                        name: "Weighted Prompt Planner",
                        enabled: true
                    }
                ],
                agents: [{ name: "codex", weight: 1, cadenceTicks: 1, category: ["code"] }],
                prompts: [{ name: "dry", path: ".rulesync/commands/dry.md", category: "code", complexity: 1, weight: 1 }],
                repositories: workspaces
                    .filter((workspace) => workspace.weight !== undefined)
                    .map((workspace) => ({ workspaceId: workspace.id, weight: workspace.weight as number }))
            },
            null,
            2
        ),
        "utf8"
    );
    await writeFile(
        path.join(root, ".github", "workflows", "_scheduler.yml"),
        ['name: "scheduler"', "on:", "  schedule:", '    - cron: "*/15 * * * *"', "  workflow_dispatch:", ""].join("\n"),
        "utf8"
    );
    await writeFile(
        path.join(root, "config", "workspaces.json"),
        JSON.stringify(
            {
                schema: "autodev-workspaces-v1",
                workspaces: workspaces.map((workspace) => ({
                    id: workspace.id,
                    baseBranch: "main",
                    enabled: workspace.enabled ?? true,
                    agentRoles: null,
                    ...(workspace.kind !== undefined && { kind: workspace.kind, visibility: workspace.kind === "local" ? "local" : "public" })
                }))
            },
            null,
            2
        ),
        "utf8"
    );
}

function scheduleSummary(entries: readonly { workspaceId: string; eligibility: string; relativeWeightShare: number | null }[]): string[] {
    return entries.map((entry) => entry.workspaceId + ":" + entry.eligibility + ":" + entry.relativeWeightShare).sort(compareText);
}

test("a workspace's scheduler share follows its configured weight", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-weights-"));
    try {
        await writeSchedulerFixture(root, FIXTURE_WORKSPACES);
        const policy = readSchedulerPolicy(root);
        assert.equal(policy.status, "valid", policy.message ?? "the fixture policy must be valid");
        const schedules = new Map(policy.repositories.map((entry) => [entry.workspaceId, entry]));

        // 0.003 and 0.001 are three slots and one slot of the scheduler's
        // thousand-slot scale, so the heavy workspace takes three quarters of
        // every shared tick and the light one takes the remaining quarter.
        assert.equal(schedules.get("acme-org/app")?.eligibility, "eligible");
        assert.equal(schedules.get("acme-org/app")?.weight, 0.003);
        assert.equal(schedules.get("acme-org/app")?.relativeWeightShare, 0.75);
        assert.equal(schedules.get("acme-org/app")?.derivedExpectedRunsPerDay, 72);
        assert.equal(schedules.get("alice/app")?.eligibility, "eligible");
        assert.equal(schedules.get("alice/app")?.weight, 0.001);
        assert.equal(schedules.get("alice/app")?.relativeWeightShare, 0.25);
        assert.equal(schedules.get("alice/app")?.derivedExpectedRunsPerDay, 24);

        // Only an eligible workspace is scheduled, and only it carries the
        // shared weighted tick.
        assert.deepEqual(
            schedules.get("acme-org/app")?.applicableSchedules.map((entry) => entry.workflowId),
            ["_scheduler.yml"]
        );
        assert.equal(schedules.get("acme-org/app")?.applicableSchedules[0]?.mode, "shared_weighted_tick");
        assert.deepEqual(schedules.get("blocked/app")?.applicableSchedules, []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("a workspace the scheduler cannot run reports why instead of a share", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-weights-"));
    try {
        await writeSchedulerFixture(root, FIXTURE_WORKSPACES);
        const policy = readSchedulerPolicy(root);
        assert.equal(policy.status, "valid", policy.message ?? "the fixture policy must be valid");
        const schedules = new Map(policy.repositories.map((entry) => [entry.workspaceId, entry]));

        assert.equal(schedules.get("blocked/app")?.eligibility, "disabled_workspace");
        assert.equal(schedules.get("blocked/app")?.weightStatus, "configured");
        assert.equal(schedules.get("zero/app")?.eligibility, "disabled_zero_weight");
        assert.equal(schedules.get("zero/app")?.weightStatus, "zero_weight");
        assert.equal(schedules.get("unlisted/app")?.eligibility, "missing_policy");
        assert.equal(schedules.get("unlisted/app")?.weightStatus, "missing_policy");
        assert.equal(schedules.get("local/notes")?.eligibility, "local_only");
        for (const workspaceId of ["blocked/app", "zero/app", "unlisted/app", "local/notes"]) {
            assert.equal(schedules.get(workspaceId)?.relativeWeightShare, null, workspaceId);
            assert.equal(schedules.get(workspaceId)?.derivedExpectedRunsPerDay, null, workspaceId);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("the scheduler's weighted outcome does not depend on the order the catalog lists workspaces in", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "autodev-weights-"));
    try {
        await writeSchedulerFixture(root, FIXTURE_WORKSPACES);
        const listed = readSchedulerPolicy(root);
        await writeSchedulerFixture(root, [...FIXTURE_WORKSPACES].reverse());
        const reversed = readSchedulerPolicy(root);
        assert.equal(listed.status, "valid", listed.message ?? "the fixture policy must be valid");
        assert.equal(reversed.status, "valid", reversed.message ?? "the fixture policy must be valid");
        assert.deepEqual(scheduleSummary(reversed.repositories), scheduleSummary(listed.repositories));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
