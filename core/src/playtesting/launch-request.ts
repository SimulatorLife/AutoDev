import type { WorkspacePlaytestingLimits } from "../workspaces/playtesting-grant-contract.ts";
import type { PlaytestEpisode } from "./artifacts.ts";
import type { PlaytestReproductionSymptom } from "./episode-observations.ts";

/**
Versioned, game-neutral request accepted by the single Runtime launch owner.
*/
export const PLAYTEST_LAUNCH_REQUEST_SCHEMA = "autodev-playtest-launch-v3" as const;

/**
How a recorded episode was played. Recorded evidence, never a launch input.
*/
export const PLAYTEST_EXECUTION_MODES = ["autonomous-visual"] as const;

export type PlaytestExecutionMode = (typeof PLAYTEST_EXECUTION_MODES)[number];

export const PLAYTEST_LAUNCH_SOURCE_KINDS = ["commit", "working-tree", "url"] as const;
export type PlaytestLaunchSourceKind = (typeof PLAYTEST_LAUNCH_SOURCE_KINDS)[number];

/**
What the operator asked to have played.
*/
export type PlaytestLaunchSource = { readonly kind: "commit" } | { readonly kind: "working-tree" } | { readonly kind: "url"; readonly url: string };

export const PLAYTEST_DEFAULT_LAUNCH_SOURCE: PlaytestLaunchSource = { kind: "commit" };

/**
The source as evidence records it. A URL source keeps its exact origin only:
the path an operator typed is not evidence and is not copied into artifacts.
*/
export type PlaytestRecordedLaunchSource =
    { readonly kind: "commit" } | { readonly kind: "working-tree" } | { readonly kind: "url"; readonly origin: string };

export const PLAYTEST_PERSONAS = ["first-time-player", "readme-informed-player", "exploratory-stress-tester"] as const;
export type PlaytestPersona = (typeof PLAYTEST_PERSONAS)[number];
export const PLAYTEST_DEFAULT_PERSONA: PlaytestPersona = "first-time-player";

/**
One launch request. Its limits may only lower the workspace grant's; Runtime
remains authoritative at launch.
*/
export interface PlaytestLaunchRequest {
    readonly schema: typeof PLAYTEST_LAUNCH_REQUEST_SCHEMA;
    readonly workspaceId: string;
    /**
  Client-generated key, stable across uncertain acceptance retries.
  */
    readonly requestId: string;
    /**
  SHA-256 revision returned by the same server-authoritative preflight.
  */
    readonly capabilityRevision: string;
    readonly launchSource: PlaytestLaunchSource;
    readonly persona: PlaytestPersona;
    readonly areasOfFocus: string | null;
    readonly limits: WorkspacePlaytestingLimits;
    /**
  The episode this launch reproduces, and the symptom of it to look for; null
  for a playtest. A reproduction replays the source episode's admitted calls
  on a fresh launch of the same snapshot kind and plays one episode.
  */
    readonly reproduction: PlaytestReproductionRequest | null;
}

export interface PlaytestReproductionRequest {
    readonly source: { readonly batchId: string; readonly episodeId: string };
    readonly symptom: PlaytestReproductionSymptom;
}

/**
The grant a launch ran under.
*/
export interface PlaytestGrantReference {
    readonly grantId: string;
    readonly revision: number;
}

const MAX_LAUNCH_URL_LENGTH = 2048;
const MAX_ORIGIN_LENGTH = 512;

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

const QUERY_OR_FRAGMENT_PATTERN = /[?#]/u;

function parsePlayableUrl(value: unknown, maximumLength: number): URL | null {
    if (typeof value !== "string" || value.length > maximumLength) return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    const isAllowedScheme = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
    return isAllowedScheme && url.username === "" && url.password === "" && !QUERY_OR_FRAGMENT_PATTERN.test(value) && !url.hostname.includes("*")
        ? url
        : null;
}

/**
The exact origin a launch URL may stay on, or null when the URL is not one
Runtime will open: it must be canonical, HTTPS or loopback HTTP, and carry no
credentials, query or fragment.
*/
export function playtestLaunchUrlOrigin(value: unknown): string | null {
    const url = parsePlayableUrl(value, MAX_LAUNCH_URL_LENGTH);
    return url !== null && url.href === value ? url.origin : null;
}

/**
True for an exact origin a URL launch can be bound to.
*/
export function isPlaytestLaunchOrigin(value: unknown): value is string {
    const url = parsePlayableUrl(value, MAX_ORIGIN_LENGTH);
    return url !== null && url.origin === value;
}

/**
The evidence form of a requested source.
*/
export function recordedPlaytestLaunchSource(source: PlaytestLaunchSource): PlaytestRecordedLaunchSource {
    if (source.kind !== "url") return { kind: source.kind };
    const origin = playtestLaunchUrlOrigin(source.url);
    if (origin === null) {
        throw new TypeError("A playtest URL must be canonical, HTTPS or loopback HTTP, and carry no credentials, query or fragment.");
    }
    return { kind: "url", origin };
}

export function isPlaytestPersona(value: unknown): value is PlaytestPersona {
    return (PLAYTEST_PERSONAS as readonly unknown[]).includes(value);
}

// ---- The symptoms a reproduction can be asked to look for -------------------
//
// A reproduction request names a symptom its source episode's own record
// shows. These read that record. They stay in this schema-free module because
// the Console's client components read them -- to offer a reproduction and to
// say whether a verified finding can come from a session -- and a module that
// builds schemas at load time would carry its schema library into every page
// bundle that imports it.

/**
One symptom as a comparable value: two symptoms are the same exactly when
their keys are equal.
*/
function symptomKey(symptom: PlaytestReproductionSymptom): string {
    switch (symptom.kind) {
        case "launch-failure": {
            return JSON.stringify([symptom.kind, symptom.result]);
        }
        case "failed-request": {
            return JSON.stringify([symptom.kind, symptom.method, symptom.url, symptom.status]);
        }
        default: {
            return JSON.stringify([symptom.kind, symptom.text]);
        }
    }
}

function isSameSymptom(left: PlaytestReproductionSymptom, right: PlaytestReproductionSymptom): boolean {
    return symptomKey(left) === symptomKey(right);
}

/**
Every symptom an episode's Runtime record shows, in a stable order: the
failed launch, then the sampled page errors, console errors and failed
requests. These are the symptoms a reproduction can be asked to look for.
*/
export function playtestEpisodeSymptoms(episode: Pick<PlaytestEpisode, "launchReceipt" | "pageSignals">): readonly PlaytestReproductionSymptom[] {
    const symptoms: PlaytestReproductionSymptom[] = [];
    const result = episode.launchReceipt?.result;
    if (result !== undefined && result !== "ready") symptoms.push({ kind: "launch-failure", result });
    const signals = episode.pageSignals;
    if (signals !== null) {
        for (const entry of signals.pageErrors.samples) symptoms.push({ kind: "page-error", text: entry.text });
        for (const entry of signals.consoleErrors.samples) symptoms.push({ kind: "console-error", text: entry.text });
        for (const entry of signals.failedRequests.samples) {
            symptoms.push({ kind: "failed-request", method: entry.method, url: entry.url, status: entry.status });
        }
    }
    const seen = new Set<string>();
    return symptoms.filter((symptom) => {
        const key = symptomKey(symptom);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/**
Whether an episode's record shows a symptom.
*/
export function isPlaytestSymptomObserved(
    symptom: PlaytestReproductionSymptom,
    episode: Pick<PlaytestEpisode, "launchReceipt" | "pageSignals">
): boolean {
    return playtestEpisodeSymptoms(episode).some((observed) => isSameSymptom(observed, symptom));
}
