/**
Zod-free visual playtesting target approval contracts, budget bounds, and
pure runtime validators shared across Core, Runtime, and Console client
bundles.
*/
import { isRecord } from "../shared/object-guards.ts";
import { isBoundedText } from "../shared/text-guards.ts";

const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024;

export const WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS = {
    episodeCount: [1, 1000],
    maxStepsPerEpisode: [1, 10_000],
    wallTimeMs: [1000, 3_600_000],
    smartRequestsPerEpisode: [0, 1000],
    smartTokensPerEpisode: [0, 1_000_000],
    screenshotCountPerEpisode: [1, 2000],
    artifactBytesPerEpisode: [1024, MAX_ARTIFACT_BYTES]
} as const;

export const WORKSPACE_VISUAL_PLAYTEST_PROGRESS_BOUNDS = {
    maxUnchangedDecisions: [1, 10_000],
    maxUnchangedMs: [1, 3_600_000]
} as const;

export interface WorkspaceVisualPlaytestLimits {
    readonly episodeCount: number;
    readonly maxStepsPerEpisode: number;
    readonly wallTimeMs: number;
    readonly smartRequestsPerEpisode: number;
    readonly smartTokensPerEpisode: number;
    readonly screenshotCountPerEpisode: number;
    readonly artifactBytesPerEpisode: number;
}

/**
Workspaces-owned approval for one rendered game target.
*/
export const WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA = "autodev-workspace-visual-playtest-target-v1" as const;

export const WORKSPACE_VISUAL_PLAYTEST_INPUTS = ["keyboard", "pointer", "gamepad"] as const;

export type WorkspaceVisualPlaytestInput = (typeof WORKSPACE_VISUAL_PLAYTEST_INPUTS)[number];

export const WORKSPACE_VISUAL_PLAYTEST_TIMING_CLASSES = ["turn-based", "pausable", "continuous"] as const;

export type WorkspaceVisualPlaytestTimingClass = (typeof WORKSPACE_VISUAL_PLAYTEST_TIMING_CLASSES)[number];

export const WORKSPACE_VISUAL_PLAYTEST_ENTRY_REQUIREMENTS = ["none", "consent-or-age-screen", "local-account", "credentialed"] as const;

export type WorkspaceVisualPlaytestEntryRequirement = (typeof WORKSPACE_VISUAL_PLAYTEST_ENTRY_REQUIREMENTS)[number];

/**
How long the game may go without advancing before the episode says so.

These are the operator's thresholds, because the operator knows whether
their game advances slowly or not at all. The Runtime measures the run
against them; it does not decide on its own that a game is stuck.

An approval that carries no policy of its own carries no thresholds: the
Runtime measures the run either way and tells the decision backend what it
measured, but it does not end a run for not advancing unless the operator
asked it to.
*/
export interface WorkspaceVisualPlaytestProgressPolicy {
    /**
  Consecutive decisions that may pass without the game advancing.
  
  The episode counts the decisions whose observation showed the player
  exactly what the previous one showed. A page that reports that it is
  still loading is not one of them: the game has not had the chance to
  advance.
  */
    readonly maxUnchangedDecisions: number;
    /**
  Milliseconds the game may go without advancing.
  
  The episode counts the time it spent observing a screen that did not
  change. The time a page spent loading is not counted: a game that was
  still starting up had not had the chance to advance.
  */
    readonly maxUnchangedMs: number;
}

/**
Operator-authored authorization for a single browser game entry point.
This is deliberately separate from the adapter/checkout approval: it grants
bounded browser input and capture, never repository or shell access.
*/
export interface WorkspaceVisualPlaytestTargetApproval {
    readonly schema: typeof WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA;
    readonly workspaceId: string;
    readonly targetId: string;
    readonly revision: number;
    readonly approvalId: string;
    readonly name: string;
    /**
  Canonical HTTP(S) entry URL without credentials, query, or fragment.
  */
    readonly entryUrl: string;
    /**
  Exact origins only; wildcards, paths, and implicit redirects are forbidden.
  */
    readonly allowedOrigins: readonly string[];
    readonly inputCapabilities: readonly WorkspaceVisualPlaytestInput[];
    readonly controlTimingClass: WorkspaceVisualPlaytestTimingClass;
    readonly entryRequirements: WorkspaceVisualPlaytestEntryRequirement;
    readonly sandboxProfile: "transient-browser-profile";
    readonly capturePolicy: "screenshots-only-redact-or-refuse";
    readonly limits: WorkspaceVisualPlaytestLimits;
    /**
  The no-progress thresholds for this target, when the operator set them.
  
  An approval that carries none is measured against the defaults.
  */
    readonly progressPolicy?: WorkspaceVisualPlaytestProgressPolicy;
    readonly approvedAt: string;
    readonly approvedBy: string;
    readonly revokedAt: string | null;
    readonly revokedBy: string | null;
    readonly revocationReason: string | null;
}

const WORKSPACE_ID_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
export const WORKSPACE_VISUAL_PLAYTEST_TARGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const ACTOR_PATTERN = /^[A-Za-z0-9@._:+-]{1,128}$/u;

const VISUAL_LIMIT_KEYS = Object.keys(WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS);
const PROGRESS_POLICY_KEYS = Object.keys(WORKSPACE_VISUAL_PLAYTEST_PROGRESS_BOUNDS);
const TARGET_APPROVAL_FIELDS = [
    "schema",
    "workspaceId",
    "targetId",
    "revision",
    "approvalId",
    "name",
    "entryUrl",
    "allowedOrigins",
    "inputCapabilities",
    "controlTimingClass",
    "entryRequirements",
    "sandboxProfile",
    "capturePolicy",
    "limits",
    "progressPolicy",
    "approvedAt",
    "approvedBy",
    "revokedAt",
    "revokedBy",
    "revocationReason"
] as const;

function hasOnlyKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
    const allowed = new Set(keys);
    return Object.keys(value).every((key) => allowed.has(key));
}

function isLoopbackHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    if (host === "localhost" || host === "[::1]") return true;
    const segments = host.split(".");
    return (
        segments.length === 4 &&
        segments[0] === "127" &&
        segments.every(
            (segment) =>
                segment.length > 0 && segment.length <= 3 && [...segment].every((digit) => digit >= "0" && digit <= "9") && Number(segment) <= 255
        )
    );
}

function parseApprovedOrigin(value: unknown): URL | null {
    if (typeof value !== "string" || value.length > 512) return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        url.username !== "" ||
        url.password !== "" ||
        url.pathname !== "/" ||
        url.search !== "" ||
        url.hash !== "" ||
        url.origin !== value
    ) {
        return null;
    }
    if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) return null;
    return url;
}

function isCanonicalEntryUrl(value: unknown): value is string {
    if (typeof value !== "string" || value.length > 2048) return false;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return false;
    }
    return (
        (url.protocol === "https:" || url.protocol === "http:") &&
        (url.protocol !== "http:" || isLoopbackHost(url.hostname)) &&
        url.username === "" &&
        url.password === "" &&
        url.search === "" &&
        url.hash === "" &&
        url.href === value
    );
}

function isUniqueEnumList<T extends string>(value: unknown, choices: readonly T[], minimum: number): value is readonly T[] {
    return (
        Array.isArray(value) &&
        value.length >= minimum &&
        value.length <= choices.length &&
        value.every((item) => choices.includes(item as T)) &&
        new Set(value).size === value.length
    );
}

function findInvalidSafeIntMapField(
    value: unknown,
    bounds: Readonly<Record<string, readonly [number, number]>>,
    keys: readonly string[]
): string | null {
    if (!isRecord(value) || !hasOnlyKeys(value, keys) || Object.keys(value).length !== keys.length) {
        return "shape";
    }
    for (const key of keys) {
        const [minimum, maximum] = bounds[key]!;
        const amount = value[key];
        if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < minimum || amount > maximum) {
            return key;
        }
    }
    return null;
}

export function isWorkspaceVisualPlaytestLimits(value: unknown): value is WorkspaceVisualPlaytestLimits {
    return findInvalidSafeIntMapField(value, WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS, VISUAL_LIMIT_KEYS) === null;
}

function assertVisualPlaytestProgressPolicy(value: unknown): asserts value is WorkspaceVisualPlaytestProgressPolicy {
    const invalidField = findInvalidSafeIntMapField(value, WORKSPACE_VISUAL_PLAYTEST_PROGRESS_BOUNDS, PROGRESS_POLICY_KEYS);
    if (invalidField === null) return;
    if (invalidField === "shape") {
        throw new TypeError("Visual progress policy has an unsupported shape.");
    }
    throw new TypeError(`Visual progress policy ${invalidField} is out of range.`);
}

/**
The no-progress thresholds an approval is measured against.

An approval that carries no policy of its own carries no thresholds: the
Runtime measures the run either way and tells the decision backend what it
measured, but it does not end a run for not advancing unless the operator
asked it to. Such an approval therefore behaves exactly as it did before the
thresholds existed.

A configured policy is used as the operator wrote it. The episode's budgets
still bound the run: a threshold the episode can never reach simply never
fires, and the episode ends on the budget that did.
*/
export function playtestVisualProgressPolicy(approval: WorkspaceVisualPlaytestTargetApproval): WorkspaceVisualPlaytestProgressPolicy | null {
    const configured = approval.progressPolicy;
    if (configured === undefined) return null;
    return {
        maxUnchangedDecisions: configured.maxUnchangedDecisions,
        maxUnchangedMs: configured.maxUnchangedMs
    };
}

function assertRevocation(revokedAt: unknown, revokedBy: unknown, reason: unknown): void {
    if (revokedAt === null) {
        if (revokedBy !== null || reason !== null) {
            throw new TypeError("Active visual target approvals cannot carry revocation metadata.");
        }
        return;
    }
    if (
        typeof revokedAt !== "string" ||
        !Number.isFinite(Date.parse(revokedAt)) ||
        !isBoundedText(revokedBy, 128) ||
        !ACTOR_PATTERN.test(revokedBy) ||
        !isBoundedText(reason, 1024)
    ) {
        throw new TypeError("Revoked visual target approvals require bounded actor, time, and reason.");
    }
}

/**
Validate a visual target grant before Runtime may open a browser session.
*/
export function assertWorkspaceVisualPlaytestTargetApproval(value: unknown): asserts value is WorkspaceVisualPlaytestTargetApproval {
    if (!isRecord(value) || !hasOnlyKeys(value, TARGET_APPROVAL_FIELDS)) {
        throw new TypeError("Visual target approval has an unsupported shape.");
    }
    if (value.schema !== WORKSPACE_VISUAL_PLAYTEST_TARGET_SCHEMA) {
        throw new TypeError("Visual target approval schema is unsupported.");
    }
    if (typeof value.workspaceId !== "string" || !WORKSPACE_ID_PATTERN.test(value.workspaceId)) {
        throw new TypeError("Visual target workspace identity is invalid.");
    }
    if (typeof value.targetId !== "string" || !WORKSPACE_VISUAL_PLAYTEST_TARGET_ID_PATTERN.test(value.targetId)) {
        throw new TypeError("Visual target id is invalid.");
    }
    if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) {
        throw new TypeError("Visual target revision must be positive.");
    }
    if (!isBoundedText(value.approvalId, 128)) {
        throw new TypeError("Visual target approval id is invalid.");
    }
    if (!isBoundedText(value.name, 160)) {
        throw new TypeError("Visual target name is invalid.");
    }
    if (!isCanonicalEntryUrl(value.entryUrl)) {
        throw new TypeError("Visual target URL must be canonical HTTP(S), loopback-only over HTTP, and contain no credentials, query, or fragment.");
    }
    if (
        !Array.isArray(value.allowedOrigins) ||
        value.allowedOrigins.length === 0 ||
        value.allowedOrigins.length > 16 ||
        new Set(value.allowedOrigins).size !== value.allowedOrigins.length ||
        value.allowedOrigins.some((origin) => !parseApprovedOrigin(origin)) ||
        !value.allowedOrigins.includes(new URL(value.entryUrl).origin)
    ) {
        throw new TypeError("Visual target origins must be unique exact origins including the entry origin.");
    }
    if (!isUniqueEnumList(value.inputCapabilities, WORKSPACE_VISUAL_PLAYTEST_INPUTS, 1)) {
        throw new TypeError("Visual target input capabilities are invalid.");
    }
    if (!WORKSPACE_VISUAL_PLAYTEST_TIMING_CLASSES.includes(value.controlTimingClass as WorkspaceVisualPlaytestTimingClass)) {
        throw new TypeError("Visual target control timing class is invalid.");
    }
    if (!WORKSPACE_VISUAL_PLAYTEST_ENTRY_REQUIREMENTS.includes(value.entryRequirements as WorkspaceVisualPlaytestEntryRequirement)) {
        throw new TypeError("Visual target entry requirements are invalid.");
    }
    if (value.sandboxProfile !== "transient-browser-profile") {
        throw new TypeError("Visual target sandbox profile is unsupported.");
    }
    if (value.capturePolicy !== "screenshots-only-redact-or-refuse") {
        throw new TypeError("Visual target capture policy is unsupported.");
    }
    const invalidLimit = findInvalidSafeIntMapField(value.limits, WORKSPACE_VISUAL_PLAYTEST_LIMITS_BOUNDS, VISUAL_LIMIT_KEYS);
    if (invalidLimit !== null) {
        throw new TypeError(
            invalidLimit === "shape" ? "Visual playtest limits have an unsupported shape." : `Visual playtest limit ${invalidLimit} is out of range.`
        );
    }
    if (value.progressPolicy !== undefined) {
        assertVisualPlaytestProgressPolicy(value.progressPolicy);
    }
    if (
        typeof value.approvedAt !== "string" ||
        !Number.isFinite(Date.parse(value.approvedAt)) ||
        typeof value.approvedBy !== "string" ||
        !ACTOR_PATTERN.test(value.approvedBy)
    ) {
        throw new TypeError("Visual target approval author or time is invalid.");
    }
    assertRevocation(value.revokedAt, value.revokedBy, value.revocationReason);
}
