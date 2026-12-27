/**
The player of a reproduction episode: Runtime itself, replaying the source
episode's admitted calls in order through a fresh episode tool session.

It re-issues every call the source episode's player made that Runtime
completed and that reached the game -- launch calls and browser calls -- and
nothing else: no file reads, notes, evidence reads or debrief. Every replayed
call passes the same admission gates as the original (grant, input kinds,
budgets, origin, current page). A point target cited a frame of the source
episode; the replay cites the latest frame of its own episode instead, and
Runtime re-localizes the point on it as it would for any player. Replaying
the agent's own path is evidence about that path only.
*/
import { createHash } from "node:crypto";

import {
    PLAYTEST_EPISODE_TOOLS,
    type PlaytestEpisodeToolEvent,
    type PlaytestEpisodeToolName,
    type PlaytestPlayerIdentity
} from "@simulatorlife/autodev-core";

import type { PlaytestEpisodeToolRegistry } from "./episode-tools/episode-tool-registry.ts";
import type { PlaytestPlayerLauncher, PlaytestPlayerProcessResult } from "./player-process.ts";

/**
Names the replay procedure; its digest is the replay player's skill version.
*/
export const PLAYTEST_REPLAY_PROCEDURE = "autodev-playtest-replay-v1: replay completed launch and browser calls in order" as const;

const REPLAYED_CATEGORIES = new Set(["launch", "browser"]);
const COMPLETED: PlaytestPlayerProcessResult = { exitCode: 0, signal: null, timedOut: false, launchFailed: false, diagnostic: null };

export function playtestReplayPlayerIdentity(toolSurfaceVersion: string): PlaytestPlayerIdentity {
    return { agentRole: "replay", skillVersion: createHash("sha256").update(PLAYTEST_REPLAY_PROCEDURE).digest("hex"), toolSurfaceVersion };
}

/**
The source calls a replay re-issues, in their original order.
*/
export function replayedPlaytestCalls(timeline: readonly PlaytestEpisodeToolEvent[]): readonly PlaytestEpisodeToolEvent[] {
    return timeline
        .filter(
            (event) => event.outcome === "completed" && event.tool !== null && REPLAYED_CATEGORIES.has(PLAYTEST_EPISODE_TOOLS[event.tool].category)
        )
        .toSorted((first, second) => first.sequence - second.sequence);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
The call's arguments, with a point target moved onto the replay's own latest
frame.
*/
function replayArguments(argumentsValue: unknown, latestFrame: string | undefined): unknown {
    if (!isRecord(argumentsValue) || !isRecord(argumentsValue.target) || typeof argumentsValue.target.frame !== "string") return argumentsValue;
    return { ...argumentsValue, target: { ...argumentsValue.target, frame: latestFrame ?? argumentsValue.target.frame } };
}

export interface PlaytestReplayProgress {
    readonly replayedCalls: number;
    readonly admittedCalls: number;
}

/**
A player launcher that replays the given source calls. `progress()` reports
how many calls it replayed and how many Runtime admitted again.
*/
export function createPlaytestReplayLauncher(input: {
    readonly registry: Pick<PlaytestEpisodeToolRegistry, "resolve">;
    readonly identity: PlaytestPlayerIdentity;
    readonly calls: readonly PlaytestEpisodeToolEvent[];
}): PlaytestPlayerLauncher & { progress(): PlaytestReplayProgress } {
    let replayedCalls = 0;
    let admittedCalls = 0;
    return {
        identity: input.identity,
        progress: () => ({ replayedCalls, admittedCalls }),
        launch(process) {
            let isTerminated = false;
            const replay = async (): Promise<PlaytestPlayerProcessResult> => {
                const session = input.registry.resolve(process.capability);
                if (session === null)
                    return { ...COMPLETED, exitCode: 1, launchFailed: true, diagnostic: "The replay's episode tools were not registered." };
                for (const call of input.calls) {
                    if (isTerminated) break;
                    const tool = call.tool as PlaytestEpisodeToolName;
                    // eslint-disable-next-line no-await-in-loop -- calls replay in their original order, each against the state the last one left
                    const result = await session.call(tool, replayArguments(call.arguments, session.frames().at(-1)?.artifactId));
                    replayedCalls += 1;
                    if (result.outcome === "completed") admittedCalls += 1;
                }
                return COMPLETED;
            };
            return {
                completion: replay(),
                terminate: () => {
                    isTerminated = true;
                }
            };
        }
    };
}
