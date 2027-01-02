/**
Keeps a long host-native turn live while its own session file still grows.

Codex reports when a turn starts and stops, and nothing in between, so a turn
longer than the activity TTL would otherwise read as abandoned. Its private
rollout is appended to throughout the turn, so growth is evidence that the turn
is still running. A turn that dies without a stop event stops writing and
expires on the ordinary TTL. Model attribution separately reads bounded exact
turn metadata through the private-source diagnostics owner; no transcript
content crosses this boundary.
*/
import { type BigIntStats, lstatSync } from "node:fs";

import type { NativeCodexTurnModelWindow } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { type AgentActivityTracker } from "./agent-activity.ts";

const modelCursorSchema = z.strictObject({
    nativeRoot: z.string().min(1).max(4096),
    turnId: z.string().min(1).max(512),
    afterByte: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable()
});
type ModelCursor = z.infer<typeof modelCursorSchema>;

interface FollowedTurn {
    readonly file: string;
    readonly dev: string;
    readonly ino: string;
    modifiedAtNs: bigint;
    modelCursor?: ModelCursor;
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
        modifiedAtNs: z.string().regex(/^\d{1,24}$/u),
        modelCursor: modelCursorSchema.optional()
    })
);
export type FollowedNativeTurn = z.infer<typeof followedNativeTurnsSchema>[number];

export interface NativeTurnHeartbeat {
    /**
    Follow the file of a turn that just started, replacing the session's previous turn.
    */
    follow(subject: string, file: string, identity: { readonly dev: string; readonly ino: string }, modelCursor?: ModelCursor): void;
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

type ReadModelWindow = (
    source: { readonly nativeRoot: string; readonly nativeThreadId: string; readonly rolloutPath: string },
    identity: { readonly dev: string; readonly ino: string },
    turnId: string,
    afterByte: number | null
) => NativeCodexTurnModelWindow | null;

export function createNativeTurnHeartbeat(
    tracker: Pick<AgentActivityTracker, "getState" | "touch" | "didRecordNativeCodexTurnModel">,
    { intervalMs, now = Date.now, readModel }: { readonly intervalMs: number; readonly now?: () => number; readonly readModel?: ReadModelWindow }
): NativeTurnHeartbeat {
    const turns = new Map<string, FollowedTurn>();
    let timer: ReturnType<typeof setInterval> | null = null;

    function release(subject: string): void {
        turns.delete(subject);
        if (timer === null || turns.size > 0) return;
        clearInterval(timer);
        timer = null;
    }

    function observeModel(subject: string, turn: FollowedTurn, stat: BigIntStats): void {
        const cursor = turn.modelCursor;
        if (!readModel || !cursor) return;
        if (cursor.afterByte !== null) {
            const after = BigInt(cursor.afterByte);
            if (after > stat.size) {
                tracker.didRecordNativeCodexTurnModel(subject, cursor.turnId, null);
                delete turn.modelCursor;
                return;
            }
            if (after === stat.size) return;
        }
        const window = readModel(
            {
                nativeRoot: cursor.nativeRoot,
                nativeThreadId: subject,
                rolloutPath: turn.file
            },
            { dev: turn.dev, ino: turn.ino },
            cursor.turnId,
            cursor.afterByte
        );
        if (!window) return;
        turn.modelCursor = { ...cursor, afterByte: window.nextOffset };
        if (window.evidence.kind === "conflict") {
            tracker.didRecordNativeCodexTurnModel(subject, cursor.turnId, null);
            delete turn.modelCursor;
        } else if (window.evidence.kind === "model" && !tracker.didRecordNativeCodexTurnModel(subject, cursor.turnId, window.evidence.model)) {
            delete turn.modelCursor;
        }
    }

    function beat(): void {
        for (const [subject, turn] of turns) {
            const stat = observedFile(turn.file);
            if (stat === null || String(stat.dev) !== turn.dev || String(stat.ino) !== turn.ino || tracker.getState(subject) !== "active") {
                release(subject);
                continue;
            }
            if (stat.mtimeNs > turn.modifiedAtNs) {
                turn.modifiedAtNs = stat.mtimeNs;
                tracker.touch(subject, { timestamp: Math.min(Number(stat.mtimeMs), now()) });
            }
            observeModel(subject, turn, stat);
        }
    }

    function follow(subject: string, file: string, identity: { readonly dev: string; readonly ino: string }, modelCursor?: ModelCursor): void {
        const stat = observedFile(file);
        if (stat === null || String(stat.dev) !== identity.dev || String(stat.ino) !== identity.ino) {
            release(subject);
            return;
        }
        const turn: FollowedTurn = {
            file,
            dev: String(stat.dev),
            ino: String(stat.ino),
            modifiedAtNs: stat.mtimeNs,
            ...(modelCursor && { modelCursor })
        };
        turns.set(subject, turn);
        observeModel(subject, turn, stat);
        timer ??= setInterval(beat, intervalMs).unref();
    }

    function followed(): FollowedNativeTurn[] {
        return Array.from(turns, ([subject, { modifiedAtNs, ...turn }]) => ({ subject, ...turn, modifiedAtNs: String(modifiedAtNs) }));
    }

    function resume(resumed: readonly FollowedNativeTurn[]): void {
        for (const { subject, file, dev, ino, modifiedAtNs, modelCursor } of resumed) {
            turns.set(subject, { file, dev, ino, modifiedAtNs: BigInt(modifiedAtNs), ...(modelCursor && { modelCursor }) });
        }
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
