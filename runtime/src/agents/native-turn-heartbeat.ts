/**
Keeps a long host-native turn live while its own session file still grows.

Codex reports when a turn starts and stops, and nothing in between, so a turn
longer than the activity TTL would otherwise read as abandoned. Its private
rollout is appended to throughout the turn, so growth is evidence that the turn
is still running. A turn that dies without a stop event stops writing and
expires on the ordinary TTL. Only the file's identity and modification time are
read, never its contents.
*/
import { lstatSync, type Stats } from "node:fs";

import { AGENT_ACTIVITY_TTL_MS, agentActivity, type AgentActivityTracker } from "./agent-activity.ts";

interface FollowedTurn {
    readonly file: string;
    readonly dev: number;
    readonly ino: number;
    modifiedAt: number;
}

export interface NativeTurnHeartbeat {
    /**
    Follow the file of a turn that just started, replacing the session's previous turn.
    */
    follow(subject: string, file: string): void;
    release(subject: string): void;
    /**
    Renew every followed turn whose file grew since the last beat.
    */
    beat(): void;
}

function observedFile(file: string): Stats | null {
    try {
        const stat = lstatSync(file);
        return stat.isFile() ? stat : null;
    } catch {
        // An unreadable file is missing evidence; the turn keeps its ordinary TTL.
        return null;
    }
}

export function createNativeTurnHeartbeat(
    tracker: Pick<AgentActivityTracker, "getState" | "touch">,
    { intervalMs, now = Date.now }: { readonly intervalMs: number; readonly now?: () => number }
): NativeTurnHeartbeat {
    const turns = new Map<string, FollowedTurn>();
    let timer: ReturnType<typeof setInterval> | null = null;

    function release(subject: string): void {
        turns.delete(subject);
        if (timer === null || turns.size > 0) return;
        clearInterval(timer);
        timer = null;
    }

    function beat(): void {
        for (const [subject, turn] of turns) {
            const stat = observedFile(turn.file);
            if (stat === null || stat.dev !== turn.dev || stat.ino !== turn.ino || tracker.getState(subject) !== "active") {
                release(subject);
                continue;
            }
            if (stat.mtimeMs <= turn.modifiedAt) continue;
            turn.modifiedAt = stat.mtimeMs;
            tracker.touch(subject, { timestamp: Math.min(stat.mtimeMs, now()) });
        }
    }

    function follow(subject: string, file: string): void {
        const stat = observedFile(file);
        if (stat === null) {
            release(subject);
            return;
        }
        turns.set(subject, { file, dev: stat.dev, ino: stat.ino, modifiedAt: stat.mtimeMs });
        timer ??= setInterval(beat, intervalMs).unref();
    }

    return { follow, release, beat };
}

/**
The process's own heartbeat. Three beats fit inside one TTL, so one missed beat never expires a working turn.
*/
export const nativeTurnHeartbeat = createNativeTurnHeartbeat(agentActivity, { intervalMs: Math.max(1, Math.floor(AGENT_ACTIVITY_TTL_MS / 3)) });
