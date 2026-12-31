/**
Keeps a long host-native turn live while its own session file still grows.

Codex reports when a turn starts and stops, and nothing in between, so a turn
longer than the activity TTL would otherwise read as abandoned. Its private
rollout is appended to throughout the turn, so growth is evidence that the turn
is still running. A turn that dies without a stop event stops writing and
expires on the ordinary TTL. Only the file's identity and modification time are
read, never its contents.
*/
import { type BigIntStats, lstatSync } from "node:fs";

import { z } from "zod";

import { AGENT_ACTIVITY_TTL_MS, agentActivity, type AgentActivityTracker } from "./agent-activity.ts";

interface FollowedTurn {
    readonly file: string;
    readonly dev: string;
    readonly ino: string;
    modifiedAtNs: bigint;
}

/**
A followed turn as a successor owner takes it over. The path stays with the
owner: it is never part of a worker's projection.
*/
export const followedNativeTurnsSchema = z.array(
    z.strictObject({
        subject: z.string().min(1).max(512),
        file: z.string().min(1).max(4096),
        dev: z.string().max(64),
        ino: z.string().max(64),
        modifiedAtNs: z.string().regex(/^\d{1,24}$/u)
    })
);
export type FollowedNativeTurn = z.infer<typeof followedNativeTurnsSchema>[number];

export interface NativeTurnHeartbeat {
    /**
    Follow the file of a turn that just started, replacing the session's previous turn.
    */
    follow(subject: string, file: string, identity: { readonly dev: string; readonly ino: string }): void;
    release(subject: string): void;
    /**
    The turns followed now, for a successor to resume.
    */
    followed(): FollowedNativeTurn[];
    /**
    Continue a predecessor's turns. Only growth since its last beat renews one,
    and only the same file can show it.
    */
    resume(turns: readonly FollowedNativeTurn[]): void;
    close(): void;
    /**
    Renew every followed turn whose file grew since the last beat.
    */
    beat(): void;
}

function observedFile(file: string): BigIntStats | null {
    try {
        const stat = lstatSync(file, { bigint: true });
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
            if (stat === null || String(stat.dev) !== turn.dev || String(stat.ino) !== turn.ino || tracker.getState(subject) !== "active") {
                release(subject);
                continue;
            }
            if (stat.mtimeNs <= turn.modifiedAtNs) continue;
            turn.modifiedAtNs = stat.mtimeNs;
            tracker.touch(subject, { timestamp: Math.min(Number(stat.mtimeMs), now()) });
        }
    }

    function follow(subject: string, file: string, identity: { readonly dev: string; readonly ino: string }): void {
        const stat = observedFile(file);
        if (stat === null || String(stat.dev) !== identity.dev || String(stat.ino) !== identity.ino) {
            release(subject);
            return;
        }
        turns.set(subject, { file, dev: String(stat.dev), ino: String(stat.ino), modifiedAtNs: stat.mtimeNs });
        timer ??= setInterval(beat, intervalMs).unref();
    }

    function followed(): FollowedNativeTurn[] {
        return Array.from(turns, ([subject, { modifiedAtNs, ...turn }]) => ({ subject, ...turn, modifiedAtNs: String(modifiedAtNs) }));
    }

    function resume(resumed: readonly FollowedNativeTurn[]): void {
        for (const { subject, file, dev, ino, modifiedAtNs } of resumed) turns.set(subject, { file, dev, ino, modifiedAtNs: BigInt(modifiedAtNs) });
        beat();
        if (turns.size > 0) timer ??= setInterval(beat, intervalMs).unref();
    }

    function close(): void {
        turns.clear();
        if (timer !== null) clearInterval(timer);
        timer = null;
    }

    return { follow, release, followed, resume, beat, close };
}

/**
The process's own heartbeat. Three beats fit inside one TTL, so one missed beat never expires a working turn.
*/
export const nativeTurnHeartbeat = createNativeTurnHeartbeat(agentActivity, { intervalMs: Math.max(1, Math.floor(AGENT_ACTIVITY_TTL_MS / 3)) });
