import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AGENT_METHODS, AgentApp, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { identifyProject } from "@simulatorlife/autodev-data/workspaces";

import type { AcpProviderLaunchSpec } from "../src/acp/provider-profiles.ts";
import { ensureLocalAdmission } from "../src/mcp/gateway-admission.ts";
import { createRouterWorkspaceGitCommitObserver } from "../src/router/git-commit-observation.ts";
import {
    flushTelemetryMetrics,
    getFinishedSpans,
    METRIC_GIT_COMMITS,
    observeRouterWorkspaceGitCommits,
    resetTelemetryExporter,
    setTelemetryExporter,
    setTelemetryMetricExporterForTest
} from "../src/router/telemetry.ts";
import { gitCommitIdentity, gitCommitIdentityEnvironment } from "../src/shared/git-commit-identity.ts";
import { type GitCommitRecordOutcome, MAX_COMMIT_RECORD_AGE_MS, type RecordGitCommit } from "../src/telemetry/git-change-metrics.ts";
import { resetGitCommitClaimsForTest } from "../src/telemetry/git-commit-claims.ts";
import { createWorkspaceCommitObserver, gitCommitObservationToRecordOptions } from "../src/telemetry/workspace-commit-observer.ts";
import { XACPX_TURN_OBSERVATION } from "../src/xacpx/http.ts";
import { XacpxSessionManager } from "../src/xacpx/manager.ts";
import { acpAdapterSessionConfig } from "./support/acp-session-config.ts";
import { createSeededRoutingPolicy } from "./support/xacpx-ipc.ts";

type RunGit = NonNullable<Parameters<typeof createWorkspaceCommitObserver>[0]["runGit"]>;

const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
setTelemetryMetricExporterForTest(metricExporter);
setTelemetryExporter(new InMemorySpanExporter());

function execGit(root: string, arguments_: readonly string[], options: { readonly env?: NodeJS.ProcessEnv } = {}): string {
    const environment: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(environment)) {
        if (key.startsWith("GIT_")) delete environment[key];
    }
    const overrides = Object.entries(options.env ?? {});
    for (const [key, value] of overrides) {
        if (value === undefined) delete environment[key];
        else environment[key] = value;
    }
    return execFileSync("git", ["-C", root, ...arguments_], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: environment
    }).trim();
}

async function withGitRepository<T>(body: (root: string) => Promise<T>): Promise<T> {
    const root = await mkdtemp(join(tmpdir(), "autodev-workspace-observer-"));
    try {
        execGit(root, ["init", "-q", "-b", "main", "--template="]);
        execGit(root, ["config", "user.email", "test@example.com"]);
        execGit(root, ["config", "user.name", "Test"]);
        return await body(root);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

function realRunGit(root: string): RunGit {
    return async (repositoryRoot, arguments_) => {
        // git resolves the repository it is asked about, so the observer's
        // repository root and the workspace directory it was given can be the
        // same directory under two names (`/var` and `/private/var` on macOS).
        // The double rejects a *different* directory, not a differently spelled
        // one.
        if (realpathSync(repositoryRoot) !== realpathSync(root)) {
            return { exitCode: -1, stdout: "" };
        }
        try {
            const stdout = execGit(root, arguments_);
            return { exitCode: 0, stdout };
        } catch (error) {
            const code = typeof error === "object" && error !== null && "status" in error ? (error as { status?: unknown }).status : undefined;
            return {
                exitCode: typeof code === "number" ? code : -1,
                stdout: ""
            };
        }
    };
}

test("constructor rejects a workspace key that is not source-confirmed", () => {
    // The metric path is opaque: a path, URL, or reserved word would
    // contaminate metric dimensions. None of these are valid source-
    // confirmed keys.
    for (const bad of ["/etc/passwd", "~/.ssh/id_rsa", "unknown", "unattributed", "", "https://example.com/repo"]) {
        assert.throws(
            () =>
                createWorkspaceCommitObserver({
                    workspaceKey: bad,
                    repositoryRoot: "/tmp"
                }),
            /workspaceKey/,
            `expected ${JSON.stringify(bad)} to be rejected`
        );
    }
    // An empty repositoryRoot is also a caller error.
    assert.throws(
        () =>
            createWorkspaceCommitObserver({
                workspaceKey: "ws-test-000",
                repositoryRoot: ""
            }),
        /repositoryRoot/
    );
});

test("the first observation is a baseline; later ones list new commits", async () => {
    await withGitRepository(async (root) => {
        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-001",
            repositoryRoot: root,
            clock: () => 1000
        });

        // No commits yet: the first observation captures the empty baseline.
        const baseline = await observer.observe();
        assert.equal(baseline.isBaseline, true);
        assert.equal(baseline.baselineHead, null);
        assert.equal(baseline.currentHead, null);
        assert.equal(baseline.observedButNotRecordable.length, 0);
        assert.equal(baseline.unmeasured.length, 0);
        assert.equal(baseline.error, null);
        assert.equal(observer.isInitialized(), true);
        assert.equal(baseline.observedAt, 1000);

        // First real commit: the observer now has a HEAD to anchor on.
        await writeFile(join(root, "a.txt"), "a\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "first"]);
        const head = execGit(root, ["rev-parse", "HEAD"]);

        const after = await observer.observe();
        assert.equal(after.isBaseline, false);
        assert.equal(after.baselineHead, null, "the prior baseline was null");
        assert.equal(after.currentHead, head);
        assert.equal(after.recordableCommits.length, 0);
        assert.equal(after.observedButNotRecordable.length, 1);
        assert.equal(after.observedButNotRecordable[0]?.commit, head);
        assert.equal(after.observedButNotRecordable[0]?.filesChanged, 1);
        assert.equal(after.observedButNotRecordable[0]?.linesAdded, 1);
        assert.equal(after.unmeasured.length, 0);
        assert.equal(after.error, null);

        // No new commits: a second observe after the advance reports nothing.
        const stable = await observer.observe();
        assert.equal(stable.isBaseline, false);
        assert.equal(stable.currentHead, head);
        assert.equal(stable.observedButNotRecordable.length, 0);
        assert.equal(stable.error, null);
    });
});

test("explicit initialize() captures the baseline before commits happen", async () => {
    await withGitRepository(async (root) => {
        // Make a commit, then initialize against it, then make a new one
        // and observe. The baseline must come from initialize(), not from
        // the first observe() call.
        await writeFile(join(root, "a.txt"), "a\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "base"]);
        const base = execGit(root, ["rev-parse", "HEAD"]);

        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-002",
            repositoryRoot: root
        });
        const baseline = await observer.initialize();
        assert.equal(baseline.head, base);
        assert.equal(observer.isInitialized(), true);

        await writeFile(join(root, "b.txt"), "b\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "next"]);
        const head = execGit(root, ["rev-parse", "HEAD"]);

        const observation = await observer.observe();
        assert.equal(observation.isBaseline, false);
        // Log-mode baseline: the baseline is the captured HEAD at
        // initialize() and does not advance when an observation
        // succeeds. The same range is re-listed on every observe(),
        // and the process dedup keeps the same commit from being
        // reported twice.
        assert.equal(observation.baselineHead, base);
        assert.equal(observation.currentHead, head);
        assert.equal(observation.recordableCommits.length, 0);
        assert.equal(observation.observedButNotRecordable.length, 1);
        assert.equal(observation.observedButNotRecordable[0]?.commit, head);
    });
});

test("the actor on each commit is read from the commit's committer identity", async () => {
    await withGitRepository(async (root) => {
        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-003",
            repositoryRoot: root
        });
        await observer.initialize();

        // A human commit: the repository's ordinary identity, no AutoDev
        // marker. Attribution is null because the commit did not establish
        // an AutoDev actor.
        await writeFile(join(root, "h.txt"), "h\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "human"]);
        const humanCommit = execGit(root, ["rev-parse", "HEAD"]);

        // An agent commit: the process environment carries the bounded
        // AutoDev committer identity, so the commit itself is the source
        // of its attribution.
        const identity = gitCommitIdentity({
            role: "orchestrator",
            provider: "antigravity-gemini"
        });
        assert.ok(identity, "a known role and provider must yield an identity");
        await writeFile(join(root, "a.txt"), "a\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "agent"], {
            env: {
                GIT_COMMITTER_NAME: identity.name,
                GIT_COMMITTER_EMAIL: identity.email,
                GIT_AUTHOR_NAME: identity.name,
                GIT_AUTHOR_EMAIL: identity.email
            }
        });
        const agentCommit = execGit(root, ["rev-parse", "HEAD"]);

        const observation = await observer.observe();
        // The human commit goes to observedButNotRecordable because the
        // observer cannot vouch for it as AutoDev agent output. The
        // agent commit goes to recordableCommits with its source-
        // confirmed actor.
        assert.equal(observation.recordableCommits.length, 1);
        assert.equal(observation.observedButNotRecordable.length, 1);
        const recordable = observation.recordableCommits[0];
        const observed = observation.observedButNotRecordable[0];
        assert.equal(recordable?.commit, agentCommit);
        assert.deepEqual(recordable?.actor, {
            role: "orchestrator",
            provider: "antigravity-gemini"
        });
        assert.ok(observation, "an observation must exist");
        assert.ok(recordable, "the agent commit must be recordable");
        assert.deepEqual(gitCommitObservationToRecordOptions(observation, recordable), {
            commit: agentCommit,
            filesChanged: 1,
            filesAdded: 1,
            filesDeleted: 0,
            linesAdded: 1,
            linesRemoved: 0,
            partial: false,
            workspace: { key: "ws-test-003" },
            role: "orchestrator",
            provider: "antigravity-gemini",
            model: null,
            actorFromCommitIdentity: true
        });
        assert.equal(observed?.commit, humanCommit);
        assert.equal(observed?.actor, null);
        assert.ok(observed, "the human commit must remain observable separately");
        assert.throws(() => gitCommitObservationToRecordOptions(observation, observed), /non-AutoDev commit/u);
    });
});

test("an unmeasurable commit blocks the baseline and is retried", async () => {
    await withGitRepository(async (root) => {
        await writeFile(join(root, "a.txt"), "a\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "base"]);
        const base = execGit(root, ["rev-parse", "HEAD"]);

        // Inject a runGit that refuses to summarize the new commit. The
        // listing, the committer-email read, and everything else still
        // work, so the failure is isolated to a single commit.
        const failing = new Set<string>();
        const real = realRunGit(root);
        const runGit: RunGit = async (repositoryRoot, arguments_) => {
            if (arguments_[0] === "show") {
                const commit = arguments_.at(-1);
                if (commit && failing.has(commit)) {
                    return { exitCode: 128, stdout: "" };
                }
            }
            return real(repositoryRoot, arguments_);
        };

        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-004",
            repositoryRoot: root,
            runGit
        });
        await observer.initialize();

        await writeFile(join(root, "b.txt"), "b\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "change"]);
        const head = execGit(root, ["rev-parse", "HEAD"]);
        failing.add(head);

        const first = await observer.observe();
        assert.equal(first.recordableCommits.length, 0);
        assert.equal(first.unmeasured.length, 1);
        assert.equal(first.unmeasured[0]?.commit, head);
        assert.equal(first.error?.kind, "unmeasured_commits");
        // Baseline must not advance past the unmeasured commit: a smaller
        // "no commits" reading would erase the evidence this turn produced.
        assert.equal(first.baselineHead, base);
        assert.equal(first.currentHead, head);

        // A second attempt with the same broken runGit still does not
        // advance: the rule is not "succeed once and forget", it is
        // "measure every commit before advancing".
        const second = await observer.observe();
        assert.equal(second.recordableCommits.length, 0);
        assert.equal(second.unmeasured.length, 1);
        assert.equal(second.error?.kind, "unmeasured_commits");
        assert.equal(second.baselineHead, base);

        // With a healthy runGit, the commit is measured and the baseline
        // advances to HEAD.
        failing.clear();
        const third = await observer.observe();
        assert.equal(third.observedButNotRecordable.length, 1);
        assert.equal(third.observedButNotRecordable[0]?.commit, head);
        assert.equal(third.unmeasured.length, 0);
        assert.equal(third.error, null);
        assert.equal(third.baselineHead, base);
        const settled = await observer.observe();
        assert.equal(settled.baselineHead, head);
        assert.equal(settled.currentHead, head);
        assert.equal(settled.recordableCommits.length, 0);
        assert.equal(settled.observedButNotRecordable.length, 0);
    });
});

test("independent observers surface the same commit for emitter-level deduplication", async () => {
    await withGitRepository(async (root) => {
        await writeFile(join(root, "base.txt"), "base\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "base"]);
        const base = execGit(root, ["rev-parse", "HEAD"]);

        // Two observers, same root, same workspace key. Both initialize
        // against the same HEAD. The observer reports source measurements;
        // the shared Runtime telemetry emitter owns cross-producer commit
        // idempotency when both forward the same observation.
        const a = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-005",
            repositoryRoot: root
        });
        const b = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-005",
            repositoryRoot: root
        });
        await a.initialize();
        await b.initialize();

        await writeFile(join(root, "x.txt"), "x\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "x"]);
        const head = execGit(root, ["rev-parse", "HEAD"]);

        const [obsA, obsB] = await Promise.all([a.observe(), b.observe()]);
        for (const observation of [obsA, obsB]) {
            assert.equal(observation.observedButNotRecordable.length, 1);
            assert.equal(observation.observedButNotRecordable[0]?.commit, head);
            assert.equal(observation.unmeasured.length, 0);
            assert.equal(observation.error, null);
            assert.equal(observation.baselineHead, base);
        }
    });
});

test("observe() runs in order when fired concurrently on one observer", async () => {
    await withGitRepository(async (root) => {
        await writeFile(join(root, "a.txt"), "a\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "base"]);
        const base = execGit(root, ["rev-parse", "HEAD"]);
        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-006",
            repositoryRoot: root
        });
        await observer.initialize();
        await writeFile(join(root, "b.txt"), "b\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "next"]);
        const head = execGit(root, ["rev-parse", "HEAD"]);

        // Fire five observe() calls in parallel. The first one to acquire
        // the chain captures the commits; the rest see an already-advanced
        // baseline and report nothing. Without the serialization, two
        // observes could each claim half the range or race the dedup set.
        const results = await Promise.all(Array.from({ length: 5 }, () => observer.observe()));
        const total = results.reduce((sum, r) => sum + r.observedButNotRecordable.length, 0);
        assert.equal(total, 1, "exactly one of the parallel observes must report the new commit");
        const observed = results.find((r) => r.observedButNotRecordable.length === 1);
        assert.ok(observed, "exactly one result must report a new commit");
        // The first observe() in submission order measures from the baseline
        // captured before the commit.
        assert.equal(observed?.isBaseline, false);
        assert.equal(observed?.currentHead, head);
        // The other observes see the advanced baseline.
        const idles = results.filter((r) => r.observedButNotRecordable.length === 0);
        assert.equal(idles.length, 4);
        for (const idle of idles) {
            assert.equal(idle.error, null);
            assert.equal(idle.unmeasured.length, 0);
        }
        assert.equal(observed?.baselineHead, base);
        assert.ok(idles.every((idle) => idle.baselineHead === head));
    });
});

test("git failures are reported, not absorbed into a fabricated zero", async () => {
    await withGitRepository(async (root) => {
        await writeFile(join(root, "a.txt"), "a\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "base"]);
        const base = execGit(root, ["rev-parse", "HEAD"]);
        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-007",
            repositoryRoot: root,
            runGit: async (repositoryRoot, arguments_) => {
                if (arguments_[0] === "rev-list") {
                    return { exitCode: 128, stdout: "" };
                }
                return realRunGit(root)(repositoryRoot, arguments_);
            }
        });
        await observer.initialize();

        await writeFile(join(root, "b.txt"), "b\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "next"]);
        const head = execGit(root, ["rev-parse", "HEAD"]);

        // Simulate git being partially broken: HEAD reads succeed, but the
        // listing call fails. This is the case where a fabricated "no new
        // commits" would be a different fact than "git could not tell us".

        const observation = await observer.observe();
        assert.equal(observation.recordableCommits.length, 0);
        assert.equal(observation.unmeasured.length, 0);
        assert.equal(observation.error?.kind, "list_failed");
        // The baseline must not advance: there is no evidence either way.
        assert.equal(observation.baselineHead, base);
        assert.equal(observation.currentHead, head);

        // A second observe() with the same broken listing still does not
        // fabricate progress. The same error is reported.
        const second = await observer.observe();
        assert.equal(second.error?.kind, "list_failed");
        assert.equal(second.baselineHead, base);
        assert.equal(second.recordableCommits.length, 0);
    });
});

test("a completely broken git surfaces a head-unreadable error", async () => {
    await withGitRepository(async (root) => {
        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-008",
            repositoryRoot: root,
            runGit: async () => ({ exitCode: 128, stdout: "" })
        });

        // initialize() throws because the repo has no readable HEAD; the
        // error is a caller-visible failure rather than a hidden state.
        await assert.rejects(observer.initialize(), /workspace-commit-observer: cannot read HEAD/);

        // observe() in this state returns an error observation rather than
        // a fabricated empty one.
        const observation = await observer.observe();
        assert.equal(observation.error?.kind, "head_unreadable");
        assert.equal(observation.recordableCommits.length, 0);
        assert.equal(observation.baselineHead, null);
    });
});

test("an empty repository reports a null head and never fabricates commits", async () => {
    await withGitRepository(async (root) => {
        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-009",
            repositoryRoot: root
        });
        const observation = await observer.observe();
        assert.equal(observation.isBaseline, true);
        assert.equal(observation.currentHead, null);
        assert.equal(observation.baselineHead, null);
        assert.equal(observation.recordableCommits.length, 0);
        assert.equal(observation.error, null);
    });
});

test("the first commit after a baseline is reported even when the baseline is null", async () => {
    await withGitRepository(async (root) => {
        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-010",
            repositoryRoot: root
        });

        // Baseline: empty repo, head = null.
        const baseline = await observer.observe();
        assert.equal(baseline.isBaseline, true);
        assert.equal(baseline.currentHead, null);

        // First real commit, made by an agent that the process will attribute
        // back to itself.
        const identity = gitCommitIdentity({ role: "subagent", provider: "codex" });
        assert.ok(identity);
        await writeFile(join(root, "agent.txt"), "agent\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "agent"], {
            env: {
                GIT_COMMITTER_NAME: identity.name,
                GIT_COMMITTER_EMAIL: identity.email,
                GIT_AUTHOR_NAME: identity.name,
                GIT_AUTHOR_EMAIL: identity.email
            }
        });
        const head = execGit(root, ["rev-parse", "HEAD"]);

        const observation = await observer.observe();
        assert.equal(observation.isBaseline, false);
        // Log-mode baseline: the captured baseline was null on the
        // empty repo, and it stays null because the baseline never
        // advances on observation. The process dedup is what stops
        // this commit from being re-reported on a subsequent observe.
        assert.equal(observation.baselineHead, null);
        assert.equal(observation.currentHead, head);
        assert.equal(observation.recordableCommits.length, 1);
        assert.equal(observation.recordableCommits[0]?.commit, head);
        assert.deepEqual(observation.recordableCommits[0]?.actor, {
            role: "subagent",
            provider: "codex"
        });
    });
});

test("reset() clears the per-observer cursor", async () => {
    await withGitRepository(async (root) => {
        const observer = createWorkspaceCommitObserver({
            workspaceKey: "ws-test-011",
            repositoryRoot: root
        });
        await observer.initialize();
        observer.reset();
        assert.equal(observer.isInitialized(), false);
        // Re-initializing after a reset re-captures HEAD as the new baseline.
        const baseline = await observer.initialize();
        assert.equal(observer.isInitialized(), true);
        assert.equal(typeof baseline.head === "string" || baseline.head === null, true);
    });
});

test("a workspace boundary emits only commit-identity Git metrics", async () => {
    resetGitCommitClaimsForTest();
    metricExporter.reset();

    await withGitRepository(async (root) => {
        const workspaceKey = "ws-test-commit-output";
        const observe = () =>
            observeRouterWorkspaceGitCommits({
                workspaceKey,
                workspacePath: root,
                routerInstanceId: "router-commit-observer-test"
            });

        await observe();

        await writeFile(join(root, "operator.txt"), "operator\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "operator"]);

        const identity = gitCommitIdentity({ role: "worker", provider: "codex" });
        assert.ok(identity);
        await writeFile(join(root, "agent.txt"), "agent\n");
        execGit(root, ["add", "."]);
        execGit(root, ["commit", "-q", "-m", "agent"], {
            env: gitCommitIdentityEnvironment({ role: "worker", provider: "codex" })
        });

        await observe();
        await flushTelemetryMetrics();

        const metric = metricExporter
            .getMetrics()
            .flatMap((resource) => resource.scopeMetrics)
            .flatMap((scope) => scope.metrics)
            .find((candidate) => candidate.descriptor.name === METRIC_GIT_COMMITS);
        assert.ok(metric, "the commit counter must be emitted");
        const points = metric.dataPoints as unknown as readonly {
            readonly attributes: Readonly<Record<string, unknown>>;
            readonly value: number;
        }[];
        assert.equal(points.length, 1);
        const point = points[0];
        assert.ok(point);
        assert.equal(point.value, 1);
        assert.equal(point.attributes["autodev.workspace"], workspaceKey);
        assert.equal(point.attributes["autodev.agent.role"], "worker");
        assert.equal(point.attributes["gen_ai.provider.name"], "codex");
        assert.equal(point.attributes["autodev.git.attribution"], "commit_identity");
        assert.equal(point.attributes["gen_ai.request.model"], undefined);
        const dimensions = JSON.stringify(point.attributes);
        assert.equal(dimensions.includes("agent.txt"), false);
        assert.equal(dimensions.includes("operator.txt"), false);
    });
});

/**
An emitter that claims each commit once, and whose sink can be taken away.
*/
function claimingEmitter() {
    const claimed = new Set<string>();
    const emitted: { readonly commit: string; readonly workspace: string | null | undefined }[] = [];
    const state: { outcome: GitCommitRecordOutcome } = { outcome: "recorded" };
    const record: RecordGitCommit = ({ commit, workspace }) => {
        if (state.outcome === "unavailable") return "unavailable";
        if (claimed.has(commit)) return "duplicate";
        claimed.add(commit);
        emitted.push({ commit, workspace: workspace?.key });
        return state.outcome;
    };
    return { record, emitted, state };
}

async function commitAsAgent(root: string, name: string): Promise<string> {
    await writeFile(join(root, `${name}.txt`), `${name}\n`);
    execGit(root, ["add", "."]);
    execGit(root, ["commit", "-q", "-m", name], { env: gitCommitIdentityEnvironment({ role: "worker", provider: "codex" }) });
    return execGit(root, ["rev-parse", "HEAD"]);
}

test("a commit made while the metric sink is away is counted once when it returns, without holding back another workspace", async () => {
    await withGitRepository(async (root) => {
        await withGitRepository(async (otherRoot) => {
            const { record, emitted, state } = claimingEmitter();
            const observeBoundary = createRouterWorkspaceGitCommitObserver(record);
            const observe = (workspaceKey: string, workspacePath: string) =>
                observeBoundary({ workspaceKey, workspacePath, routerInstanceId: "router-commit-settlement-test" });
            await observe("ws-test-settlement", root);
            await observe("ws-test-settlement-other", otherRoot);

            state.outcome = "unavailable";
            const first = await commitAsAgent(root, "first");
            await observe("ws-test-settlement", root);
            await observe("ws-test-settlement", root);
            assert.deepEqual(emitted, []);

            state.outcome = "recorded";
            const other = await commitAsAgent(otherRoot, "other");
            await observe("ws-test-settlement-other", otherRoot);
            const second = await commitAsAgent(root, "second");
            await observe("ws-test-settlement", root);
            await observe("ws-test-settlement", root);
            await observe("ws-test-settlement-other", otherRoot);
            assert.deepEqual(emitted, [
                { commit: other, workspace: "ws-test-settlement-other" },
                { commit: first, workspace: "ws-test-settlement" },
                { commit: second, workspace: "ws-test-settlement" }
            ]);
        });
    });
});

test("a commit whose emission is uncertain is not offered again, even while another one holds the baseline", async () => {
    await withGitRepository(async (root) => {
        const observer = createWorkspaceCommitObserver({ workspaceKey: "ws-test-uncertain", repositoryRoot: root });
        await observer.observe();
        const uncertain = await commitAsAgent(root, "uncertain");
        const waiting = await commitAsAgent(root, "waiting");
        const offered: string[] = [];
        const record: RecordGitCommit = ({ commit }) => {
            offered.push(commit);
            return commit === uncertain ? "uncertain" : "unavailable";
        };

        const held = await observer.observe(record);
        assert.deepEqual(held.error, { kind: "recording_unavailable", commits: [waiting] });
        await observer.observe(record);
        assert.deepEqual(offered, [uncertain, waiting, waiting]);
    });
});

test("a commit that waited too long is reported missing and no longer holds the baseline", async () => {
    await withGitRepository(async (root) => {
        let now = 0;
        const observer = createWorkspaceCommitObserver({ workspaceKey: "ws-test-expiry", repositoryRoot: root, clock: () => now });
        await observer.observe();
        const old = await commitAsAgent(root, "old");
        await observer.observe(() => "unavailable");

        now = MAX_COMMIT_RECORD_AGE_MS + 1;
        const recent = await commitAsAgent(root, "recent");
        const expired = await observer.observe(() => "unavailable");
        assert.deepEqual(expired.error, { kind: "record_expired", commits: [old] });

        const offered: string[] = [];
        const settled = await observer.observe(({ commit }) => {
            offered.push(commit);
            return "recorded";
        });
        assert.equal(settled.error, null);
        assert.deepEqual(offered, [recent]);
        const after = await observer.observe();
        assert.equal(after.baselineHead, recent);
    });
});

test("an XACPX session's turns are each one measured request, and their boundaries measure the commits its agent made", async () => {
    resetGitCommitClaimsForTest();
    resetTelemetryExporter();
    metricExporter.reset();
    // ACP sessions are admitted to the shared MCP gateway.
    ensureLocalAdmission(process.env.CODEX_HOME!);

    await withGitRepository(async (root) => {
        // The agent commits under its own identity while serving the turn,
        // the way an agent's Git tool does inside its own process.
        const agent = (launch: AcpProviderLaunchSpec) => {
            const config = acpAdapterSessionConfig(launch);
            return new AgentApp({ name: "committing-agent" })
                .onRequest(AGENT_METHODS.initialize, async () => ({
                    protocolVersion: PROTOCOL_VERSION,
                    agentCapabilities: { loadSession: false }
                }))
                .onRequest(AGENT_METHODS.session_new, async () => ({
                    sessionId: "acp-committing-agent",
                    configOptions: config.options()
                }))
                .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                .onRequest(AGENT_METHODS.session_prompt, async ({ params }) => {
                    const prompt = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
                    if (prompt.includes("commit")) {
                        await writeFile(join(root, "agent.txt"), "agent\n");
                        execGit(root, ["add", "."]);
                        execGit(root, ["commit", "-q", "-m", "agent"], {
                            env: gitCommitIdentityEnvironment({
                                role: "worker",
                                provider: "codex"
                            })
                        });
                        // The agent reports the turn's token usage (unstable ACP field).
                        return {
                            stopReason: "end_turn",
                            usage: {
                                inputTokens: 120,
                                outputTokens: 30,
                                cachedReadTokens: 80,
                                totalTokens: 150
                            }
                        };
                    }
                    return { stopReason: "end_turn" };
                });
        };
        const manager = new XacpxSessionManager({
            policy: createSeededRoutingPolicy(),
            eventSink: XACPX_TURN_OBSERVATION,
            acpTransportFactory: (launch) => ({ target: agent(launch) })
        });
        // Observations are serialized per workspace, so awaiting one more after
        // a turn waits for every boundary the turn reported.
        const workspaceKey = identifyProject(root).projectId;
        const settled = () =>
            observeRouterWorkspaceGitCommits({
                workspaceKey,
                workspacePath: root,
                routerInstanceId: "xacpx-commit-observation-test"
            });

        try {
            await manager.executeTurn({
                sessionId: "xacpx-commit-session",
                role: "worker",
                cwd: root,
                systemPrompt: "Worker prompt",
                promptOrTask: "look around"
            });
            await settled();
            await manager.promptSession("xacpx-commit-session", "commit the change");
            await settled();
            await flushTelemetryMetrics();
        } finally {
            await manager.closeAllSessions();
        }

        const points = metricExporter
            .getMetrics()
            .flatMap((resource) => resource.scopeMetrics)
            .flatMap((scope) => scope.metrics)
            .filter((metric) => metric.descriptor.name === METRIC_GIT_COMMITS)
            .flatMap(
                (metric) =>
                    metric.dataPoints as unknown as readonly {
                        readonly attributes: Readonly<Record<string, unknown>>;
                        readonly value: number;
                    }[]
            );
        // Cumulative counters keep the earlier tests' projects; this one's is
        // the session's physical project ID.
        assert.deepEqual(
            points
                .filter((point) => point.attributes["autodev.workspace"] === workspaceKey)
                .map((point) => ({ ...point.attributes, value: point.value })),
            [
                {
                    "autodev.workspace": workspaceKey,
                    "autodev.agent.role": "worker",
                    "gen_ai.provider.name": "codex",
                    "autodev.git.attribution": "commit_identity",
                    value: 1
                }
            ]
        );

        // Each turn is one logical request served by one pinned provider attempt.
        const spans = getFinishedSpans().filter((span) => span.attributes["autodev.workspace"] === workspaceKey);
        const requests = spans.filter((span) => span.name === "autodev.routed_request");
        const attempts = spans.filter((span) => span.name === "gen_ai.client_operation");
        assert.equal(requests.length, 2);
        assert.equal(attempts.length, 2);
        for (const [index, attempt] of attempts.entries()) {
            const request = requests[index]!;
            assert.equal(attempt.parentSpanContext?.spanId, request.spanContext().spanId);
            assert.equal(request.attributes["autodev.session.id"], "xacpx-commit-session");
            assert.equal(attempt.attributes["autodev.agent.role"], "worker");
            assert.deepEqual(attempt.attributes["gen_ai.response.finish_reasons"], ["end_turn"]);
        }
        assert.equal(attempts[0]!.attributes["gen_ai.usage.input_tokens"], undefined);
        assert.equal(attempts[1]!.attributes["gen_ai.usage.input_tokens"], 120);
        assert.equal(attempts[1]!.attributes["gen_ai.usage.output_tokens"], 30);
        assert.equal(attempts[1]!.attributes["gen_ai.usage.cache_read.input_tokens"], 80);
    });
});

test("an XACPX turn whose executor never started is a launch failure, apart from a turn that failed at its work", async () => {
    resetTelemetryExporter();
    ensureLocalAdmission(process.env.CODEX_HOME!);

    await withGitRepository(async (root) => {
        const notInstalled = new XacpxSessionManager({
            policy: createSeededRoutingPolicy(),
            eventSink: XACPX_TURN_OBSERVATION,
            acpTransportFactory: () => {
                throw new Error("ACP executor 'codex-acp' for provider 'codex' is not installed.");
            }
        });
        const failingAgent = new XacpxSessionManager({
            policy: createSeededRoutingPolicy(),
            eventSink: XACPX_TURN_OBSERVATION,
            acpTransportFactory: (launch) => {
                const config = acpAdapterSessionConfig(launch);
                return {
                    target: new AgentApp({ name: "failing-agent" })
                        .onRequest(AGENT_METHODS.initialize, async () => ({
                            protocolVersion: PROTOCOL_VERSION,
                            agentCapabilities: { loadSession: false }
                        }))
                        .onRequest(AGENT_METHODS.session_new, async () => ({
                            sessionId: "acp-failing-agent",
                            configOptions: config.options()
                        }))
                        .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => ({ configOptions: config.confirm(params) }))
                        .onRequest(AGENT_METHODS.session_prompt, async () => {
                            throw new Error("the work failed");
                        })
                };
            }
        });
        const turn = (sessionId: string) => ({
            sessionId,
            role: "worker",
            cwd: root,
            systemPrompt: "Worker prompt",
            promptOrTask: "do the work"
        });
        try {
            await assert.rejects(notInstalled.executeTurn(turn("xacpx-not-installed")), /is not installed/u);
            await assert.rejects(failingAgent.executeTurn(turn("xacpx-failing")));
        } finally {
            await failingAgent.closeAllSessions();
        }

        const errorTypes = (sessionId: string) =>
            getFinishedSpans()
                .filter((span) => span.name === "gen_ai.client_operation" && span.attributes["autodev.session.id"] === sessionId)
                .map((span) => span.attributes["error.type"]);
        assert.deepEqual(errorTypes("xacpx-not-installed"), ["failed_before_start"]);
        assert.deepEqual(errorTypes("xacpx-failing"), ["turn_failed"]);
    });
});
