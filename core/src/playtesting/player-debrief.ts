/**
Core-owned, versioned player-authored report contracts.
*/
import { z } from "zod";

import { isRecord } from "../shared/object-guards.ts";
import { SHA256_PATTERN } from "../shared/sha256.ts";
import { isBoundedText } from "../shared/text-guards.ts";

export const PLAYTEST_PLAYER_DEBRIEF_SCHEMA = "autodev-playtest-player-debrief-v2" as const;
export const PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA = "autodev-playtest-focus-interpretation-v2" as const;
export const PLAYTEST_PLAYER_CHECKPOINT_SCHEMA = "autodev-playtest-player-checkpoint-v1" as const;
export const PLAYTEST_PLAYER_DEBRIEF_STATUSES = ["absent", "pending", "complete", "partial", "unavailable"] as const;
export type PlaytestPlayerDebriefStatus = (typeof PLAYTEST_PLAYER_DEBRIEF_STATUSES)[number];

export const PLAYTEST_PLAYER_DEBRIEF_AUTHOR_ROLES = ["player", "supervising-director"] as const;
export type PlaytestPlayerDebriefAuthorRole = (typeof PLAYTEST_PLAYER_DEBRIEF_AUTHOR_ROLES)[number];

export const PLAYTEST_PLAYER_FOCUS_OUTCOMES = ["achieved", "partial", "blocked", "unattempted", "unknown"] as const;
export type PlaytestPlayerFocusOutcome = (typeof PLAYTEST_PLAYER_FOCUS_OUTCOMES)[number];

export const PLAYTEST_PLAYER_DEBRIEF_ABSENT_REASONS = ["legacy-no-report"] as const;
export type PlaytestPlayerDebriefAbsentReason = (typeof PLAYTEST_PLAYER_DEBRIEF_ABSENT_REASONS)[number];

export const PLAYTEST_PLAYER_DEBRIEF_PENDING_REASONS = ["episode-in-progress"] as const;
export type PlaytestPlayerDebriefPendingReason = (typeof PLAYTEST_PLAYER_DEBRIEF_PENDING_REASONS)[number];

export const PLAYTEST_PLAYER_DEBRIEF_UNAVAILABLE_REASONS = ["player-report-not-authored", "interrupted-before-checkpoint"] as const;
export type PlaytestPlayerDebriefUnavailableReason = (typeof PLAYTEST_PLAYER_DEBRIEF_UNAVAILABLE_REASONS)[number];

export const PLAYTEST_PLAYER_DEBRIEF_PARTIAL_REASONS = ["checkpoint-only", "episode-interrupted", "budget-truncated", "action-refused"] as const;
export type PlaytestPlayerDebriefPartialReason = (typeof PLAYTEST_PLAYER_DEBRIEF_PARTIAL_REASONS)[number];

/**
The agent that played an episode, as Runtime dispatched it: its role, and
the versions of the skill and the tool surface it played with. The model is
recorded beside it only when routing telemetry reports one.
*/
export const PLAYTEST_PLAYER_AGENT_ROLES = ["playtester", "replay"] as const;
export type PlaytestPlayerAgentRole = (typeof PLAYTEST_PLAYER_AGENT_ROLES)[number];

/**
The player identity, stated as the schema that every reader of it validates
against.
*/
export const playtestPlayerIdentitySchema = z
    .strictObject({
        agentRole: z.enum(PLAYTEST_PLAYER_AGENT_ROLES),
        skillVersion: z.string().regex(SHA256_PATTERN),
        toolSurfaceVersion: z.string().regex(SHA256_PATTERN)
    })
    .readonly();

export interface PlaytestPlayerIdentity {
    readonly agentRole: PlaytestPlayerAgentRole;
    /**
  SHA-256 of the playtester role prompt and the `game-playtesting` skill.
  */
    readonly skillVersion: string;
    /**
  SHA-256 of the episode tool names and input schemas.
  */
    readonly toolSurfaceVersion: string;
}

export function isPlaytestPlayerIdentity(value: unknown): value is PlaytestPlayerIdentity {
    return (
        isRecord(value) &&
        hasExactKeys(value, ["agentRole", "skillVersion", "toolSurfaceVersion"]) &&
        (PLAYTEST_PLAYER_AGENT_ROLES as readonly unknown[]).includes(value.agentRole) &&
        typeof value.skillVersion === "string" &&
        SHA256_PATTERN.test(value.skillVersion) &&
        typeof value.toolSurfaceVersion === "string" &&
        SHA256_PATTERN.test(value.toolSurfaceVersion)
    );
}

/**
Whether two recorded player identities name the same player.
*/
export function isSamePlaytestPlayer(left: PlaytestPlayerIdentity | null, right: PlaytestPlayerIdentity | null): boolean {
    if (left === null || right === null) return left === right;
    return left.agentRole === right.agentRole && left.skillVersion === right.skillVersion && left.toolSurfaceVersion === right.toolSurfaceVersion;
}

/**
Exact frame locator supporting one self-reported claim.
*/
export interface PlaytestPlayerEvidenceReference {
    readonly kind: "frame";
    readonly id: string;
    readonly step: number;
    readonly frameIndex: number;
}

/**
The player's interpretation of operator-requested prose, not game truth.
*/
export interface PlaytestPlayerFocusInterpretation {
    readonly schema: typeof PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA;
    /**
  Exact operator text frozen into the run, or null when no focus was requested.
  */
    readonly requestedFocus: string | null;
    readonly objective: string | null;
    readonly inScope: readonly string[];
    readonly forbiddenScope: readonly string[];
    readonly stopCriteria: readonly string[];
    /**
  A model self-report; never a verified game outcome.
  */
    readonly outcome: PlaytestPlayerFocusOutcome;
    readonly assessmentSource: "player-self-report";
    readonly evidence: readonly PlaytestPlayerEvidenceReference[];
}

export interface PlaytestPlayerDebriefSource {
    readonly authorRole: PlaytestPlayerDebriefAuthorRole;
    /**
  Null for a report recorded before the player identity was.
  */
    readonly player: PlaytestPlayerIdentity | null;
    /**
  Null when routing telemetry reports no model for the player's turns.
  */
    readonly modelId: string | null;
    /**
  Null when the router does not report a separately pinned model revision.
  */
    readonly modelVersion: string | null;
}

/**
One bounded pre-action checkpoint retained when a run is interrupted.
*/
export interface PlaytestPlayerCheckpointV1 {
    readonly schema: typeof PLAYTEST_PLAYER_CHECKPOINT_SCHEMA;
    readonly intention: string;
    readonly predictedVisibleEffect: string;
    readonly evidence: PlaytestPlayerEvidenceReference;
}

export type PlaytestPlayerDebrief =
    | {
          readonly schema: typeof PLAYTEST_PLAYER_DEBRIEF_SCHEMA;
          readonly status: "absent";
          readonly reason: PlaytestPlayerDebriefAbsentReason;
      }
    | {
          readonly schema: typeof PLAYTEST_PLAYER_DEBRIEF_SCHEMA;
          readonly status: "pending";
          readonly reason: PlaytestPlayerDebriefPendingReason;
      }
    | {
          readonly schema: typeof PLAYTEST_PLAYER_DEBRIEF_SCHEMA;
          readonly status: "unavailable";
          readonly reason: PlaytestPlayerDebriefUnavailableReason;
      }
    | {
          readonly schema: typeof PLAYTEST_PLAYER_DEBRIEF_SCHEMA;
          readonly status: "partial";
          readonly reason: PlaytestPlayerDebriefPartialReason;
          readonly source: PlaytestPlayerDebriefSource;
          readonly checkpoint: PlaytestPlayerCheckpointV1;
      }
    | {
          readonly schema: typeof PLAYTEST_PLAYER_DEBRIEF_SCHEMA;
          readonly status: "complete";
          readonly source: PlaytestPlayerDebriefSource;
          readonly focusInterpretation: PlaytestPlayerFocusInterpretation;
          readonly summary: string;
      };

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key));
}

function assertTextList(value: unknown, label: string): asserts value is readonly string[] {
    if (!Array.isArray(value) || value.length > 3 || value.some((item) => !isBoundedText(item, 64))) {
        throw new TypeError(`Player debrief ${label} is invalid.`);
    }
}

function assertEvidenceReference(value: unknown): asserts value is PlaytestPlayerEvidenceReference {
    if (
        !isRecord(value) ||
        !hasExactKeys(value, ["kind", "id", "step", "frameIndex"]) ||
        value.kind !== "frame" ||
        !isBoundedText(value.id, 256) ||
        !Number.isSafeInteger(value.step) ||
        typeof value.step !== "number" ||
        value.step < 0 ||
        !Number.isSafeInteger(value.frameIndex) ||
        typeof value.frameIndex !== "number" ||
        value.frameIndex < 0
    ) {
        throw new TypeError("Player debrief evidence reference is invalid.");
    }
}

function assertSource(value: unknown): asserts value is PlaytestPlayerDebriefSource {
    if (
        !isRecord(value) ||
        !hasExactKeys(value, ["authorRole", "player", "modelId", "modelVersion"]) ||
        !(PLAYTEST_PLAYER_DEBRIEF_AUTHOR_ROLES as readonly unknown[]).includes(value.authorRole) ||
        (value.player !== null && !isPlaytestPlayerIdentity(value.player)) ||
        (value.modelId !== null && !isBoundedText(value.modelId, 256)) ||
        (value.modelVersion !== null && !isBoundedText(value.modelVersion, 256))
    ) {
        throw new TypeError("Player debrief source is invalid.");
    }
}

export function assertPlaytestPlayerFocusInterpretation(value: unknown): asserts value is PlaytestPlayerFocusInterpretation {
    if (
        !isRecord(value) ||
        !hasExactKeys(value, [
            "schema",
            "requestedFocus",
            "objective",
            "inScope",
            "forbiddenScope",
            "stopCriteria",
            "outcome",
            "assessmentSource",
            "evidence"
        ]) ||
        value.schema !== PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA ||
        (value.requestedFocus !== null && !isBoundedText(value.requestedFocus, 2000)) ||
        (value.objective !== null && !isBoundedText(value.objective, 200)) ||
        !(PLAYTEST_PLAYER_FOCUS_OUTCOMES as readonly unknown[]).includes(value.outcome) ||
        value.assessmentSource !== "player-self-report" ||
        !Array.isArray(value.evidence) ||
        value.evidence.length > 3
    ) {
        throw new TypeError("Player focus interpretation is invalid.");
    }
    const inScope = value.inScope;
    const forbiddenScope = value.forbiddenScope;
    const stopCriteria = value.stopCriteria;
    assertTextList(inScope, "in-scope items");
    assertTextList(forbiddenScope, "forbidden-scope items");
    assertTextList(stopCriteria, "stop criteria");
    for (const evidence of value.evidence) {
        assertEvidenceReference(evidence);
    }
    if (
        value.requestedFocus === null &&
        (value.objective !== null || inScope.length > 0 || forbiddenScope.length > 0 || stopCriteria.length > 0 || value.outcome !== "unattempted")
    ) {
        throw new TypeError("A player focus interpretation without operator focus must remain unattempted.");
    }
    if (value.evidence.length === 0) {
        throw new TypeError("A complete player focus interpretation requires resolvable player-visible evidence.");
    }
}

function assertCheckpoint(value: unknown): asserts value is PlaytestPlayerCheckpointV1 {
    if (
        !isRecord(value) ||
        !hasExactKeys(value, ["schema", "intention", "predictedVisibleEffect", "evidence"]) ||
        value.schema !== PLAYTEST_PLAYER_CHECKPOINT_SCHEMA ||
        !isBoundedText(value.intention, 512) ||
        !isBoundedText(value.predictedVisibleEffect, 512)
    ) {
        throw new TypeError("Player debrief checkpoint is invalid.");
    }
    assertEvidenceReference(value.evidence);
}

function assertStatusReason(value: Record<string, unknown>, status: string, reasons: readonly string[], label: string): void {
    if (!hasExactKeys(value, ["schema", "status", "reason"]) || value.status !== status || !reasons.includes(String(value.reason))) {
        throw new TypeError(`${label} player debrief is invalid.`);
    }
}

function assertPartialDebrief(value: Record<string, unknown>): asserts value is Extract<PlaytestPlayerDebrief, { readonly status: "partial" }> {
    if (
        !hasExactKeys(value, ["schema", "status", "reason", "source", "checkpoint"]) ||
        value.status !== "partial" ||
        !(PLAYTEST_PLAYER_DEBRIEF_PARTIAL_REASONS as readonly unknown[]).includes(value.reason)
    ) {
        throw new TypeError("Partial player debrief is invalid.");
    }
    assertSource(value.source);
    assertCheckpoint(value.checkpoint);
}

function assertCompleteDebrief(value: Record<string, unknown>): asserts value is Extract<PlaytestPlayerDebrief, { readonly status: "complete" }> {
    if (
        !hasExactKeys(value, ["schema", "status", "source", "focusInterpretation", "summary"]) ||
        value.status !== "complete" ||
        !isBoundedText(value.summary, 200)
    ) {
        throw new TypeError("Complete player debrief is invalid.");
    }
    assertSource(value.source);
    assertPlaytestPlayerFocusInterpretation(value.focusInterpretation);
}

/**
Strict validator for persisted and API-facing player report payloads.
*/
export function assertPlaytestPlayerDebrief(value: unknown): asserts value is PlaytestPlayerDebrief {
    if (!isRecord(value) || value.schema !== PLAYTEST_PLAYER_DEBRIEF_SCHEMA || typeof value.status !== "string") {
        throw new TypeError("Player debrief envelope is invalid.");
    }
    switch (value.status) {
        case "absent": {
            assertStatusReason(value, "absent", PLAYTEST_PLAYER_DEBRIEF_ABSENT_REASONS, "Absent");
            return;
        }
        case "pending": {
            assertStatusReason(value, "pending", PLAYTEST_PLAYER_DEBRIEF_PENDING_REASONS, "Pending");
            return;
        }
        case "unavailable": {
            assertStatusReason(value, "unavailable", PLAYTEST_PLAYER_DEBRIEF_UNAVAILABLE_REASONS, "Unavailable");
            return;
        }
        case "partial": {
            assertPartialDebrief(value);
            return;
        }
        case "complete": {
            assertCompleteDebrief(value);
            return;
        }
        default: {
            throw new TypeError("Player debrief status is unsupported.");
        }
    }
}

/**
Enforce report-author/mode provenance and resolve refs against stored frames.
*/
export function assertPlaytestPlayerDebriefForEpisode(input: {
    readonly player: PlaytestPlayerIdentity | null;
    readonly episodeStatus: string;
    readonly playerDebrief: PlaytestPlayerDebrief;
    readonly frames: readonly {
        readonly id: string;
        readonly kind: string;
        readonly step?: number;
        readonly frameIndex?: number;
    }[];
}): void {
    assertPlaytestPlayerDebrief(input.playerDebrief);
    assertDebriefStatusMatchesEpisode(input.playerDebrief, input.episodeStatus, input.player);
    const evidence = playerDebriefEvidence(input.playerDebrief);
    for (const reference of evidence) {
        assertStoredPlayerFrame(reference, input.frames);
    }
}

function assertDebriefStatusMatchesEpisode(report: PlaytestPlayerDebrief, episodeStatus: string, player: PlaytestPlayerIdentity | null): void {
    switch (report.status) {
        case "absent":
        case "unavailable": {
            return;
        }
        case "pending": {
            if (player === null || (episodeStatus !== "assigned" && episodeStatus !== "started")) {
                throw new TypeError("Pending player debrief status requires an active episode with a recorded player.");
            }
            return;
        }
        case "partial":
        case "complete": {
            if (!isSamePlaytestPlayer(report.source.player, player)) {
                throw new TypeError("Player debrief player identity does not match its episode.");
            }
            if (report.status === "complete" && (episodeStatus === "assigned" || episodeStatus === "started")) {
                throw new TypeError("A complete player debrief requires a terminal visual episode.");
            }
        }
    }
}

function playerDebriefEvidence(report: PlaytestPlayerDebrief): readonly PlaytestPlayerEvidenceReference[] {
    if (report.status === "complete") return report.focusInterpretation.evidence;
    if (report.status === "partial") return [report.checkpoint.evidence];
    return [];
}

function assertStoredPlayerFrame(
    reference: PlaytestPlayerEvidenceReference,
    frames: readonly {
        readonly id: string;
        readonly kind: string;
        readonly step?: number;
        readonly frameIndex?: number;
    }[]
): void {
    const isMatchesFrame = frames.some(
        (frame) =>
            frame.id === reference.id && frame.kind === reference.kind && frame.step === reference.step && frame.frameIndex === reference.frameIndex
    );
    if (!isMatchesFrame) {
        throw new TypeError("Player debrief evidence reference does not resolve to a stored episode frame.");
    }
}
