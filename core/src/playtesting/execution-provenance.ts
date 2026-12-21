import { isRecord } from "../shared/object-guards.ts";
import { SHA256_PATTERN } from "../shared/sha256.ts";
import type { PlaytestEpisode, PlaytestEpisodeIdentity } from "./artifacts.ts";
import { PLAYTEST_EXECUTION_MODES, type PlaytestExecutionMode } from "./launch-request.ts";
import { assertPlaytestPlayerDebriefForEpisode } from "./player-debrief.ts";

export const PLAYTEST_EXECUTION_SOURCE_KINDS = ["repo-checkout", "deployed-build", "URL-only", "native-install", "unknown"] as const;
export type PlaytestExecutionSourceKind = (typeof PLAYTEST_EXECUTION_SOURCE_KINDS)[number];

export const PLAYTEST_EXECUTION_REVISION_CONFIDENCE = ["verified", "unknown", "not-applicable"] as const;
export type PlaytestExecutionRevisionConfidence = (typeof PLAYTEST_EXECUTION_REVISION_CONFIDENCE)[number];

export const PLAYTEST_EXECUTION_CHECKOUT_STATES = ["clean", "dirty", "untracked", "mixed", "unknown", "not-applicable"] as const;
export type PlaytestExecutionCheckoutState = (typeof PLAYTEST_EXECUTION_CHECKOUT_STATES)[number];

export const PLAYTEST_EXECUTION_OBSERVATION_SOURCES = ["browser-ui"] as const;
export type PlaytestExecutionObservationSource = (typeof PLAYTEST_EXECUTION_OBSERVATION_SOURCES)[number];

export const PLAYTEST_EXECUTION_ACTION_SOURCES = ["browser-input"] as const;
export type PlaytestExecutionActionSource = (typeof PLAYTEST_EXECUTION_ACTION_SOURCES)[number];

/**
Exact execution mode and the evidence supporting its source/build identity.
*/
export interface PlaytestExecutionProvenance {
    readonly mode: PlaytestExecutionMode;
    readonly source: {
        readonly kind: PlaytestExecutionSourceKind;
        readonly repository: string | null;
        readonly revision: string | null;
        readonly revisionConfidence: PlaytestExecutionRevisionConfidence;
        readonly checkoutState: PlaytestExecutionCheckoutState;
        readonly artifactFingerprint: string | null;
        readonly targetId: string | null;
        readonly targetOrigin: string | null;
    };
    readonly observationSource: PlaytestExecutionObservationSource;
    readonly actionSource: PlaytestExecutionActionSource;
}

const RECORD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const COMMIT_PATTERN = /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu;
const ORIGIN_PATTERN = /^https?:\/\/[^/\s]+$/u;
const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const NOT_APPLICABLE = "not-applicable" as const;

function isNonEmptyText(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function isNullableText(value: unknown): value is string | null {
    return value === null || isNonEmptyText(value);
}

function assertSourceRevision(source: Record<string, unknown>): void {
    if (source.revisionConfidence === "verified" && source.revision === null && source.artifactFingerprint === null) {
        throw new TypeError("Verified execution provenance requires a revision or artifact fingerprint.");
    }
    if (source.revisionConfidence === NOT_APPLICABLE && (source.revision !== null || source.artifactFingerprint !== null)) {
        throw new TypeError("Not-applicable execution revisions cannot carry a revision or fingerprint.");
    }
    if (
        source.kind === "repo-checkout" &&
        source.revisionConfidence === "verified" &&
        (typeof source.repository !== "string" || typeof source.revision !== "string" || !COMMIT_PATTERN.test(source.revision))
    ) {
        throw new TypeError("A verified checkout source requires its repository and exact commit.");
    }
    if (source.kind === "URL-only" && (source.revisionConfidence !== NOT_APPLICABLE || source.revision !== null || source.repository !== null)) {
        throw new TypeError("URL-only sources cannot claim a repository commit revision.");
    }
}

/**
Validate source facts without inferring a mode from the game outcome.
*/
export function assertPlaytestExecutionProvenance(value: unknown): asserts value is PlaytestExecutionProvenance {
    if (!isRecord(value)) {
        throw new TypeError("Execution provenance must be an object.");
    }
    const source = value.source;
    if (
        !PLAYTEST_EXECUTION_MODES.includes(value.mode as PlaytestExecutionMode) ||
        !isRecord(source) ||
        !PLAYTEST_EXECUTION_SOURCE_KINDS.includes(source.kind as PlaytestExecutionSourceKind) ||
        !PLAYTEST_EXECUTION_REVISION_CONFIDENCE.includes(source.revisionConfidence as PlaytestExecutionRevisionConfidence) ||
        !PLAYTEST_EXECUTION_CHECKOUT_STATES.includes(source.checkoutState as PlaytestExecutionCheckoutState) ||
        !PLAYTEST_EXECUTION_OBSERVATION_SOURCES.includes(value.observationSource as PlaytestExecutionObservationSource) ||
        !PLAYTEST_EXECUTION_ACTION_SOURCES.includes(value.actionSource as PlaytestExecutionActionSource)
    ) {
        throw new TypeError("Execution provenance contains an unsupported value.");
    }
    for (const [field, sourceValue] of [
        ["repository", source.repository],
        ["revision", source.revision],
        ["artifactFingerprint", source.artifactFingerprint],
        ["targetId", source.targetId],
        ["targetOrigin", source.targetOrigin]
    ] as const) {
        if (sourceValue !== null && (!isNonEmptyText(sourceValue) || sourceValue.length > 2048)) {
            throw new TypeError(`Execution provenance ${field} is invalid.`);
        }
    }
    if (
        source.targetOrigin !== null &&
        (typeof source.targetOrigin !== "string" || source.targetOrigin.length > 2048 || !ORIGIN_PATTERN.test(source.targetOrigin))
    ) {
        throw new TypeError("Execution provenance target origin is invalid.");
    }
    if (typeof source.targetId !== "string" || typeof source.targetOrigin !== "string") {
        throw new TypeError("Autonomous visual provenance requires its approved browser target.");
    }
    assertSourceRevision(source);
}

/**
Validate source/build identity against the episode's execution provenance.
Visual URL sessions carry null build facts unless the source revision is
verified.
*/
export function assertPlaytestEpisodeIdentity(
    identity: unknown,
    provenance: PlaytestExecutionProvenance
): asserts identity is PlaytestEpisodeIdentity {
    if (!isRecord(identity)) {
        throw new TypeError("Playtest episode identity must be an object.");
    }
    const workspaceId = identity.workspaceId;
    const nullableTextFields = ["repository", "gameBuild", "modelId", "modelRevision"] as const;
    if (
        typeof workspaceId !== "string" ||
        !WORKSPACE_ID_PATTERN.test(workspaceId) ||
        nullableTextFields.some((field) => !isNullableText(identity[field])) ||
        (identity.buildSha !== null && (typeof identity.buildSha !== "string" || !COMMIT_PATTERN.test(identity.buildSha))) ||
        !RECORD_ID_PATTERN.test(String(identity.policyId)) ||
        !isNonEmptyText(identity.policyVersion)
    ) {
        throw new TypeError("Playtest episode identity contains invalid fields.");
    }
    for (const field of ["observationSchemaHash", "actionSchemaHash", "eventSchemaHash"] as const) {
        const value = identity[field];
        if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
            throw new TypeError(`Playtest episode identity ${field} is invalid.`);
        }
    }
    if (!isNonEmptyText(identity.runtimeVersion) || !isNonEmptyText(identity.environmentHash)) {
        throw new TypeError("Playtest episode runtime identity is invalid.");
    }
    const expectedBuildSha = provenance.source.revisionConfidence === "verified" ? provenance.source.revision : null;
    if (identity.repository !== provenance.source.repository || identity.buildSha !== expectedBuildSha || identity.gameBuild !== null) {
        throw new TypeError("Visual episodes cannot claim a build identity their source did not verify.");
    }
}

/**
Validate the episode's provenance-bound facts outside EpisodeIdentity.
*/
export function assertPlaytestEpisodeModeFacts(input: {
    readonly executionProvenance: PlaytestEpisode["executionProvenance"];
    readonly identity: Pick<PlaytestEpisodeIdentity, "policyId">;
    readonly status: PlaytestEpisode["status"];
    readonly playerDebrief: PlaytestEpisode["playerDebrief"];
    readonly frames: PlaytestEpisode["frames"];
}): void {
    assertPlaytestExecutionProvenance(input.executionProvenance);
    assertPlaytestPlayerDebriefForEpisode({
        policyId: input.identity.policyId,
        episodeStatus: input.status,
        playerDebrief: input.playerDebrief,
        frames: input.frames
    });
}
