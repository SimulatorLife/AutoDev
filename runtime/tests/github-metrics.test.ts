import assert from "node:assert/strict";
import test from "node:test";

import { agentFromPull, collectMetrics, type CollectMetricsOptions, type PullSummary } from "../src/telemetry/github-metrics.ts";

test("GitHub metrics bound independent reads and preserve aggregation order", async () => {
    const repositories = ["owner/repo-a", "owner/repo-b", "owner/repo-c"];
    const workflowAgents: Readonly<Record<string, string>> = {
        "claude-invoke.yml": "claude",
        "gemini-invoke.yml": "gemini",
        "qwen-invoke.yml": "qwen",
        "minimax-invoke.yml": "mini-max",
        "minimax-codex-invoke.yml": "mini-max-codex"
    };
    let active = 0;
    let peak = 0;
    let reads = 0;
    const withRead = async <T>(result: T): Promise<T> => {
        active += 1;
        peak = Math.max(peak, active);
        reads += 1;
        try {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return result;
        } finally {
            active -= 1;
        }
    };
    const github: CollectMetricsOptions["github"] = {
        paginate: async <T>(_method: unknown, _parameters: Record<string, unknown>) => {
            const repository = repositories[0];
            return (await withRead([
                {
                    conclusion: "success",
                    status: "completed",
                    display_title: `Run for ${repository}`
                }
            ])) as T[];
        },
        rest: {
            actions: { listWorkflowRuns: {} },
            pulls: {
                list: async (parameters) => {
                    const fullName = `${parameters.owner}/${parameters.repo}`;
                    const index = repositories.indexOf(fullName);
                    const createdAt = new Date(Date.now() - index * 1000).toISOString();
                    const pull: PullSummary = {
                        number: index + 1,
                        title: `Codex: ${fullName}`,
                        html_url: `https://github.com/${fullName}/pull/${index + 1}`,
                        state: "open",
                        created_at: createdAt,
                        labels: [{ name: "codex" }],
                        head: { ref: "codex/feature" }
                    };
                    return withRead({ data: [pull] });
                }
            }
        }
    };
    const workflowCalls: string[] = [];
    const originalPaginate = github.paginate;
    github.paginate = async <T>(method: unknown, parameters: Record<string, unknown>) => {
        workflowCalls.push(String(parameters.workflow_id));
        return originalPaginate<T>(method, parameters);
    };

    const metrics = await collectMetrics({
        github,
        owner: "owner",
        autoDevRepo: "AutoDev",
        repositories,
        lookbackDays: 90,
        generatedAt: "2026-10-09T12:00:00.000Z"
    });

    assert.equal(peak, 4, "two workflow and two repository reads overlap");
    assert.equal(reads, 8);
    assert.deepEqual(workflowCalls, Object.keys(workflowAgents));
    assert.equal(metrics.totals.agentInvokes, 5);
    assert.equal(metrics.totals.agentInvokesSucceeded, 5);
    assert.equal(metrics.totals.agentPrsRaised, 3);
    assert.equal(metrics.perRepository[repositories[0]!]!.agentInvokes.total, 5);
    assert.deepEqual(
        metrics.recentPrs.map(({ repository }) => repository),
        repositories
    );
});

test("GitHub metric collection drains independent reads before propagating an error", async () => {
    let completedRepositoryReads = 0;
    const github: CollectMetricsOptions["github"] = {
        paginate: async () => {
            throw new Error("workflow read failed");
        },
        rest: {
            actions: { listWorkflowRuns: {} },
            pulls: {
                list: async () => {
                    await new Promise<void>((resolve) => {
                        setTimeout(resolve, 5);
                    });
                    completedRepositoryReads += 1;
                    return { data: [] };
                }
            }
        }
    };

    await assert.rejects(
        collectMetrics({
            github,
            owner: "owner",
            autoDevRepo: "AutoDev",
            repositories: ["owner/repo-a", "owner/repo-b", "owner/repo-c"],
            lookbackDays: 90,
            generatedAt: "2026-10-09T12:00:00.000Z"
        }),
        /workflow read failed/u
    );

    assert.equal(completedRepositoryReads, 3);
});

test("agentFromPull picks the first recognized normalized label and falls back to branch, title, or empty", () => {
    assert.equal(
        agentFromPull({
            labels: [{ name: "triage" }, { name: "  Claude  " }, { name: "codex" }],
            head: { ref: "gemini/feature" },
            title: "Agent: ignored when label matches"
        }),
        "claude"
    );
    assert.equal(
        agentFromPull({
            labels: [{ name: "enhancement" }],
            head: { ref: "Mini-Max/fix-issue" },
            title: "Agent: ignored when branch matches"
        }),
        "mini-max"
    );
    assert.equal(
        agentFromPull({
            labels: [{ name: "bug" }],
            head: { ref: "feature/non-agent" },
            title: "Agent: fallback title"
        }),
        "unknown"
    );
    assert.equal(
        agentFromPull({
            head: { ref: "feature/non-agent" },
            title: "Regular pull request"
        }),
        ""
    );
});

test("GitHub metrics apply the lookback cutoff inclusively and ignore invalid timestamps", async (t) => {
    const now = new Date("2026-10-09T12:00:00.000Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    const lookbackDays = 90;
    const cutoff = now.getTime() - lookbackDays * 24 * 60 * 60 * 1000;
    const atCutoff = new Date(cutoff).toISOString();
    const beforeCutoff = new Date(cutoff - 1).toISOString();
    const pull = (number: number, overrides: Partial<PullSummary>): PullSummary => ({
        number,
        title: `Plain pull request ${number}`,
        html_url: `https://github.com/owner/repo-a/pull/${number}`,
        state: "open",
        created_at: beforeCutoff,
        labels: [],
        ...overrides
    });
    const pulls: PullSummary[] = [
        pull(1, { title: "Codex: raised exactly at the cutoff", created_at: atCutoff, labels: [{ name: "codex" }], head: { ref: "codex/feature" } }),
        pull(2, { title: "Codex: raised before the cutoff", created_at: beforeCutoff, labels: [{ name: "codex" }], head: { ref: "codex/feature" } }),
        pull(3, {
            title: "Codex: raised with an invalid timestamp",
            created_at: "not-a-timestamp",
            labels: [{ name: "codex" }],
            head: { ref: "codex/feature" }
        }),
        pull(4, { state: "closed", closed_at: atCutoff, labels: [{ name: "autodev-stale-closed" }] }),
        pull(5, { state: "closed", closed_at: beforeCutoff, labels: [{ name: "autodev-stale-closed" }] }),
        pull(6, { state: "closed", closed_at: "not-a-timestamp", labels: [{ name: "autodev-stale-closed" }] })
    ];
    const github: CollectMetricsOptions["github"] = {
        paginate: async <T>() => [] as T[],
        rest: {
            actions: { listWorkflowRuns: {} },
            pulls: { list: async () => ({ data: pulls }) }
        }
    };

    const metrics = await collectMetrics({
        github,
        owner: "owner",
        autoDevRepo: "AutoDev",
        repositories: ["owner/repo-a"],
        lookbackDays,
        generatedAt: "2026-10-09T12:00:00.000Z"
    });

    assert.equal(metrics.totals.agentPrsRaised, 1, "a pull created exactly at the cutoff counts as raised");
    assert.equal(metrics.totals.staleEmptyPrsClosed, 1, "a pull closed exactly at the cutoff counts as stale-closed");
    assert.deepEqual(
        metrics.recentPrs.map(({ number, createdAt }) => ({ number, createdAt })),
        [{ number: 1, createdAt: atCutoff }],
        "only the pull created at or after the cutoff is reported, invalid timestamps are not"
    );
});
