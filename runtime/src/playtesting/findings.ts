/**
Finding creation from a reproduced episode (docs/playtesting-measurement-contract.md §9).

Runtime derives the finding from persisted evidence and nothing else: the
reproduction episode's record names the source episode and the symptom it
showed again on the source's snapshot, and Core turns that into the finding's
identity, title, severity and evidence. A caller names only the episode.
*/

import { createHash } from "node:crypto";

import {
    type PlaytestFinding,
    playtestFindingFromReproduction,
    playtestFindingIdentityHashInput,
    playtestFindingRefusal,
    playtestReproducedFindingIdentity
} from "@simulatorlife/autodev-core";

import { type PlaytestingRepositoryOps, PlaytestSessionContextError } from "./run-control.ts";

export const PLAYTEST_FINDING_HTTP_ERROR_STATUSES = {
    autodev_control_playtesting_episode_not_found: 404,
    autodev_control_playtesting_finding_refused: 409
} as const;

/**
Create the finding a reproduced episode supports, or append this episode's
evidence to the finding that already has its identity. Asking again for an
episode the finding already cites returns it unchanged and writes nothing.
*/
export async function createPlaytestFindingFromReproduction(
    repository: Pick<PlaytestingRepositoryOps, "getEpisode" | "getLatestFindingByFingerprint" | "insertFinding">,
    workspaceId: string,
    episodeId: string
): Promise<PlaytestFinding> {
    const episode = await repository.getEpisode(workspaceId, episodeId);
    if (episode === null) {
        throw new PlaytestSessionContextError(404, "autodev_control_playtesting_episode_not_found", "The requested episode was not found.");
    }
    const refusal = playtestFindingRefusal(episode);
    if (refusal !== null) throw new PlaytestSessionContextError(409, "autodev_control_playtesting_finding_refused", refusal);
    const fingerprint = createHash("sha256")
        .update(playtestFindingIdentityHashInput(playtestReproducedFindingIdentity(episode)))
        .digest("hex");
    const previous = await repository.getLatestFindingByFingerprint(workspaceId, fingerprint);
    const finding = playtestFindingFromReproduction({ episode, fingerprint, previous });
    if (finding !== previous) await repository.insertFinding(workspaceId, finding);
    return finding;
}
