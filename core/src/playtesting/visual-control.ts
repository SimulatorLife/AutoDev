/**
Safe, game-neutral contracts for rendered-UI observations.

Visual evidence carries only a bounded still-frame reference and visible
semantic controls; it never carries page HTML, form values, or selectors.
Runtime builds each observation from a fresh browser read and redacts it
before it is stored or shown to the player.
*/
import { isRecord } from "../shared/object-guards.ts";
import { SHA256_PATTERN } from "../shared/sha256.ts";
import { isBoundedText as isText } from "../shared/text-guards.ts";
import { WORKSPACE_PLAYTESTING_INPUT_KINDS, type WorkspacePlaytestingInputKind } from "../workspaces/playtesting-grant-contract.ts";
import type { PlaytestArtifactReference } from "./evidence-locator.ts";
import { isPlaytestLaunchOrigin } from "./launch-request.ts";

export const PLAYTEST_VISUAL_OBSERVATION_SCHEMA = "autodev-playtest-visual-observation-v2" as const;

export const PLAYTEST_VISUAL_CONTROL_ROLES = [
    "button",
    "link",
    "checkbox",
    "radio",
    "switch",
    "tab",
    "menuitem",
    "option",
    "textbox",
    "combobox"
] as const;

export type PlaytestVisualControlRole = (typeof PLAYTEST_VISUAL_CONTROL_ROLES)[number];

/**
What one episode may touch: the exact origin it is bound to and the inputs
and budgets its launch was admitted with. Runtime derives it from the grant
and the launch request; it is never supplied by a player or a page.
*/
export interface PlaytestVisualScope {
    readonly workspaceId: string;
    readonly origin: string;
    readonly inputKinds: readonly WorkspacePlaytestingInputKind[];
    readonly wallTimeMs: number;
    readonly artifactBytes: number;
}

export interface PlaytestVisualViewport {
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor: number;
}

export interface PlaytestVisualBounds {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

/**
A sanitized control currently visible to the player.
*/
export interface PlaytestVisualControl {
    readonly controlId: string;
    readonly role: PlaytestVisualControlRole;
    /**
  Accessible name after Runtime redaction; never a raw value or selector.
  */
    readonly name: string;
    readonly enabled: boolean;
    readonly focused: boolean;
    readonly inputKind: "none" | "text-entry" | "password";
    readonly bounds: PlaytestVisualBounds;
}

export interface PlaytestVisualObservation {
    readonly schema: typeof PLAYTEST_VISUAL_OBSERVATION_SCHEMA;
    readonly observationId: string;
    readonly workspaceId: string;
    readonly episodeId: string;
    /**
  Origin only: paths, query values, and fragments are intentionally absent.
  */
    readonly origin: string;
    readonly capturedAt: string;
    readonly viewport: PlaytestVisualViewport;
    readonly frame: PlaytestArtifactReference;
    /**
  Runtime records whether any image/visible text was redacted before storage.
  */
    readonly privacyState: "clear" | "redacted";
    readonly controls: readonly PlaytestVisualControl[];
    readonly visibleWarnings: readonly string[];
    readonly phaseEvidence: string | null;
    readonly progressEvidence: string | null;
}

/**
The warning an observation carries while the page reports it is still
loading.
*/
export const PLAYTESTS_VISUAL_LOADING_WARNING = "The page reports that it is still loading." as const;

/**
The refusal that says the workspace grant the episode ran under is no longer
in force. It ends the episode and the batch.
*/
export const PLAYTESTS_GRANT_REVOKED_REFUSAL = "grant-revoked" as const;

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const FRAME_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const TEXT_CONTROL_ROLES = new Set<PlaytestVisualControlRole>(["textbox", "combobox"]);

function hasOnlyKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[]): boolean {
    const keys = new Set(allowed);
    return Object.keys(value).every((key) => keys.has(key));
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function areBoundsValid(value: unknown, viewport: PlaytestVisualViewport): boolean {
    if (
        !isRecord(value) ||
        !hasOnlyKeys(value, ["x", "y", "width", "height"]) ||
        !isFiniteNumber(value.x) ||
        !isFiniteNumber(value.y) ||
        !isFiniteNumber(value.width) ||
        !isFiniteNumber(value.height) ||
        value.width <= 0 ||
        value.height <= 0 ||
        value.x < 0 ||
        value.y < 0
    ) {
        return false;
    }
    return value.x + value.width <= viewport.width && value.y + value.height <= viewport.height;
}

function isValidViewport(value: unknown): value is PlaytestVisualViewport {
    return (
        isRecord(value) &&
        hasOnlyKeys(value, ["width", "height", "deviceScaleFactor"]) &&
        Number.isSafeInteger(value.width) &&
        Number(value.width) > 0 &&
        Number(value.width) <= 16_384 &&
        Number.isSafeInteger(value.height) &&
        Number(value.height) > 0 &&
        Number(value.height) <= 16_384 &&
        isFiniteNumber(value.deviceScaleFactor) &&
        value.deviceScaleFactor >= 0.25 &&
        value.deviceScaleFactor <= 8
    );
}

function isValidArtifactReference(value: unknown, maxBytes: number): boolean {
    return (
        isRecord(value) &&
        Object.keys(value).every((key) => ["artifactId", "sha256", "bytes", "mediaType", "revision"].includes(key)) &&
        typeof value.artifactId === "string" &&
        ID_PATTERN.test(value.artifactId) &&
        typeof value.sha256 === "string" &&
        SHA256_PATTERN.test(value.sha256) &&
        Number.isSafeInteger(value.bytes) &&
        Number(value.bytes) > 0 &&
        Number(value.bytes) <= maxBytes &&
        typeof value.mediaType === "string" &&
        FRAME_MEDIA_TYPES.has(value.mediaType) &&
        (value.revision === undefined || (Number.isSafeInteger(value.revision) && Number(value.revision) >= 0))
    );
}

function assertVisualControl(value: unknown, viewport: PlaytestVisualViewport): asserts value is PlaytestVisualControl {
    if (
        !isRecord(value) ||
        !hasOnlyKeys(value, ["controlId", "role", "name", "enabled", "focused", "inputKind", "bounds"]) ||
        typeof value.controlId !== "string" ||
        !ID_PATTERN.test(value.controlId) ||
        !(PLAYTEST_VISUAL_CONTROL_ROLES as readonly unknown[]).includes(value.role) ||
        !isText(value.name, 256) ||
        typeof value.enabled !== "boolean" ||
        typeof value.focused !== "boolean" ||
        !["none", "text-entry", "password"].includes(String(value.inputKind)) ||
        !areBoundsValid(value.bounds, viewport)
    ) {
        throw new TypeError("Visual observation contains an invalid control.");
    }
    if (
        (TEXT_CONTROL_ROLES.has(value.role as PlaytestVisualControlRole) && value.inputKind === "none") ||
        (!TEXT_CONTROL_ROLES.has(value.role as PlaytestVisualControlRole) && value.inputKind !== "none")
    ) {
        throw new TypeError("Visual control role and input kind do not agree.");
    }
}

/**
Validate the scope Runtime derived for an episode before anything runs in it.
*/
export function assertPlaytestVisualScope(scope: PlaytestVisualScope): void {
    if (
        !WORKSPACE_ID_PATTERN.test(scope.workspaceId) ||
        !isPlaytestLaunchOrigin(scope.origin) ||
        scope.inputKinds.length === 0 ||
        scope.inputKinds.some((kind) => !WORKSPACE_PLAYTESTING_INPUT_KINDS.includes(kind)) ||
        !Number.isSafeInteger(scope.wallTimeMs) ||
        scope.wallTimeMs < 1 ||
        !Number.isSafeInteger(scope.artifactBytes) ||
        scope.artifactBytes < 1
    ) {
        throw new TypeError("Playtest episode scope is invalid.");
    }
}

/**
Validate a player-visible observation before storage or model exposure.
*/
export function assertPlaytestVisualObservation(value: unknown, scope: PlaytestVisualScope): asserts value is PlaytestVisualObservation {
    assertPlaytestVisualScope(scope);
    const fields = [
        "schema",
        "observationId",
        "workspaceId",
        "episodeId",
        "origin",
        "capturedAt",
        "viewport",
        "frame",
        "privacyState",
        "controls",
        "visibleWarnings",
        "phaseEvidence",
        "progressEvidence"
    ];
    if (!isRecord(value) || !hasOnlyKeys(value, fields)) {
        throw new TypeError("Visual observation has an unsupported shape.");
    }
    const viewport = value.viewport;
    if (
        value.schema !== PLAYTEST_VISUAL_OBSERVATION_SCHEMA ||
        typeof value.observationId !== "string" ||
        !ID_PATTERN.test(value.observationId) ||
        value.workspaceId !== scope.workspaceId ||
        !isText(value.episodeId, 128) ||
        value.origin !== scope.origin ||
        !isText(value.capturedAt, 40) ||
        !Number.isFinite(Date.parse(value.capturedAt)) ||
        new Date(value.capturedAt).toISOString() !== value.capturedAt ||
        !isValidViewport(viewport) ||
        !isValidArtifactReference(value.frame, scope.artifactBytes) ||
        (value.privacyState !== "clear" && value.privacyState !== "redacted") ||
        !Array.isArray(value.controls) ||
        value.controls.length > 256 ||
        !Array.isArray(value.visibleWarnings) ||
        value.visibleWarnings.length > 64 ||
        value.visibleWarnings.some((warning) => !isText(warning, 256)) ||
        (value.phaseEvidence !== null && !isText(value.phaseEvidence, 512)) ||
        (value.progressEvidence !== null && !isText(value.progressEvidence, 512))
    ) {
        throw new TypeError("Visual observation fields are invalid.");
    }
    const controls = value.controls as unknown[];
    const controlIds = new Set<string>();
    let focusedCount = 0;
    for (const control of controls) {
        assertVisualControl(control, viewport);
        if (controlIds.has(control.controlId)) {
            throw new TypeError("Visual observation contains duplicate control IDs.");
        }
        if (control.focused) focusedCount += 1;
        controlIds.add(control.controlId);
    }
    if (focusedCount > 1) {
        throw new TypeError("Visual observation has more than one focused control.");
    }
}
