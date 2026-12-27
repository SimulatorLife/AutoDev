/**
Finding creation from a reproduced episode (docs/playtesting-measurement-contract.md §9),
and the issue draft a finding is reviewed as.

Runtime derives the finding from persisted evidence and nothing else: the
reproduction episode's record names the source episode and the symptom it
showed again on the source's snapshot, and Core turns that into the finding's
identity, title, severity and evidence. A caller names only the episode.

An issue draft is written only when the workspace's Playtesting grant is in
force and reports issues for review; Runtime returns the draft and files,
edits or reopens nothing.
*/

import { createHash } from "node:crypto";

import {
    type PlaytestFinding,
    playtestFindingFromReproduction,
    playtestFindingIdentityHashInput,
    playtestFindingRefusal,
    type PlaytestIssueDraft,
    playtestIssueDraft,
    type PlaytestIssueDraftEpisode,
    playtestIssueDraftRefusal,
    playtestReproducedFindingIdentity,
    PLAYTESTS_ISSUE_DRAFT_MAX_LISTED_EPISODES
} from "@simulatorlife/autodev-core";
import { PlaytestRevisionConflictError } from "@simulatorlife/autodev-data/playtesting";
import type { WorkspacePlaytestingGrantRepository } from "@simulatorlife/autodev-data/workspaces";

import { type PlaytestingRepositoryOps, PlaytestSessionContextError } from "./run-control.ts";

export const PLAYTEST_FINDING_HTTP_ERROR_STATUSES = {
    autodev_control_playtesting_episode_not_found: 404,
    autodev_control_playtesting_finding_refused: 409
} as const;

export const PLAYTEST_ISSUE_DRAFT_HTTP_ERROR_STATUSES = {
    autodev_control_playtesting_finding_not_found: 404,
    autodev_control_playtesting_issue_draft_refused: 409,
    autodev_control_playtesting_grant_unreadable: 503
} as const;

/**
Create the finding a reproduced episode supports, or append this episode's
evidence to the finding that already has its identity. Asking again for an
episode the finding already cites returns it unchanged and writes nothing.
Data keeps one row per finding revision, so of concurrent requests that would
write different revisions of one finding exactly one is stored and the rest
are refused with 409; a refused request finds the stored revision on retry.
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
    if (finding === previous) return finding;
    try {
        await repository.insertFinding(workspaceId, finding);
    } catch (error) {
        if (error instanceof PlaytestRevisionConflictError) {
            throw new PlaytestSessionContextError(
                409,
                "autodev_control_playtesting_finding_refused",
                `Another request recorded revision ${String(finding.version)} of this finding first; read the finding and try again.`
            );
        }
        throw error;
    }
    return finding;
}

/**
The issue draft of a finding's latest revision, under the workspace's grant as
it stands now. A grant that cannot be read refuses the draft; it is never read
as reporting for review.
*/
export async function draftPlaytestIssue(
    repository: Pick<PlaytestingRepositoryOps, "getEpisode" | "getFinding">,
    grants: Pick<WorkspacePlaytestingGrantRepository, "read">,
    workspaceId: string,
    findingId: string
): Promise<PlaytestIssueDraft> {
    const finding = await repository.getFinding(workspaceId, findingId);
    if (finding === null) {
        throw new PlaytestSessionContextError(404, "autodev_control_playtesting_finding_not_found", "The requested finding was not found.");
    }
    let grant;
    try {
        grant = grants.read(workspaceId);
    } catch {
        throw new PlaytestSessionContextError(
            503,
            "autodev_control_playtesting_grant_unreadable",
            "The workspace's Playtesting grant could not be read."
        );
    }
    const refusal = playtestIssueDraftRefusal(grant, finding);
    if (refusal !== null) throw new PlaytestSessionContextError(409, "autodev_control_playtesting_issue_draft_refused", refusal);
    const cited = finding.evidenceRefs
        .filter((reference) => reference.kind === "episode")
        .slice(0, PLAYTESTS_ISSUE_DRAFT_MAX_LISTED_EPISODES)
        .map((reference) => reference.id);
    const episodes = await Promise.all(Array.from(new Set(cited), (episodeId) => repository.getEpisode(workspaceId, episodeId)));
    return playtestIssueDraft(
        finding,
        episodes.filter((episode): episode is NonNullable<typeof episode> & PlaytestIssueDraftEpisode => episode !== null)
    );
}
