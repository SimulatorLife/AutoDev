/**
Exact native Codex lifecycle intake. The ingress is its authority across worker
generations; a standalone Router uses the same owner on its local tracker.
The host credential grants observation, never admission to execute work.
*/
import { isCodexNativeSessionClient } from "@simulatorlife/autodev-core";
import { readNativeCodexRootEvidence } from "@simulatorlife/autodev-data/diagnostics";
import type { AgentActivityTracker, NativeTurnHeartbeat } from "@simulatorlife/autodev-runtime/agents";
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

export function observeNativeCodexRoot(
    hook: NativeCodexHookObservation,
    codexHome: string,
    owner: NativeCodexObservationOwner
): NativeCodexObservationResult {
    const { sessionId, transcriptPath, observedAt, event, turnId, workspace } = hook;
    // Only the exact private rollout and Router's own quota account establish
    // the provider lane. Null attribution is still valid terminal evidence.
    const credential = readCodexQuotaCredential();
    const root = readNativeCodexRootEvidence({
        nativeRoot: codexHome,
        nativeThreadId: sessionId,
        rolloutPath: transcriptPath,
        expectedAccountId: credential?.accountId ?? null
    });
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
    if (event === "prompt") owner.heartbeat.follow(sessionId, transcriptPath, root.fileIdentity);
    else owner.heartbeat.release(sessionId);
    return { outcome: "accepted", observed };
}
