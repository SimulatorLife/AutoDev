/**
One episode, played by the dispatched `playtester` agent.

The run owner gives each episode its own game session (for a snapshot
source), its own tool session and its own player process. Runtime makes no
gameplay decision here: it opens the episode, lets the agent play through
its tools, and ends the episode when the agent finishes, a budget is spent,
the run is cancelled or the grant is revoked. What the episode recorded --
the tool timeline, the frames, the trace derived from them, the launch
receipt and its logs -- is what this module returns.
*/
import {
    PLAYTEST_LAUNCH_LOG_MEDIA_TYPE,
    PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
    PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA,
    type PlaytestArtifactReference,
    type PlaytestEpisode,
    type PlaytestEvidenceLocator,
    type PlaytestEvidenceTraceStep,
    type PlaytestLaunchReceipt,
    type PlaytestPersona,
    type PlaytestPlayerDebrief,
    type PlaytestPlayerIdentity,
    type WorkspacePlaytestingGrant,
    type WorkspacePlaytestingLimits
} from "@simulatorlife/autodev-core";

import type { PlaytestArtifactStore } from "./artifact-store.ts";
import type { PlaytestEpisodeToolRegistry } from "./episode-tools/episode-tool-registry.ts";
import { type EpisodeBrowser, type EpisodeSource, PlaytestEpisodeToolSession } from "./episode-tools/episode-tool-session.ts";
import { playtestDebriefEvidence, playtestEpisodeTrace } from "./episode-tools/episode-trace.ts";
import type { GameSession } from "./game-session/index.ts";
import type { PlaytestPlayerLauncher, PlaytestPlayerProcessResult } from "./player-process.ts";
import type { PlaytestVisualDriverOpener } from "./visual-browser-driver.ts";

const EPISODE_VIEWPORT = { width: 1280, height: 720, deviceScaleFactor: 1 } as const;
const MAX_ACTION_TIMEOUT_MS = 10_000;
/**
How long the player may take to stop once its episode ended.
*/
const PLAYER_STOP_GRACE_MS = 5000;

/**
Why the episode ended.
*/
export type AgentEpisodeExit =
    | { readonly kind: "finished" }
    | { readonly kind: "cancelled" }
    | { readonly kind: "tool-call-budget" }
    | { readonly kind: "wall-time" }
    | { readonly kind: "player-stopped" }
    | { readonly kind: "player-failed"; readonly diagnostic: string | null };

export interface AgentEpisodeInput {
    readonly workspaceId: string;
    readonly batchId: string;
    readonly episodeId: string;
    readonly persona: PlaytestPersona | null;
    readonly areasOfFocus: string | null;
    readonly grant: WorkspacePlaytestingGrant;
    /**
  The launch request's limits, which the grant already admitted.
  */
    readonly limits: WorkspacePlaytestingLimits;
    readonly source: { readonly kind: "url"; readonly entryUrl: string } | { readonly kind: "snapshot"; readonly game: GameSession };
    readonly isGrantLive: () => boolean;
    /**
  Aborted when the run is cancelled or the grant is revoked.
  */
    readonly signal: AbortSignal;
    readonly artifacts: PlaytestArtifactStore;
    readonly openVisualDriver: PlaytestVisualDriverOpener;
    readonly registry: PlaytestEpisodeToolRegistry;
    readonly player: PlaytestPlayerLauncher;
    readonly now?: () => number;
}

export interface AgentEpisodeResult {
    readonly exit: AgentEpisodeExit;
    readonly startedAt: string;
    readonly completedAt: string;
    readonly simulationWallMs: number;
    readonly steps: readonly PlaytestEvidenceTraceStep[];
    readonly frames: readonly PlaytestEvidenceLocator[];
    readonly toolTimeline: PlaytestArtifactReference | null;
    readonly launchReceipt: PlaytestLaunchReceipt | null;
    readonly launchLogs: PlaytestEpisode["launchLogs"];
    readonly pageSignals: PlaytestEpisode["pageSignals"];
    readonly toolCounts: NonNullable<PlaytestEpisode["toolCounts"]>;
    readonly playerDebrief: PlaytestPlayerDebrief;
    readonly toolCallCount: number;
}

function waitForAbort(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
    });
}

function delay(ms: number): { readonly promise: Promise<void>; readonly cancel: () => void } {
    let timer: NodeJS.Timeout | undefined;
    const promise = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref();
    });
    return { promise, cancel: () => clearTimeout(timer) };
}

function exitFor(input: {
    readonly session: PlaytestEpisodeToolSession;
    readonly signal: AbortSignal;
    readonly isWallTimeSpent: boolean;
    readonly toolCallLimit: number;
    readonly process: PlaytestPlayerProcessResult | null;
}): AgentEpisodeExit {
    if (input.session.finish() !== null) return { kind: "finished" };
    if (input.signal.aborted) return { kind: "cancelled" };
    if (input.session.timeline().length >= input.toolCallLimit) return { kind: "tool-call-budget" };
    if (input.isWallTimeSpent || input.process?.timedOut === true) return { kind: "wall-time" };
    const process = input.process;
    if (process !== null && (process.launchFailed || (process.exitCode !== 0 && input.session.timeline().length === 0))) {
        return { kind: "player-failed", diagnostic: process.diagnostic };
    }
    return { kind: "player-stopped" };
}

function debriefFor(input: {
    readonly session: PlaytestEpisodeToolSession;
    readonly frames: readonly PlaytestEvidenceLocator[];
    readonly player: PlaytestPlayerIdentity;
    readonly exit: AgentEpisodeExit;
}): PlaytestPlayerDebrief {
    const finish = input.session.finish();
    if (finish === null) {
        return {
            schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
            status: "unavailable",
            reason:
                input.exit.kind === "cancelled" || input.exit.kind === "player-failed"
                    ? "interrupted-before-checkpoint"
                    : "player-report-not-authored"
        };
    }
    return {
        schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
        status: "complete",
        source: { authorRole: "player", player: input.player, modelId: null, modelVersion: null },
        focusInterpretation: {
            schema: PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA,
            requestedFocus: finish.requestedFocus,
            objective: finish.objective,
            inScope: finish.inScope,
            forbiddenScope: finish.forbiddenScope,
            stopCriteria: finish.stopCriteria,
            outcome: finish.outcome,
            assessmentSource: "player-self-report",
            evidence: playtestDebriefEvidence(finish.evidence, input.frames)
        },
        summary: finish.summary
    };
}

/**
The launch receipt so far and the redacted output of each launch step,
stored as episode artifacts. A log already stored is reused, so the run
owner may call this every time the receipt changes.
*/
export function episodeLaunchEvidence(
    game: GameSession,
    artifacts: PlaytestArtifactStore,
    episodeId: string
): { readonly launchReceipt: PlaytestLaunchReceipt | null; readonly launchLogs: PlaytestEpisode["launchLogs"] } {
    const receipt = game.receipt();
    if (receipt === null) return { launchReceipt: null, launchLogs: [] };
    const stored: PlaytestEpisode["launchLogs"][number][] = [];
    const steps = receipt.attempts.flatMap((attempt) => attempt.steps);
    for (const step of steps) {
        const artifactId = `launch-log-${episodeId}-${step.log.logId}`;
        const existing = artifacts.referenceForId(artifactId);
        if (existing !== null) {
            stored.push({ logId: step.log.logId, artifact: existing });
            continue;
        }
        const text = game.readLog(step.log.logId);
        if (text === null) continue;
        try {
            const { reference } = artifacts.writeArtifact({
                artifactId,
                mediaType: PLAYTEST_LAUNCH_LOG_MEDIA_TYPE,
                bytes: new TextEncoder().encode(text)
            });
            stored.push({ logId: step.log.logId, artifact: reference });
        } catch {
            // A log the artifact budget cannot hold stays named by the
            // receipt, with its digest; it is not stored.
        }
    }
    return { launchReceipt: receipt, launchLogs: stored };
}

/**
Play one episode with the dispatched agent and return what it recorded. The
caller owns the game session and closes it after this resolves.
*/
export async function runAgentEpisode(input: AgentEpisodeInput): Promise<AgentEpisodeResult> {
    const now = input.now ?? Date.now;
    const started = now();
    const startedAt = new Date(started).toISOString();
    const toolCallLimit = input.limits.toolCallsPerEpisode;
    const episodeEnd = new AbortController();
    const signal = AbortSignal.any([input.signal, episodeEnd.signal]);
    const openBrowser = (entryUrl: string): Promise<EpisodeBrowser> =>
        input.openVisualDriver({
            scope: {
                workspaceId: input.workspaceId,
                origin: new URL(entryUrl).origin,
                inputKinds: input.grant.inputKinds,
                wallTimeMs: input.limits.wallTimeMs,
                artifactBytes: input.limits.artifactBytesPerEpisode
            },
            entryUrl,
            isGrantLive: input.isGrantLive,
            episodeId: input.episodeId,
            artifacts: input.artifacts,
            viewport: EPISODE_VIEWPORT,
            actionTimeoutMs: Math.min(MAX_ACTION_TIMEOUT_MS, input.limits.wallTimeMs),
            maxSteps: input.limits.inputsPerEpisode,
            // A call captures at most two frames: the one before an input and the one after.
            maxFrames: toolCallLimit * 2
        });
    const source: EpisodeSource =
        input.source.kind === "url" ? { kind: "url", entryUrl: input.source.entryUrl } : { kind: "snapshot", game: input.source.game };
    const session = new PlaytestEpisodeToolSession({
        identity: { workspaceId: input.workspaceId, batchId: input.batchId, episodeId: input.episodeId },
        persona: input.persona,
        areasOfFocus: input.areasOfFocus,
        inputKinds: input.grant.inputKinds,
        toolCallLimit,
        isGrantLive: input.isGrantLive,
        source,
        openBrowser,
        artifacts: input.artifacts,
        signal,
        now
    });
    const grant = input.registry.register(session);
    const wallTime = delay(Math.max(0, input.limits.wallTimeMs));
    let isWallTimeSpent = false;
    let processResult: PlaytestPlayerProcessResult | null = null;
    try {
        const player = input.player.launch({
            workspaceId: input.workspaceId,
            batchId: input.batchId,
            episodeId: input.episodeId,
            persona: input.persona,
            areasOfFocus: input.areasOfFocus,
            sourceKind: input.source.kind === "url" ? "url" : "snapshot",
            capability: grant.capability,
            timeoutMs: input.limits.wallTimeMs
        });
        const processEnded = (async (): Promise<void> => {
            processResult = await player.completion;
        })();
        const wallTimeSpent = (async (): Promise<void> => {
            await wallTime.promise;
            isWallTimeSpent = true;
        })();
        await Promise.race([session.settled, processEnded, waitForAbort(input.signal), wallTimeSpent]);
        grant.revoke();
        episodeEnd.abort();
        player.terminate();
        const stopped = delay(PLAYER_STOP_GRACE_MS);
        await Promise.race([processEnded, stopped.promise]);
        stopped.cancel();
    } catch (error) {
        processResult = {
            exitCode: null,
            signal: null,
            timedOut: false,
            launchFailed: true,
            diagnostic: error instanceof Error ? error.message : null
        };
    } finally {
        wallTime.cancel();
        grant.revoke();
        episodeEnd.abort();
    }
    const { timeline } = await session.close();
    const exit = exitFor({ session, signal: input.signal, isWallTimeSpent, toolCallLimit, process: processResult });
    const trace = playtestEpisodeTrace({
        events: session.timeline(),
        observations: session.observations(),
        notes: session.notes(),
        frames: session.frames()
    });
    const completed = now();
    return {
        exit,
        startedAt,
        completedAt: new Date(completed).toISOString(),
        simulationWallMs: Math.max(0, completed - started),
        steps: trace.steps,
        frames: trace.frames,
        toolTimeline: timeline,
        ...(input.source.kind === "snapshot"
            ? episodeLaunchEvidence(input.source.game, input.artifacts, input.episodeId)
            : { launchReceipt: null, launchLogs: [] }),
        pageSignals: session.pageSignals(),
        toolCounts: session.toolCounts(),
        playerDebrief: debriefFor({ session, frames: trace.frames, player: input.player.identity, exit }),
        toolCallCount: session.timeline().length
    };
}
