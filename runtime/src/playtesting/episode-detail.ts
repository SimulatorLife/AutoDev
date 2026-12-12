import {
    CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID,
    controlApiPlaytestingEpisodeDetailResponseSchema,
    type ControlApiPlaytestingEpisodeDetailResponse,
    type ControlApiPlaytestingVisualAssignment,
    type PlaytestBatch,
    type PlaytestEpisode,
    playtestVisualEpisodeRecordId
} from "@simulatorlife/autodev-core";
import type { PlaytestRepository } from "@simulatorlife/autodev-data/playtesting";

import { PlaytestSessionContextError } from "./run-control.ts";

type PlaytestingEpisodeDetailRepository = Pick<
    PlaytestRepository,
    "getEpisode" | "getBatch" | "getLatestReviewForEpisode" | "getLatestDiscoveryReviewForEpisode"
>;

export class PlaytestVisualAssignmentUnavailableError extends PlaytestSessionContextError {
    constructor(message: string) {
        super(503, "autodev_control_playtesting_visual_assignment_unavailable", message);
        this.name = "PlaytestVisualAssignmentUnavailableError";
    }
}

export class PlaytestVisualAssignmentMismatchError extends PlaytestSessionContextError {
    constructor(message: string) {
        super(500, "autodev_control_playtesting_visual_assignment_mismatch", message);
        this.name = "PlaytestVisualAssignmentMismatchError";
    }
}

function resolveVisualAssignment(
    batch: PlaytestBatch | null,
    episode: PlaytestEpisode,
    workspaceId: string
): ControlApiPlaytestingVisualAssignment {
    if (batch === null) {
        throw new PlaytestVisualAssignmentUnavailableError(
            "The episode's visual assignment manifest batch could not be read."
        );
    }
    if (
        batch.executionMode !== "autonomous-visual" ||
        batch.workspaceId !== workspaceId ||
        batch.batchId !== episode.batchId
    ) {
        throw new PlaytestVisualAssignmentMismatchError(
            "The episode's visual batch does not match the requested workspace, batch, or execution mode."
        );
    }
    const manifest = batch.assignmentInventory.manifest;
    const assignmentId = episode.assignmentId;
    const assignment =
        assignmentId === null ? undefined : manifest.assignments.find((entry) => entry.assignmentId === assignmentId);
    const provenance = episode.executionProvenance;
    if (
        assignmentId === null ||
        assignment === undefined ||
        episode.episodeId !== playtestVisualEpisodeRecordId(episode.batchId, assignmentId) ||
        manifest.workspaceId !== workspaceId ||
        manifest.batchId !== episode.batchId ||
        provenance.mode !== "autonomous-visual" ||
        provenance.source.targetId !== manifest.targetId ||
        provenance.source.targetOrigin !== manifest.targetOrigin
    ) {
        throw new PlaytestVisualAssignmentMismatchError(
            "The episode's visual assignment manifest does not match its recorded identity."
        );
    }
    return {
        targetId: manifest.targetId,
        targetApprovalId: manifest.targetApprovalId,
        targetRevision: manifest.targetRevision,
        targetOrigin: manifest.targetOrigin,
        areasOfFocus: manifest.areasOfFocus
    };
}

export async function readPlaytestingEpisodeDetail(
    repository: PlaytestingEpisodeDetailRepository,
    workspaceId: string,
    episodeId: string
): Promise<ControlApiPlaytestingEpisodeDetailResponse | null> {
    const record = await repository.getEpisode(workspaceId, episodeId);
    if (record === null) return null;

    const isVisual = record.executionProvenance.mode === "autonomous-visual";
    const [latestReview, latestDiscoveryReview, batch] = await Promise.all([
        repository.getLatestReviewForEpisode(workspaceId, episodeId),
        repository.getLatestDiscoveryReviewForEpisode(workspaceId, episodeId),
        isVisual ? repository.getBatch(workspaceId, record.batchId) : Promise.resolve(null)
    ]);
    const visualAssignment = isVisual ? resolveVisualAssignment(batch, record, workspaceId) : null;

    return controlApiPlaytestingEpisodeDetailResponseSchema.parse({
        schema: CONTROL_API_PLAYTESTING_DETAIL_SCHEMA_ID,
        workspaceId,
        resource: "episode",
        readOnly: true,
        record,
        latestReview,
        latestDiscoveryReview,
        visualAssignment
    });
}
