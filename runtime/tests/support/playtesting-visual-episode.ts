/**
The harness for a visual episode that runs against a scripted browser.

The Runtime's episode loop is exercised through the same MCP run control the
product uses, with the browser and the Codex decision turn replaced by fixtures.
What is left is the product's own machinery: the launch request, the
grant, the budgets, the loop, the trace and the persisted episode.
*/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
    type PlaytestBatch,
    type PlaytestEpisode,
    PLAYTESTS_VISUAL_LOADING_WARNING,
    type PlaytestVisualActionRefusalReason,
    type PlaytestVisualObservation,
    type PlaytestVisualScope,
    type WorkspacePlaytestingLimits
} from "@simulatorlife/autodev-core";
import type { WorkspaceCatalogRead } from "@simulatorlife/autodev-data";

import { PlaytestArtifactStore } from "../../src/playtesting/artifact-store.ts";
import type { CodexDecisionRequest, CodexDecisionRunner } from "../../src/playtesting/codex-decision.ts";
import { type PlaytestingRepositoryOps, type PlaytestMcpSession } from "../../src/playtesting/run-control.ts";
import { SmartDirectVisualPolicy } from "../../src/playtesting/smart-direct-policy.ts";
import type {
    PlaytestVisualActionReceipt,
    PlaytestVisualDriverOpener,
    PlaytestVisualEpisodeDriver
} from "../../src/playtesting/visual-browser-driver.ts";
import { RoutingPolicy } from "../../src/router/routing.ts";
import { ROUTING_POLICY } from "../../src/router/routing-state.ts";
import { grantStore, playtestingGrant, playtestingLimits } from "./playtesting-grant.ts";
import { inMemoryPlaytestLaunchIntentRepository } from "./playtesting-launch-intents.ts";
import { consoleOperatorSession, hostReadyRunControl, urlLaunchRequest } from "./playtesting-run-control.ts";

function temporaryDirectory(prefix: string): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    return realpathSync(directory);
}

const WORKSPACE_ID = "fixture/visual-episode";

/**
What a suite that runs one visual episode needs around it: the grant, the
catalog, the operator's session and the repository the episode is written to.
*/
export interface VisualEpisodeFixture {
    readonly grants: ReturnType<typeof grantStore>;
    readonly workspaceCatalog: () => WorkspaceCatalogRead;
    readonly session: PlaytestMcpSession;
    readonly repository: (episodes: PlaytestEpisode[], batches?: PlaytestBatch[]) => PlaytestingRepositoryOps;
}

export function visualEpisodeFixture(options: {
    readonly workspaceId: string;
    readonly limits: Partial<WorkspacePlaytestingLimits>;
}): VisualEpisodeFixture {
    return {
        grants: grantStore(playtestingGrant(options.workspaceId, { limits: playtestingLimits(options.limits) })),
        workspaceCatalog: () => ({
            status: "valid",
            workspaces: [
                {
                    id: options.workspaceId,
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null
                }
            ]
        }),
        session: consoleOperatorSession(options.workspaceId),
        repository: (episodes, batches = []) => inMemoryRepository(episodes, batches)
    };
}

/**
The repository an episode writes to, with nothing else in it.
*/
function inMemoryRepository(episodes: PlaytestEpisode[], batches: PlaytestBatch[]): PlaytestingRepositoryOps {
    return {
        getBatch: async () => batches.at(-1) ?? null,
        listBatches: async () => ({ rows: [], total: 0, nextCursor: null }),
        listEpisodes: async () => ({ rows: [], total: 0, nextCursor: null }),
        listFindings: async () => ({ rows: [], total: 0, nextCursor: null }),
        listHumanStudies: async () => ({ rows: [], total: 0, nextCursor: null }),
        getEpisode: async () => null,
        getLatestDiscoveryReviewForEpisode: async () => null,
        insertDiscoveryReview: async () => {},
        getFinding: async () => null,
        getLatestFindingByFingerprint: async () => null,
        insertBatch: async (batch) => {
            batches.push(batch);
        },
        insertEpisode: async (episode) => {
            episodes.push(episode);
        },
        insertFinding: async () => {}
    };
}

/**
A browser the test drives by hand.

The driver refuses the actions the test scripts, in order, and dispatches
the rest. Every observation is a real stored frame, so the episode's own
accounting is exercised rather than stubbed. The phase is scripted per
observation, because whether the game advanced is what the episode's guard
measures.
*/
class ScriptedVisualDriver implements PlaytestVisualEpisodeDriver {
    private readonly startedAt = Date.now();

    private readonly artifacts: PlaytestArtifactStore;

    private readonly scope: PlaytestVisualScope;

    private readonly episodeId: string;

    private readonly budgetMs: number;

    /**
  The refusal reason for each action attempt, in order; a gap dispatches.
  */
    readonly script: readonly (PlaytestVisualActionRefusalReason | null)[];
    /**
  The phase each observation reports; the last one repeats.
  */
    readonly phases: readonly (string | null)[];
    /**
  Whether each observation reports a loading page; the last one repeats.
  */
    readonly loading: readonly boolean[];
    readonly attempts: { readonly kind: string }[] = [];
    observations = 0;

    constructor(
        artifacts: PlaytestArtifactStore,
        scope: PlaytestVisualScope,
        episodeId: string,
        budgetMs: number,
        script: readonly (PlaytestVisualActionRefusalReason | null)[],
        phases: readonly (string | null)[] = [],
        loading: readonly boolean[] = []
    ) {
        this.artifacts = artifacts;
        this.scope = scope;
        this.episodeId = episodeId;
        this.budgetMs = budgetMs;
        this.script = script;
        this.phases = phases;
        this.loading = loading;
    }

    remainingWallTimeMs(): number {
        return Math.max(0, this.budgetMs - (Date.now() - this.startedAt));
    }

    async observe() {
        this.observations += 1;
        const bytes = new Uint8Array(Buffer.from("fake-frame-bytes"));
        const written = this.artifacts.writeArtifact({
            mediaType: "image/png",
            bytes
        });
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        assert.equal(written.reference.sha256, sha256);
        // The phase cycles, so a fixture that means "the game advances" can say
        // so with a short list and still keep advancing for every step.
        const phase = this.phases.length === 0 ? null : (this.phases[(this.observations - 1) % this.phases.length] ?? null);
        // The loading flag runs through the list and then holds its last value, so
        // a fixture can say "the page is still loading from here on".
        const loading = this.loading.length === 0 ? false : (this.loading[Math.min(this.observations - 1, this.loading.length - 1)] ?? false);
        const observation: PlaytestVisualObservation = {
            schema: "autodev-playtest-visual-observation-v2",
            observationId: "observation-" + String(this.observations),
            workspaceId: this.scope.workspaceId,
            episodeId: this.episodeId,
            origin: this.scope.origin,
            capturedAt: new Date().toISOString(),
            viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
            frame: {
                artifactId: written.reference.artifactId,
                sha256,
                bytes: bytes.byteLength,
                mediaType: "image/png"
            },
            privacyState: "clear",
            controls: [
                {
                    controlId: "control-start",
                    role: "button",
                    name: "START",
                    enabled: true,
                    focused: false,
                    inputKind: "none",
                    bounds: { x: 100, y: 100, width: 80, height: 24 }
                }
            ],
            visibleWarnings: loading ? [PLAYTESTS_VISUAL_LOADING_WARNING] : [],
            phaseEvidence: phase,
            progressEvidence: null
        };
        return { status: "observed" as const, observation };
    }

    async act(action: { readonly kind: string }): Promise<PlaytestVisualActionReceipt> {
        const step = this.attempts.length;
        this.attempts.push({ kind: action.kind });
        const refusal = this.script[step] ?? null;
        if (refusal !== null) {
            return { status: "refused", step, reason: refusal };
        }
        return {
            status: "dispatched",
            step,
            observationId: "observation-" + String(this.observations),
            actionKind: "activate-control" as const,
            dispatchedAt: new Date().toISOString(),
            driverDurationMs: 1,
            gameAcknowledgement: "not-observed" as const
        };
    }

    async close() {
        return {};
    }
}

/**
A stand-in for the Codex decision turn, so no provider is ever contacted. It
answers the scripted decisions in order and repeats the last one.
*/
function scriptedDecisions(
    decisions: readonly unknown[],
    duringDecision: (request: CodexDecisionRequest) => void | Promise<void>
): {
    readonly runDecision: CodexDecisionRunner;
    readonly requests: CodexDecisionRequest[];
} {
    const requests: CodexDecisionRequest[] = [];
    const runDecision: CodexDecisionRunner = async (request) => {
        requests.push(request);
        await duringDecision(request);
        const decision = decisions[requests.length - 1] ?? decisions.at(-1);
        return {
            text: JSON.stringify(decision),
            usage: { inputTokens: 300, outputTokens: 40 }
        };
    };
    return { runDecision, requests };
}

/**
The decision that dispatches the visible control.
*/
export const ACT_DECISION = {
    decision: "act",
    intention: "Start the race from the title screen.",
    prediction: "The title button will change to the active race screen.",
    reasonCode: "begin-play",
    action: { kind: "activate-control", controlId: "control-start" },
    stopReason: null,
    focusReport: null
};

/**
The decision that ends the episode.
*/
export const STOP_DECISION = {
    decision: "stop",
    intention: "The race screen has no further visible progress to make.",
    prediction: "Exploration ends with the race screen unchanged.",
    reasonCode: "objective-achieved",
    action: null,
    stopReason: "objective-achieved",
    focusReport: {
        objective: "Explore the visible controls.",
        inScope: ["title screen"],
        forbiddenScope: ["hidden game state"],
        stopCriteria: ["no visible progress"],
        outcome: "achieved",
        summary: "The visible title screen offers one control and no further progress.",
        evidenceSteps: [0]
    }
};

export interface EpisodeRun {
    readonly episode: PlaytestEpisode;
    /**
  The final revision of the batch the episode belongs to.
  */
    readonly batch: PlaytestBatch;
    readonly driver: ScriptedVisualDriver;
    readonly decisionRequests: CodexDecisionRequest[];
    readonly traceSteps: readonly Record<string, unknown>[];
}

/**
Runs one autonomous-visual episode against the scripted browser and the
scripted decision turn, and returns the persisted episode with the trace it recorded.
*/
export async function runVisualEpisode(options: {
    readonly script: readonly (PlaytestVisualActionRefusalReason | null)[];
    readonly decisions: readonly unknown[];
    readonly phases?: readonly (string | null)[];
    readonly loading?: readonly boolean[];
    readonly limits?: Partial<WorkspacePlaytestingLimits>;
    /**
  Runs while a decision is in flight, before the scripted answer returns.
  */
    readonly duringDecision?: (request: CodexDecisionRequest, grants: VisualEpisodeFixture["grants"]) => void | Promise<void>;
}): Promise<EpisodeRun> {
    const artifactRoot = temporaryDirectory("visual-episode-artifacts-");
    const episodes: PlaytestEpisode[] = [];
    const batches: PlaytestBatch[] = [];
    let driver: ScriptedVisualDriver | null = null;
    const fixture = visualEpisodeFixture({ workspaceId: WORKSPACE_ID, limits: { wallTimeMs: 20_000, ...options.limits } });
    const decisions = scriptedDecisions(options.decisions, (request) => options.duringDecision?.(request, fixture.grants));
    try {
        const artifacts = new PlaytestArtifactStore({
            workspaceId: WORKSPACE_ID,
            rootDirectory: artifactRoot
        });
        const openVisualDriver: PlaytestVisualDriverOpener = async (driverOptions) => {
            driver = new ScriptedVisualDriver(
                driverOptions.artifacts,
                driverOptions.scope,
                driverOptions.episodeId,
                driverOptions.scope.wallTimeMs,
                options.script,
                options.phases ?? [],
                options.loading ?? []
            );
            return driver;
        };
        const control = hostReadyRunControl({
            artifactStoreForWorkspace: () => artifacts,
            playtestRepository: fixture.repository(episodes, batches),
            launchIntentRepository: inMemoryPlaytestLaunchIntentRepository(),
            grantRepository: fixture.grants,
            readWorkspaceCatalog: fixture.workspaceCatalog,
            openVisualDriver,
            createVisualPolicy: ({ scope, budget, workspacePath }) => {
                const routingPolicy = new RoutingPolicy(ROUTING_POLICY.config, ROUTING_POLICY.configFile, { environment: {} });
                routingPolicy.setDiscoveredProviderModels(
                    "codex",
                    [{ id: "gpt-6-sol", displayName: "GPT-6 Sol", routeability: { status: "supported" } }],
                    {
                        status: "observed"
                    }
                );
                return new SmartDirectVisualPolicy(scope, budget, {
                    routingPolicy,
                    workspacePath,
                    runDecision: decisions.runDecision
                });
            }
        });
        const request = await urlLaunchRequest(control, fixture.session, { areasOfFocus: "Explore the visible controls." });
        const receipt = await control.startRun(fixture.session, request);
        await control.waitForRun(fixture.session, WORKSPACE_ID, receipt.batchId, 30_000);
        assert.ok(episodes.length > 0);
        assert.ok(driver);
        const episode = episodes.at(-1);
        const batch = batches.at(-1);
        assert.ok(episode && batch);
        return {
            // Every revision of the one episode is persisted; the last one is final.
            episode,
            batch,
            driver,
            decisionRequests: decisions.requests,
            traceSteps: readTraceSteps(artifactRoot, episode)
        };
    } finally {
        rmSync(artifactRoot, { recursive: true, force: true });
    }
}

/**
The episode's own trace window, as the recorded lines.
*/
function readTraceSteps(artifactRoot: string, episode: PlaytestEpisode): readonly Record<string, unknown>[] {
    assert.ok(episode.trace, "the episode recorded no trace window");
    const windowPath = path.join(artifactRoot, WORKSPACE_ID, "windows", episode.trace.id + ".jsonl");
    return readFileSync(windowPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
The visible state the decision backend was asked to read.
*/
export function visibleStateOf(request: CodexDecisionRequest): {
    readonly recentHistory: readonly {
        readonly step: number;
        readonly action: string;
        readonly observation: string;
        readonly outcome: string;
    }[];
    readonly progress: {
        readonly version: string;
        readonly advanced: boolean;
        readonly loading: boolean;
        readonly unchangedSteps: number;
        readonly unchangedMs: number;
        readonly maxUnchangedDecisions: number | null;
        readonly maxUnchangedMs: number | null;
    };
} {
    return JSON.parse(request.prompt) as {
        readonly recentHistory: readonly {
            readonly step: number;
            readonly action: string;
            readonly observation: string;
            readonly outcome: string;
        }[];
        readonly progress: {
            readonly version: string;
            readonly advanced: boolean;
            readonly loading: boolean;
            readonly unchangedSteps: number;
            readonly unchangedMs: number;
            readonly maxUnchangedDecisions: number | null;
            readonly maxUnchangedMs: number | null;
        };
    };
}
