/**
Game-neutral, read-only discovery evidence packets for autonomous-visual
episodes.

A discovery packet is the analyst's only input. It covers one or more
episodes of one workspace, and for each preserves exactly what the player
actually saw (visible observations, selected/rejected actions, pre-action
predictions, frame references and missingness). The episodes are each
other's only cross-session context. Beside them it carries the deterministic
observational measures Core computed over exactly those episodes; it carries
no score.

The packet is content-addressed (sha256 over canonical JSON) and uses the
shared trace-step, window-selection, locator-index and supplied/omitted
artifact mechanics so an analyst can cite observations by {kind,id}.
*/
import { isCount, isRecord } from "../shared/object-guards.ts";
import { SHA256_PATTERN, sha256Hex } from "../shared/sha256.ts";
import { isBoundedText as isText } from "../shared/text-guards.ts";
import {
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    type PlaytestEvidenceOmittedArtifact,
    type PlaytestEvidenceSelectionReason,
    type PlaytestEvidenceSuppliedArtifact,
    type PlaytestEvidenceTraceEvent,
    type PlaytestEvidenceTraceStep,
    type PlaytestEvidenceWindow,
    type PlaytestGameOutcomeKind,
    type PlaytestOmittedEvidenceWindow,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE,
    PLAYTESTS_GAME_OUTCOMES
} from "./artifacts.ts";
import { PLAYTESTS_MAX_ANALYSIS_SESSIONS } from "./batch-identifiers.ts";
import { canonicalPlaytestJson } from "./canonical-json.ts";
import {
    assertPlaytestEvidenceLocator,
    assertPlaytestReviewEvidenceReference,
    type PlaytestEvidenceLocator,
    type PlaytestReviewEvidenceReference
} from "./evidence-locator.ts";
import {
    assertOmittedPacketArtifacts,
    assertPacketArtifactProvenance,
    assertPlaytestEvidenceLocatorsWithinPacket,
    assertTraceStep,
    assertUniqueSelectedEventIds,
    buildBoundedEvidenceWindows,
    type EvidenceWindowLimits,
    isJson,
    isPlaytestEvidencePacketId,
    packetContentBytes,
    type PlaytestEvidencePacketArtifactView,
    type PlaytestEvidencePacketLocatorView,
    type PlaytestEvidencePacketOmittedArtifactView,
    resolveEvidenceWindowLimits,
    suppliedArtifactsFor
} from "./evidence-trace-selection.ts";
import { assertPlaytestEpisodeModeFacts } from "./execution-provenance.ts";
import { isPlaytestPersona, type PlaytestGrantReference, type PlaytestPersona, type PlaytestRecordedLaunchSource } from "./launch-request.ts";
import { playtestGrantReferenceSchema, playtestRecordedLaunchSourceSchema } from "./launch-request-schema.ts";
import {
    assertPlaytestObservationalMeasures,
    assertPlaytestObservationalMeasureValues,
    computePlaytestObservationalMeasures,
    type PlaytestObservationalMeasureValues,
    playtestObservationalMeasureValues
} from "./observational-measures.ts";
import {
    assertPlaytestPlayerDebrief,
    isPlaytestPlayerIdentity,
    isSamePlaytestPlayer,
    type PlaytestPlayerDebrief,
    type PlaytestPlayerIdentity
} from "./player-debrief.ts";
import {
    type PlaytestAssignmentManifest,
    type PlaytestMissingReason,
    PLAYTESTS_ANALYST_ROLE,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_EPISODE_STATES,
    PLAYTESTS_EPISODE_TERMINATION_REASONS,
    PLAYTESTS_MISSING_REASONS,
    type PlaytestVisualBatchAssignment
} from "./types.ts";

export const PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS = 32_768;
const MAX_SUMMARY_TEXT = 4096;
/**
Maximum length of a visible control's accessible name in the packet.

A game puts a sentence into every control's accessible name, and the
player's visible state is the analyst's evidence. The name is capped so
that one game's verbose names cannot decide how many steps of a session
the analyst can read; a capped name ends in an ellipsis and the step
records how many names were capped.
*/
export const PLAYTESTS_DISCOVERY_CONTROL_NAME_MAX_LENGTH = 120;
/**
Maximum number of visible controls the packet carries for one step.

The game decides how many controls it shows; the packet decides how many
it can carry. A step that shows more controls than this keeps the control
the player acted on plus the first controls in their recorded order, and
the step records how many controls it did not carry.
*/
export const PLAYTESTS_DISCOVERY_MAX_CONTROLS_PER_STEP = 32;
/**
Upper bound (in UTF-16 code units) for the operator-requested focus
context copied from the frozen visual assignment manifest. Mirrors the
manifest's own validation in batch-run.ts, so a packet can never widen
the focus budget the launch request allowed.
*/
export const PLAYTESTS_DISCOVERY_AREAS_OF_FOCUS_MAX_LENGTH = 2000;

export const PLAYTESTS_DISCOVERY_HYPOTHESIS_STATUSES = ["hypothesis", "not-observed"] as const;

export type PlaytestDiscoveryHypothesisStatus = (typeof PLAYTESTS_DISCOVERY_HYPOTHESIS_STATUSES)[number];

export const PLAYTESTS_DISCOVERY_OMISSION_REASONS = [
    "missing",
    "expired",
    "invalid-reference",
    "unsupported-media",
    "redacted",
    "capture-budget-exhausted",
    "step-not-selected"
] as const;

export type PlaytestDiscoveryOmissionReason = (typeof PLAYTESTS_DISCOVERY_OMISSION_REASONS)[number];

export interface PlaytestDiscoveryObservationNote {
    readonly noteId: string;
    readonly step: number;
    readonly label: string;
    readonly detail: string;
}

/**
One visible affordance of a step.

The note is the flat index of the visible affordances: a stable id for
citation and the control it points at. The control's name, role and
enabled state live in the step's visible observation, under the same
control id, and repeating them here would put the visible state of every
step into the packet a second time.
*/
export interface PlaytestDiscoveryActionReceipt {
    readonly receiptId: string;
    readonly step: number;
    readonly observationId: string;
    readonly status: "dispatched" | "refused";
    readonly refusalReason: string | null;
    readonly selectedActionId: string | null;
    readonly inputKind: "semantic-control" | "screenshot-coordinate" | "safe-key" | "no-input";
    readonly controlId: string | null;
    readonly safeKey: string | null;
    readonly coordinates: { readonly x: number; readonly y: number } | null;
    readonly intention: string;
    readonly predictedVisibleEffect: string;
    readonly visibleConsequence: unknown;
    readonly receivedAt: string;
}

export interface PlaytestDiscoveryEvidenceFrame {
    readonly frameId: string;
    readonly step: number;
    readonly frameIndex: number;
    readonly sha256: string;
    readonly capturedAt: string;
    readonly captureWidthPx: number;
    readonly captureHeightPx: number;
    readonly visibleStateRef: string | null;
    readonly reason: "captured" | "redacted" | "expired";
    readonly redactedSurfaces: readonly string[];
}

/**
One visible affordance, in the bounded form the packet carries.

The control keeps its identity, its role, its enabled state and the
accessible name the player saw. The on-screen geometry is not carried:
the captured frame is the record of where the control was.
*/
export interface PlaytestDiscoveryVisibleControl {
    readonly controlId: string;
    readonly role: string;
    readonly name: string;
    readonly enabled: boolean;
}

/**
The player's visible state for one step, in bounded form.

This is a projection of the recorded observation, never the recording
itself: the trace artifact stays the full record. The projection is
explicit about what it condensed -- how many controls the player saw,
how many the packet did not carry and how many names it capped -- so an
analyst never reads a bounded state as the whole screen.
*/
export interface PlaytestDiscoveryVisibleState {
    readonly capturedAt: string;
    readonly viewport: {
        readonly width: number;
        readonly height: number;
        readonly deviceScaleFactor: number;
    } | null;
    readonly privacyState: "clear" | "redacted";
    readonly phase: string | null;
    readonly progress: unknown;
    readonly warnings: readonly string[];
    readonly controls: readonly PlaytestDiscoveryVisibleControl[];
    /**
  How many controls the player actually saw.
  */
    readonly observedControlCount: number;
    /**
  How many of those controls the packet did not carry.
  */
    readonly omittedControlCount: number;
    /**
  How many carried names the packet capped.
  */
    readonly truncatedNameCount: number;
}

export interface PlaytestDiscoveryStepEvidence {
    readonly step: number;
    readonly phaseId: string | null;
    readonly observationVisibility: "structured" | "visual-only";
    readonly visibleObservation: PlaytestDiscoveryVisibleState;
    readonly selectedActionId: string | null;
    readonly legalActionIds: readonly string[];
    readonly preActionPrediction: {
        readonly intention: string;
        readonly predictedVisibleEffect: string;
    } | null;
    readonly authoritativeOutcome: unknown;
    readonly actionReceipt: PlaytestDiscoveryActionReceipt | null;
    readonly observationNotes: readonly PlaytestDiscoveryObservationNote[];
    readonly frameIds: readonly string[];
}

/**
One step inside a selected window.

The step's evidence is carried once, in the packet's step evidence. A
window repeats only what the selection needs: which step it covers, which
events that step recorded and which frames it captured. Repeating the
observation as well would put every step's visible state into the packet
twice, and a session of a real game does not fit the analyst's packet
budget when it is counted twice.
*/
export interface PlaytestDiscoveryEvidenceWindowStep {
    readonly step: number;
    readonly phaseId: string | null;
    readonly events: readonly PlaytestEvidenceTraceEvent[];
    readonly frameRefs: readonly PlaytestEvidenceLocator[];
}

/**
The selection record of one selected window of the source trace.
*/
export interface PlaytestDiscoveryEvidenceWindow {
    readonly startStep: number;
    readonly endStep: number;
    readonly selectionReasons: readonly PlaytestEvidenceSelectionReason[];
    readonly steps: readonly PlaytestDiscoveryEvidenceWindowStep[];
}

/**
What was launched, the workspace grant it ran under and the player it was
asked to play as, copied from the frozen assignment manifest.
*/
export interface PlaytestDiscoveryEvidenceLaunch {
    readonly source: PlaytestRecordedLaunchSource;
    readonly grant: PlaytestGrantReference | null;
    readonly persona: PlaytestPersona | null;
}

/**
One episode's evidence inside a packet.
*/
export interface PlaytestDiscoveryEpisodeEvidence {
    readonly batchId: string;
    readonly episodeId: string;
    readonly episodeRevision: number;
    readonly assignmentId: string;
    /**
  Operator-requested focus context copied verbatim from the frozen
  autonomous-visual assignment manifest. This is author intent for what
  the autonomous player should look at; it is NOT evidence that any
  visual objective, hypothesis, or finding was actually achieved. The
  packet never derives scored claims from it.
  */
    readonly areasOfFocus: string | null;
    readonly launch: PlaytestDiscoveryEvidenceLaunch;
    /**
  The agent that played, or null for a session recorded before the player
  identity was.
  */
    readonly player: PlaytestPlayerIdentity | null;
    readonly model: {
        readonly modelId: string | null;
        readonly modelRevision: string | null;
        readonly promptHash: string | null;
    };
    readonly observationMode: "browser";
    readonly executionProvenance: PlaytestEpisode["executionProvenance"];
    readonly outcome: PlaytestGameOutcomeKind;
    readonly episodeStatus: PlaytestEpisode["status"];
    readonly termination: PlaytestEpisode["termination"];
    readonly completeness: PlaytestEpisode["completeness"];
    readonly missingReasons: PlaytestEpisode["missingReasons"];
    readonly sourceStepCount: number;
    readonly chronologicalSummary: string;
    readonly traceArtifactId: string;
    readonly stepEvidence: readonly PlaytestDiscoveryStepEvidence[];
    readonly playerSelfReport: PlaytestPlayerDebrief;
    readonly frames: readonly PlaytestDiscoveryEvidenceFrame[];
    readonly omittedFrames: readonly {
        readonly frameId: string;
        readonly step: number;
        readonly reason: PlaytestDiscoveryOmissionReason;
    }[];
    readonly selectedWindows: readonly PlaytestDiscoveryEvidenceWindow[];
    readonly omittedWindows: readonly PlaytestOmittedEvidenceWindow[];
    readonly omittedArtifacts: readonly PlaytestEvidenceOmittedArtifact[];
    readonly suppliedArtifacts: readonly PlaytestEvidenceSuppliedArtifact[];
}

export interface PlaytestDiscoveryEvidencePacket {
    readonly schema: typeof PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA;
    readonly packetId: string;
    readonly packetHash: string;
    readonly analysisKind: "discovery";
    readonly workspaceId: string;
    /**
  The packet's episodes, earliest assigned first. Each is the others' only
  cross-session context.
  */
    readonly episodes: readonly PlaytestDiscoveryEpisodeEvidence[];
    /**
  The values of the observational measures over exactly these episodes,
  computed by Core; each measure's family, label and units are fixed by its id.
  */
    readonly measures: PlaytestObservationalMeasureValues;
    readonly visibleEvidenceOnly: true;
    readonly measurementVersion: string;
    /**
  The budget each episode's evidence was selected within.
  */
    readonly tokenBudget: number;
    readonly generatedAt: string;
}

export interface PlaytestDiscoveryHypothesis {
    readonly hypothesisId: string;
    readonly status: PlaytestDiscoveryHypothesisStatus;
    readonly text: string;
    readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
}

export interface PlaytestDiscoveryReviewExperiment {
    readonly hypothesis: string;
    readonly falsifier: string;
    readonly controls: readonly string[];
    readonly budget: string;
    readonly evidenceRefs: readonly PlaytestEvidenceLocator[];
}

export interface PlaytestDiscoveryReviewDraft {
    readonly reviewId: string;
    readonly packetId: string;
    readonly chronologicalSummary: string;
    readonly observations: readonly PlaytestDiscoveryHypothesis[];
    readonly interpretations: readonly PlaytestDiscoveryHypothesis[];
    readonly alternativeExplanations: readonly PlaytestDiscoveryHypothesis[];
    /**
  Claims about the packet's episodes together. Each cites evidence from at
  least two of the packet's episodes, so a one-episode packet has none.
  */
    readonly crossSessionContext: readonly PlaytestDiscoveryHypothesis[];
    readonly experiments: readonly PlaytestDiscoveryReviewExperiment[];
    readonly authorRole: typeof PLAYTESTS_ANALYST_ROLE;
}

export interface BuildPlaytestDiscoveryEpisodeEvidenceInput {
    readonly episode: PlaytestEpisode;
    readonly visualBatch: {
        readonly batchId: string;
        readonly workspaceId: string;
        readonly assignmentManifest: PlaytestAssignmentManifest;
    };
    readonly stepEvidence: readonly PlaytestDiscoveryStepEvidence[];
    readonly frames: readonly PlaytestDiscoveryEvidenceFrame[];
    readonly omittedFrames?: readonly {
        readonly frameId: string;
        readonly step: number;
        readonly reason: PlaytestDiscoveryOmissionReason;
    }[];
    readonly omittedArtifacts?: readonly PlaytestEvidenceOmittedArtifact[];
    readonly frameHashes: Readonly<Record<string, string>>;
    readonly traceHash: string;
    readonly modelId: string | null;
    readonly modelRevision: string | null;
    readonly promptHash: string | null;
    readonly chronologicalSummary: string;
    readonly maxWindows?: number;
    readonly maxSelectedSteps?: number;
    readonly windowRadius?: number;
}

export interface BuildPlaytestDiscoveryEvidencePacketInput {
    readonly packetId: string;
    readonly workspaceId: string;
    readonly episodes: readonly BuildPlaytestDiscoveryEpisodeEvidenceInput[];
    readonly measurementVersion: string;
    readonly tokenBudget: number;
    readonly generatedAt: string;
}

const VISUAL_MODE = "autonomous-visual" as const;
const TARGET_REASON_REDACTED = "redacted" as const;

function assertVisualBatchContract(input: {
    readonly batchId: string;
    readonly workspaceId: string;
    readonly assignmentManifest: PlaytestAssignmentManifest;
}): void {
    const manifest = input.assignmentManifest;
    if (
        manifest.schema !== PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA ||
        manifest.mode !== "autonomous-visual" ||
        manifest.batchId !== input.batchId ||
        manifest.workspaceId !== input.workspaceId
    ) {
        throw new TypeError("Discovery packets require a frozen autonomous-visual batch inventory.");
    }
}

function episodeLaunch(record: {
    readonly launchSource: PlaytestRecordedLaunchSource;
    readonly grant: PlaytestGrantReference | null;
    readonly persona: PlaytestPersona | null;
}): PlaytestDiscoveryEvidenceLaunch {
    return { source: record.launchSource, grant: record.grant, persona: record.persona };
}

function assertDiscoveryEpisodeBinding(input: {
    readonly episode: PlaytestEpisode;
    readonly assignmentManifest: PlaytestAssignmentManifest;
}): PlaytestVisualBatchAssignment {
    assertPlaytestEpisodeModeFacts(input.episode);
    const { episode, assignmentManifest } = input;
    if (
        episode.batchId !== assignmentManifest.batchId ||
        episode.identity.workspaceId !== assignmentManifest.workspaceId ||
        canonicalPlaytestJson(episodeLaunch(episode)) !== canonicalPlaytestJson(episodeLaunch(assignmentManifest))
    ) {
        throw new TypeError("Discovery packet episode does not match the frozen manifest's launch.");
    }
    const matchingAssignments = assignmentManifest.assignments.filter((candidate) => candidate.assignmentId === episode.assignmentId);
    const assignment = matchingAssignments.length === 1 ? matchingAssignments[0] : undefined;
    if (!assignment || !isSamePlaytestPlayer(episode.identity.player, assignmentManifest.player)) {
        throw new TypeError("Discovery packet episode does not match its frozen visual assignment identity.");
    }
    if (
        episode.executionProvenance.mode !== VISUAL_MODE ||
        episode.executionProvenance.actionSource !== "browser-input" ||
        episode.executionProvenance.observationSource !== "browser-ui"
    ) {
        throw new TypeError("Visual discovery packets require a browser-observed, browser-input episode.");
    }
    return assignment;
}

function assertFrameHashBinding(input: {
    readonly frames: readonly PlaytestDiscoveryEvidenceFrame[];
    readonly frameHashes: Readonly<Record<string, string>>;
}): void {
    const frameIds = new Set<string>();
    for (const frame of input.frames) {
        if (frameIds.has(frame.frameId)) {
            throw new TypeError("Discovery packet frame identifiers must be unique.");
        }
        frameIds.add(frame.frameId);
        if (
            !isText(frame.frameId) ||
            !isCount(frame.step) ||
            !isCount(frame.frameIndex) ||
            !SHA256_PATTERN.test(frame.sha256) ||
            !isText(frame.capturedAt) ||
            !isCount(frame.captureWidthPx) ||
            !isCount(frame.captureHeightPx) ||
            !["captured", "redacted", "expired"].includes(frame.reason as string)
        ) {
            throw new TypeError("Discovery packet frame metadata is malformed.");
        }
        if (input.frameHashes[frame.frameId] !== frame.sha256) {
            throw new TypeError("Discovery packet frame sha256 contradicts Runtime's recorded frame hash.");
        }
    }
}

/**
The packet's frames and the packet's step records must describe the same
evidence: every carried frame is cited by a step record, and every frame a
step record cites is carried.
*/
function assertFrameCitationBinding(input: {
    readonly stepEvidence: readonly PlaytestDiscoveryStepEvidence[];
    readonly frames: readonly PlaytestDiscoveryEvidenceFrame[];
}): void {
    const frameIds = new Set<string>();
    for (const frame of input.frames) {
        frameIds.add(frame.frameId);
    }
    const stepFrameIds = new Set<string>();
    for (const step of input.stepEvidence) {
        for (const frameId of step.frameIds) {
            if (!frameIds.has(frameId)) {
                throw new TypeError("Discovery packet step cites a frame that is not bound by the packet.");
            }
            stepFrameIds.add(frameId);
        }
    }
    for (const frame of input.frames) {
        if (!stepFrameIds.has(frame.frameId)) {
            throw new TypeError("Discovery packet frame is not cited by any player-visible step.");
        }
    }
}

function assertOmittedFrameBookkeeping(input: {
    readonly frames: readonly PlaytestDiscoveryEvidenceFrame[];
    readonly omittedFrames: ReadonlyArray<{
        readonly frameId: string;
        readonly step: number;
        readonly reason: PlaytestDiscoveryOmissionReason;
    }>;
    readonly suppliedFrameIds: ReadonlySet<string>;
}): void {
    const seen = new Set<string>();
    for (const omitted of input.omittedFrames) {
        if (
            !isText(omitted.frameId) ||
            !isCount(omitted.step) ||
            !PLAYTESTS_DISCOVERY_OMISSION_REASONS.includes(omitted.reason as PlaytestDiscoveryOmissionReason) ||
            input.suppliedFrameIds.has(omitted.frameId) ||
            seen.has(omitted.frameId)
        ) {
            throw new TypeError("Discovery packet omitted-frame record is malformed.");
        }
        const stillCaptured = input.frames.some((frame) => frame.frameId === omitted.frameId);
        if (stillCaptured) {
            throw new TypeError("Discovery packet omitted-frame record conflicts with a captured frame.");
        }
        seen.add(omitted.frameId);
    }
}

function discoveryPacketContentBytes(packet: object): number {
    return packetContentBytes(packet);
}

function buildDiscoveryEpisodeValue(input: {
    readonly data: BuildPlaytestDiscoveryEpisodeEvidenceInput;
    readonly assignment: PlaytestVisualBatchAssignment;
    readonly windows: readonly PlaytestEvidenceWindow[];
    readonly omitted: readonly PlaytestOmittedEvidenceWindow[];
    readonly suppliedArtifacts: readonly PlaytestEvidenceSuppliedArtifact[];
    readonly traceArtifactId: string;
    readonly stepEvidence: readonly PlaytestDiscoveryStepEvidence[];
    readonly frames: readonly PlaytestDiscoveryEvidenceFrame[];
    readonly omittedFrames: readonly {
        readonly frameId: string;
        readonly step: number;
        readonly reason: PlaytestDiscoveryOmissionReason;
    }[];
    readonly omittedArtifacts: readonly PlaytestEvidenceOmittedArtifact[];
}): PlaytestDiscoveryEpisodeEvidence {
    const { data, assignment, windows, omitted, suppliedArtifacts } = input;
    const manifest = data.visualBatch.assignmentManifest;
    assertPlaytestEpisodeModeFacts(data.episode);
    return {
        batchId: manifest.batchId,
        episodeId: data.episode.episodeId,
        episodeRevision: data.episode.revision,
        assignmentId: assignment.assignmentId,
        playerSelfReport: data.episode.playerDebrief,
        areasOfFocus: manifest.areasOfFocus,
        launch: episodeLaunch(manifest),
        player: manifest.player,
        model: {
            modelId: data.modelId,
            modelRevision: data.modelRevision,
            promptHash: data.promptHash
        },
        observationMode: "browser",
        executionProvenance: data.episode.executionProvenance,
        outcome: data.episode.outcome,
        episodeStatus: data.episode.status,
        termination: data.episode.termination,
        completeness: data.episode.completeness,
        missingReasons: data.episode.missingReasons,
        sourceStepCount: data.episode.stepCount,
        chronologicalSummary: data.chronologicalSummary.trim(),
        traceArtifactId: input.traceArtifactId,
        stepEvidence: input.stepEvidence,
        frames: input.frames,
        omittedFrames: input.omittedFrames,
        selectedWindows: windows.map(discoveryWindowValue),
        omittedWindows: omitted,
        omittedArtifacts: input.omittedArtifacts,
        suppliedArtifacts
    };
}

/**
The selection record of a window.

The packet carries each step's visible evidence once, in its step
evidence. A window says which steps it covers and which frames and events
those steps recorded, and nothing more: repeating the observation here
would put every step's visible state into the packet a second time, and a
session of a real game does not fit the analyst's packet budget when it is
counted twice.
*/
function discoveryWindowValue(window: PlaytestEvidenceWindow): PlaytestDiscoveryEvidenceWindow {
    return {
        startStep: window.startStep,
        endStep: window.endStep,
        selectionReasons: window.selectionReasons,
        steps: window.steps.map((step) => ({
            step: step.step,
            phaseId: step.phaseId,
            events: step.events,
            frameRefs: step.frameRefs
        }))
    };
}

function resolveDiscoveryWindowLimits(input: {
    readonly maxWindows?: number;
    readonly maxSelectedSteps?: number;
    readonly windowRadius?: number;
}): EvidenceWindowLimits {
    return resolveEvidenceWindowLimits(input);
}

function assertDiscoveryEpisodeIdentity(episode: PlaytestEpisode): void {
    assertPlaytestEpisodeModeFacts(episode);
    if (episode.schema !== PLAYTESTS_EPISODE_SCHEMA) {
        throw new TypeError("Discovery packets require the canonical Episode schema.");
    }
    if (!["completed", "started", "budget-truncated", "cancelled", "crashed", "infrastructure-failed"].includes(episode.status)) {
        throw new TypeError("Discovery packets require a recorded visual episode state.");
    }
    if (typeof episode.trace !== "object" || episode.trace === null || episode.trace.kind !== "replay-segment") {
        throw new TypeError("Discovery packets require a trace artifact locator for the visual trace.");
    }
}

const DISCOVERY_PACKET_OVER_BUDGET = "Discovery evidence packet exceeds its window/token budget.";

/**
One episode's evidence, its windows selected within `byteBudget`.
*/
function buildDiscoveryEpisodeEvidence(input: BuildPlaytestDiscoveryEpisodeEvidenceInput, byteBudget: number): PlaytestDiscoveryEpisodeEvidence {
    const limits = resolveDiscoveryWindowLimits(input);
    assertDiscoveryEpisodeIdentity(input.episode);
    assertVisualBatchContract({
        batchId: input.visualBatch.batchId,
        workspaceId: input.visualBatch.workspaceId,
        assignmentManifest: input.visualBatch.assignmentManifest
    });
    const assignment = assertDiscoveryEpisodeBinding({
        episode: input.episode,
        assignmentManifest: input.visualBatch.assignmentManifest
    });
    if (
        !SHA256_PATTERN.test(input.traceHash) ||
        !PLAYTESTS_GAME_OUTCOMES.includes(input.episode.outcome as PlaytestGameOutcomeKind) ||
        !isRecord(input.frameHashes)
    ) {
        throw new TypeError("Discovery packet episode identity is invalid.");
    }
    if (Object.values(input.frameHashes).some((hash) => typeof hash !== "string" || !SHA256_PATTERN.test(hash))) {
        throw new TypeError("Discovery packet frame hash is invalid.");
    }
    if (input.episode.stepCount < 1 || input.stepEvidence.length !== input.episode.stepCount) {
        throw new RangeError("Discovery packet requires one step record per persisted step.");
    }
    for (const [index, step] of input.stepEvidence.entries()) {
        if (!isCount(step.step) || step.step !== index) {
            throw new RangeError("Discovery packet step record index must match the persisted step ordinal.");
        }
        if (step.phaseId !== null && !isText(step.phaseId)) {
            throw new TypeError("Discovery packet step evidence phaseId is invalid.");
        }
        assertPlaytestDiscoveryVisibleState(step.visibleObservation);
    }
    assertFrameHashBinding({
        frames: input.frames,
        frameHashes: input.frameHashes
    });
    const suppliedFrameIds = new Set(input.frames.map((frame) => frame.frameId));
    assertOmittedFrameBookkeeping({
        frames: input.frames,
        omittedFrames: input.omittedFrames ?? [],
        suppliedFrameIds
    });
    for (const step of input.stepEvidence) {
        for (const frame of step.frameIds) {
            if (!suppliedFrameIds.has(frame)) {
                throw new TypeError("Discovery packet step cites a frame outside the supplied artifact set.");
            }
        }
    }
    if (!isText(input.chronologicalSummary)) {
        throw new TypeError("Discovery packet chronological summary is invalid.");
    }
    const traceSteps: readonly PlaytestEvidenceTraceStep[] = input.stepEvidence.map((step) => ({
        step: step.step,
        phaseId: step.phaseId,
        revisionBefore: step.step,
        revisionAfter: step.step + 1,
        observationVisibility: step.observationVisibility === "structured" ? "structured" : "visual-only",
        visibleObservation: step.visibleObservation as never,
        legalActionIds: step.legalActionIds,
        selectedActionId: step.selectedActionId,
        preActionPrediction: step.preActionPrediction as never,
        authoritativeOutcome: step.authoritativeOutcome as never,
        events: [],
        frameRefs: step.frameIds.map((id, frameIndex) => ({
            kind: "frame",
            id,
            frameIndex,
            step: step.step
        }))
    }));
    for (const [index, step] of traceSteps.entries()) {
        assertTraceStep(step, index);
    }
    const provisional = buildBoundedEvidenceWindows({
        traceSteps,
        limits,
        packetByteBudget: byteBudget,
        tokenBudget: byteBudget,
        buildValue: (windows, omitted) => {
            const selectedSteps = new Set<number>();
            for (const window of windows) {
                for (const step of window.steps) selectedSteps.add(step.step);
            }
            // The packet carries the steps it selected, not every persisted step:
            // the selection is what its windows cite, and it is what lets the
            // packet's byte budget shed ordinary-sample steps instead of failing.
            const stepEvidence = input.stepEvidence.filter((step) => selectedSteps.has(step.step));
            const frames = input.frames.filter((frame) => selectedSteps.has(frame.step));
            const unselectedFrames = input.frames.filter((frame) => !selectedSteps.has(frame.step));
            const suppliedArtifacts = suppliedArtifactsFor({
                windows,
                hashes: input.frameHashes,
                traceArtifactId: input.episode.trace!.id,
                traceHash: input.traceHash
            });
            return buildDiscoveryEpisodeValue({
                data: input,
                assignment,
                windows,
                omitted,
                suppliedArtifacts,
                traceArtifactId: input.episode.trace!.id,
                stepEvidence,
                frames,
                omittedFrames: [
                    ...(input.omittedFrames ?? []),
                    ...unselectedFrames.map((frame) => ({
                        frameId: frame.frameId,
                        step: frame.step,
                        reason: "step-not-selected" as const
                    }))
                ],
                omittedArtifacts: [
                    ...(input.omittedArtifacts ?? []),
                    ...unselectedFrames.map((frame) => ({
                        kind: "frame" as const,
                        artifactId: frame.frameId,
                        step: frame.step,
                        reason: "step-not-selected" as const
                    }))
                ]
            });
        }
    });
    if (packetContentBytes(provisional) > byteBudget) {
        throw new RangeError(DISCOVERY_PACKET_OVER_BUDGET);
    }
    return provisional;
}

/**
A packet over one or more episodes of one workspace, earliest assigned
first, holding at most `tokenBudget` bytes per episode. The measures are
computed here over exactly the packet's episodes; what they and the rest of
the envelope take is shared out across the episodes first, and each
episode's windows are selected within what remains of its share.
*/
export function buildPlaytestDiscoveryEvidencePacket(input: BuildPlaytestDiscoveryEvidencePacketInput): PlaytestDiscoveryEvidencePacket {
    if (
        !isPlaytestEvidencePacketId(input.packetId) ||
        !isText(input.workspaceId) ||
        !isText(input.measurementVersion) ||
        !isCount(input.tokenBudget, PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS) ||
        input.tokenBudget === 0 ||
        !Number.isFinite(Date.parse(input.generatedAt))
    ) {
        throw new TypeError("Discovery packet identity or budget is invalid.");
    }
    if (input.episodes.length === 0 || input.episodes.length > PLAYTESTS_MAX_ANALYSIS_SESSIONS) {
        throw new RangeError(`A discovery packet covers between 1 and ${String(PLAYTESTS_MAX_ANALYSIS_SESSIONS)} episodes.`);
    }
    if (new Set(input.episodes.map((entry) => entry.episode.episodeId)).size !== input.episodes.length) {
        throw new TypeError("A discovery packet covers each episode once.");
    }
    if (input.episodes.some((entry) => entry.visualBatch.workspaceId !== input.workspaceId)) {
        throw new TypeError("A discovery packet covers episodes of one workspace.");
    }
    const episodes = input.episodes.toSorted(compareAssignedEpisodes);
    const measures = playtestObservationalMeasureValues(computePlaytestObservationalMeasures(episodes.map((entry) => entry.episode)));
    const envelope = {
        schema: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA,
        packetId: input.packetId,
        packetHash: "0".repeat(64),
        analysisKind: "discovery",
        workspaceId: input.workspaceId,
        episodes: [],
        measures,
        visibleEvidenceOnly: true,
        measurementVersion: input.measurementVersion,
        tokenBudget: input.tokenBudget,
        generatedAt: new Date(input.generatedAt).toISOString()
    } as const satisfies PlaytestDiscoveryEvidencePacket;
    // The envelope's share, with the separators between episodes, comes out of
    // every episode's budget alike.
    const sharedBytes = packetContentBytes(envelope) + episodes.length - 1;
    const episodeBudget = input.tokenBudget - Math.ceil(sharedBytes / episodes.length);
    if (episodeBudget < 1) {
        throw new RangeError(DISCOVERY_PACKET_OVER_BUDGET);
    }
    const provisional: PlaytestDiscoveryEvidencePacket = {
        ...envelope,
        episodes: episodes.map((entry) => buildDiscoveryEpisodeEvidence(entry, episodeBudget))
    };
    const finalPacket: PlaytestDiscoveryEvidencePacket = { ...provisional, packetHash: sha256Hex(canonicalPlaytestJson(provisional)) };
    if (packetContentBytes(finalPacket) > input.tokenBudget * episodes.length) {
        throw new RangeError(DISCOVERY_PACKET_OVER_BUDGET);
    }
    return finalPacket;
}

/**
Earliest assigned first, then by id, so one set of episodes always makes one
packet whatever order it was requested in.
*/
function compareAssignedEpisodes(left: { readonly episode: PlaytestEpisode }, right: { readonly episode: PlaytestEpisode }): number {
    return (
        Date.parse(left.episode.assignedAt) - Date.parse(right.episode.assignedAt) ||
        (left.episode.episodeId < right.episode.episodeId ? -1 : left.episode.episodeId > right.episode.episodeId ? 1 : 0)
    );
}

export function discoveryEvidencePacketContentBytes(packet: PlaytestDiscoveryEvidencePacket): number {
    return discoveryPacketContentBytes(packet);
}

const DISCOVERY_PACKET_KEYS = new Set([
    "schema",
    "packetId",
    "packetHash",
    "analysisKind",
    "workspaceId",
    "episodes",
    "measures",
    "visibleEvidenceOnly",
    "measurementVersion",
    "tokenBudget",
    "generatedAt"
]);

const DISCOVERY_EPISODE_KEYS = new Set([
    "batchId",
    "episodeId",
    "episodeRevision",
    "assignmentId",
    "areasOfFocus",
    "launch",
    "player",
    "model",
    "observationMode",
    "executionProvenance",
    "outcome",
    "episodeStatus",
    "termination",
    "completeness",
    "missingReasons",
    "sourceStepCount",
    "chronologicalSummary",
    "traceArtifactId",
    "stepEvidence",
    "playerSelfReport",
    "frames",
    "omittedFrames",
    "selectedWindows",
    "omittedWindows",
    "omittedArtifacts",
    "suppliedArtifacts"
]);

export function assertPlaytestDiscoveryEvidencePacket(value: unknown): asserts value is PlaytestDiscoveryEvidencePacket {
    if (
        !isRecord(value) ||
        value.schema !== PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_SCHEMA ||
        Object.keys(value).length !== DISCOVERY_PACKET_KEYS.size ||
        Object.keys(value).some((key) => !DISCOVERY_PACKET_KEYS.has(key))
    ) {
        throw new TypeError("Discovery evidence packet has unknown or missing fields.");
    }
    assertDiscoveryPacketKind(value);
    if (
        !isPlaytestEvidencePacketId(value.packetId) ||
        !isText(value.packetHash) ||
        !SHA256_PATTERN.test(value.packetHash) ||
        !isText(value.workspaceId) ||
        !isText(value.measurementVersion) ||
        !isCount(value.tokenBudget, PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MAX_TOKENS) ||
        value.tokenBudget === 0 ||
        !Number.isFinite(Date.parse(String(value.generatedAt)))
    ) {
        throw new TypeError("Discovery evidence packet identity or budget is invalid.");
    }
    if (!Array.isArray(value.episodes) || value.episodes.length === 0 || value.episodes.length > PLAYTESTS_MAX_ANALYSIS_SESSIONS) {
        throw new TypeError(`A discovery evidence packet covers between 1 and ${String(PLAYTESTS_MAX_ANALYSIS_SESSIONS)} episodes.`);
    }
    for (const episode of value.episodes) assertDiscoveryEpisodeEvidence(episode);
    const episodes = value.episodes as readonly PlaytestDiscoveryEpisodeEvidence[];
    if (new Set(episodes.map((episode) => episode.episodeId)).size !== episodes.length) {
        throw new TypeError("A discovery evidence packet covers each episode once.");
    }
    // A locator names an event or frame by id alone, so no id may stand for evidence in two episodes.
    assertUniqueSelectedEventIds(episodes.flatMap((episode) => episode.selectedWindows));
    const frameIds = episodes.flatMap((episode) => episode.frames.map((frame) => frame.frameId));
    if (new Set(frameIds).size !== frameIds.length) {
        throw new TypeError("Discovery evidence packet frame ids must be unique across its episodes.");
    }
    assertPlaytestObservationalMeasureValues(value.measures);
    if (value.measures.episodes !== episodes.length) {
        throw new TypeError("Discovery evidence packet measures must cover exactly its episodes.");
    }
    if (packetContentBytes(value) > (value.tokenBudget as number) * episodes.length) {
        throw new RangeError(DISCOVERY_PACKET_OVER_BUDGET);
    }
}

function assertDiscoveryEpisodeEvidence(value: unknown): asserts value is PlaytestDiscoveryEpisodeEvidence {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== DISCOVERY_EPISODE_KEYS.size ||
        Object.keys(value).some((key) => !DISCOVERY_EPISODE_KEYS.has(key))
    ) {
        throw new TypeError("Discovery evidence packet episode has unknown or missing fields.");
    }
    if (
        !isText(value.batchId) ||
        !isText(value.episodeId) ||
        !isCount(value.episodeRevision) ||
        !isText(value.assignmentId) ||
        !PLAYTESTS_GAME_OUTCOMES.includes(value.outcome as PlaytestGameOutcomeKind) ||
        !PLAYTESTS_EPISODE_STATES.includes(value.episodeStatus as PlaytestEpisode["status"]) ||
        !isRecord(value.termination) ||
        !PLAYTESTS_EPISODE_TERMINATION_REASONS.includes(value.termination.reason as PlaytestEpisode["termination"]["reason"]) ||
        (value.termination.step !== null && !isCount(value.termination.step)) ||
        !["complete", "partial", "unknown"].includes(value.completeness as string) ||
        !Array.isArray(value.missingReasons) ||
        value.missingReasons.some((reason) => !PLAYTESTS_MISSING_REASONS.includes(reason as PlaytestMissingReason)) ||
        !isCount(value.sourceStepCount) ||
        value.sourceStepCount === 0 ||
        value.observationMode !== "browser" ||
        !isText(value.chronologicalSummary, MAX_SUMMARY_TEXT) ||
        !isText(value.traceArtifactId)
    ) {
        throw new TypeError("Discovery evidence packet episode identity is invalid.");
    }
    assertPlaytestPlayerDebrief(value.playerSelfReport);
    assertPlayerSelfReportFrameReferences(
        value.playerSelfReport as PlaytestPlayerDebrief,
        value.frames as PlaytestDiscoveryEvidenceFrame[],
        value.omittedFrames as PlaytestDiscoveryEpisodeEvidence["omittedFrames"]
    );
    assertLaunch(value.launch);
    assertPlayer(value.player);
    assertModel(value.model);
    assertDiscoveryPacketAreasOfFocus(value);
    if (!Array.isArray(value.stepEvidence) || !Array.isArray(value.frames) || !Array.isArray(value.omittedFrames)) {
        throw new TypeError("Discovery evidence packet step/frame/omitted arrays are malformed.");
    }
    assertDiscoveryPacketStepRecords(value.stepEvidence);
    const frameIds = assertDiscoveryPacketFrameRecords(value.frames as readonly PlaytestDiscoveryEvidenceFrame[]);
    assertDiscoveryPacketOmittedFrameRecords(value.omittedFrames, frameIds);
    assertPacketArtifactProvenance(value as unknown as PlaytestEvidencePacketArtifactView);
    assertOmittedPacketArtifacts(value as unknown as PlaytestEvidencePacketOmittedArtifactView);
    assertFrameCitationBinding({
        stepEvidence: value.stepEvidence as readonly PlaytestDiscoveryStepEvidence[],
        frames: value.frames as readonly PlaytestDiscoveryEvidenceFrame[]
    });
    if (!Array.isArray(value.selectedWindows) || !Array.isArray(value.omittedWindows)) {
        throw new TypeError("Discovery evidence packet window arrays are malformed.");
    }
    const selectedWindows = value.selectedWindows as readonly PlaytestDiscoveryEvidenceWindow[];
    const omittedWindows = value.omittedWindows as readonly PlaytestOmittedEvidenceWindow[];
    assertDiscoveryPacketSelectedWindows(selectedWindows);
    assertDiscoveryPacketOmittedWindows(omittedWindows);
    assertDiscoveryPacketWindowPartition(selectedWindows, omittedWindows, value.sourceStepCount);
    // The packet carries the steps it selected: the step records and the
    // windows cite the same evidence, and the steps the packet left out stay
    // recorded in the omitted windows.
    assertDiscoveryPacketStepWindowMatch(selectedWindows, value.stepEvidence as readonly PlaytestDiscoveryStepEvidence[]);
}

function assertDiscoveryPacketKind(value: Record<string, unknown>): void {
    if (value.analysisKind !== "discovery") {
        throw new TypeError('Discovery evidence packet must declare analysisKind="discovery".');
    }
    if (value.visibleEvidenceOnly !== true) {
        throw new TypeError("Discovery evidence packet must keep player-visible evidence only.");
    }
}

function assertDiscoveryPacketAreasOfFocus(value: Record<string, unknown>): void {
    if (value.areasOfFocus !== null && !isText(value.areasOfFocus, PLAYTESTS_DISCOVERY_AREAS_OF_FOCUS_MAX_LENGTH)) {
        throw new TypeError("Discovery evidence packet areasOfFocus is outside its bounded focus contract.");
    }
}

function assertDiscoveryPacketStepRecords(steps: readonly unknown[]): void {
    const stepIds = new Set<number>();
    for (const step of steps) {
        assertStepEvidence(step);
        if (stepIds.has(step.step)) {
            throw new TypeError("Discovery evidence packet step evidence contains a duplicate step ordinal.");
        }
        stepIds.add(step.step);
    }
}

function assertDiscoveryPacketFrameRecords(frames: readonly PlaytestDiscoveryEvidenceFrame[]): Set<string> {
    const frameIds = new Set<string>();
    for (const frame of frames) {
        assertFrame(frame);
        if (frameIds.has(frame.frameId)) {
            throw new TypeError("Discovery evidence packet frames contain a duplicate frameId.");
        }
        frameIds.add(frame.frameId);
    }
    return frameIds;
}

function assertDiscoveryPacketOmittedFrameRecords(omittedFrames: readonly unknown[], frameIds: ReadonlySet<string>): void {
    for (const omitted of omittedFrames) {
        if (
            !isRecord(omitted) ||
            Object.keys(omitted).length !== 3 ||
            Object.keys(omitted).some((key) => !["frameId", "step", "reason"].includes(key)) ||
            !isText(omitted.frameId) ||
            !isCount(omitted.step) ||
            !PLAYTESTS_DISCOVERY_OMISSION_REASONS.includes(omitted.reason as PlaytestDiscoveryOmissionReason) ||
            frameIds.has(omitted.frameId)
        ) {
            throw new TypeError("Discovery evidence packet omitted-frame record is malformed.");
        }
    }
}

function assertDiscoveryPacketSelectedWindows(windows: readonly PlaytestDiscoveryEvidenceWindow[]): void {
    for (const window of windows) {
        assertSelectedWindow(window);
    }
}

function assertDiscoveryPacketOmittedWindows(windows: readonly unknown[]): void {
    for (const window of windows) {
        if (
            !isRecord(window) ||
            Object.keys(window).length !== 3 ||
            Object.keys(window).some((key) => !["startStep", "endStep", "reason"].includes(key)) ||
            !isCount(window.startStep) ||
            !isCount(window.endStep) ||
            window.endStep < window.startStep ||
            !["ordinary-sampling", "packet-budget"].includes(window.reason as string)
        ) {
            throw new TypeError("Discovery evidence packet omitted-window record is malformed.");
        }
    }
}

function assertDiscoveryPacketWindowPartition(
    selectedWindows: readonly PlaytestDiscoveryEvidenceWindow[],
    omittedWindows: readonly PlaytestOmittedEvidenceWindow[],
    sourceStepCount: number
): void {
    const partition = [
        ...selectedWindows.map((window) => ({
            kind: "selected" as const,
            startStep: window.startStep,
            endStep: window.endStep
        })),
        ...omittedWindows.map((window) => ({
            kind: "omitted" as const,
            startStep: window.startStep,
            endStep: window.endStep
        }))
    ].sort((left, right) => left.startStep - right.startStep);
    let cursor = 0;
    for (const range of partition) {
        if (range.startStep !== cursor || range.endStep >= sourceStepCount) {
            throw new TypeError("Discovery evidence packet selected and omitted windows do not partition the source trace.");
        }
        cursor = range.endStep + 1;
    }
    if (cursor !== sourceStepCount) {
        throw new TypeError("Discovery evidence packet leaves source steps unaccounted.");
    }
}

function assertDiscoveryPacketStepWindowMatch(
    selectedWindows: readonly PlaytestDiscoveryEvidenceWindow[],
    stepEvidence: readonly { readonly step: number }[]
): void {
    const selectedSteps = selectedWindows.flatMap((window) => window.steps.map((step) => step.step));
    const recordedSteps = stepEvidence.map((step) => step.step);
    if (recordedSteps.length !== selectedSteps.length || recordedSteps.some((step, index) => step !== selectedSteps[index])) {
        throw new TypeError("Discovery evidence packet step records do not match the selected windows.");
    }
}

function assertPlayerSelfReportFrameReferences(
    report: PlaytestPlayerDebrief,
    frames: readonly PlaytestDiscoveryEvidenceFrame[],
    omittedFrames: readonly { readonly frameId: string; readonly step: number }[]
): void {
    const references =
        report.status === "complete" ? report.focusInterpretation.evidence : report.status === "partial" ? [report.checkpoint.evidence] : [];
    for (const reference of references) {
        const isIncluded = frames.some(
            (frame) => frame.frameId === reference.id && frame.step === reference.step && frame.frameIndex === reference.frameIndex
        );
        const isOmitted = omittedFrames.some((frame) => frame.frameId === reference.id && frame.step === reference.step);
        if (!isIncluded && !isOmitted) {
            throw new TypeError("Player self-report frame reference does not resolve to packet frame evidence or omission receipt.");
        }
    }
}

function assertLaunch(value: unknown): asserts value is PlaytestDiscoveryEvidenceLaunch {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 3 ||
        !playtestRecordedLaunchSourceSchema.safeParse(value.source).success ||
        !playtestGrantReferenceSchema.nullable().safeParse(value.grant).success ||
        (value.persona !== null && !isPlaytestPersona(value.persona))
    ) {
        throw new TypeError("Discovery evidence packet launch identity is malformed.");
    }
}

function assertPlayer(value: unknown): asserts value is PlaytestDiscoveryEpisodeEvidence["player"] {
    if (value !== null && !isPlaytestPlayerIdentity(value)) {
        throw new TypeError("Discovery evidence packet player binding is malformed.");
    }
}

function assertModel(value: unknown): asserts value is PlaytestDiscoveryEpisodeEvidence["model"] {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 3 ||
        Object.keys(value).some((key) => !["modelId", "modelRevision", "promptHash"].includes(key)) ||
        (value.modelId !== null && !isText(value.modelId)) ||
        (value.modelRevision !== null && !isText(value.modelRevision)) ||
        (value.promptHash !== null && (typeof value.promptHash !== "string" || !SHA256_PATTERN.test(value.promptHash)))
    ) {
        throw new TypeError("Discovery evidence packet model identity is malformed.");
    }
}

function assertFrame(value: unknown): asserts value is PlaytestDiscoveryEvidenceFrame {
    if (
        !isRecord(value) ||
        !isText(value.frameId) ||
        !isCount(value.step) ||
        !isCount(value.frameIndex) ||
        typeof value.sha256 !== "string" ||
        !SHA256_PATTERN.test(value.sha256) ||
        !isText(value.capturedAt) ||
        !isCount(value.captureWidthPx) ||
        !isCount(value.captureHeightPx) ||
        !["captured", "redacted", "expired"].includes(value.reason as string) ||
        !Array.isArray(value.redactedSurfaces) ||
        value.redactedSurfaces.some((surface) => !isText(surface)) ||
        (value.visibleStateRef !== null && !isText(value.visibleStateRef))
    ) {
        throw new TypeError("Discovery evidence packet frame metadata is malformed.");
    }
}

function assertSelectedWindow(value: unknown): asserts value is PlaytestDiscoveryEvidenceWindow {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 4 ||
        Object.keys(value).some((key) => !["startStep", "endStep", "selectionReasons", "steps"].includes(key)) ||
        !isCount(value.startStep) ||
        !isCount(value.endStep) ||
        value.endStep < value.startStep ||
        !Array.isArray(value.selectionReasons) ||
        value.selectionReasons.length === 0 ||
        value.selectionReasons.some((reason) => !["event-bearing-step", "terminal", "ordinary-sample"].includes(String(reason))) ||
        !Array.isArray(value.steps)
    ) {
        throw new TypeError("Discovery evidence packet selected window is malformed.");
    }
    const steps = value.steps;
    if (steps.length !== (value.endStep as number) - (value.startStep as number) + 1) {
        throw new TypeError("Discovery evidence packet window step length does not match its range.");
    }
    for (const [index, step] of steps.entries()) {
        assertDiscoveryWindowStep(step, (value.startStep as number) + index);
    }
}

function assertDiscoveryWindowStep(value: unknown, expectedStep: number): asserts value is PlaytestDiscoveryEvidenceWindowStep {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 4 ||
        Object.keys(value).some((key) => !["step", "phaseId", "events", "frameRefs"].includes(key)) ||
        !isCount(value.step) ||
        value.step !== expectedStep ||
        (value.phaseId !== null && !isText(value.phaseId)) ||
        !Array.isArray(value.events) ||
        !Array.isArray(value.frameRefs)
    ) {
        throw new TypeError("Discovery evidence packet selected window step is malformed.");
    }
    for (const frame of value.frameRefs) {
        assertPlaytestEvidenceLocator(frame);
    }
}

/**
One step record: the bounded visible state, the action the player took and
the evidence around it. The visible state indexes the affordances by control
id.
*/
function assertStepEvidence(value: unknown): asserts value is PlaytestDiscoveryStepEvidence {
    if (
        !isRecord(value) ||
        !isCount(value.step) ||
        !["structured", "visual-only"].includes(value.observationVisibility as string) ||
        (value.phaseId !== null && !isText(value.phaseId)) ||
        !Array.isArray(value.legalActionIds) ||
        value.legalActionIds.some((id: unknown) => !isText(id)) ||
        (value.selectedActionId !== null && !isText(value.selectedActionId)) ||
        !Array.isArray(value.frameIds) ||
        value.frameIds.some((id: unknown) => !isText(id))
    ) {
        throw new TypeError("Discovery evidence packet step evidence is malformed.");
    }
    if (value.selectedActionId !== null && !value.legalActionIds.includes(value.selectedActionId)) {
        throw new TypeError("Discovery packet selected action must belong to the legal action set.");
    }
    if (
        value.preActionPrediction !== null &&
        (!isRecord(value.preActionPrediction) ||
            !isText((value.preActionPrediction as Record<string, unknown>).intention) ||
            !isText((value.preActionPrediction as Record<string, unknown>).predictedVisibleEffect))
    ) {
        throw new TypeError("Discovery packet pre-action prediction must carry intention and predictedVisibleEffect.");
    }
    if (value.actionReceipt !== null) {
        assertActionReceipt(value.actionReceipt);
    }
    if (!Array.isArray(value.observationNotes)) {
        throw new TypeError("Discovery packet observation notes array is malformed.");
    }
    for (const note of value.observationNotes) {
        if (!isRecord(note) || !isText(note.noteId) || !isCount(note.step) || !isText(note.label) || !isText(note.detail, MAX_SUMMARY_TEXT)) {
            throw new TypeError("Discovery packet observation note is malformed.");
        }
    }
    assertPlaytestDiscoveryVisibleState(value.visibleObservation);
}

/**
The bounded visible state of one step.

The bounds are the contract: a capped name, a capped control count and an
explicit record of what the projection condensed. A state that carries
more than the contract allows is refused rather than silently shipped.
*/
export function assertPlaytestDiscoveryVisibleState(value: unknown): asserts value is PlaytestDiscoveryVisibleState {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 10 ||
        Object.keys(value).some(
            (key) =>
                ![
                    "capturedAt",
                    "viewport",
                    "privacyState",
                    "phase",
                    "progress",
                    "warnings",
                    "controls",
                    "observedControlCount",
                    "omittedControlCount",
                    "truncatedNameCount"
                ].includes(key)
        ) ||
        !isText(value.capturedAt) ||
        !Number.isFinite(Date.parse(String(value.capturedAt))) ||
        (value.viewport !== null &&
            (!isRecord(value.viewport) ||
                Object.keys(value.viewport).length !== 3 ||
                !isCount(value.viewport.width) ||
                !isCount(value.viewport.height) ||
                !isCount(value.viewport.deviceScaleFactor) ||
                value.viewport.width <= 0 ||
                value.viewport.height <= 0 ||
                value.viewport.deviceScaleFactor <= 0)) ||
        !["clear", "redacted"].includes(value.privacyState as string) ||
        (value.phase !== null && !isText(value.phase)) ||
        !isJson(value.progress) ||
        !Array.isArray(value.warnings) ||
        value.warnings.some((warning: unknown) => !isText(warning)) ||
        !Array.isArray(value.controls) ||
        value.controls.length > PLAYTESTS_DISCOVERY_MAX_CONTROLS_PER_STEP ||
        !isCount(value.observedControlCount) ||
        !isCount(value.omittedControlCount) ||
        !isCount(value.truncatedNameCount)
    ) {
        throw new TypeError("Discovery packet visible state is malformed or outside its bounded contract.");
    }
    for (const control of value.controls) {
        if (
            !isRecord(control) ||
            Object.keys(control).length !== 4 ||
            Object.keys(control).some((key) => !["controlId", "role", "name", "enabled"].includes(key)) ||
            !isText(control.controlId) ||
            !isText(control.role) ||
            !isText(control.name, PLAYTESTS_DISCOVERY_CONTROL_NAME_MAX_LENGTH) ||
            typeof control.enabled !== "boolean"
        ) {
            throw new TypeError("Discovery packet visible control is malformed or outside its bounded contract.");
        }
    }
    if (value.observedControlCount !== value.controls.length + value.omittedControlCount) {
        throw new TypeError("Discovery packet visible state does not account for every observed control.");
    }
}

function assertActionReceipt(value: unknown): asserts value is PlaytestDiscoveryActionReceipt {
    if (
        !isRecord(value) ||
        !isText(value.receiptId) ||
        !isCount(value.step) ||
        !isText(value.observationId) ||
        (value.status !== "dispatched" && value.status !== "refused") ||
        (value.refusalReason !== null && !isText(value.refusalReason)) ||
        (value.selectedActionId !== null && !isText(value.selectedActionId)) ||
        !["semantic-control", "screenshot-coordinate", "safe-key", "no-input"].includes(value.inputKind as string) ||
        (value.controlId !== null && !isText(value.controlId)) ||
        (value.safeKey !== null && !isText(value.safeKey)) ||
        (value.coordinates !== null &&
            (!isRecord(value.coordinates) ||
                !Number.isFinite(value.coordinates.x) ||
                !Number.isFinite(value.coordinates.y) ||
                (value.coordinates.x as number) < 0 ||
                (value.coordinates.y as number) < 0)) ||
        !isText(value.intention) ||
        !isText(value.predictedVisibleEffect, MAX_SUMMARY_TEXT) ||
        !isText(value.receivedAt)
    ) {
        throw new TypeError("Discovery packet action receipt is malformed.");
    }
}

function isHypothesis(value: unknown): value is PlaytestDiscoveryHypothesis {
    return (
        isRecord(value) &&
        isText(value.hypothesisId) &&
        PLAYTESTS_DISCOVERY_HYPOTHESIS_STATUSES.includes(value.status as PlaytestDiscoveryHypothesisStatus) &&
        isText(value.text, MAX_SUMMARY_TEXT) &&
        Array.isArray(value.evidenceRefs) &&
        value.evidenceRefs.length > 0
    );
}

function assertHypotheses(value: unknown): asserts value is readonly PlaytestDiscoveryHypothesis[] {
    if (!Array.isArray(value)) {
        throw new TypeError("Discovery review hypothesis list must be an array.");
    }
    const seen = new Set<string>();
    for (const hypothesis of value) {
        if (!isHypothesis(hypothesis) || seen.has(hypothesis.hypothesisId)) {
            throw new TypeError("Discovery review hypothesis is malformed or duplicated.");
        }
        seen.add(hypothesis.hypothesisId);
    }
}

function isExperiment(value: unknown): value is PlaytestDiscoveryReviewExperiment {
    return (
        isRecord(value) &&
        Object.keys(value).length === 5 &&
        Object.keys(value).every((key) => ["hypothesis", "falsifier", "controls", "budget", "evidenceRefs"].includes(key)) &&
        isText(value.hypothesis, MAX_SUMMARY_TEXT) &&
        isText(value.falsifier, MAX_SUMMARY_TEXT) &&
        Array.isArray(value.controls) &&
        value.controls.length > 0 &&
        value.controls.every((control) => isText(control)) &&
        isText(value.budget, MAX_SUMMARY_TEXT) &&
        Array.isArray(value.evidenceRefs) &&
        value.evidenceRefs.length > 0 &&
        value.evidenceRefs.every((reference) => {
            try {
                assertPlaytestEvidenceLocator(reference);
                return true;
            } catch {
                return false;
            }
        })
    );
}

/**
A draft's claims and experiments as a stored review holds them: each
citation carries the packet episode that holds its evidence.
*/
export interface PlaytestGroundedDiscoveryReviewClaims {
    readonly observations: PlaytestDiscoverySessionReview["observations"];
    readonly interpretations: PlaytestDiscoverySessionReview["interpretations"];
    readonly alternativeExplanations: PlaytestDiscoverySessionReview["alternativeExplanations"];
    readonly crossSessionContext: PlaytestDiscoverySessionReview["crossSessionContext"];
    readonly experiments: PlaytestDiscoverySessionReview["experiments"];
}

/**
Check that a draft cites only its packet, and resolve each citation to the
packet episode that holds it. Evidence outside the packet is refused, and
so is a cross-session claim whose citations reach fewer than two of the
packet's episodes.
*/
export function groundPlaytestDiscoveryReviewInPacket(
    draft: PlaytestDiscoveryReviewDraft,
    packet: PlaytestDiscoveryEvidencePacket
): PlaytestGroundedDiscoveryReviewClaims {
    assertPlaytestDiscoveryEvidencePacket(packet);
    if (
        !isText(draft.reviewId) ||
        !isText(draft.packetId) ||
        draft.packetId !== packet.packetId ||
        !isText(draft.chronologicalSummary, MAX_SUMMARY_TEXT) ||
        draft.authorRole !== PLAYTESTS_ANALYST_ROLE
    ) {
        throw new TypeError("Discovery review draft identity fields are malformed.");
    }
    assertHypotheses(draft.observations);
    assertHypotheses(draft.interpretations);
    assertHypotheses(draft.alternativeExplanations);
    assertHypotheses(draft.crossSessionContext);
    for (const experiment of draft.experiments) {
        if (!isExperiment(experiment)) {
            throw new TypeError("Discovery review experiment is malformed.");
        }
    }
    const cite = (references: readonly PlaytestEvidenceLocator[]): readonly PlaytestReviewEvidenceReference[] =>
        references.map((reference) => ({ ...reference, episodeId: citedPacketEpisodeId(reference, packet) }));
    const groundClaims = (claims: readonly PlaytestDiscoveryHypothesis[]) =>
        claims.map((claim) => ({ ...claim, evidenceRefs: cite(claim.evidenceRefs) }));
    const grounded: PlaytestGroundedDiscoveryReviewClaims = {
        observations: groundClaims(draft.observations),
        interpretations: groundClaims(draft.interpretations),
        alternativeExplanations: groundClaims(draft.alternativeExplanations),
        crossSessionContext: groundClaims(draft.crossSessionContext),
        experiments: draft.experiments.map((experiment) => ({ ...experiment, evidenceRefs: cite(experiment.evidenceRefs) }))
    };
    for (const claim of grounded.crossSessionContext) assertCrossSessionClaimSpansEpisodes(claim);
    return grounded;
}

function assertCrossSessionClaimSpansEpisodes(claim: PlaytestDiscoverySessionReview["crossSessionContext"][number]): void {
    if (new Set(claim.evidenceRefs.map((reference) => reference.episodeId)).size < 2) {
        throw new TypeError(`Cross-session claim ${claim.hypothesisId} must cite evidence from at least two of the packet's episodes.`);
    }
}

/**
A stored review's citations each name one of the episodes it covers; an
episode locator names the episode it is, and a cross-session claim reaches
at least two of them.
*/
function assertStoredReviewCitations(review: PlaytestDiscoverySessionReview): void {
    const episodeIds = new Set(review.episodes.map((episode) => episode.episodeId));
    const claims = [...review.observations, ...review.interpretations, ...review.alternativeExplanations, ...review.crossSessionContext];
    const references = [...claims, ...review.experiments].flatMap((entry) => entry.evidenceRefs);
    for (const reference of references) {
        assertPlaytestReviewEvidenceReference(reference);
        if (!episodeIds.has(reference.episodeId) || (reference.kind === "episode" && reference.id !== reference.episodeId)) {
            throw new TypeError("Discovery session review cites evidence of an episode it does not cover.");
        }
    }
    for (const claim of review.crossSessionContext) assertCrossSessionClaimSpansEpisodes(claim);
}

/**
The packet episode whose evidence a locator cites. Exactly one of the
packet's episodes must hold it; evidence outside the packet is refused.
*/
function citedPacketEpisodeId(reference: PlaytestEvidenceLocator, packet: PlaytestDiscoveryEvidencePacket): string {
    let cited: string | null = null;
    let refusal: unknown = null;
    for (const episode of packet.episodes) {
        try {
            assertPlaytestEvidenceLocatorsWithinPacket([reference], episode as unknown as PlaytestEvidencePacketLocatorView);
        } catch (error) {
            refusal = error;
            continue;
        }
        if (cited !== null) throw new TypeError("Review evidence locator names evidence in more than one of the packet's episodes.");
        cited = episode.episodeId;
    }
    if (cited === null) throw refusal instanceof Error ? refusal : new TypeError("Review evidence locator points outside its packet.");
    return cited;
}

export const PLAYTESTS_DISCOVERY_REVIEW_DRAFT_KEYS = new Set([
    "reviewId",
    "packetId",
    "chronologicalSummary",
    "observations",
    "interpretations",
    "alternativeExplanations",
    "crossSessionContext",
    "experiments",
    "authorRole"
]);

export function assertPlaytestDiscoveryReviewDraft(value: unknown): asserts value is PlaytestDiscoveryReviewDraft {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== PLAYTESTS_DISCOVERY_REVIEW_DRAFT_KEYS.size ||
        Object.keys(value).some((key) => !PLAYTESTS_DISCOVERY_REVIEW_DRAFT_KEYS.has(key))
    ) {
        throw new TypeError("Discovery review draft has unknown or missing fields.");
    }
    if (
        !isText(value.reviewId) ||
        !isText(value.packetId) ||
        !isText(value.chronologicalSummary, MAX_SUMMARY_TEXT) ||
        value.authorRole !== PLAYTESTS_ANALYST_ROLE
    ) {
        throw new TypeError("Discovery review draft identity fields are malformed.");
    }
    assertHypotheses(value.observations);
    assertHypotheses(value.interpretations);
    assertHypotheses(value.alternativeExplanations);
    assertHypotheses(value.crossSessionContext);
    if (!Array.isArray(value.experiments)) {
        throw new TypeError("Discovery review draft experiments must be an array.");
    }
    for (const experiment of value.experiments) {
        if (!isExperiment(experiment)) {
            throw new TypeError("Discovery review draft experiment is malformed.");
        }
    }
}

const DISCOVERY_SESSION_REVIEW_KEYS = new Set([
    "schema",
    "analysisKind",
    "reviewId",
    "version",
    "workspaceId",
    "episodes",
    "supersedes",
    "evidencePacket",
    "authorRole",
    "authorId",
    "measurementVersion",
    "chronologicalSummary",
    "observations",
    "interpretations",
    "alternativeExplanations",
    "crossSessionContext",
    "experiments",
    "measures",
    "evidenceRefs",
    "createdAt",
    "status"
]);

/**
Strict stored discovery review codec guard; unknown fields are refused.
*/
export function assertPlaytestDiscoverySessionReview(value: unknown): asserts value is PlaytestDiscoverySessionReview {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== DISCOVERY_SESSION_REVIEW_KEYS.size ||
        Object.keys(value).some((key) => !DISCOVERY_SESSION_REVIEW_KEYS.has(key))
    ) {
        throw new TypeError("Discovery session review has unknown or missing fields.");
    }
    const packetReference = value.evidencePacket;
    if (
        value.schema !== PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA ||
        value.analysisKind !== "discovery" ||
        !isText(value.reviewId) ||
        !isCount(value.version) ||
        value.version < 1 ||
        !isText(value.workspaceId) ||
        !isReviewedEpisodes(value.episodes) ||
        (value.supersedes !== null && !isText(value.supersedes)) ||
        value.authorRole !== PLAYTESTS_ANALYST_ROLE ||
        !isText(value.authorId) ||
        !isText(value.measurementVersion) ||
        !isText(value.chronologicalSummary, MAX_SUMMARY_TEXT) ||
        (value.status !== "hypothesis" && value.status !== "not observed") ||
        !isText(value.createdAt) ||
        Number.isNaN(Date.parse(value.createdAt)) ||
        !isRecord(packetReference) ||
        Object.keys(packetReference).length !== 2 ||
        !isText(packetReference.packetId) ||
        !isRecord(packetReference.artifact) ||
        Object.keys(packetReference.artifact).length !== 4 ||
        !isText(packetReference.artifact.artifactId) ||
        !SHA256_PATTERN.test(String(packetReference.artifact.sha256)) ||
        !isCount(packetReference.artifact.bytes) ||
        packetReference.artifact.bytes < 1 ||
        packetReference.artifact.mediaType !== PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE
    ) {
        throw new TypeError("Discovery session review identity or packet reference is malformed.");
    }
    const draft = {
        reviewId: value.reviewId,
        packetId: packetReference.packetId,
        chronologicalSummary: value.chronologicalSummary,
        observations: value.observations,
        interpretations: value.interpretations,
        alternativeExplanations: value.alternativeExplanations,
        crossSessionContext: value.crossSessionContext,
        experiments: value.experiments,
        authorRole: value.authorRole
    };
    assertPlaytestDiscoveryReviewDraft(draft);
    assertStoredReviewCitations(value as unknown as PlaytestDiscoverySessionReview);
    if (value.measures !== null) {
        assertPlaytestObservationalMeasures(value.measures);
        if (value.measures.episodes !== (value.episodes as readonly unknown[]).length) {
            throw new TypeError("Discovery session review measures must cover exactly its episodes.");
        }
    }
    if (
        !Array.isArray(value.evidenceRefs) ||
        value.evidenceRefs.length === 0 ||
        value.evidenceRefs.some((reference) => {
            try {
                assertPlaytestEvidenceLocator(reference);
                return false;
            } catch {
                return true;
            }
        })
    ) {
        throw new TypeError("Discovery session review requires structurally valid evidence locators.");
    }
}

/**
The episodes a review covers: one to the packet maximum, each named once
with its batch.
*/
function isReviewedEpisodes(value: unknown): boolean {
    return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= PLAYTESTS_MAX_ANALYSIS_SESSIONS &&
        value.every((entry) => isRecord(entry) && Object.keys(entry).length === 2 && isText(entry.batchId) && isText(entry.episodeId)) &&
        new Set(value.map((entry: { readonly episodeId: string }) => entry.episodeId)).size === value.length
    );
}

export function playtestDiscoveryEvidencePacketHashInput(packet: PlaytestDiscoveryEvidencePacket): string {
    return canonicalPlaytestJson({ ...packet, packetHash: "0".repeat(64) });
}

export const REDACTED_TARGET_REASON: typeof TARGET_REASON_REDACTED = TARGET_REASON_REDACTED;
