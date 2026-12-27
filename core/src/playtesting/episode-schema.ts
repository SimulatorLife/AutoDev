/**
Structural Zod contracts for persisted PlaytestEpisode values and their
versioned nested evidence records.
*/
import { z } from "zod";

import { isRecord } from "../shared/object-guards.ts";
import { isBoundedText } from "../shared/text-guards.ts";
import {
    assertPlaytestHighlightClips,
    PLAYTEST_HIGHLIGHT_MEDIA_TYPE,
    PLAYTEST_HIGHLIGHT_REASONS,
    type PlaytestEpisode,
    type PlaytestHighlightClip,
    PLAYTESTS_GAME_OUTCOMES,
    PLAYTESTS_REPLAY_STATUSES
} from "./artifacts.ts";
import { playtestEpisodeInputCountsSchema, playtestPageSignalsSchema, playtestReproductionSchema } from "./episode-observations.ts";
import { type PlaytestArtifactReference, playtestEvidenceLocatorSchema } from "./evidence-locator.ts";
import {
    assertPlaytestEpisodeIdentity,
    assertPlaytestEpisodeModeFacts,
    assertPlaytestExecutionProvenance,
    PLAYTEST_EXECUTION_ACTION_SOURCES,
    PLAYTEST_EXECUTION_CHECKOUT_STATES,
    PLAYTEST_EXECUTION_OBSERVATION_SOURCES,
    PLAYTEST_EXECUTION_REVISION_CONFIDENCE,
    PLAYTEST_EXECUTION_SOURCE_KINDS,
    type PlaytestExecutionProvenance
} from "./execution-provenance.ts";
import { playtestLaunchReceiptSchema } from "./launch-receipt-schema.ts";
import { PLAYTEST_EXECUTION_MODES, PLAYTEST_PERSONAS } from "./launch-request.ts";
import { playtestGrantReferenceSchema, playtestRecordedLaunchSourceSchema } from "./launch-request-schema.ts";
import {
    PLAYTEST_PLAYER_AGENT_ROLES,
    PLAYTEST_PLAYER_CHECKPOINT_SCHEMA,
    PLAYTEST_PLAYER_DEBRIEF_ABSENT_REASONS,
    PLAYTEST_PLAYER_DEBRIEF_PARTIAL_REASONS,
    PLAYTEST_PLAYER_DEBRIEF_PENDING_REASONS,
    PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
    PLAYTEST_PLAYER_DEBRIEF_UNAVAILABLE_REASONS,
    PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA,
    PLAYTEST_PLAYER_FOCUS_OUTCOMES,
    type PlaytestPlayerDebrief
} from "./player-debrief.ts";
import { PLAYTESTS_EPISODE_SCHEMA, PLAYTESTS_EPISODE_STATES, PLAYTESTS_EPISODE_TERMINATION_REASONS, PLAYTESTS_MISSING_REASONS } from "./types.ts";

const nonEmptyStringSchema = z.string().refine((value) => value.trim().length > 0);
const nonNegativeIntegerSchema = z.number().int().nonnegative();

const playerEvidenceReferenceSchema = z
    .strictObject({
        kind: z.literal("frame"),
        id: nonEmptyStringSchema,
        step: nonNegativeIntegerSchema,
        frameIndex: nonNegativeIntegerSchema
    })
    .readonly();

const sha256Schema = z.string().regex(/^[a-f\d]{64}$/u);

export const playtestPlayerIdentitySchema = z
    .strictObject({
        agentRole: z.enum(PLAYTEST_PLAYER_AGENT_ROLES),
        skillVersion: sha256Schema,
        toolSurfaceVersion: sha256Schema
    })
    .readonly();

const playerDebriefSourceSchema = z
    .strictObject({
        authorRole: z.enum(["player", "supervising-director"]),
        player: playtestPlayerIdentitySchema.nullable(),
        modelId: nonEmptyStringSchema.nullable(),
        modelVersion: z.string().nullable()
    })
    .readonly();

const playerCheckpointSchema = z
    .strictObject({
        schema: z.literal(PLAYTEST_PLAYER_CHECKPOINT_SCHEMA),
        intention: z.string(),
        predictedVisibleEffect: z.string(),
        evidence: playerEvidenceReferenceSchema
    })
    .readonly();

const playerFocusInterpretationSchema = z
    .strictObject({
        schema: z.literal(PLAYTEST_PLAYER_FOCUS_INTERPRETATION_SCHEMA),
        requestedFocus: z.string().nullable(),
        objective: z.string().nullable(),
        inScope: z.array(z.string()).readonly(),
        forbiddenScope: z.array(z.string()).readonly(),
        stopCriteria: z.array(z.string()).readonly(),
        outcome: z.enum(PLAYTEST_PLAYER_FOCUS_OUTCOMES),
        assessmentSource: z.literal("player-self-report"),
        evidence: z.array(playerEvidenceReferenceSchema).readonly()
    })
    .readonly();

export const playtestPlayerDebriefSchema: z.ZodType<PlaytestPlayerDebrief> = z
    .discriminatedUnion("status", [
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("absent"),
                reason: z.enum(PLAYTEST_PLAYER_DEBRIEF_ABSENT_REASONS)
            })
            .readonly(),
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("pending"),
                reason: z.enum(PLAYTEST_PLAYER_DEBRIEF_PENDING_REASONS)
            })
            .readonly(),
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("unavailable"),
                reason: z.enum(PLAYTEST_PLAYER_DEBRIEF_UNAVAILABLE_REASONS)
            })
            .readonly(),
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("partial"),
                reason: z.enum(PLAYTEST_PLAYER_DEBRIEF_PARTIAL_REASONS),
                source: playerDebriefSourceSchema,
                checkpoint: playerCheckpointSchema
            })
            .readonly(),
        z
            .strictObject({
                schema: z.literal(PLAYTEST_PLAYER_DEBRIEF_SCHEMA),
                status: z.literal("complete"),
                source: playerDebriefSourceSchema,
                focusInterpretation: playerFocusInterpretationSchema,
                summary: z.string()
            })
            .readonly()
    ])
    .readonly();

export const playtestExecutionProvenanceSchema: z.ZodType<PlaytestExecutionProvenance> = z
    .looseObject({
        mode: z.enum(PLAYTEST_EXECUTION_MODES),
        source: z
            .looseObject({
                kind: z.enum(PLAYTEST_EXECUTION_SOURCE_KINDS),
                repository: z.string().nullable(),
                revision: z.string().nullable(),
                revisionConfidence: z.enum(PLAYTEST_EXECUTION_REVISION_CONFIDENCE),
                checkoutState: z.enum(PLAYTEST_EXECUTION_CHECKOUT_STATES),
                artifactFingerprint: z.string().nullable()
            })
            .readonly(),
        observationSource: z.enum(PLAYTEST_EXECUTION_OBSERVATION_SOURCES),
        actionSource: z.enum(PLAYTEST_EXECUTION_ACTION_SOURCES)
    })
    .readonly()
    .superRefine((provenance, context) => {
        try {
            assertPlaytestExecutionProvenance(provenance);
        } catch {
            context.addIssue({ code: "custom", message: "Execution provenance must satisfy the canonical Playtesting contract." });
        }
    });

export const playtestEpisodeIdentitySchema = z
    .looseObject({
        workspaceId: nonEmptyStringSchema,
        repository: z.string().nullable(),
        buildSha: z.string().nullable(),
        gameBuild: z.string().nullable(),
        player: playtestPlayerIdentitySchema.nullable(),
        modelId: z.string().nullable(),
        modelRevision: z.string().nullable(),
        observationSchemaHash: nonEmptyStringSchema,
        actionSchemaHash: nonEmptyStringSchema,
        eventSchemaHash: nonEmptyStringSchema,
        runtimeVersion: nonEmptyStringSchema,
        environmentHash: nonEmptyStringSchema
    })
    .readonly();

export const playtestArtifactReferenceSchema = z
    .object({
        artifactId: nonEmptyStringSchema,
        sha256: z.string().regex(/^[a-f\d]{64}$/iu),
        bytes: nonNegativeIntegerSchema,
        mediaType: nonEmptyStringSchema,
        revision: nonNegativeIntegerSchema.optional()
    })
    .readonly() as unknown as z.ZodType<PlaytestArtifactReference>;

const highlightClipSchema: z.ZodType<PlaytestHighlightClip> = z
    .object({
        id: nonEmptyStringSchema,
        mediaType: z.literal(PLAYTEST_HIGHLIGHT_MEDIA_TYPE),
        sha256: z.string().regex(/^[a-f\d]{64}$/iu),
        bytes: nonNegativeIntegerSchema,
        title: nonEmptyStringSchema,
        reason: z.enum(PLAYTEST_HIGHLIGHT_REASONS),
        startStep: nonNegativeIntegerSchema,
        endStep: nonNegativeIntegerSchema,
        frameCount: nonNegativeIntegerSchema,
        durationMs: nonNegativeIntegerSchema,
        frameIds: z.array(nonEmptyStringSchema).readonly()
    })
    .readonly();

const refusalCountSchema = z.strictObject({
    refusal: z.custom<PlaytestEpisodeToolRefusal>((value) => isPlaytestEpisodeToolRefusal(value)),
    count: z.number().int().positive()
});

const playtestEpisodeToolCountsSchema = z.strictObject({
    inputs: playtestEpisodeInputCountsSchema,
    refusals: z
        .array(refusalCountSchema)
        .readonly()
        .refine((refusals) => new Set(refusals.map((entry) => entry.refusal)).size === refusals.length, { error: "Each refusal is counted once." })
});

const playtestEpisodeShapeSchema = z
    .object({
        schema: z.literal(PLAYTESTS_EPISODE_SCHEMA),
        episodeId: nonEmptyStringSchema,
        revision: nonNegativeIntegerSchema,
        batchId: nonEmptyStringSchema,
        assignmentId: nonEmptyStringSchema,
        executionProvenance: playtestExecutionProvenanceSchema,
        launchSource: playtestRecordedLaunchSourceSchema,
        grant: playtestGrantReferenceSchema.nullable(),
        persona: z.enum(PLAYTEST_PERSONAS).nullable(),
        launchReceipt: playtestLaunchReceiptSchema.nullable(),
        playerDebrief: playtestPlayerDebriefSchema,
        identity: playtestEpisodeIdentitySchema,
        status: z.enum(PLAYTESTS_EPISODE_STATES),
        termination: z
            .object({
                reason: z.enum(PLAYTESTS_EPISODE_TERMINATION_REASONS),
                step: nonNegativeIntegerSchema.nullable()
            })
            .readonly(),
        outcome: z.enum(PLAYTESTS_GAME_OUTCOMES),
        completionCounts: z
            .object({
                assigned: nonNegativeIntegerSchema,
                started: nonNegativeIntegerSchema,
                completed: nonNegativeIntegerSchema,
                crashed: nonNegativeIntegerSchema,
                infrastructureFailed: nonNegativeIntegerSchema,
                cancelled: nonNegativeIntegerSchema,
                budgetTruncated: nonNegativeIntegerSchema,
                reviewed: nonNegativeIntegerSchema,
                eligible: nonNegativeIntegerSchema
            })
            .readonly(),
        replayStatus: z.enum(PLAYTESTS_REPLAY_STATUSES),
        trace: playtestEvidenceLocatorSchema.nullable(),
        toolTimeline: playtestArtifactReferenceSchema.nullable(),
        launchLogs: z.array(z.strictObject({ logId: nonEmptyStringSchema, artifact: playtestArtifactReferenceSchema }).readonly()).readonly(),
        pageSignals: playtestPageSignalsSchema.nullable(),
        toolCounts: playtestEpisodeToolCountsSchema.nullable(),
        reproduction: playtestReproductionSchema.nullable(),
        frames: z.array(playtestEvidenceLocatorSchema).readonly(),
        highlightClips: z.array(highlightClipSchema).readonly().optional(),
        stepCount: nonNegativeIntegerSchema,
        findingIds: z.array(nonEmptyStringSchema).readonly(),
        assignedAt: nonEmptyStringSchema,
        startedAt: z.string().nullable(),
        completedAt: z.string().nullable(),
        simulationWallMs: nonNegativeIntegerSchema.nullable(),
        logicalTicks: nonNegativeIntegerSchema.nullable(),
        nativeDurationMs: nonNegativeIntegerSchema.nullable(),
        completeness: z.enum(["complete", "partial", "unknown"]),
        missingReasons: z.array(z.enum(PLAYTESTS_MISSING_REASONS)).readonly()
    })
    .readonly();

export const playtestEpisodeSchema = playtestEpisodeShapeSchema.superRefine((episode, context) => {
    try {
        assertPlaytestEpisodeIdentity(episode.identity, episode.executionProvenance);
        assertPlaytestEpisodeModeFacts(episode);
        if (episode.highlightClips !== undefined) {
            assertPlaytestHighlightClips(episode.highlightClips);
        }
    } catch {
        context.addIssue({ code: "custom", message: "Episode fields must satisfy the canonical Playtesting contract." });
    }
}) as unknown as z.ZodType<PlaytestEpisode>;

/**
The tools a playtester agent plays one episode with, and the record Runtime
keeps of every call.

The playtester holds these tools and nothing else: no shell, no general
browser automation, no write to the game, no other episode. Every tool is
bound by Runtime to one episode; what the agent asks for is checked against
that episode's grant, origin, budgets and current page, and a refusal is
typed so the agent can tell a moved target from a revoked grant. A refusal
never widens access.

See docs/playtesting-target-state.md section 4.
*/

export const PLAYTEST_EPISODE_TOOL_CATEGORIES = ["discover", "launch", "browser", "record", "evidence"] as const;
export type PlaytestEpisodeToolCategory = (typeof PLAYTEST_EPISODE_TOOL_CATEGORIES)[number];

/**
Every episode tool, with the category it belongs to and the input kind the
grant must allow for it (null when it sends the game no input).
*/
export const PLAYTEST_EPISODE_TOOLS = {
    "playtest.listFiles": { category: "discover", input: null },
    "playtest.readFile": { category: "discover", input: null },
    "playtest.searchFiles": { category: "discover", input: null },
    "playtest.listScripts": { category: "launch", input: null },
    "playtest.launchGame": { category: "launch", input: null },
    "playtest.concludeLaunch": { category: "launch", input: null },
    "playtest.stopGame": { category: "launch", input: null },
    "playtest.readGameLog": { category: "launch", input: null },
    "playtest.navigate": { category: "browser", input: null },
    "playtest.goBack": { category: "browser", input: null },
    "playtest.reload": { category: "browser", input: null },
    "playtest.snapshot": { category: "browser", input: null },
    "playtest.screenshot": { category: "browser", input: null },
    "playtest.click": { category: "browser", input: "pointer" },
    "playtest.doubleClick": { category: "browser", input: "pointer" },
    "playtest.hover": { category: "browser", input: "pointer" },
    "playtest.drag": { category: "browser", input: "pointer" },
    "playtest.wheel": { category: "browser", input: "pointer" },
    "playtest.typeText": { category: "browser", input: "keyboard" },
    "playtest.pressKey": { category: "browser", input: "keyboard" },
    "playtest.holdKey": { category: "browser", input: "keyboard" },
    "playtest.releaseKey": { category: "browser", input: "keyboard" },
    "playtest.waitFor": { category: "browser", input: null },
    "playtest.resizeViewport": { category: "browser", input: null },
    "playtest.consoleMessages": { category: "browser", input: null },
    "playtest.pageErrors": { category: "browser", input: null },
    "playtest.networkRequests": { category: "browser", input: null },
    "playtest.dismissDialog": { category: "browser", input: null },
    "playtest.note": { category: "record", input: null },
    "playtest.finish": { category: "record", input: null },
    "playtest.readTimeline": { category: "evidence", input: null },
    "playtest.readFrame": { category: "evidence", input: null }
} as const satisfies Record<string, { readonly category: PlaytestEpisodeToolCategory; readonly input: "keyboard" | "pointer" | null }>;

export type PlaytestEpisodeToolName = keyof typeof PLAYTEST_EPISODE_TOOLS;

export const PLAYTEST_EPISODE_TOOL_NAMES = Object.keys(PLAYTEST_EPISODE_TOOLS) as readonly PlaytestEpisodeToolName[];

export function isPlaytestEpisodeToolName(value: unknown): value is PlaytestEpisodeToolName {
    return typeof value === "string" && Object.hasOwn(PLAYTEST_EPISODE_TOOLS, value);
}

/**
Why a call was not carried out. Every refusal is final for that call and
leaves the episode's access exactly as it was.
*/
export const PLAYTEST_EPISODE_TOOL_REFUSALS = [
    "unknown-tool",
    "invalid-arguments",
    "grant-revoked",
    "episode-ended",
    "episode-finished",
    "tool-call-budget-exhausted",
    "rate-limited",
    "input-kind-not-granted",
    "input-budget-exhausted",
    "wall-time-limit",
    "capture-budget-exhausted",
    "snapshot-unavailable",
    "snapshot-reads-withdrawn",
    "path-outside-snapshot",
    "file-not-found",
    "file-too-large",
    "launch-not-permitted",
    "launch-attempts-exhausted",
    "launch-refused",
    "game-not-ready",
    "origin-not-approved",
    "ref-not-current",
    "frame-not-current",
    "target-moved",
    "frame-not-in-episode",
    "key-not-permitted",
    "text-entry-refused",
    "dialog-open",
    "no-dialog",
    "auth-or-setup-required",
    "sensitive-content-visible",
    "browser-unavailable",
    "citation-not-in-episode"
] as const;
export type PlaytestEpisodeToolRefusal = (typeof PLAYTEST_EPISODE_TOOL_REFUSALS)[number];

export function isPlaytestEpisodeToolRefusal(value: unknown): value is PlaytestEpisodeToolRefusal {
    return (PLAYTEST_EPISODE_TOOL_REFUSALS as readonly unknown[]).includes(value);
}

/**
What the player wrote down while playing. A note is the player's own claim,
never a verified fact about the game.
*/
export const PLAYTEST_EPISODE_NOTE_KINDS = ["intention", "expectation", "observation", "suspected-issue"] as const;
export type PlaytestEpisodeNoteKind = (typeof PLAYTEST_EPISODE_NOTE_KINDS)[number];

export const PLAYTEST_EPISODE_TOOL_EVENT_SCHEMA = "autodev-playtest-episode-tool-event-v1" as const;

export const PLAYTEST_EPISODE_TOOL_OUTCOMES = ["completed", "refused", "failed"] as const;
export type PlaytestEpisodeToolOutcome = (typeof PLAYTEST_EPISODE_TOOL_OUTCOMES)[number];

/**
One call, in the order Runtime received it, with Runtime's own clock.

`arguments` is the call's input with every free-text value bounded and
redacted. An input that reached the game cites the frame Runtime captured
directly before it and directly after it; a frame Runtime could not record
safely is null.
*/
export interface PlaytestEpisodeToolEvent {
    readonly schema: typeof PLAYTEST_EPISODE_TOOL_EVENT_SCHEMA;
    readonly sequence: number;
    readonly tool: PlaytestEpisodeToolName | null;
    /**
  The name the caller asked for, kept when it is not an episode tool.
  */
    readonly requestedTool: string;
    readonly category: PlaytestEpisodeToolCategory | null;
    readonly arguments: unknown;
    readonly outcome: PlaytestEpisodeToolOutcome;
    readonly refusal: PlaytestEpisodeToolRefusal | null;
    readonly summary: string;
    readonly receivedAt: string;
    readonly completedAt: string;
    readonly frameBefore: string | null;
    readonly frameAfter: string | null;
    /**
  Frames this call captured for the player, in capture order.
  */
    readonly frames: readonly string[];
}

const EVENT_KEYS = [
    "schema",
    "sequence",
    "tool",
    "requestedTool",
    "category",
    "arguments",
    "outcome",
    "refusal",
    "summary",
    "receivedAt",
    "completedAt",
    "frameBefore",
    "frameAfter",
    "frames"
] as const;

function isTimestamp(value: unknown): value is string {
    return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isFrameId(value: unknown): value is string {
    return isBoundedText(value, 256);
}

export function assertPlaytestEpisodeToolEvent(value: unknown, expectedSequence: number): asserts value is PlaytestEpisodeToolEvent {
    if (
        !isRecord(value) ||
        Object.keys(value).length !== EVENT_KEYS.length ||
        EVENT_KEYS.some((key) => !Object.hasOwn(value, key)) ||
        value.schema !== PLAYTEST_EPISODE_TOOL_EVENT_SCHEMA ||
        value.sequence !== expectedSequence ||
        (value.tool !== null && !isPlaytestEpisodeToolName(value.tool)) ||
        !isBoundedText(value.requestedTool, 128) ||
        (value.tool !== null && value.requestedTool !== value.tool) ||
        value.category !== (value.tool === null ? null : PLAYTEST_EPISODE_TOOLS[value.tool].category) ||
        !(PLAYTEST_EPISODE_TOOL_OUTCOMES as readonly unknown[]).includes(value.outcome) ||
        (value.outcome === "refused") !== isPlaytestEpisodeToolRefusal(value.refusal) ||
        (value.outcome !== "refused" && value.refusal !== null) ||
        !isBoundedText(value.summary, 2000) ||
        !isTimestamp(value.receivedAt) ||
        !isTimestamp(value.completedAt) ||
        Date.parse(value.completedAt) < Date.parse(value.receivedAt) ||
        (value.frameBefore !== null && !isFrameId(value.frameBefore)) ||
        (value.frameAfter !== null && !isFrameId(value.frameAfter)) ||
        !Array.isArray(value.frames) ||
        !value.frames.every(isFrameId)
    ) {
        throw new TypeError("Playtest episode tool event is invalid.");
    }
}

/**
A note the player cites evidence for: a frame it saw, or an earlier call.
*/
export type PlaytestEpisodeNoteCitation = { readonly frame: string } | { readonly sequence: number };

export interface PlaytestEpisodeNote {
    readonly kind: PlaytestEpisodeNoteKind;
    readonly text: string;
    readonly cites: PlaytestEpisodeNoteCitation;
    /**
  The sequence of the call that recorded the note. A note that cites an
  earlier call than the one it was written after is visibly late: an
  expectation written after the outcome cannot pass as a prediction.
  */
    readonly sequence: number;
    readonly recordedAt: string;
}
