/**
Exact native Codex lifecycle intake. The ingress is its authority across worker
generations; a standalone Router uses the same owner on its local tracker.
The host credential grants observation, never admission to execute work.
*/
import { isCodexNativeSessionClient } from "@simulatorlife/autodev-core";
import { readNativeCodexRootEvidence, readNativeCodexTurnModelWindow } from "@simulatorlife/autodev-data/diagnostics";
import {
    AGENT_ACTIVITY_TTL_MS,
    agentActivity,
    type AgentActivityTracker,
    createNativeTurnHeartbeat,
    type NativeTurnHeartbeat
} from "@simulatorlife/autodev-runtime/agents";
import { z } from "zod";

import { readCodexQuotaCredential } from "../providers/codex-auth.ts";
import { type NativeCodexHookObservation, nativeSessionObservationSchema } from "../shared/native-session-observation.ts";

export const nativeCodexObservationResultSchema = z.discriminatedUnion("outcome", [
    z.strictObject({ outcome: z.literal("invalid") }),
    z.strictObject({ outcome: z.literal("rejected") }),
    z.strictObject({
        outcome: z.literal("accepted"),
        observed: nativeSessionObservationSchema.refine((observation) => isCodexNativeSessionClient(observation.client))
    })
]);
export type NativeCodexObservationResult = z.infer<typeof nativeCodexObservationResultSchema>;

export interface NativeCodexObservationOwner {
    readonly tracker: Pick<AgentActivityTracker, "observeNativeSession">;
    readonly heartbeat: Pick<NativeTurnHeartbeat, "follow" | "release">;
}

/**
The Router owns credential admission and the bounded native model source;
the activity heartbeat only consumes its content-free exact-turn projection.
*/
export function createNativeCodexHeartbeat(
    tracker: AgentActivityTracker,
    {
        intervalMs = Math.max(1, Math.floor(AGENT_ACTIVITY_TTL_MS / 3)),
        now,
        currentAccount = () => readCodexQuotaCredential()?.accountId ?? null
    }: {
        readonly intervalMs?: number;
        readonly now?: () => number;
        readonly currentAccount?: () => string | null;
    } = {}
): NativeTurnHeartbeat {
    return createNativeTurnHeartbeat(tracker, {
        intervalMs,
        ...(now && { now }),
        readModel: (source, identity, turnId, afterByte) =>
            readNativeCodexTurnModelWindow({ ...source, expectedAccountId: currentAccount() }, identity, turnId, afterByte)
    });
}

export const nativeCodexHeartbeat = createNativeCodexHeartbeat(agentActivity);

export function observeNativeCodexRoot(
    hook: NativeCodexHookObservation,
    codexHome: string,
    owner: NativeCodexObservationOwner
): NativeCodexObservationResult {
    const { sessionId, transcriptPath, observedAt, event, turnId, workspace } = hook;
    // Only the exact private rollout and Router's own quota account establish
    // the provider lane. Null attribution is still valid terminal evidence.
    const credential = readCodexQuotaCredential();
    const source = {
        nativeRoot: codexHome,
        nativeThreadId: sessionId,
        rolloutPath: transcriptPath,
        expectedAccountId: credential?.accountId ?? null
    };
    const root = readNativeCodexRootEvidence(source);
    if (root === null) return { outcome: "invalid" };
    const observed = nativeSessionObservationSchema.parse({
        client: root.clientSurface,
        sessionId,
        event,
        observedAt,
        ...(turnId !== undefined && { turnId }),
        workspace,
        provider: root.provider,
        model: null
    });
    if (!owner.tracker.observeNativeSession(observed)) return { outcome: "rejected" };
    if (event === "prompt") {
        owner.heartbeat.follow(
            sessionId,
            transcriptPath,
            root.fileIdentity,
            turnId !== undefined && root.provider === "codex" ? { nativeRoot: codexHome, turnId, afterByte: null } : undefined
        );
    } else owner.heartbeat.release(sessionId);
    return { outcome: "accepted", observed };
}
